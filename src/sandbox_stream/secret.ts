/**
 * Modal-style `Secret` value/reference class and workspace secret management
 * backed by `/v3/sandboxes/environment-variables`.
 */

import { SandboxStreamError } from "./errors.js";
import {
    apiRequest,
    asRecord,
    getDefaultSandboxClient,
    isRouteUnavailableError,
    isSandboxHttpClient,
    mapFeatureUnavailableError,
    parseOptionalDate,
    type SandboxHttpClient,
} from "./http.js";

const RESERVED_ENV_PREFIX = "SANDBOX_";
const INSPECT_CUSTOM_SYMBOL: symbol = Symbol.for("nodejs.util.inspect.custom");

export interface SecretEnvVarInfo {
    readonly name: string;
    readonly type: string;
    readonly createdAt?: Date;
    readonly updatedAt?: Date;
}

export interface SecretFromNameOptions {
    envVar?: string;
}

export interface SecretFromLocalEnvironOptions {
    allowMissing?: boolean;
}

function validateEnvName(name: string, what: string): string {
    if (typeof name !== "string" || !name.trim()) {
        throw new Error(`${what} must be a non-empty string`);
    }
    if (name.includes("=") || name.includes("\0") || /\s/.test(name)) {
        throw new Error(`${what} must not contain '=', whitespace, or NUL bytes`);
    }
    if (name.startsWith(RESERVED_ENV_PREFIX)) {
        throw new Error(`${what} ${JSON.stringify(name)} is reserved (starts with ${RESERVED_ENV_PREFIX})`);
    }
    return name;
}

function validateSecretValue(value: unknown, keyName: string): string {
    if (typeof value !== "string") {
        throw new Error(`secret value for ${JSON.stringify(keyName)} must be a string`);
    }
    if (value.includes("\0")) {
        throw new Error(`secret value for ${JSON.stringify(keyName)} must not contain NUL bytes`);
    }
    return value;
}

/** Index of the quote that closes `text`, scanning from `start`, or -1. Only `"` has escapes. */
function findClosingQuote(text: string, quote: string, start = 1): number {
    for (let i = start; i < text.length; i++) {
        if (quote === '"' && text[i] === "\\") {
            i++;
        } else if (text[i] === quote) {
            return i;
        }
    }
    return -1;
}

function trailingSpace(line: string): string {
    return line.slice(line.trimEnd().length);
}

function parseDotenvContent(content: string): Record<string, string> {
    const result: Record<string, string> = {};
    const lines = content.split(/\r?\n/);

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        let line = lines[lineIdx].trim();
        if (!line || line.startsWith("#")) {
            continue;
        }
        if (line.startsWith("export ") || line.startsWith("export\t")) {
            line = line.slice("export".length).trim();
        }
        const eqIdx = line.indexOf("=");
        if (eqIdx <= 0) {
            continue;
        }
        const key = line.slice(0, eqIdx).trim();
        const afterEq = line.slice(eqIdx + 1);
        let val = afterEq.trim();

        // A quoted value can run over several lines (a PEM key). It ends at the line that
        // holds the closing quote. Without one, the line is kept raw on its own.
        const quote = val[0];
        if ((quote === '"' || quote === "'") && findClosingQuote(val, quote) < 0) {
            const parts = [`${afterEq.trimStart()}${trailingSpace(lines[lineIdx])}`];
            for (let end = lineIdx + 1; end < lines.length; end++) {
                const nextLine = lines[end];
                parts.push(nextLine);
                // Any trailing `\` on the previous line escapes the `\n` we join with, so
                // index 0 of `nextLine` is never escaped and scanning each new line once is O(n).
                const closeIdx = findClosingQuote(nextLine, quote, 0);
                if (closeIdx >= 0) {
                    // The space before a comment tells it from a later `"#fff"` that a stray quote ran into.
                    if (/^\s*$|^\s+#/.test(nextLine.slice(closeIdx + 1))) {
                        val = parts.join("\n").trim();
                        lineIdx = end;
                    }
                    break;
                }
            }
        }

        if (val.startsWith('"')) {
            let parsed = "";
            let closed = false;
            let i = 1;
            while (i < val.length) {
                const ch = val[i];
                if (ch === "\\" && i + 1 < val.length) {
                    const next = val[i + 1];
                    if (next === "n") {
                        parsed += "\n";
                    } else if (next === "r") {
                        parsed += "\r";
                    } else if (next === "t") {
                        parsed += "\t";
                    } else if (next === '"') {
                        parsed += '"';
                    } else if (next === "\\") {
                        parsed += "\\";
                    } else {
                        parsed += `\\${next}`;
                    }
                    i += 2;
                    continue;
                }
                if (ch === '"') {
                    const trailing = val.slice(i + 1).trim();
                    if (trailing === "" || trailing.startsWith("#")) {
                        closed = true;
                        break;
                    }
                }
                parsed += ch;
                i++;
            }
            if (closed) {
                val = parsed;
            }
        } else if (val.startsWith("'")) {
            const closeIdx = val.indexOf("'", 1);
            if (closeIdx > 0) {
                const trailing = val.slice(closeIdx + 1).trim();
                if (trailing === "" || trailing.startsWith("#")) {
                    val = val.slice(1, closeIdx);
                }
            }
        } else {
            // Strip inline comments preceded by whitespace on unquoted lines, also after an empty value,
            // only when `#` is followed by whitespace or end-of-line so values like `COLOR= #fff` stay intact.
            const commentIdx = afterEq.search(/\s+#(?:\s|$)/);
            if (commentIdx >= 0) {
                val = afterEq.slice(0, commentIdx).trim();
            }
        }

        result[key] = val;
    }

    return result;
}

