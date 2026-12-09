import { HedraClient as GeneratedHedraClient } from "../Client.js";
import { HedraEnvironment } from "../environments.js";
import { HedraError } from "../errors/HedraError.js";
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
    return typeof value === "object" && value !== null && typeof (value as SandboxHttpClient).fetch === "function";
}

const defaultClientsByBaseUrl = new Map<string, SandboxHttpClient>();

export function getDefaultSandboxClient(): SandboxHttpClient {
    const envBaseUrl = typeof process !== "undefined" && process.env?.HEDRA_BASE_URL ? process.env.HEDRA_BASE_URL : "";
    const existing = defaultClientsByBaseUrl.get(envBaseUrl);
    if (existing) {
        return existing;
    }
    const created: SandboxHttpClient = new GeneratedHedraClient(
        envBaseUrl ? { baseUrl: envBaseUrl } : { environment: HedraEnvironment.Production },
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

const DEFAULT_API_TIMEOUT_SECONDS = 60;

interface InternalClientOptions {
    baseUrl?: unknown;
    environment?: unknown;
    timeoutInSeconds?: number;
    fetch?: typeof fetch;
    authProvider?: {
        getAuthRequest?: () => Promise<{ headers?: Record<string, string> }>;
    };
}

function getInternalClientOptions(client: SandboxHttpClient): InternalClientOptions | undefined {
    const opts = (client as { _options?: InternalClientOptions })._options;
    return opts && typeof opts === "object" ? opts : undefined;
}

export function getClientFetch(client: SandboxHttpClient): typeof fetch {
    return getInternalClientOptions(client)?.fetch ?? fetch;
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

export async function apiRequest(
    client: SandboxHttpClient,
    method: string,
    path: string,
    options?: ApiRequestOptions,
): Promise<{ status: number; data: unknown }> {
    const relativeWithParams = buildPathWithParams(path, options?.params);
    const clientOpts = getInternalClientOptions(client);
    const headers: Record<string, string> = {
        Accept: "application/json",
        ...(options?.headers ?? {}),
    };

    // Resolve against the client's baseUrl/environment so query strings are
    // preserved verbatim (Fern's passthrough join() places relative segments into
    // URL.pathname, which percent-encodes '?' to '%3F'). When the client has an
    // environment or baseUrl (true by default for HedraClient and
    // getDefaultSandboxClient()), makePassthroughRequest sees a same-origin URL
    // and attaches Authorization headers natively. For a raw GeneratedHedraClient
    // constructed with neither baseUrl nor environment, attach auth headers from
    // authProvider as a fallback.
    let requestInput = relativeWithParams;
    if (clientOpts) {
        const configuredBaseUrl =
            (await resolveSupplier(clientOpts.baseUrl)) ?? (await resolveSupplier(clientOpts.environment));
        const effectiveBaseUrl = configuredBaseUrl ?? HedraEnvironment.Production;
        requestInput = `${effectiveBaseUrl.replace(/\/+$/, "")}/${relativeWithParams.replace(/^\/+/, "")}`;
        if (!configuredBaseUrl) {
            const hasAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
            if (!hasAuthHeader && typeof clientOpts.authProvider?.getAuthRequest === "function") {
                const authReq = await clientOpts.authProvider.getAuthRequest();
                if (authReq?.headers) {
                    for (const [k, v] of Object.entries(authReq.headers)) {
                        if (headers[k] === undefined) {
                            headers[k] = v;
                        }
                    }
                }
            }
        }
    }

    const init: RequestInit = {
        method,
        headers,
    };
    if (options?.json !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(options.json);
    }

    const timeoutInSeconds = options?.timeoutInSeconds ?? clientOpts?.timeoutInSeconds ?? DEFAULT_API_TIMEOUT_SECONDS;

    if (options?.abortSignal?.aborted) {
        throw new SandboxStreamError("cancelled", `${method} /${path} aborted`);
    }

    let response: Response;
    try {
        response = await client.fetch(requestInput, init, {
            timeoutInSeconds,
            maxRetries: options?.maxRetries,
            abortSignal: options?.abortSignal,
        });
    } catch (err) {
        if (err instanceof SandboxStreamError || err instanceof HedraError) {
            throw err;
        }
        if (options?.abortSignal?.aborted) {
            throw new SandboxStreamError("cancelled", `${method} /${path} aborted`);
        }
        if (err === "timeout" || (err instanceof Error && err.name === "TimeoutError")) {
            throw new SandboxStreamError("timeout", `${method} /${path} timed out after ${timeoutInSeconds}s`);
        }
        if (err instanceof Error && err.name === "AbortError") {
            throw new SandboxStreamError("cancelled", `${method} /${path} aborted`);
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
