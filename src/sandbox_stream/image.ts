/**
 * Declarative container image builder and Dockerfile build client (`Image`).
 *
 * Provides Modal-style immutable chaining backed by `POST /v3/sandboxes/builds`.
 */

import { generateIdempotencyKey } from "../core/idempotency.js";
import { SandboxBuildError, SandboxStreamError, SandboxUnreachableError } from "./errors.js";
import {
    apiRequest,
    asRecord,
    CLEANUP_REQUEST_TIMEOUT_SECONDS,
    fetchWithTimeout,
    getDefaultSandboxClient,
    isRouteUnavailableError,
    isSandboxHttpClient,
    type SandboxHttpClient,
} from "./http.js";
import {
    assertWithinBufferedCopyLimit,
    encodeTarArchive,
    gzipBufferDeterministic,
    MAX_BUFFERED_COPY_BYTES,
    normalizePosixPath,
    sha256Hex,
    type TarEntryInput,
} from "./tar.js";

const PYTHON_VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/;
const APT_PKG_RE = /^[A-Za-z0-9][A-Za-z0-9.+:~=_-]*$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WORKDIR_RE = /^\/[A-Za-z0-9._/@:+-]*$/;
const OCI_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/@:+-]*$/;
const BUILD_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SECRET_MOUNT_RE = /--mount\s*=\s*[^\s]*type=(?:secret|ssh)\b/i;
const RUN_FLAG_RE = /^--?(?:mount|network|security|chmod|chown|link)(?:$|=)/i;
const URL_CREDENTIAL_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]*@/;
function hasControlOrLineBreak(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
            return true;
        }
    }
    return false;
}
const SUPPORTED_PLATFORMS = new Set<string>(["linux/amd64", "linux/arm64"]);
const STAGING_ROOT = ".hedra_ctx";

function checkNoUrlCredentials(value: string, what: string): void {
    if (URL_CREDENTIAL_RE.test(value)) {
        throw new Error(
            `${what} appears to embed URL credentials (user:password@host); pass secrets at runtime via sandbox env refs instead of baking them into images`,
        );
    }
}

function checkText(value: unknown, what: string, allowEmpty = false): string {
    if (typeof value !== "string" || (!allowEmpty && !value)) {
        throw new Error(`${what} must be a ${allowEmpty ? "string" : "non-empty string"}`);
    }
    if (hasControlOrLineBreak(value)) {
        throw new Error(`${what} cannot contain control or newline characters`);
    }
    return value;
}

function checkStrippedText(value: unknown, what: string): string {
    const cleaned = checkText(value, what).trim();
    if (!cleaned) {
        throw new Error(`${what} must be a non-empty string`);
    }
    return cleaned;
}

function checkBaseRef(value: unknown, what: string): string {
    const cleaned = checkStrippedText(value, what);
    if (/\s/.test(cleaned) || !OCI_REF_RE.test(cleaned)) {
        throw new Error(`${what} must be a valid single-line OCI image reference`);
    }
    return cleaned;
}

function checkCommand(value: unknown): string {
    if (typeof value !== "string" || !value.trim()) {
        throw new Error("each command must be a non-empty string");
    }
    if (hasControlOrLineBreak(value)) {
        throw new Error("command cannot contain control or newline characters");
    }
    const stripped = value.trimStart();
    if (stripped.startsWith("-") || RUN_FLAG_RE.test(stripped)) {
        throw new Error("command cannot start with a Dockerfile RUN flag ('-')");
    }
    if (SECRET_MOUNT_RE.test(value)) {
        throw new Error("build secret mounts (--mount=type=secret|ssh) are not supported");
    }
    checkNoUrlCredentials(value, "command");
    return value;
}

function shellQuote(token: string): string {
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(token)) {
        return token;
    }
    return `'${token.replace(/'/g, "'\"'\"'")}'`;
}

function splitShellArgs(input: string): string[] {
    const tokens: string[] = [];
    let current = "";
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    let hasToken = false;

    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (escaped) {
            current += ch;
            escaped = false;
            hasToken = true;
            continue;
        }
        if (inSingle) {
            if (ch === "'") {
                inSingle = false;
            } else {
                current += ch;
            }
            hasToken = true;
            continue;
        }
        if (inDouble) {
            if (ch === "\\") {
                escaped = true;
            } else if (ch === '"') {
                inDouble = false;
            } else {
                current += ch;
            }
            hasToken = true;
            continue;
        }
        if (ch === "\\") {
            escaped = true;
            hasToken = true;
        } else if (ch === "'") {
            inSingle = true;
            hasToken = true;
        } else if (ch === '"') {
            inDouble = true;
            hasToken = true;
        } else if (/\s/.test(ch)) {
            if (hasToken) {
                tokens.push(current);
                current = "";
                hasToken = false;
            }
        } else {
            current += ch;
            hasToken = true;
        }
    }
    if (inSingle || inDouble || escaped) {
        throw new Error("unterminated quote or escape in extraOptions");
    }
    if (hasToken) {
        tokens.push(current);
    }
    return tokens;
}

function checkExtraOptions(extraOptions?: string): string[] {
    if (extraOptions === undefined || extraOptions === "") {
        return [];
    }
    if (typeof extraOptions !== "string") {
        throw new Error("extraOptions must be a string");
    }
    const opts = extraOptions.trim();
    if (!opts) {
        return [];
    }
    checkText(opts, "extraOptions");
    checkNoUrlCredentials(opts, "extraOptions");
    if (SECRET_MOUNT_RE.test(opts)) {
        throw new Error("build secret mounts (--mount=type=secret|ssh) are not supported");
    }
    const tokens = splitShellArgs(opts);
    for (const tok of tokens) {
        if (!tok.trim()) {
            throw new Error("extraOptions must not contain empty tokens");
        }
        if (SECRET_MOUNT_RE.test(tok) || RUN_FLAG_RE.test(tok)) {
            throw new Error(`unsupported build flag in extraOptions: ${JSON.stringify(tok)}`);
        }
        checkNoUrlCredentials(tok, "extraOptions");
    }
    return tokens;
}

function checkPlatform(platform: string): string {
    const cleaned = checkStrippedText(platform, "platform");
    if (!SUPPORTED_PLATFORMS.has(cleaned)) {
        throw new Error(
            `platform ${JSON.stringify(platform)} is not supported; expected one of ${Array.from(SUPPORTED_PLATFORMS).sort().join(", ")}`,
        );
    }
    return cleaned;
}