function envVarInfoFromRecord(raw: Record<string, unknown>): SecretEnvVarInfo {
    return {
        name: String(raw.name ?? ""),
        type: String(raw.type ?? "secret"),
        createdAt: parseOptionalDate(raw.created_at),
        updatedAt: parseOptionalDate(raw.updated_at),
    };
}

/**
 * Immutable secret or workspace config specification for sandboxes and exec calls.
 *
 * Secret values are always redacted in `toString()`, `toJSON()`, and Node's
 * `util.inspect` so credentials never leak into logs or serialized output.
 */
export class Secret {
    private readonly _kind: "ref" | "dict";
    private readonly _refType: "secret" | "config" | undefined;
    private readonly _name: string | undefined;
    private readonly _envVar: string | undefined;
    private readonly _values: Readonly<Record<string, string>>;

    private constructor(init: {
        kind: "ref" | "dict";
        refType?: "secret" | "config";
        name?: string;
        envVar?: string;
        values?: Record<string, string>;
    }) {
        this._kind = init.kind;
        this._refType = init.refType;
        this._name = init.name;
        this._envVar = init.envVar;
        this._values = Object.freeze({ ...(init.values ?? {}) });
    }

    // ------------------------------------------------------------ Static Constructors

    /**
     * Reference a workspace secret saved under `/v3/sandboxes/environment-variables`.
     */
    public static fromName(name: string, options?: SecretFromNameOptions): Secret {
        const cleanName = validateEnvName(name, "secret name");
        const envVar = options?.envVar !== undefined ? validateEnvName(options.envVar, "envVar") : cleanName;
        return new Secret({ kind: "ref", refType: "secret", name: cleanName, envVar });
    }

    /**
     * Reference a non-sensitive workspace config saved under
     * `/v3/sandboxes/environment-variables` (`type: "config"`). Works on both
     * CPU MicroVM and GPU sandboxes.
     */
    public static fromConfig(name: string, options?: SecretFromNameOptions): Secret {
        const cleanName = validateEnvName(name, "config name");
        const envVar = options?.envVar !== undefined ? validateEnvName(options.envVar, "envVar") : cleanName;
        return new Secret({ kind: "ref", refType: "config", name: cleanName, envVar });
    }

    /**
     * Wrap an inline key-value map of secrets (defensively copied).
     */
    public static fromDict(values: Record<string, string>): Secret {
        if (typeof values !== "object" || values === null || Array.isArray(values)) {
            throw new Error("Secret.fromDict requires an object mapping strings to strings");
        }
        const copy: Record<string, string> = {};
        for (const [k, v] of Object.entries(values)) {
            const cleanKey = validateEnvName(k, "secret key");
            copy[cleanKey] = validateSecretValue(v, cleanKey);
        }
        return new Secret({ kind: "dict", values: copy });
    }

    /**
     * Capture one or more variables from the local process environment (`process.env`).
     */
    public static fromLocalEnviron(names: readonly string[], options?: SecretFromLocalEnvironOptions): Secret {
        const allowMissing = options?.allowMissing ?? false;
        const envSource: Record<string, string | undefined> =
            typeof process !== "undefined" && process.env ? process.env : {};
        const found: Record<string, string> = {};
        const missing: string[] = [];

        for (const rawName of names) {
            const key = validateEnvName(rawName, "environment variable name");
            const val = envSource[key];
            if (val === undefined) {
                if (!allowMissing) {
                    missing.push(key);
                }
            } else {
                found[key] = val;
            }
        }
        if (missing.length > 0) {
            throw new Error(`missing required local environment variable(s): ${missing.join(", ")}`);
        }
        return Secret.fromDict(found);
    }

    /**
     * Parse a local `.env` file into an inline `Secret` (lazy-loads `node:fs/promises`).
     */
    public static async fromDotenv(filePath = ".env"): Promise<Secret> {
        if (typeof filePath !== "string" || !filePath.trim()) {
            throw new Error("dotenv path must be a non-empty string");
        }
        const fs = await import("fs/promises");
        const content = await fs.readFile(filePath, "utf-8");
        return Secret.fromDict(parseDotenvContent(content));
    }

