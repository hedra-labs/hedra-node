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
const DEFAULT_BLOB_TIMEOUT_SECONDS = 300;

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

export function getClientTimeoutSeconds(
    client: SandboxHttpClient,
    fallback: number = DEFAULT_BLOB_TIMEOUT_SECONDS,
): number {
    return getInternalClientOptions(client)?.timeoutInSeconds ?? fallback;
}

/**
 * Returns `true` when `err` represents an HTTP 404/405/501 route-missing or
 * feature-disabled response rather than a domain-level "resource not found".
 */
export function isRouteUnavailableError(err: SandboxStreamError, domainKeywords?: readonly string[]): boolean {
    const status = err.details.http_status;
    if (err.code === "unimplemented" || status === 405 || status === 501) {
        return true;
    }
    if (status !== 404) {
        return false;
    }
    if (err.code !== "not_found") {
        return true;
    }
    const msgLower = err.message.toLowerCase().trim();
    const rawMsg = msgLower.startsWith("not_found:") ? msgLower.slice("not_found:".length).trim() : msgLower;
    if (
        rawMsg === "" ||
        rawMsg === "not found" ||
        rawMsg.includes("route") ||
        rawMsg.includes("unhandled") ||
        rawMsg.includes("not enabled") ||
        rawMsg.includes("disabled")
    ) {
        return true;
    }
    if (!domainKeywords || domainKeywords.length === 0) {
        return true;
    }
    return !domainKeywords.some((kw) => rawMsg.includes(kw));
}

export function mapFeatureUnavailableError(err: unknown, feature: string, domainKeywords?: readonly string[]): never {
    if (err instanceof SandboxStreamError && isRouteUnavailableError(err, domainKeywords)) {
        const verb = feature.endsWith("s") ? "are" : "is";
        throw new SandboxStreamError("unimplemented", `${feature} ${verb} not enabled on this server`, err.details);
    }
    throw err;
}

export async function fetchWithTimeout(
    client: SandboxHttpClient,
    url: string,
    init: RequestInit & { timeoutInSeconds?: number },
    contextLabel: string,
): Promise<Response> {
    const timeoutInSeconds = init.timeoutInSeconds ?? getClientTimeoutSeconds(client, DEFAULT_BLOB_TIMEOUT_SECONDS);
    const callerSignal = init.signal ?? undefined;
    if (callerSignal?.aborted) {
        throw new SandboxStreamError("cancelled", `${contextLabel} aborted`);
    }

    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = (): void => {
        controller.abort(callerSignal?.reason);
    };
    if (callerSignal) {
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const timeoutMs =
        timeoutInSeconds > 0 && Number.isFinite(timeoutInSeconds) ? Math.round(timeoutInSeconds * 1000) : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
            timedOut = true;
            controller.abort(new SandboxStreamError("timeout", `${contextLabel} timed out after ${timeoutInSeconds}s`));
        }, timeoutMs);
    }

    const { timeoutInSeconds: _ignored, ...fetchInit } = init;
    try {
        const fetchFn = getClientFetch(client);
        return await fetchFn(url, { ...fetchInit, signal: controller.signal });
    } catch (err) {
        if (err instanceof SandboxStreamError || err instanceof HedraError) {
            throw err;
        }
        if (callerSignal?.aborted) {
            throw new SandboxStreamError("cancelled", `${contextLabel} aborted`);
        }
        if (timedOut || err === "timeout" || (err instanceof Error && err.name === "TimeoutError")) {
            throw new SandboxStreamError("timeout", `${contextLabel} timed out after ${timeoutInSeconds}s`);
        }
        if (err instanceof Error && err.name === "AbortError") {
            throw new SandboxStreamError("cancelled", `${contextLabel} aborted`);
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new SandboxUnreachableError(`${contextLabel} failed: ${msg}`);
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
        if (callerSignal) {
            callerSignal.removeEventListener("abort", onCallerAbort);
        }
    }
}