function checkBuildArgs(buildArgs?: Record<string, string>): Array<[string, string]> {
    if (!buildArgs) {
        return [];
    }
    const pairs: Array<[string, string]> = [];
    for (const key of Object.keys(buildArgs).sort()) {
        const val = buildArgs[key];
        checkText(key, "buildArgs key");
        if (!ENV_KEY_RE.test(key)) {
            throw new Error(`invalid buildArgs key ${JSON.stringify(key)}`);
        }
        checkText(val, `buildArgs[${JSON.stringify(key)}]`, true);
        pairs.push([key, val]);
    }
    return pairs;
}

function checkTarget(target?: string): string | undefined {
    if (target === undefined) {
        return undefined;
    }
    const cleaned = checkStrippedText(target, "target");
    if (!BUILD_TARGET_RE.test(cleaned)) {
        throw new Error(`invalid build target ${JSON.stringify(target)}`);
    }
    return cleaned;
}

function checkRemotePath(remotePath: unknown): string {
    const cleaned = checkText(remotePath, "remotePath").trim();
    if (!cleaned) {
        throw new Error("remotePath must be a non-empty string");
    }
    return cleaned;
}

function checkLocalPath(localPath: string, what: string): string {
    if (typeof localPath !== "string" || !localPath.trim()) {
        throw new Error(`${what} must be a non-empty path`);
    }
    if (localPath.includes("\0")) {
        throw new Error(`${what} must not contain NUL bytes`);
    }
    return localPath;
}

function extractBasename(filePath: string): string {
    const isWin = typeof process !== "undefined" && process.platform === "win32";
    const trimmed = isWin ? filePath.replace(/[\\/]+$/, "") : filePath.replace(/\/+$/, "");
    const idx = isWin ? Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) : trimmed.lastIndexOf("/");
    return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function tryReadTextSyncInNode(filePath: string): string | undefined {
    try {
        const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
        const fsSync = proc?.getBuiltinModule?.("fs") as
            | { readFileSync?: (p: string, enc: string) => string }
            | undefined;
        if (fsSync && typeof fsSync.readFileSync === "function") {
            return fsSync.readFileSync(filePath, "utf-8");
        }
    } catch (err) {
        // Re-throw real filesystem errors (e.g., ENOENT) if getBuiltinModule worked.
        if (err && typeof err === "object" && "code" in err) {
            throw err;
        }
    }
    return undefined;
}

// ------------------------------------------------------------------ .dockerignore & context tar

interface IgnoreRule {
    negated: boolean;
    pattern: string;
}

function parseIgnorePatterns(patterns: readonly string[]): IgnoreRule[] {
    const rules: IgnoreRule[] = [];
    for (const rawLine of patterns) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) {
            continue;
        }
        const negated = line.startsWith("!");
        let pattern = (negated ? line.slice(1) : line).trim();
        pattern = pattern.replace(/^(?:\.\/|\/)+/, "").replace(/\/+$/, "");
        if (!pattern) {
            continue;
        }
        rules.push({ negated, pattern });
    }
    return rules;
}

function globToRegex(pattern: string): RegExp {
    let re = "^";
    let i = 0;
    while (i < pattern.length) {
        if (pattern.startsWith("**/", i)) {
            re += "(?:.*/)?";
            i += 3;
            continue;
        }
        const ch = pattern[i];
        if (ch === "*") {
            if (pattern[i + 1] === "*") {
                re += ".*";
                i += 2;
            } else {
                re += "[^/]*";
                i += 1;
            }
        } else if (ch === "?") {
            re += "[^/]";
            i += 1;
        } else if (ch === "[") {
            const close = pattern.indexOf("]", i + 1);
            if (close > i) {
                let cls = pattern.slice(i + 1, close);
                if (cls.startsWith("!")) {
                    cls = `^${cls.slice(1)}`;
                }
                re += `[${cls}]`;
                i = close + 1;
            } else {
                re += "\\[";
                i += 1;
            }
        } else if (/[\\^$.|+(){}]/.test(ch)) {
            re += `\\${ch}`;
            i += 1;
        } else {
            re += ch;
            i += 1;
        }
    }
    re += "$";
    return new RegExp(re);
}

function patternMatches(relPosix: string, pattern: string): boolean {
    const anchoredRe = globToRegex(pattern);
    if (anchoredRe.test(relPosix)) {
        return true;
    }
    if (pattern.endsWith("/**")) {
        const base = pattern.slice(0, -3).replace(/\/+$/, "");
        if (base && (relPosix === base || relPosix.startsWith(`${base}/`))) {
            return true;
        }
    }
    const parts = relPosix.split("/");
    for (let idx = 1; idx < parts.length; idx++) {
        const prefix = parts.slice(0, idx).join("/");
        if (anchoredRe.test(prefix)) {
            return true;
        }
    }
    return false;
}

function isIgnored(relPosix: string, rules: readonly IgnoreRule[], hasRules: boolean): boolean {
    if (!hasRules) {
        return relPosix.split("/", 1)[0] === ".git";
    }
    let ignored = false;
    for (const rule of rules) {
        if (patternMatches(relPosix, rule.pattern)) {
            ignored = !rule.negated;
        }
    }
    return ignored;
}

interface StagedSource {
    kind: "file" | "dir";
    stagePrefix: string;
    localPath: string;
    ignore: readonly string[];
}