    // ------------------------------------------------------------ Workspace CRUD

    public static set(name: string, value: string): Promise<SecretEnvVarInfo>;
    public static set(client: SandboxHttpClient, name: string, value: string): Promise<SecretEnvVarInfo>;
    public static async set(
        clientOrName: SandboxHttpClient | string,
        nameOrValue: string,
        maybeValue?: string,
    ): Promise<SecretEnvVarInfo> {
        const hasClient = isSandboxHttpClient(clientOrName);
        const client: SandboxHttpClient = hasClient ? clientOrName : getDefaultSandboxClient();
        const name = validateEnvName(hasClient ? nameOrValue : clientOrName, "secret name");
        const value = validateSecretValue(hasClient ? maybeValue : nameOrValue, name);
        if (!value) {
            throw new Error("secret value must be a non-empty string");
        }

        const { data } = await apiRequest(client, "POST", "sandboxes/environment-variables", {
            json: { name, type: "secret", value },
        });
        return envVarInfoFromRecord(asRecord(data));
    }

    public static delete(name: string): Promise<void>;
    public static delete(client: SandboxHttpClient, name: string): Promise<void>;
    public static async delete(clientOrName: SandboxHttpClient | string, maybeName?: string): Promise<void> {
        const hasClient = isSandboxHttpClient(clientOrName);
        const client: SandboxHttpClient = hasClient ? clientOrName : getDefaultSandboxClient();
        const name = validateEnvName(hasClient ? (maybeName as string) : clientOrName, "secret name");

        try {
            await apiRequest(client, "DELETE", `sandboxes/environment-variables/${encodeURIComponent(name)}`);
        } catch (err) {
            if (err instanceof SandboxStreamError && err.details.http_status === 404) {
                if (!isRouteUnavailableError(err, ["env", "environment", "variable", "secret"])) {
                    return;
                }
            }
            mapFeatureUnavailableError(err, "sandbox environment variables", [
                "env",
                "environment",
                "variable",
                "secret",
            ]);
        }
    }

    public static async list(client?: SandboxHttpClient): Promise<SecretEnvVarInfo[]> {
        const resolvedClient = client ?? getDefaultSandboxClient();
        const results: SecretEnvVarInfo[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;

        while (true) {
            const params: Record<string, string | undefined> = { type: "secret" };
            if (cursor !== undefined) {
                params.cursor = cursor;
            }
            const { data } = await apiRequest(resolvedClient, "GET", "sandboxes/environment-variables", {
                params,
            });
            if (Array.isArray(data)) {
                for (const item of data) {
                    results.push(envVarInfoFromRecord(asRecord(item)));
                }
                return results;
            }
            const page = asRecord(data);
            const items = Array.isArray(page.data) ? page.data : [];
            for (const item of items) {
                results.push(envVarInfoFromRecord(asRecord(item)));
            }
            const nextCursor = page.next_cursor;
            if (typeof nextCursor !== "string" || !nextCursor || seenCursors.has(nextCursor)) {
                return results;
            }
            seenCursors.add(nextCursor);
            cursor = nextCursor;
        }
    }

    // ------------------------------------------------------------ Inspection & Accessors

    public get kind(): "ref" | "dict" {
        return this._kind;
    }

    /**
     * For workspace references: `"secret"` (created via `Secret.fromName`) or
     * `"config"` (created via `Secret.fromConfig`). `undefined` for inline dicts.
     */
    public get refType(): "secret" | "config" | undefined {
        return this._refType;
    }

    public get name(): string | undefined {
        return this._name;
    }

    public get envVar(): string | undefined {
        return this._envVar;
    }

    public get keys(): string[] {
        if (this._kind === "ref") {
            return this._envVar ? [this._envVar] : [];
        }
        return Object.keys(this._values).sort();
    }

    public toEnvRef(): { ref: string } {
        if (this._kind !== "ref" || !this._name) {
            throw new Error(
                "inline Secret.fromDict() cannot be used as a single env ref; pass it in options.secrets instead",
            );
        }
        return { ref: this._name };
    }

    public resolveInlineEntries(): Record<string, string> {
        if (this._kind !== "dict") {
            return {};
        }
        return { ...this._values };
    }

    public toString(): string {
        if (this._kind === "ref") {
            const extra = this._envVar && this._envVar !== this._name ? `, envVar=${JSON.stringify(this._envVar)}` : "";
            return `Secret(ref=${JSON.stringify(this._name)}${extra})`;
        }
        return `Secret(keys=[${Object.keys(this._values).sort().join(", ")}])`;
    }

    public toJSON(): Record<string, unknown> {
        if (this._kind === "ref") {
            return { ref: this._name };
        }
        return { keys: Object.keys(this._values).sort(), redacted: true };
    }
}

Object.defineProperty(Secret.prototype, INSPECT_CUSTOM_SYMBOL, {
    value(this: Secret): string {
        return this.toString();
    },
    enumerable: false,
    configurable: true,
});
