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

function parseRetryAfterMs(headerValue: string | null | undefined): number | undefined {
    if (!headerValue) {
        return undefined;
    }
    const trimmed = headerValue.trim();
    if (!trimmed) {
        return undefined;
    }
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const secs = Number(trimmed);
        return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : undefined;
    }
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs)) {
        return Math.max(0, dateMs - Date.now());
    }
    return undefined;
}

/** The longest delay `setTimeout` keeps: a larger one (or `Infinity`) fires after about 1 ms. */
export const MAX_SET_TIMEOUT_MS = 2_147_483_647;

export function raceWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
        void promise.catch(() => {});
        return Promise.reject(signal.reason ?? new Error("aborted"));
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => {
            void promise.catch(() => {});
            reject(signal.reason ?? new Error("aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (val) => {
                signal.removeEventListener("abort", onAbort);
                resolve(val);
            },
            (err) => {
                signal.removeEventListener("abort", onAbort);
                reject(err);
            },
        );
    });
}

async function raiseForHttpError(
    method: string,
    path: string,
    response: Response,
    signal?: AbortSignal,
): Promise<never> {
    const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"));
    let body: unknown;
    try {
        const textPromise = response.text();
        const text = signal ? await raceWithAbortSignal(textPromise, signal) : await textPromise;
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
            if (retryAfterMs !== undefined) {
                details.retry_after_ms = retryAfterMs;
            }
            throw new SandboxStreamError(code, message, details);
        }
    }

    const details: Record<string, unknown> = { http_status: response.status };
    if (retryAfterMs !== undefined) {
        details.retry_after_ms = retryAfterMs;
    }
    throw new SandboxStreamError("internal", `${method} /${path}: HTTP ${response.status}`, details);
}

export const DEFAULT_API_TIMEOUT_SECONDS = 60;
const DEFAULT_BLOB_TIMEOUT_SECONDS = 300;

/**
 * Bound for the best-effort cleanup requests the SDK sends after a failure (the sandbox stop when
 * `Sandbox.create` fails, the build cancel when `Image.build` times out or is aborted). It is longer
 * than the server's default `Retry-After: 5` on 429 / 503, so the generated client's retry still goes out.
 */
export const CLEANUP_REQUEST_TIMEOUT_SECONDS = 15;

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
        rawMsg.includes("not available") ||
        rawMsg.includes("unavailable") ||
        rawMsg.includes("disabled") ||
        !rawMsg.includes("not found")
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
        const msgLower = err.message.toLowerCase().trim();
        const rawMsg = msgLower.startsWith("not_found:") ? msgLower.slice("not_found:".length).trim() : msgLower;
        if (rawMsg === "sandboxes are not available." || rawMsg === "sandboxes are not available") {
            throw new SandboxStreamError("unimplemented", "sandboxes are not enabled for this account", err.details);
        }
        const verb = feature.endsWith("s") ? "are" : "is";
        throw new SandboxStreamError("unimplemented", `${feature} ${verb} not enabled on this server`, err.details);
    }
    throw err;
}

const UPLOAD_STREAM_CHUNK_BYTES = 64 * 1024;
const UPLOAD_MAX_IN_FLIGHT_BYTES = 4 * 1024 * 1024;
const UPLOAD_MIN_DRAIN_BYTES_PER_SEC = 64 * 1024;

/** Time `bytes` need to reach the server at the slowest upload rate the idle timeout tolerates. */
function uploadDrainAllowanceMs(bytes: number): number {
    return Math.round((bytes / UPLOAD_MIN_DRAIN_BYTES_PER_SEC) * 1000);
}

const NATIVE_NODE_FETCH: typeof fetch | undefined =
    typeof process !== "undefined" &&
    Boolean(process.versions?.node) &&
    Boolean((process.versions as Record<string, unknown>)?.undici) &&
    !("bun" in (process.versions ?? {})) &&
    !("deno" in (process.versions ?? {})) &&
    typeof globalThis.fetch === "function"
        ? globalThis.fetch
        : undefined;

function toUint8ArrayBody(body: BodyInit | null | undefined): Uint8Array | undefined {
    if (body instanceof Uint8Array) {
        return body;
    }
    if (body instanceof ArrayBuffer) {
        return new Uint8Array(body);
    }
    if (ArrayBuffer.isView(body)) {
        return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    }
    return undefined;
}