async function walkDirectoryEntries(
    root: string,
    rules: readonly IgnoreRule[],
    hasRules: boolean,
    arcPrefix = "",
): Promise<Array<{ arcname: string; fullPath: string }>> {
    const fs = await import("fs/promises");
    const path = await import("path");
    const entries: Array<{ arcname: string; fullPath: string }> = [];
    const hasNegation = rules.some((r) => r.negated);

    async function walk(dirPath: string, relDirPosix: string): Promise<void> {
        const dirents = await fs.readdir(dirPath, { withFileTypes: true });
        const dirs: string[] = [];
        const files: string[] = [];
        for (const d of dirents) {
            if (d.isDirectory()) {
                dirs.push(d.name);
            } else {
                files.push(d.name);
            }
        }
        dirs.sort();
        files.sort();

        for (const d of dirs) {
            const relPosix = relDirPosix ? `${relDirPosix}/${d}` : d;
            if (!hasRules && d === ".git") {
                continue;
            }
            if (hasRules && !hasNegation && isIgnored(relPosix, rules, true)) {
                continue;
            }
            const full = path.join(dirPath, d);
            if (!isIgnored(relPosix, rules, hasRules)) {
                const arcname = arcPrefix ? `${arcPrefix}/${relPosix}` : relPosix;
                entries.push({ arcname, fullPath: full });
            }
            await walk(full, relPosix);
        }

        for (const f of files) {
            const relPosix = relDirPosix ? `${relDirPosix}/${f}` : f;
            if (isIgnored(relPosix, rules, hasRules)) {
                continue;
            }
            const arcname = arcPrefix ? `${arcPrefix}/${relPosix}` : relPosix;
            entries.push({ arcname, fullPath: path.join(dirPath, f) });
        }
    }

    await walk(root, "");
    return entries;
}

async function packBuildContext(
    contextDir: string | undefined,
    stagedSources: readonly StagedSource[],
    maxBytes: number = MAX_BUFFERED_COPY_BYTES,
): Promise<{ tarBytes: Uint8Array; sha256: string }> {
    const fs = await import("fs/promises");
    const path = await import("path");

    const rawEntries: Array<{ arcname: string; fullPath: string | null }> = [];

    if (contextDir !== undefined) {
        const root = path.resolve(contextDir);
        const st = await fs.stat(root).catch(() => undefined);
        if (!st?.isDirectory()) {
            throw new Error(`contextDir ${JSON.stringify(contextDir)} is not an existing directory`);
        }
        const dockerignorePath = path.join(root, ".dockerignore");
        let rules: IgnoreRule[] = [];
        let hasDockerignore = false;
        try {
            const ignoreText = await fs.readFile(dockerignorePath, "utf-8");
            hasDockerignore = true;
            rules = parseIgnorePatterns(ignoreText.split(/\r?\n/));
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
                throw err;
            }
        }
        const ctxEntries = await walkDirectoryEntries(root, rules, hasDockerignore);
        if (stagedSources.length > 0) {
            for (const entry of ctxEntries) {
                if (entry.arcname === STAGING_ROOT || entry.arcname.startsWith(`${STAGING_ROOT}/`)) {
                    throw new Error(
                        `contextDir ${JSON.stringify(contextDir)} must not contain '${STAGING_ROOT}' when using addLocalFile() or addLocalDir()`,
                    );
                }
            }
        }
        rawEntries.push(...ctxEntries);
    }

    for (const staged of stagedSources) {
        const src = path.resolve(staged.localPath);
        const st = await fs.stat(src).catch(() => undefined);
        if (staged.kind === "file") {
            if (!st) {
                throw new Error(`addLocalFile: ${JSON.stringify(staged.localPath)} does not exist`);
            }
            if (!st.isFile()) {
                throw new Error(`addLocalFile: ${JSON.stringify(staged.localPath)} is not a regular file`);
            }
            const resolvedSrc = await fs.realpath(src);
            rawEntries.push({ arcname: staged.stagePrefix, fullPath: resolvedSrc });
        } else {
            if (!st) {
                throw new Error(`addLocalDir: ${JSON.stringify(staged.localPath)} does not exist`);
            }
            if (!st.isDirectory()) {
                throw new Error(`addLocalDir: ${JSON.stringify(staged.localPath)} is not a directory`);
            }
            const prefixClean = staged.stagePrefix.replace(/\/+$/, "");
            rawEntries.push({ arcname: prefixClean, fullPath: null });
            const dirRules: IgnoreRule[] = [{ negated: false, pattern: ".git" }, ...parseIgnorePatterns(staged.ignore)];
            const dirEntries = await walkDirectoryEntries(src, dirRules, true, prefixClean);
            rawEntries.push(...dirEntries);
        }
    }

    rawEntries.sort((a, b) => (a.arcname < b.arcname ? -1 : a.arcname > b.arcname ? 1 : 0));

    const tarEntries: TarEntryInput[] = [];
    let totalBytes = 0;
    for (const item of rawEntries) {
        const arcname = normalizePosixPath(item.arcname);
        if (item.fullPath === null) {
            tarEntries.push({
                name: arcname,
                type: "dir",
                mode: 0o755,
                mtime: 0,
            });
            continue;
        }
        const lst = await fs.lstat(item.fullPath);
        if (lst.isDirectory()) {
            tarEntries.push({
                name: arcname,
                type: "dir",
                mode: lst.mode & 0o777,
                mtime: 0,
            });
        } else if (lst.isFile()) {
            totalBytes += lst.size;
            assertWithinBufferedCopyLimit(totalBytes, `build context file ${JSON.stringify(item.fullPath)}`, maxBytes);
            const content = await fs.readFile(item.fullPath);
            tarEntries.push({
                name: arcname,
                type: "file",
                mode: lst.mode & 0o777,
                mtime: 0,
                data: new Uint8Array(content.buffer, content.byteOffset, content.byteLength),
            });
        } else if (lst.isSymbolicLink()) {
            const linkname = await fs.readlink(item.fullPath);
            tarEntries.push({
                name: arcname,
                type: "symlink",
                mode: 0o777,
                mtime: 0,
                linkname,
            });
        }
    }

    const rawTar = encodeTarArchive(tarEntries);
    const gzBytes = await gzipBufferDeterministic(rawTar, 6);
    const digest = await sha256Hex(gzBytes);
    return { tarBytes: gzBytes, sha256: digest };
}

// ------------------------------------------------------------------ Image Class

type ImageStep =
    | { kind: "apt_install"; packages: readonly string[] }
    | { kind: "pip_install"; packages: readonly string[]; extraOptions: readonly string[] }
    | { kind: "uv_pip_install"; packages: readonly string[]; extraOptions: readonly string[] }
    | { kind: "run_commands"; commands: readonly string[] }
    | { kind: "env"; pairs: readonly [string, string][] }
    | { kind: "workdir"; path: string }
    | { kind: "entrypoint"; args: readonly string[] }
    | { kind: "cmd"; args: readonly string[] }
    | { kind: "add_local_file"; localPath: string; remotePath: string; basename: string }
    | { kind: "add_local_dir"; localPath: string; remotePath: string; ignore: readonly string[] };

