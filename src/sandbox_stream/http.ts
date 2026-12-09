import { HedraClient as GeneratedHedraClient } from "../Client.js";
import { HedraEnvironment } from "../environments.js";
import { SandboxStreamError, SandboxUnreachableError } from "./errors.js";

export interface SandboxPassthroughRequestOptions {
    timeoutInSeconds?: number;
    maxRetries?: number;
    headers?: Record<string, string>;
    abortSignal?: AbortSignal;
}

/**
 * Minimal HTTP client interface satisfied by `HedraClient` (via `client.fetch(...)`).
 */
export interface SandboxHttpClient {
    fetch(
        input: Request | string | URL,
        init?: RequestInit,
        requestOptions?: SandboxPassthroughRequestOptions,
    ): Promise<Response>;
}

export function isSandboxHttpClient(value: unknown): value is SandboxHttpClient {
    return (
        typeof value === "object" &&
        value !== null &&
        typeof (value as SandboxHttpClient).fetch === "function"
    );
}

const defaultClientsByBaseUrl = new Map<string, SandboxHttpClient>();

export function getDefaultSandboxClient(): SandboxHttpClient {
    const envBaseUrl =
        typeof process !== "undefined" && process.env?.HEDRA_BASE_URL
            ? process.env.HEDRA_BASE_URL
            : "";
    const existing = defaultClientsByBaseUrl.get(envBaseUrl);
    if (existing) {
        return existing;
    }
    const created: SandboxHttpClient = new GeneratedHedraClient(
        envBaseUrl ? { baseUrl: envBaseUrl } : {},
    );
    defaultClientsByBaseUrl.set(envBaseUrl, created);
    return created;
}

export function getDefaultSandboxClients(): SandboxHttpClient[] {
    return Array.from(defaultClientsByBaseUrl.values());
}

export interface ApiRequestOptions {
    json?: unknown;
    params?: Record<string, string | number | boolean | readonly string[] | undefined>;
    headers?: Record<string, string>;
    timeoutInSeconds?: number;
    maxRetries?: number;
    abortSignal?: AbortSignal;
}

export function asRecord(value: unknown): Record<string, unknown> {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    throw new SandboxStreamError("internal", `unexpected sandbox API response type: ${typeof value}`);
}

export function parseOptionalDate(value: unknown): Date | undefined {
    if (value == null) {
        return undefined;
    }
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? undefined : value;
    }
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed) {
            return undefined;
        }
        const parsed = new Date(trimmed);
        return Number.isNaN(parsed.getTime()) ? undefined : parsed;
    }
    return undefined;
}

function buildPathWithParams(
    path: string,
    params?: Record<string, string | number | boolean | readonly string[] | undefined>,
): string {
    if (!params) {
        return path;
    }
    const qs = new URLSearchParams();
    for (const [key, val] of Object.entries(params)) {
        if (val === undefined) {
            continue;
        }
        if (Array.isArray(val)) {
            for (const item of val) {
                qs.append(key, String(item));
            }
        } else {
            qs.append(key, String(val));
        }
    }
    const encoded = qs.toString();
    if (!encoded) {
        return path;
    }
    return path.includes("?") ? `${path}&${encoded}` : `${path}?${encoded}`;
}

async function raiseForHttpError(method: string, path: string, response: Response): Promise<never> {
    let body: unknown;
    try {
        const text = await response.text();
        body = text ? JSON.parse(text) : undefined;
    } catch {
        body = undefined;
    }

    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
        const errObj = (body as Record<string, unknown>).error;
        if (typeof errObj === "object" && errObj !== null && !Array.isArray(errObj)) {
            const errRec = errObj as Record<string, unknown>;
            const code = String(errRec.code || "internal").toLowerCase();
            const message = String(errRec.message || `HTTP ${response.status}`);
            const rawDetails = errRec.details;
            let details: Record<string, unknown>;
            if (typeof rawDetails === "object" && rawDetails !== null && !Array.isArray(rawDetails)) {
                details = { ...(rawDetails as Record<string, unknown>), http_status: response.status };
            } else if (rawDetails !== undefined) {
                details = { details: rawDetails, http_status: response.status };
            } else {
                details = { http_status: response.status };
            }
            throw new SandboxStreamError(code, message, details);
        }
    }

    throw new SandboxStreamError("internal", `${method} /${path}: HTTP ${response.status}`, {
        http_status: response.status,
    });
}

async function resolveSupplier(value: unknown): Promise<string | undefined> {
    if (typeof value === "string") {
        return value;
    }
    if (typeof value === "function") {
        const resolved = await (value as () => string | Promise<string>)();
        return typeof resolved === "string" ? resolved : undefined;
    }
    return undefined;
}

async function resolveClientBaseUrl(client: SandboxHttpClient): Promise<string | undefined> {
    const opts = (client as { _options?: { baseUrl?: unknown; environment?: unknown } })._options;
    if (!opts) {
        return undefined;
    }
    const baseUrl = await resolveSupplier(opts.baseUrl);
    if (baseUrl) {
        return baseUrl;
    }
    const env = await resolveSupplier(opts.environment);
    if (env) {
        return env;
    }
    return HedraEnvironment.Production;
}

export async function apiRequest(
    client: SandboxHttpClient,
    method: string,
    path: string,
    options?: ApiRequestOptions,
): Promise<{ status: number; data: unknown }> {
    const relativeWithParams = buildPathWithParams(path, options?.params);
    const baseUrl = await resolveClientBaseUrl(client);
    const fullPath = baseUrl
        ? `${baseUrl.replace(/\/+$/, "")}/${relativeWithParams.replace(/^\/+/, "")}`
        : relativeWithParams;
    const headers: Record<string, string> = {
        Accept: "application/json",
        ...(options?.headers ?? {}),
    };
    const init: RequestInit = {
        method,
        headers,
    };
    if (options?.json !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(options.json);
    }

    let response: Response;
    try {
        response = await client.fetch(fullPath, init, {
            timeoutInSeconds: options?.timeoutInSeconds,
            maxRetries: options?.maxRetries,
            abortSignal: options?.abortSignal,
        });
    } catch (err) {
        if (err instanceof SandboxStreamError) {
            throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new SandboxUnreachableError(`${method} /${path} failed: ${msg}`);
    }

    if (response.status >= 400) {
        await raiseForHttpError(method, path, response);
    }

    if (response.status === 204) {
        return { status: response.status, data: {} };
    }

    const text = await response.text();
    if (!text) {
        return { status: response.status, data: {} };
    }
    try {
        return { status: response.status, data: JSON.parse(text) };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new SandboxStreamError("internal", `invalid JSON from ${method} /${path}: ${msg}`);
    }
}