function hasHeaderCaseInsensitive(headers: HeadersInit | undefined, name: string): boolean {
    if (!headers) {
        return false;
    }
    const lower = name.toLowerCase();
    if (typeof Headers !== "undefined" && headers instanceof Headers) {
        return headers.has(name);
    }
    if (Array.isArray(headers)) {
        return headers.some(([k]) => k.toLowerCase() === lower);
    }
    return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function withContentLengthHeader(headers: HeadersInit | undefined, byteLength: number): HeadersInit {
    if (hasHeaderCaseInsensitive(headers, "content-length")) {
        return headers ?? {};
    }
    if (typeof Headers !== "undefined" && headers instanceof Headers) {
        const cloned = new Headers(headers);
        cloned.set("Content-Length", String(byteLength));
        return cloned;
    }
    if (Array.isArray(headers)) {
        return [...headers, ["Content-Length", String(byteLength)]];
    }
    return { ...(headers ?? {}), "Content-Length": String(byteLength) };
}

/**
 * @internal
 * The idle timer of one presigned request. Once the request settles it never arms again, so a
 * late upload pull (undici can keep sending the body after an early response) leaves no timer behind.
 */
export class RequestIdleTimer {
    private timer: ReturnType<typeof setTimeout> | undefined;
    private _settled = false;

    constructor(
        private readonly signal: AbortSignal,
        private readonly onTimeout: () => void,
    ) {}

    public get settled(): boolean {
        return this._settled;
    }

    /** Restart the timer for `durationMs` (`undefined`: no timer). A no-op once settled. */
    public arm(durationMs: number | undefined): void {
        if (this._settled) {
            return;
        }
        this.clear();
        if (durationMs !== undefined && !this.signal.aborted) {
            this.timer = setTimeout(
                () => {
                    this.timer = undefined;
                    this.onTimeout();
                },
                Math.min(durationMs, MAX_SET_TIMEOUT_MS),
            );
        }
    }

    public settle(): void {
        this._settled = true;
        this.clear();
    }

    private clear(): void {
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }
}

/**
 * @internal
 * The upload body for native Node fetch: hands `bytes` over in 64 KiB chunks and re-arms `idle`
 * on every pull with `timerMsForSentBytes(bytes handed over so far)`. A pull after the request
 * settled errors the body instead of feeding it.
 */
export function createUploadBodyStream(
    bytes: Uint8Array,
    idle: RequestIdleTimer,
    signal: AbortSignal,
    contextLabel: string,
    timerMsForSentBytes: (sentBytes: number) => number | undefined,
): ReadableStream<Uint8Array> {
    let offset = 0;
    return new ReadableStream<Uint8Array>({
        pull(streamController) {
            if (idle.settled || signal.aborted) {
                streamController.error(signal.reason ?? new Error(`${contextLabel} already settled`));
                return;
            }
            if (offset >= bytes.byteLength) {
                idle.arm(timerMsForSentBytes(offset));
                streamController.close();
                return;
            }
            const end = Math.min(offset + UPLOAD_STREAM_CHUNK_BYTES, bytes.byteLength);
            streamController.enqueue(bytes.subarray(offset, end));
            offset = end;
            idle.arm(timerMsForSentBytes(offset));
            if (offset >= bytes.byteLength) {
                streamController.close();
            }
        },
    });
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
    let timeoutMessage = `${contextLabel} timed out after ${timeoutInSeconds}s of inactivity`;
    const idle = new RequestIdleTimer(controller.signal, () => {
        timedOut = true;
        controller.abort(new SandboxStreamError("timeout", timeoutMessage));
    });
    idle.arm(timeoutMs);

    const { timeoutInSeconds: _ignored, ...fetchInit } = init;
    const finalInit: RequestInit & { duplex?: "half" } = { ...fetchInit, signal: controller.signal };
    const fetchFn = getClientFetch(client);
    const rawBodyBytes = toUint8ArrayBody(fetchInit.body);
    const canObserveUploadProgress =
        NATIVE_NODE_FETCH !== undefined && fetchFn === NATIVE_NODE_FETCH && typeof ReadableStream === "function";
    if (rawBodyBytes && rawBodyBytes.byteLength > UPLOAD_STREAM_CHUNK_BYTES && !canObserveUploadProgress) {
        // A custom fetch, Bun or Deno takes the body whole and reports no progress, so one timer
        // has to cover the entire upload: timeoutMs plus the time the body needs at
        // UPLOAD_MIN_DRAIN_BYTES_PER_SEC. A bare timeoutMs here would cut a large upload that is
        // still progressing.
        if (timeoutMs !== undefined) {
            const wholeUploadMs = timeoutMs + uploadDrainAllowanceMs(rawBodyBytes.byteLength);
            timeoutMessage = `${contextLabel} timed out after ${wholeUploadMs / 1000}s (${timeoutInSeconds}s timeout plus the time ${rawBodyBytes.byteLength} bytes need at ${UPLOAD_MIN_DRAIN_BYTES_PER_SEC / 1024} KiB/s)`;
            idle.arm(wholeUploadMs);
        }
    } else if (rawBodyBytes && rawBodyBytes.byteLength > UPLOAD_STREAM_CHUNK_BYTES) {
        // Each pull() hands another chunk to undici / OS socket buffers (up to ~4 MiB in flight on
        // Linux). Arm both mid-upload and response-wait timers with timeoutMs plus the time needed
        // to drain the currently buffered bytes at UPLOAD_MIN_DRAIN_BYTES_PER_SEC so steady uploads
        // are not cut while the kernel send buffer drains. The timeout message names the allowance
        // of the timer that is armed, not the bare timeoutInSeconds.
        const computeUploadTimerMs = (sentBytes: number): number | undefined => {
            if (timeoutMs === undefined) {
                return undefined;
            }
            const inFlightBytes = Math.min(sentBytes, UPLOAD_MAX_IN_FLIGHT_BYTES);
            const timerMs = timeoutMs + uploadDrainAllowanceMs(inFlightBytes);
            timeoutMessage = `${contextLabel} timed out after ${timerMs / 1000}s of inactivity (${timeoutInSeconds}s timeout plus the time ${inFlightBytes} buffered bytes need at ${UPLOAD_MIN_DRAIN_BYTES_PER_SEC / 1024} KiB/s)`;
            return timerMs;
        };
        finalInit.body = createUploadBodyStream(
            rawBodyBytes,
            idle,
            controller.signal,
            contextLabel,
            computeUploadTimerMs,
        );
        finalInit.headers = withContentLengthHeader(fetchInit.headers, rawBodyBytes.byteLength);
        finalInit.duplex = "half";
    }

    try {
        return await raceWithAbortSignal(fetchFn(url, finalInit), controller.signal);
    } catch (err) {
        if (err instanceof SandboxStreamError || err instanceof HedraError) {
            throw err;
        }
        if (callerSignal?.aborted) {
            throw new SandboxStreamError("cancelled", `${contextLabel} aborted`);
        }
        if (timedOut) {
            throw new SandboxStreamError("timeout", timeoutMessage);
        }
        if (err === "timeout" || (err instanceof Error && err.name === "TimeoutError")) {
            throw new SandboxStreamError("timeout", `${contextLabel} timed out after ${timeoutInSeconds}s`);
        }
        if (err instanceof Error && err.name === "AbortError") {
            throw new SandboxStreamError("cancelled", `${contextLabel} aborted`);
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new SandboxUnreachableError(`${contextLabel} failed: ${msg}`);
    } finally {
        idle.settle();
        if (callerSignal) {
            callerSignal.removeEventListener("abort", onCallerAbort);
        }
    }
}

export async function fetchArrayBufferWithTimeout(
    client: SandboxHttpClient,
    url: string,
    init: RequestInit & { timeoutInSeconds?: number; maxBytes?: number },
    contextLabel: string,
): Promise<{ status: number; data: Uint8Array }> {
    const timeoutInSeconds = init.timeoutInSeconds ?? getClientTimeoutSeconds(client, DEFAULT_BLOB_TIMEOUT_SECONDS);
    const maxBytes = init.maxBytes;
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
    const idle = new RequestIdleTimer(controller.signal, () => {
        timedOut = true;
        controller.abort(
            new SandboxStreamError("timeout", `${contextLabel} timed out after ${timeoutInSeconds}s of inactivity`),
        );
    });
    const resetIdleTimer = (): void => idle.arm(timeoutMs);
    resetIdleTimer();

    const { timeoutInSeconds: _ignored, maxBytes: _ignoredMax, ...fetchInit } = init;
    try {
        const fetchFn = getClientFetch(client);
        const resp = await raceWithAbortSignal(
            fetchFn(url, { ...fetchInit, signal: controller.signal }),
            controller.signal,
        );
        resetIdleTimer();
        if (resp.status >= 300) {
            return { status: resp.status, data: new Uint8Array(0) };
        }
        if (maxBytes !== undefined) {
            const clHeader = resp.headers?.get?.("content-length");
            if (clHeader) {
                const clNum = Number(clHeader);
                if (Number.isFinite(clNum) && clNum > maxBytes) {
                    void resp.body?.cancel?.().catch(() => {});
                    const limitMiB = Math.round(maxBytes / (1024 * 1024));
                    const actualMiB = (clNum / (1024 * 1024)).toFixed(1);
                    throw new SandboxStreamError(
                        "invalid_argument",
                        `${contextLabel} (${actualMiB} MiB) exceeds the ${limitMiB} MiB buffered transfer limit`,
                        { size_bytes: clNum, max_bytes: maxBytes },
                    );
                }
            }
        }

        const body = resp.body as ReadableStream<Uint8Array> | null | undefined;
        if (body && typeof body.getReader === "function") {
            const reader = body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            try {
                while (true) {
                    const next = await raceWithAbortSignal(reader.read(), controller.signal);
                    if (next.done) {
                        break;
                    }
                    const chunk = next.value;
                    if (chunk && chunk.byteLength > 0) {
                        resetIdleTimer();
                        total += chunk.byteLength;
                        if (maxBytes !== undefined && total > maxBytes) {
                            void reader.cancel().catch(() => {});
                            const limitMiB = Math.round(maxBytes / (1024 * 1024));
                            const actualMiB = (total / (1024 * 1024)).toFixed(1);
                            throw new SandboxStreamError(
                                "invalid_argument",
                                `${contextLabel} (${actualMiB} MiB) exceeds the ${limitMiB} MiB buffered transfer limit`,
                                { size_bytes: total, max_bytes: maxBytes },
                            );
                        }
                        chunks.push(chunk);
                    }
                }
            } finally {
                try {
                    reader.releaseLock();
                } catch {
                    // ignore
                }
            }
            const out = new Uint8Array(total);
            let offset = 0;
            for (const c of chunks) {
                out.set(c, offset);
                offset += c.byteLength;
            }
            return { status: resp.status, data: out };
        }

        const buf = await raceWithAbortSignal(resp.arrayBuffer(), controller.signal);
        const bytes = new Uint8Array(buf);
        if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
            const limitMiB = Math.round(maxBytes / (1024 * 1024));
            const actualMiB = (bytes.byteLength / (1024 * 1024)).toFixed(1);
            throw new SandboxStreamError(
                "invalid_argument",
                `${contextLabel} (${actualMiB} MiB) exceeds the ${limitMiB} MiB buffered transfer limit`,
                { size_bytes: bytes.byteLength, max_bytes: maxBytes },
            );
        }
        return { status: resp.status, data: bytes };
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
        idle.settle();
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
    if (timeoutMs !== undefined && timeoutMs <= MAX_SET_TIMEOUT_MS) {
        timeoutTimer = setTimeout(() => {
            timedOut = true;
            controller.abort(
                new SandboxStreamError("timeout", `${method} /${path} timed out after ${timeoutInSeconds}s`),
            );
        }, timeoutMs);
    }

    let response: Response;
    let text: string;
    // The generated client arms a timer of its own, which must neither end the request before
    // `timeoutInSeconds` nor be one that setTimeout cannot hold.
    const maxTimeout = Math.floor(MAX_SET_TIMEOUT_MS / 1000);
    const clientTimeout = clientOpts?.timeoutInSeconds;
    const passthroughTimeout =
        clientTimeout !== undefined && (timeoutInSeconds > clientTimeout || clientTimeout > maxTimeout)
            ? Math.min(timeoutInSeconds > 0 ? timeoutInSeconds : maxTimeout, maxTimeout)
            : undefined;
    try {
        response = await raceWithAbortSignal(
            client.fetch(requestInput, init, {
                ...(passthroughTimeout !== undefined ? { timeoutInSeconds: passthroughTimeout } : {}),
                maxRetries: options?.maxRetries,
                abortSignal: controller.signal,
            }),
            controller.signal,
        );

        if (response.status >= 400) {
            await raiseForHttpError(method, path, response, controller.signal);
        }

        if (response.status === 204) {
            return { status: response.status, data: {} };
        }

        text = await raceWithAbortSignal(response.text(), controller.signal);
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