export interface FromDockerfileOptions {
    contextDir?: string;
    buildArgs?: Record<string, string>;
    target?: string;
    platform?: string;
}

export interface PipInstallOptions {
    extraOptions?: string;
}

export interface AddLocalDirOptions {
    ignore?: readonly string[];
}

export interface ImageBuildOptions {
    force?: boolean;
    pollInterval?: number;
    /**
     * Seconds to wait for the build, or `null` for no limit. On timeout, and when `signal` aborts,
     * the build is cancelled; if the cancel does not go through, the error's
     * `details.cleanup_failed` is `true`.
     */
    timeout?: number | null;
    signal?: AbortSignal;
    idempotencyKey?: string;
    /**
     * Idle transfer timeout in seconds for the build context upload. The upload fails when
     * no chunk moves for this long, plus the time the bytes already handed to the OS (at most 4 MiB) need at
     * 64 KiB/s. Through a custom `fetch`, or on Bun and Deno, progress is not visible, so the
     * limit covers the whole upload instead: this value plus the payload size at 64 KiB/s.
     */
    uploadTimeoutSeconds?: number;
    /** Maximum uncompressed build context size in bytes (defaults to 512 MiB). */
    maxContextBytes?: number;
}

interface ImageInternalInit {
    base?: string;
    dockerfile?: string;
    dockerfilePath?: string;
    steps?: readonly ImageStep[];
    contextDir?: string;
    buildArgs?: readonly [string, string][];
    target?: string;
    platform?: string;
}

function parsePipArgs(
    first: string | readonly string[],
    rest: Array<string | PipInstallOptions | undefined>,
    methodName: string,
): { packages: string[]; extraOptions: string } {
    let packages: string[] = [];
    let extraOptions = "";

    if (Array.isArray(first)) {
        packages = [...first];
        if (rest.length > 0) {
            const maybeOpts = rest[0];
            if (typeof maybeOpts === "object" && maybeOpts !== null) {
                extraOptions = maybeOpts.extraOptions ?? "";
            }
        }
    } else {
        packages.push(first as string);
        for (const item of rest) {
            if (typeof item === "string") {
                packages.push(item);
            } else if (typeof item === "object" && item !== null) {
                extraOptions = item.extraOptions ?? "";
            }
        }
    }

    if (packages.length === 0) {
        throw new Error(`${methodName} requires at least one package`);
    }
    return { packages, extraOptions };
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) {
        return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new SandboxStreamError("cancelled", "image build aborted"));
            return;
        }
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(new SandboxStreamError("cancelled", "image build aborted"));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

const DOCKER_COPY_SRC_GLOB_RE = /[*?[\]\\]/;
const KNOWN_DOCKERFILE_DIRECTIVES = new Set(["escape", "syntax", "check"]);

function detectDockerfileEscapeChar(dockerfileText?: string): "\\" | "`" {
    if (!dockerfileText) {
        return "\\";
    }
    const seen = new Set<string>();
    const lines = dockerfileText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        let line = lines[i];
        if (i === 0 && line.startsWith("\uFEFF")) {
            line = line.slice(1);
        }
        const trimmed = line.trim();
        // BuildKit stops scanning parser directives at the first blank line,
        // non-comment line, plain comment, unknown directive, or duplicate directive.
        if (!trimmed.startsWith("#")) {
            break;
        }
        const m = /^#\s*([a-zA-Z]+)\s*=\s*(.*?)\s*$/.exec(trimmed);
        if (!m) {
            break;
        }
        const key = m[1].toLowerCase();
        if (!KNOWN_DOCKERFILE_DIRECTIVES.has(key) || seen.has(key)) {
            break;
        }
        seen.add(key);
        if (key === "escape") {
            return m[2] === "`" ? "`" : "\\";
        }
    }
    return "\\";
}

function escapeDockerfileWordArg(value: string, esc: "\\" | "`"): string {
    let out = "";
    for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (ch === esc || ch === "$" || ch === '"' || ch === "'") {
            out += esc + ch;
        } else {
            out += ch;
        }
    }
    return out;
}

function formatDockerfileEnvValue(value: string, esc: "\\" | "`"): string {
    if (esc === "`") {
        let out = "";
        for (let i = 0; i < value.length; i++) {
            const ch = value[i];
            if (ch === "`" || ch === '"' || ch === "$") {
                out += `\`${ch}`;
            } else {
                out += ch;
            }
        }
        return `"${out}"`;
    }
    return JSON.stringify(value).replace(/\$/g, "\\$");
}

function stagePlanForAddLocalFile(
    stageIdx: number,
    basename: string,
    remotePath: string,
    esc: "\\" | "`" = "\\",
): { stageArchivePath: string; copyLine: string } {
    const hasGlobSrc = DOCKER_COPY_SRC_GLOB_RE.test(basename);
    const stageArchivePath = `${STAGING_ROOT}/f${stageIdx}/${basename}`;
    const copySrc = hasGlobSrc ? `${STAGING_ROOT}/f${stageIdx}/` : escapeDockerfileWordArg(stageArchivePath, esc);
    const escapedDest = escapeDockerfileWordArg(remotePath, esc);
    return { stageArchivePath, copyLine: `COPY ${JSON.stringify([copySrc, escapedDest])}` };
}

function stagePlanForAddLocalDir(
    stageIdx: number,
    remotePath: string,
    esc: "\\" | "`" = "\\",
): { stagePrefix: string; copyLine: string } {
    const stagePrefix = `${STAGING_ROOT}/d${stageIdx}/`;
    const escapedDest = escapeDockerfileWordArg(remotePath, esc);
    return { stagePrefix, copyLine: `COPY ${JSON.stringify([stagePrefix, escapedDest])}` };
}

function mapBuildRouteError(err: unknown): never {
    if (err instanceof SandboxStreamError && isRouteUnavailableError(err, ["build", "context"])) {
        throw new SandboxBuildError("unimplemented", "sandbox image builds are not enabled on this server", {
            details: err.details,
        });
    }
    throw err;
}

/**
 * Immutable declarative container image specification and Dockerfile builder.
 */
export class Image {
    private readonly _base: string | undefined;
    private readonly _dockerfile: string | undefined;
    private readonly _dockerfilePath: string | undefined;
    private readonly _steps: readonly ImageStep[];
    private readonly _contextDir: string | undefined;
    private readonly _buildArgs: readonly [string, string][];
    private readonly _target: string | undefined;
    private readonly _platform: string;