export async function fetchArrayBufferWithTimeout(
    client: SandboxHttpClient,
    url: string,
    init: RequestInit & { timeoutInSeconds?: number },
    contextLabel: string,
): Promise<{ status: number; data: Uint8Array }> {
    const timeoutInSeconds = init.timeoutInSeconds ?? getClientTimeoutSeconds(client, DEFAULT_BLOB_TIMEOUT_SECONDS);
    const callerSignal = init.signal ?? undefined;
    if (callerSignal?.aborted) {
        throw new SandboxStreamError("cancelled", `${contextLabel} aborted`);
    }

    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = (): void => {
        controller.abort(callerSignal?.reason);
    };
    if (callerSignal) {
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const timeoutMs =
        timeoutInSeconds > 0 && Number.isFinite(timeoutInSeconds) ? Math.round(timeoutInSeconds * 1000) : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
            timedOut = true;
            controller.abort(new SandboxStreamError("timeout", `${contextLabel} timed out after ${timeoutInSeconds}s`));
        }, timeoutMs);
    }

    const { timeoutInSeconds: _ignored, ...fetchInit } = init;
    try {
        const fetchFn = getClientFetch(client);
        const resp = await fetchFn(url, { ...fetchInit, signal: controller.signal });
        if (resp.status >= 300) {
            return { status: resp.status, data: new Uint8Array(0) };
        }
        const buf = await resp.arrayBuffer();
        return { status: resp.status, data: new Uint8Array(buf) };
    } catch (err) {
        if (err instanceof SandboxStreamError || err instanceof HedraError) {
            throw err;
        }
        if (callerSignal?.aborted) {
            throw new SandboxStreamError("cancelled", `${contextLabel} aborted`);
        }
        if (timedOut || err === "timeout" || (err instanceof Error && err.name === "TimeoutError")) {
            throw new SandboxStreamError("timeout", `${contextLabel} timed out after ${timeoutInSeconds}s`);
        }
        if (err instanceof Error && err.name === "AbortError") {
            throw new SandboxStreamError("cancelled", `${contextLabel} aborted`);
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new SandboxUnreachableError(`${contextLabel} failed: ${msg}`);
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
        if (callerSignal) {
            callerSignal.removeEventListener("abort", onCallerAbort);
        }
    }
}

async function resolveSupplier(value: unknown): Promise<string | undefined> {
    if (value == null) {
        return undefined;
    }
    const resolved = typeof value === "function" ? await (value as () => unknown)() : await value;
    return typeof resolved === "string" && resolved.length > 0 ? resolved : undefined;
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

    // Resolve against the client's baseUrl/environment (supporting strings,
    // Promises, and sync/async supplier functions) so query strings are
    // preserved verbatim (Fern's passthrough join() places relative segments
    // into URL.pathname, which percent-encodes '?' to '%3F'). Attach auth
    // headers directly from authProvider whenever neither baseUrl nor
    // environment is configured OR when baseUrl/environment is a function that
    // could return a different origin on the passthrough's second supplier call.
    let requestInput = relativeWithParams;
    if (clientOpts) {
        const configuredBaseUrl =
            (await resolveSupplier(clientOpts.baseUrl)) ?? (await resolveSupplier(clientOpts.environment));
        const effectiveBaseUrl = configuredBaseUrl ?? HedraEnvironment.Production;
        requestInput = `${effectiveBaseUrl.replace(/\/+$/, "")}/${relativeWithParams.replace(/^\/+/, "")}`;
        const needsDirectAuth =
            !configuredBaseUrl ||
            typeof clientOpts.baseUrl === "function" ||
            typeof clientOpts.environment === "function";
        if (needsDirectAuth) {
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
    const callerSignal = options?.abortSignal;
    if (callerSignal?.aborted) {
        throw new SandboxStreamError("cancelled", `${method} /${path} aborted`);
    }

    // Own a single AbortController + timer covering BOTH headers and body read,
    // always cleared in finally so failed calls never keep the Node event loop alive.
    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = (): void => {
        controller.abort(callerSignal?.reason);
    };
    if (callerSignal) {
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const timeoutMs =
        timeoutInSeconds > 0 && Number.isFinite(timeoutInSeconds) ? Math.round(timeoutInSeconds * 1000) : undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs !== undefined) {
        timeoutTimer = setTimeout(() => {
            timedOut = true;
            controller.abort(
                new SandboxStreamError("timeout", `${method} /${path} timed out after ${timeoutInSeconds}s`),
            );
        }, timeoutMs);
    }

    let response: Response;
    let text: string;
    const passthroughTimeout =
        clientOpts?.timeoutInSeconds !== undefined && timeoutInSeconds > clientOpts.timeoutInSeconds
            ? timeoutInSeconds
            : undefined;
    try {
        response = await client.fetch(requestInput, init, {
            ...(passthroughTimeout !== undefined ? { timeoutInSeconds: passthroughTimeout } : {}),
            maxRetries: options?.maxRetries,
            abortSignal: controller.signal,
        });

        if (response.status >= 400) {
            await raiseForHttpError(method, path, response);
        }

        if (response.status === 204) {
            return { status: response.status, data: {} };
        }

        text = await response.text();
    } catch (err) {
        if (err instanceof SandboxStreamError || err instanceof HedraError) {
            throw err;
        }
        if (callerSignal?.aborted) {
            throw new SandboxStreamError("cancelled", `${method} /${path} aborted`);
        }
        if (timedOut || err === "timeout" || (err instanceof Error && err.name === "TimeoutError")) {
            throw new SandboxStreamError("timeout", `${method} /${path} timed out after ${timeoutInSeconds}s`);
        }
        if (err instanceof Error && err.name === "AbortError") {
            throw new SandboxStreamError("cancelled", `${method} /${path} aborted`);
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new SandboxUnreachableError(`${method} /${path} failed: ${msg}`);
    } finally {
        if (timeoutTimer !== undefined) {
            clearTimeout(timeoutTimer);
        }
        if (callerSignal) {
            callerSignal.removeEventListener("abort", onCallerAbort);
        }
    }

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