    private constructor(init: ImageInternalInit) {
        const hasBase = init.base !== undefined;
        const hasDockerfile = init.dockerfile !== undefined || init.dockerfilePath !== undefined;
        if (hasBase === hasDockerfile) {
            throw new Error("Image requires exactly one of base or dockerfile");
        }
        this._base = init.base;
        this._dockerfile = init.dockerfile;
        this._dockerfilePath = init.dockerfilePath;
        this._steps = init.steps ? [...init.steps] : [];
        this._contextDir = init.contextDir;
        this._buildArgs = init.buildArgs ? [...init.buildArgs] : [];
        this._target = init.target;
        this._platform = checkPlatform(init.platform ?? "linux/amd64");
    }

    // ------------------------------------------------------------ Constructors

    public static fromRegistry(image: string): Image {
        return new Image({ base: checkBaseRef(image, "image") });
    }

    public static debianSlim(pythonVersion = "3.12"): Image {
        const version = checkStrippedText(pythonVersion, "pythonVersion");
        if (!PYTHON_VERSION_RE.test(version)) {
            throw new Error(`pythonVersion ${JSON.stringify(pythonVersion)} must look like '3.11' or '3.12'`);
        }
        return new Image({ base: `python:${version}-slim` });
    }

    public static fromDockerfile(filePath: string, options?: FromDockerfileOptions): Image {
        const cleanPath = checkLocalPath(filePath, "dockerfile path");
        const syncContent = tryReadTextSyncInNode(cleanPath);
        if (syncContent !== undefined) {
            return Image.fromDockerfileText(syncContent, options);
        }
        return new Image({
            dockerfilePath: cleanPath,
            contextDir: options?.contextDir,
            buildArgs: checkBuildArgs(options?.buildArgs),
            target: checkTarget(options?.target),
            platform: options?.platform ?? "linux/amd64",
        });
    }

    public static fromDockerfileText(dockerfile: string, options?: FromDockerfileOptions): Image {
        if (typeof dockerfile !== "string" || !dockerfile.trim()) {
            throw new Error("dockerfile must be a non-empty string");
        }
        if (dockerfile.includes("\0")) {
            throw new Error("dockerfile must not contain NUL bytes");
        }
        return new Image({
            dockerfile,
            contextDir: options?.contextDir,
            buildArgs: checkBuildArgs(options?.buildArgs),
            target: checkTarget(options?.target),
            platform: options?.platform ?? "linux/amd64",
        });
    }

    // ------------------------------------------------------------ Chainable Steps

    private append(step: ImageStep): Image {
        return new Image({
            base: this._base,
            dockerfile: this._dockerfile,
            dockerfilePath: this._dockerfilePath,
            steps: [...this._steps, step],
            contextDir: this._contextDir,
            buildArgs: this._buildArgs,
            target: this._target,
            platform: this._platform,
        });
    }

    public aptInstall(...packages: string[]): Image {
        if (packages.length === 0) {
            throw new Error("aptInstall requires at least one package");
        }
        const unique = new Set<string>();
        for (const pkg of packages) {
            const p = checkStrippedText(pkg, "package");
            if (!APT_PKG_RE.test(p)) {
                throw new Error(`invalid apt package name ${JSON.stringify(pkg)}`);
            }
            unique.add(p);
        }
        return this.append({ kind: "apt_install", packages: Array.from(unique).sort() });
    }

    public pipInstall(packages: readonly string[], options?: PipInstallOptions): Image;
    public pipInstall(...packages: string[]): Image;
    public pipInstall(
        first: string | readonly string[],
        ...rest: Array<string | PipInstallOptions | undefined>
    ): Image {
        const { packages, extraOptions } = parsePipArgs(first, rest, "pipInstall");
        const cleaned = packages.map((pkg) => checkStrippedText(pkg, "package"));
        for (const pkg of cleaned) {
            if (SECRET_MOUNT_RE.test(pkg) || RUN_FLAG_RE.test(pkg)) {
                throw new Error(`unsupported build flag in pip package ${JSON.stringify(pkg)}`);
            }
            checkNoUrlCredentials(pkg, "pip package");
        }
        const optTokens = checkExtraOptions(extraOptions);
        return this.append({ kind: "pip_install", packages: cleaned, extraOptions: optTokens });
    }

    public uvPipInstall(packages: readonly string[], options?: PipInstallOptions): Image;
    public uvPipInstall(...packages: string[]): Image;
    public uvPipInstall(
        first: string | readonly string[],
        ...rest: Array<string | PipInstallOptions | undefined>
    ): Image {
        const { packages, extraOptions } = parsePipArgs(first, rest, "uvPipInstall");
        const cleaned = packages.map((pkg) => checkStrippedText(pkg, "package"));
        for (const pkg of cleaned) {
            if (SECRET_MOUNT_RE.test(pkg) || RUN_FLAG_RE.test(pkg)) {
                throw new Error(`unsupported build flag in pip package ${JSON.stringify(pkg)}`);
            }
            checkNoUrlCredentials(pkg, "pip package");
        }
        const optTokens = checkExtraOptions(extraOptions);
        return this.append({ kind: "uv_pip_install", packages: cleaned, extraOptions: optTokens });
    }

    public runCommands(...commands: string[]): Image {
        if (commands.length === 0) {
            throw new Error("runCommands requires at least one command");
        }
        const cleaned = commands.map((cmd) => checkCommand(cmd));
        return this.append({ kind: "run_commands", commands: cleaned });
    }

    public env(vars: Record<string, string>): Image {
        const keys = Object.keys(vars).sort();
        if (keys.length === 0) {
            throw new Error("env requires at least one key/value pair");
        }
        const pairs: Array<[string, string]> = [];
        for (const key of keys) {
            const value = vars[key];
            checkText(key, "env key");
            if (!ENV_KEY_RE.test(key)) {
                throw new Error(`invalid env key ${JSON.stringify(key)}`);
            }
            if (key.startsWith("SANDBOX_")) {
                throw new Error(`${JSON.stringify(key)} is reserved for the sandbox supervisor`);
            }
            checkText(value, `env[${JSON.stringify(key)}]`, true);
            checkNoUrlCredentials(value, `env[${JSON.stringify(key)}]`);
            pairs.push([key, value]);
        }
        return this.append({ kind: "env", pairs });
    }

    public workdir(path: string): Image {
        const cleaned = checkStrippedText(path, "workdir");
        if (!WORKDIR_RE.test(cleaned)) {
            throw new Error("workdir must be an absolute path without whitespace or special characters");
        }
        return this.append({ kind: "workdir", path: cleaned });
    }

    public entrypoint(...args: string[]): Image {
        if (args.length === 0) {
            throw new Error("entrypoint requires at least one argument");
        }
        const cleaned = args.map((arg) => {
            const v = checkText(arg, "entrypoint arg");
            checkNoUrlCredentials(v, "entrypoint arg");
            return v;
        });
        return this.append({ kind: "entrypoint", args: cleaned });
    }

    public cmd(...args: string[]): Image {
        if (args.length === 0) {
            throw new Error("cmd requires at least one argument");
        }
        const cleaned = args.map((arg) => {
            const v = checkText(arg, "cmd arg");
            checkNoUrlCredentials(v, "cmd arg");
            return v;
        });
        return this.append({ kind: "cmd", args: cleaned });
    }

    public addLocalFile(localPath: string, remotePath: string): Image {
        const localStr = checkLocalPath(localPath, "localPath");
        const remoteClean = checkRemotePath(remotePath);
        const basename = extractBasename(localStr);
        if (!basename || basename === "." || basename === "..") {
            throw new Error(`localPath ${JSON.stringify(localStr)} must name a file`);
        }
        checkText(basename, "localPath filename");
        if (DOCKER_COPY_SRC_GLOB_RE.test(basename) && !remoteClean.endsWith("/")) {
            throw new Error(
                `addLocalFile: filename ${JSON.stringify(basename)} contains Dockerfile glob characters (*, ?, [, ], \\); pass a directory destination ending in '/' (for example ${JSON.stringify(`${remoteClean}/`)}) so the real filename is preserved`,
            );
        }
        return this.append({
            kind: "add_local_file",
            localPath: localStr,
            remotePath: remoteClean,
            basename,
        });
    }

    public addLocalDir(localPath: string, remotePath: string, options?: AddLocalDirOptions): Image {
        const localStr = checkLocalPath(localPath, "localPath");
        const remoteClean = checkRemotePath(remotePath);
        const ignore: string[] = [];
        if (options?.ignore) {
            for (const pat of options.ignore) {
                if (typeof pat !== "string") {
                    throw new Error("ignore patterns must be strings");
                }
                const trimmed = checkText(pat, "ignore pattern").trim();
                if (trimmed) {
                    ignore.push(trimmed);
                }
            }
        }
        return this.append({
            kind: "add_local_dir",
            localPath: localStr,
            remotePath: remoteClean,
            ignore,
        });
    }

    // ------------------------------------------------------------ Properties & Render

    public get needsBuild(): boolean {
        return this._dockerfile !== undefined || this._dockerfilePath !== undefined || this._steps.length > 0;
    }

    public get baseImage(): string | undefined {
        return this._base;
    }

    public get contextDir(): string | undefined {
        return this._contextDir;
    }

    public get platform(): string {
        return this._platform;
    }

    private collectStagedSources(): StagedSource[] {
        const staged: StagedSource[] = [];
        let stageIdx = 0;
        for (const step of this._steps) {
            if (step.kind === "add_local_file") {
                const plan = stagePlanForAddLocalFile(stageIdx, step.basename, step.remotePath);
                staged.push({
                    kind: "file",
                    stagePrefix: plan.stageArchivePath,
                    localPath: step.localPath,
                    ignore: [],
                });
                stageIdx++;
            } else if (step.kind === "add_local_dir") {
                const plan = stagePlanForAddLocalDir(stageIdx, step.remotePath);
                staged.push({
                    kind: "dir",
                    stagePrefix: plan.stagePrefix,
                    localPath: step.localPath,
                    ignore: step.ignore,
                });
                stageIdx++;
            }
        }
        return staged;
    }

    private renderWithDockerfileText(dockerfileText?: string): string {
        const lines: string[] = [];
        if (dockerfileText !== undefined) {
            lines.push(dockerfileText.replace(/\n+$/, ""));
        } else if (this._base !== undefined) {
            lines.push(`FROM ${this._base}`);
        } else {
            throw new Error("Dockerfile content has not been loaded yet; call build() in async environments");
        }

        const esc = detectDockerfileEscapeChar(dockerfileText);
        let stageIdx = 0;
        let continuedAt: number | undefined;
        for (const step of this._steps) {
            switch (step.kind) {
                case "apt_install":
                    lines.push(
                        `RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${step.packages.join(" ")} && rm -rf /var/lib/apt/lists/*`,
                    );
                    break;
                case "pip_install": {
                    const args = [...step.extraOptions, ...step.packages].map(shellQuote).join(" ");
                    lines.push(`RUN python3 -m pip install --no-cache-dir ${args}`);
                    break;
                }
                case "uv_pip_install": {
                    const args = [...step.extraOptions, ...step.packages].map(shellQuote).join(" ");
                    lines.push(
                        `RUN (command -v uv >/dev/null 2>&1 || python3 -m pip install --no-cache-dir uv) && uv pip install --system --no-cache ${args}`,
                    );
                    break;
                }
                case "run_commands":
                    for (const command of step.commands) {
                        const end = command.trimEnd();
                        lines.push(`RUN ${command}`);
                        if (end.endsWith(esc) && !end.endsWith(esc + esc)) {
                            continuedAt ??= lines.length;
                        }
                    }
                    break;
                case "env": {
                    const assignments = step.pairs
                        .map(([k, v]) => `${k}=${formatDockerfileEnvValue(v, esc)}`)
                        .join(" ");
                    lines.push(`ENV ${assignments}`);
                    break;
                }
                case "workdir":
                    lines.push(`WORKDIR ${step.path}`);
                    break;
                case "entrypoint":
                    lines.push(`ENTRYPOINT ${JSON.stringify(step.args)}`);
                    break;
                case "cmd":
                    lines.push(`CMD ${JSON.stringify(step.args)}`);
                    break;
                case "add_local_file": {
                    const plan = stagePlanForAddLocalFile(stageIdx, step.basename, step.remotePath, esc);
                    stageIdx++;
                    lines.push(plan.copyLine);
                    break;
                }
                case "add_local_dir": {
                    const plan = stagePlanForAddLocalDir(stageIdx, step.remotePath, esc);
                    stageIdx++;
                    lines.push(plan.copyLine);
                    break;
                }
            }
        }

        if (continuedAt !== undefined && continuedAt < lines.length) {
            // The Dockerfile parser would join the next instruction to that command.
            throw new Error(`a command before another step cannot end with a line continuation ('${esc}')`);
        }
        return `${lines.join("\n")}\n`;
    }

    public toDockerfile(): string {
        return this.renderWithDockerfileText(this._dockerfile);
    }

    public build(options?: ImageBuildOptions): Promise<string>;
    public build(client: SandboxHttpClient, options?: ImageBuildOptions): Promise<string>;
    public async build(
        clientOrOptions?: SandboxHttpClient | ImageBuildOptions,
        maybeOptions?: ImageBuildOptions,
    ): Promise<string> {
        const client: SandboxHttpClient = isSandboxHttpClient(clientOrOptions)
            ? clientOrOptions
            : getDefaultSandboxClient();
        const options: ImageBuildOptions | undefined = isSandboxHttpClient(clientOrOptions)
            ? maybeOptions
            : clientOrOptions;

        if (!this.needsBuild) {
            return this._base as string;
        }

        const force = options?.force ?? false;
        const pollInterval = options?.pollInterval ?? 1.0;
        const timeout = options?.timeout === undefined ? 1800.0 : options.timeout;

        let dockerfileSource = this._dockerfile;
        if (dockerfileSource === undefined && this._dockerfilePath !== undefined) {
            const fs = await import("fs/promises");
            dockerfileSource = await fs.readFile(this._dockerfilePath, "utf-8");
            if (!dockerfileSource.trim()) {
                throw new Error("dockerfile must be a non-empty string");
            }
            if (dockerfileSource.includes("\0")) {
                throw new Error("dockerfile must not contain NUL bytes");
            }
        }

        const dockerfile = this.renderWithDockerfileText(dockerfileSource); // refuses a bad step before any upload
        let contextUri: string | undefined;
        const stagedSources = this.collectStagedSources();
        if (this._contextDir !== undefined || stagedSources.length > 0) {
            const { tarBytes, sha256 } = await packBuildContext(
                this._contextDir,
                stagedSources,
                options?.maxContextBytes ?? MAX_BUFFERED_COPY_BYTES,
            );
            let ctxRaw: unknown;
            try {
                const res = await apiRequest(client, "POST", "sandboxes/builds/contexts", {
                    json: { sha256, size_bytes: tarBytes.length },
                    abortSignal: options?.signal,
                });
                ctxRaw = res.data;
            } catch (err) {
                mapBuildRouteError(err);
            }
            const ctxData = asRecord(ctxRaw);
            contextUri = String(ctxData.context_uri);
            const reused = Boolean(ctxData.reused);
            const uploadUrl = typeof ctxData.upload_url === "string" ? ctxData.upload_url : undefined;
            const rawHeaders =
                typeof ctxData.upload_headers === "object" && ctxData.upload_headers !== null
                    ? (ctxData.upload_headers as Record<string, unknown>)
                    : {};
            const uploadHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(rawHeaders)) {
                if (v !== undefined && v !== null) {
                    uploadHeaders[k] = String(v);
                }
            }
            if (!reused && uploadUrl) {
                const bodyBuf = tarBytes.buffer.slice(
                    tarBytes.byteOffset,
                    tarBytes.byteOffset + tarBytes.byteLength,
                ) as ArrayBuffer;
                const putResp = await fetchWithTimeout(
                    client,
                    uploadUrl,
                    {
                        method: "PUT",
                        headers: uploadHeaders,
                        body: bodyBuf,
                        timeoutInSeconds: options?.uploadTimeoutSeconds,
                        signal: options?.signal,
                    },
                    "build context upload",
                );
                if (putResp.status >= 300) {
                    throw new SandboxBuildError(
                        "upload_failed",
                        `build context upload refused: HTTP ${putResp.status}`,
                        { details: { http_status: putResp.status } },
                    );
                }
            }
        }

        const buildPayload: Record<string, unknown> = {
            dockerfile,
            platform: this._platform,
            force,
        };
        if (contextUri !== undefined) {
            buildPayload.context_uri = contextUri;
        }
        if (this._buildArgs.length > 0) {
            const argsObj: Record<string, string> = {};
            for (const [k, v] of this._buildArgs) {
                argsObj[k] = v;
            }
            buildPayload.build_args = argsObj;
        }
        if (this._target !== undefined) {
            buildPayload.target = this._target;
        }

        const buildIdempotencyKey = options?.idempotencyKey ?? generateIdempotencyKey();
        const buildRetryBudgetMs = Math.min(timeout ?? 60, 60) * 1000;
        let buildRetryDeadlineMs: number | undefined;
        let buildBackoffMs = 250;
        let createdRaw: unknown;
        while (true) {
            try {
                const res = await apiRequest(client, "POST", "sandboxes/builds", {
                    json: buildPayload,
                    headers: { "Idempotency-Key": buildIdempotencyKey },
                    abortSignal: options?.signal,
                });
                createdRaw = res.data;
                break;
            } catch (err) {
                const isRetryableBuildErr =
                    !options?.signal?.aborted &&
                    err instanceof SandboxStreamError &&
                    ((err.details.http_status === 409 && err.code === "already_in_progress") ||
                        err.code === "timeout" ||
                        err.code === "unreachable" ||
                        err instanceof SandboxUnreachableError);
                if (isRetryableBuildErr) {
                    if (buildRetryDeadlineMs === undefined) {
                        buildRetryDeadlineMs = Date.now() + buildRetryBudgetMs;
                    }
                    const remainingMs = buildRetryDeadlineMs - Date.now();
                    if (remainingMs > 0) {
                        const retryAfterMs =
                            err.details.http_status === 409 &&
                            typeof err.details.retry_after_ms === "number" &&
                            Number.isFinite(err.details.retry_after_ms)
                                ? Math.max(0, err.details.retry_after_ms)
                                : undefined;
                        const delayMs = Math.min(Math.max(retryAfterMs ?? 0, buildBackoffMs), remainingMs);
                        try {
                            await sleepMs(delayMs, options?.signal);
                        } catch (sleepErr) {
                            if (sleepErr instanceof SandboxStreamError) {
                                Object.assign(sleepErr.details, { idempotency_key: buildIdempotencyKey });
                            }
                            throw sleepErr;
                        }
                        if (retryAfterMs === undefined || retryAfterMs < buildBackoffMs) {
                            buildBackoffMs = Math.min(buildBackoffMs * 2, 2000);
                        }
                        continue;
                    }
                }
                if (err instanceof SandboxStreamError) {
                    Object.assign(err.details, { idempotency_key: buildIdempotencyKey });
                }
                mapBuildRouteError(err);
            }
        }
        let buildData = asRecord(createdRaw);
        const buildId = String(buildData.id);
        const deadlineMs = timeout !== null ? Date.now() + timeout * 1000 : null;
        // Best-effort cancel of a build the caller gave up on; resolves to whether the server took it.
        // cancelSent keeps an abort that lands while the deadline cancel is in flight from sending
        // (and waiting on) a second one.
        let cancelSent = false;
        const cancelBuild = (): Promise<boolean> => {
            cancelSent = true;
            return apiRequest(client, "POST", `sandboxes/builds/${encodeURIComponent(buildId)}/cancel`, {
                timeoutInSeconds: CLEANUP_REQUEST_TIMEOUT_SECONDS,
            }).then(
                () => true,
                () => false,
            );
        };

        const isTransientBuildPollError = (err: unknown): boolean => {
            if (options?.signal?.aborted) {
                return false;
            }
            if (err instanceof SandboxUnreachableError) {
                return true;
            }
            if (err instanceof SandboxStreamError) {
                const status = err.details.http_status;
                return (
                    err.code === "unreachable" ||
                    err.code === "unavailable" ||
                    err.code === "timeout" ||
                    status === 429 ||
                    (typeof status === "number" && status >= 500 && status !== 501)
                );
            }
            return false;
        };
        let consecutiveTransientPollErrors = 0;
        let pollRetryBackoffMs = 250;

        try {
            while (true) {
                const status = String(buildData.status ?? "");
                if (status === "succeeded") {
                    const imageRef = buildData.image;
                    if (typeof imageRef !== "string" || !imageRef) {
                        throw new SandboxBuildError(
                            "internal",
                            `image build ${buildId} succeeded without an image reference`,
                            { buildId },
                        );
                    }
                    return imageRef;
                }

                if (status === "failed" || status === "cancelled") {
                    const failureRaw = buildData.failure;
                    const failure =
                        typeof failureRaw === "object" && failureRaw !== null && !Array.isArray(failureRaw)
                            ? (failureRaw as Record<string, unknown>)
                            : {};
                    const errCode = String(failure.code || (status === "cancelled" ? "cancelled" : "build_failed"));
                    const errMessage = String(failure.message || `image build ${buildId} ${status}`);
                    const logTail =
                        failure.log_tail !== undefined && failure.log_tail !== null
                            ? String(failure.log_tail)
                            : undefined;
                    throw new SandboxBuildError(errCode, errMessage, { buildId, logTail });
                }

                if (status !== "queued" && status !== "building") {
                    throw new SandboxBuildError(
                        "internal",
                        `unexpected status ${JSON.stringify(status)} for image build ${buildId}`,
                        { buildId },
                    );
                }

                if (deadlineMs !== null && Date.now() >= deadlineMs) {
                    const cancelled = await cancelBuild();
                    throw new SandboxBuildError("timeout", `image build ${buildId} timed out after ${timeout}s`, {
                        buildId,
                        details: cancelled ? undefined : { cleanup_failed: true },
                    });
                }

                const remainingMs = deadlineMs !== null ? Math.max(0, deadlineMs - Date.now()) : pollInterval * 1000;
                await sleepMs(Math.min(pollInterval * 1000, remainingMs), options?.signal);

                if (deadlineMs !== null && Date.now() >= deadlineMs) {
                    const cancelled = await cancelBuild();
                    throw new SandboxBuildError("timeout", `image build ${buildId} timed out after ${timeout}s`, {
                        buildId,
                        details: cancelled ? undefined : { cleanup_failed: true },
                    });
                }

                const pollTimeoutSeconds =
                    deadlineMs !== null ? Math.min(60, Math.max(0.1, (deadlineMs - Date.now()) / 1000)) : undefined;
                try {
                    const { data: nextRaw } = await apiRequest(
                        client,
                        "GET",
                        `sandboxes/builds/${encodeURIComponent(buildId)}`,
                        {
                            abortSignal: options?.signal,
                            ...(pollTimeoutSeconds !== undefined ? { timeoutInSeconds: pollTimeoutSeconds } : {}),
                        },
                    );
                    buildData = asRecord(nextRaw);
                    consecutiveTransientPollErrors = 0;
                    pollRetryBackoffMs = 250;
                } catch (pollErr) {
                    if (isTransientBuildPollError(pollErr)) {
                        consecutiveTransientPollErrors++;
                        if (deadlineMs !== null) {
                            const postRemainingMs = deadlineMs - Date.now();
                            if (postRemainingMs <= 0) {
                                const cancelled = await cancelBuild();
                                throw new SandboxBuildError(
                                    "timeout",
                                    `image build ${buildId} timed out after ${timeout}s`,
                                    {
                                        buildId,
                                        details: cancelled ? undefined : { cleanup_failed: true },
                                    },
                                );
                            }
                            await sleepMs(Math.min(pollRetryBackoffMs, postRemainingMs), options?.signal);
                            pollRetryBackoffMs = Math.min(pollRetryBackoffMs * 2, 2000);
                            continue;
                        }
                        if (consecutiveTransientPollErrors <= 5) {
                            await sleepMs(pollRetryBackoffMs, options?.signal);
                            pollRetryBackoffMs = Math.min(pollRetryBackoffMs * 2, 2000);
                            continue;
                        }
                    }
                    if (pollErr instanceof SandboxStreamError && pollErr.details.build_id === undefined) {
                        pollErr.details.build_id = buildId;
                    }
                    throw pollErr;
                }
            }
        } catch (err) {
            if (options?.signal?.aborted && !cancelSent) {
                const cancelled = await cancelBuild();
                if (!cancelled && err instanceof SandboxStreamError) {
                    err.details.cleanup_failed = true;
                }
            }
            throw err;
        }
    }
}
