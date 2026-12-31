import type * as grpc from "@grpc/grpc-js";
import { SandboxStreamError } from "./errors.js";
import { apiRequest, asRecord, getDefaultSandboxClients, type SandboxHttpClient } from "./http.js";
import {
    createSessionServiceDefinition,
    type ExecClientFrame,
    type ExecServerFrame,
    type FsListChunk,
    type FsListRequest,
    type FsMkdirRequest,
    type FsMkdirResponse,
    type FsReadChunk,
    type FsReadRequest,
    type FsRemoveRequest,
    type FsRemoveResponse,
    type FsRenameRequest,
    type FsRenameResponse,
    type FsStatRequest,
    type FsStatResponse,
    type FsWatchEventProto,
    type FsWatchRequest,
    type FsWriteChunk,
    type FsWriteResponse,
    type LogChunk,
    type LogsRequest,
    type PortClientFrame,
    type PortServerFrame,
} from "./proto.js";

export const DEFAULT_GRPC_OPTIONS: Readonly<Record<string, number>> = {
    "grpc.max_receive_message_length": 8 << 20,
    "grpc.keepalive_time_ms": 30_000,
};

const DEFAULT_REFRESH_MARGIN_MS = 60_000;

export interface SessionCredentials {
    readonly token: string;
    readonly brokerUrl: string;
    readonly expiresAt: Date;
}

export type SessionMinter = (
    sandboxId: string,
    replica: number,
    scopes?: readonly string[],
) => Promise<SessionCredentials>;

export interface SandboxSessionManagerOptions {
    insecure?: boolean;
    rootCertificates?: Uint8Array;
    refreshMarginMs?: number;
    clock?: () => Date;
    grpcOptions?: Record<string, string | number>;
}

export interface SessionServiceGrpcClient {
    Exec(
        metadata: grpc.Metadata,
        options?: grpc.CallOptions,
    ): grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>;
    Logs(
        request: LogsRequest,
        metadata: grpc.Metadata,
        options?: grpc.CallOptions,
    ): grpc.ClientReadableStream<LogChunk>;
    PortForward(
        metadata: grpc.Metadata,
        options?: grpc.CallOptions,
    ): grpc.ClientDuplexStream<PortClientFrame, PortServerFrame>;
    FsStat(
        request: FsStatRequest,
        metadata: grpc.Metadata,
        callback: (err: grpc.ServiceError | null, response?: FsStatResponse) => void,
    ): grpc.ClientUnaryCall;
    FsStat(
        request: FsStatRequest,
        metadata: grpc.Metadata,
        options: grpc.CallOptions,
        callback: (err: grpc.ServiceError | null, response?: FsStatResponse) => void,
    ): grpc.ClientUnaryCall;
    FsList(
        request: FsListRequest,
        metadata: grpc.Metadata,
        options?: grpc.CallOptions,
    ): grpc.ClientReadableStream<FsListChunk>;
    FsRead(
        request: FsReadRequest,
        metadata: grpc.Metadata,
        options?: grpc.CallOptions,
    ): grpc.ClientReadableStream<FsReadChunk>;
    FsWrite(
        metadata: grpc.Metadata,
        callback: (err: grpc.ServiceError | null, response?: FsWriteResponse) => void,
    ): grpc.ClientWritableStream<FsWriteChunk>;
    FsWrite(
        metadata: grpc.Metadata,
        options: grpc.CallOptions,
        callback: (err: grpc.ServiceError | null, response?: FsWriteResponse) => void,
    ): grpc.ClientWritableStream<FsWriteChunk>;
    FsMkdir(
        request: FsMkdirRequest,
        metadata: grpc.Metadata,
        callback: (err: grpc.ServiceError | null, response?: FsMkdirResponse) => void,
    ): grpc.ClientUnaryCall;
    FsMkdir(
        request: FsMkdirRequest,
        metadata: grpc.Metadata,
        options: grpc.CallOptions,
        callback: (err: grpc.ServiceError | null, response?: FsMkdirResponse) => void,
    ): grpc.ClientUnaryCall;
    FsRemove(
        request: FsRemoveRequest,
        metadata: grpc.Metadata,
        callback: (err: grpc.ServiceError | null, response?: FsRemoveResponse) => void,
    ): grpc.ClientUnaryCall;
    FsRemove(
        request: FsRemoveRequest,
        metadata: grpc.Metadata,
        options: grpc.CallOptions,
        callback: (err: grpc.ServiceError | null, response?: FsRemoveResponse) => void,
    ): grpc.ClientUnaryCall;
    FsRename(
        request: FsRenameRequest,
        metadata: grpc.Metadata,
        callback: (err: grpc.ServiceError | null, response?: FsRenameResponse) => void,
    ): grpc.ClientUnaryCall;
    FsRename(
        request: FsRenameRequest,
        metadata: grpc.Metadata,
        options: grpc.CallOptions,
        callback: (err: grpc.ServiceError | null, response?: FsRenameResponse) => void,
    ): grpc.ClientUnaryCall;
    FsWatch(
        request: FsWatchRequest,
        metadata: grpc.Metadata,
        options?: grpc.CallOptions,
    ): grpc.ClientReadableStream<FsWatchEventProto>;
    close(): void;
}

type SessionClientConstructor = new (
    address: string,
    credentials: grpc.ChannelCredentials,
    options?: Record<string, string | number>,
) => SessionServiceGrpcClient;

let grpcModulePromise: Promise<typeof import("@grpc/grpc-js")> | undefined;
let sessionClientCtorPromise: Promise<SessionClientConstructor> | undefined;

export async function loadGrpc(): Promise<typeof import("@grpc/grpc-js")> {
    if (!grpcModulePromise) {
        grpcModulePromise = import("@grpc/grpc-js");
    }
    return grpcModulePromise;
}

async function getSessionClientCtor(): Promise<SessionClientConstructor> {
    if (!sessionClientCtorPromise) {
        sessionClientCtorPromise = loadGrpc().then((g) => {
            const def = createSessionServiceDefinition();
            return g.makeGenericClientConstructor(
                def as unknown as grpc.ServiceDefinition,
                "SessionService",
            ) as unknown as SessionClientConstructor;
        });
    }
    return sessionClientCtorPromise;
}

export async function createAuthMetadata(token: string): Promise<grpc.Metadata> {
    const g = await loadGrpc();
    const md = new g.Metadata();
    md.set("authorization", `Bearer ${token}`);
    return md;
}

export function parseBrokerTarget(brokerUrl: string, defaultInsecure: boolean): { target: string; insecure: boolean } {
    const raw = brokerUrl.trim();
    if (raw.startsWith("http://")) {
        return { target: raw.slice("http://".length).replace(/\/+$/, ""), insecure: true };
    }
    if (raw.startsWith("https://")) {
        return { target: raw.slice("https://".length).replace(/\/+$/, ""), insecure: false };
    }
    return { target: raw.replace(/\/+$/, ""), insecure: defaultInsecure };
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) {
        return promise;
    }
    if (signal.aborted) {
        return Promise.reject(new SandboxStreamError("cancelled", "session request aborted"));
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => {
            reject(new SandboxStreamError("cancelled", "session request aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (err) => {
                signal.removeEventListener("abort", onAbort);
                reject(err);
            },
        );
    });
}

export function parseSessionCredentials(payload: unknown): SessionCredentials {
    const rec = asRecord(payload);
    const token = rec.token;
    const brokerUrl = rec.broker_url ?? rec.public_broker_url;
    const expiresAtRaw = rec.expires_at;

    if (typeof token !== "string" || !token) {
        throw new SandboxStreamError("internal", "sandbox session response omitted token");
    }
    if (typeof brokerUrl !== "string" || !brokerUrl) {
        throw new SandboxStreamError("internal", "sandbox session response omitted broker_url");
    }
    let expiresAt: Date;
    if (expiresAtRaw instanceof Date) {
        expiresAt = expiresAtRaw;
    } else if (typeof expiresAtRaw === "string" && expiresAtRaw.trim()) {
        expiresAt = new Date(expiresAtRaw.trim());
    } else {
        throw new SandboxStreamError("internal", `invalid session expires_at: ${String(expiresAtRaw)}`);
    }
    if (Number.isNaN(expiresAt.getTime())) {
        throw new SandboxStreamError("internal", `invalid session expires_at: ${String(expiresAtRaw)}`);
    }
    return { token, brokerUrl, expiresAt };
}

export function createSessionMinter(client: SandboxHttpClient): SessionMinter {
    return async (sandboxId: string, replica: number, scopes?: readonly string[]): Promise<SessionCredentials> => {
        const quoted = encodeURIComponent(sandboxId);
        const { data } = await apiRequest(client, "POST", `sandboxes/${quoted}/session`, {
            params: { replica },
            ...(scopes && scopes.length > 0 ? { json: { scopes: [...scopes] } } : {}),
        });
        return parseSessionCredentials(data);
    };
}

export interface GetSessionOptions {
    forceRefresh?: boolean;
    staleToken?: string;
    signal?: AbortSignal;
    scopes?: readonly string[];
}

export interface ActiveSession {
    readonly client: SessionServiceGrpcClient;
    readonly credentials: SessionCredentials;
    readonly metadata: grpc.Metadata;
    readonly generation?: number;
}

interface InFlightMint {
    readonly promise: Promise<SessionCredentials>;
    readonly generation: number;
}

/**
 * Caches sandbox session JWTs per `(sandboxId, replica)` with singleflight
 * refresh and pools one `@grpc/grpc-js` channel/client per `brokerUrl`.
 */
export class SandboxSessionManager {
    private readonly mintSession: SessionMinter;
    private readonly insecure: boolean;
    private readonly rootCertificates: Uint8Array | undefined;
    private readonly refreshMarginMs: number;
    private readonly clock: () => Date;
    private readonly grpcOptions: Record<string, string | number>;
    private readonly clients: Map<string, SessionServiceGrpcClient> = new Map();
    private readonly credentials: Map<string, SessionCredentials> = new Map();
    private readonly inFlightMints: Map<string, InFlightMint> = new Map();
    private readonly activeCalls: Set<{ cancel(): void }> = new Set();
    private readonly onCloseHooks: Set<() => void> = new Set();
    private readonly onReopenHooks: Set<() => void> = new Set();
    private closeGeneration = 0;

    constructor(mintSession: SessionMinter, options?: SandboxSessionManagerOptions) {
        this.mintSession = mintSession;
        this.insecure = options?.insecure ?? false;
        this.rootCertificates = options?.rootCertificates;
        this.refreshMarginMs = options?.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS;
        this.clock = options?.clock ?? (() => new Date());
        this.grpcOptions = options?.grpcOptions
            ? { ...DEFAULT_GRPC_OPTIONS, ...options.grpcOptions }
            : { ...DEFAULT_GRPC_OPTIONS };
        // Keep cached session JWTs and internal maps non-enumerable so inspection never leaks tokens.
        for (const prop of [
            "mintSession",
            "clients",
            "credentials",
            "inFlightMints",
            "activeCalls",
            "onCloseHooks",
            "onReopenHooks",
        ] as const) {
            Object.defineProperty(this, prop, {
                value: this[prop],
                enumerable: false,
                writable: false,
                configurable: true,
            });
        }
    }

    public toJSON(): Record<string, never> {
        return {};
    }

    public toString(): string {
        return "SandboxSessionManager {}";
    }

    private normalizeScopes(scopes?: readonly string[]): string[] | undefined {
        if (!scopes || scopes.length === 0) {
            return undefined;
        }
        return Array.from(new Set(scopes));
    }

    private keyFor(sandboxId: string, replica: number, scopes?: readonly string[]): string {
        const scopeKey = scopes && scopes.length > 0 ? [...new Set(scopes)].sort().join(",") : "";
        return `${sandboxId}\u0000${replica}\u0000${scopeKey}`;
    }

    private isValid(creds: SessionCredentials): boolean {
        return this.clock().getTime() < creds.expiresAt.getTime() - this.refreshMarginMs;
    }

    private async getOrCreateClient(brokerUrl: string, generation: number): Promise<SessionServiceGrpcClient> {
        if (!brokerUrl?.trim()) {
            throw new SandboxStreamError("internal", "the api named no broker for this session");
        }
        const existing = this.clients.get(brokerUrl);
        if (existing) {
            return existing;
        }
        const { target, insecure } = parseBrokerTarget(brokerUrl, this.insecure);
        if (!target) {
            throw new SandboxStreamError("internal", "the api named no broker for this session");
        }

        const [g, ClientCtor] = await Promise.all([loadGrpc(), getSessionClientCtor()]);
        if (this.closeGeneration !== generation) {
            throw new SandboxStreamError("cancelled", "session manager has been closed");
        }
        const recheck = this.clients.get(brokerUrl);
        if (recheck) {
            return recheck;
        }
        const channelCreds = insecure
            ? g.credentials.createInsecure()
            : g.credentials.createSsl(this.rootCertificates ? Buffer.from(this.rootCertificates) : undefined);
        const grpcClient = new ClientCtor(target, channelCreds, this.grpcOptions);
        if (this.closeGeneration !== generation) {
            try {
                grpcClient.close();
            } catch {
                // ignore
            }
            throw new SandboxStreamError("cancelled", "session manager has been closed");
        }
        this.clients.set(brokerUrl, grpcClient);
        for (const hook of Array.from(this.onReopenHooks)) {
            try {
                hook();
            } catch {
                // Ignore reopen hook errors.
            }
        }
        return grpcClient;
    }

    public async getSession(sandboxId: string, replica = 0, options?: GetSessionOptions): Promise<ActiveSession> {
        const signal = options?.signal;
        if (signal?.aborted) {
            throw new SandboxStreamError("cancelled", "session request aborted");
        }
        const forceRefresh = options?.forceRefresh ?? false;
        const staleToken = options?.staleToken;
        const scopes = this.normalizeScopes(options?.scopes);
        const key = this.keyFor(sandboxId, replica, scopes);
        const generation = this.closeGeneration;

        const fast = this.credentials.get(key);
        if (fast && this.isValid(fast)) {
            if (!forceRefresh || (staleToken !== undefined && fast.token !== staleToken)) {
                const [client, metadata] = await raceWithSignal(
                    Promise.all([this.getOrCreateClient(fast.brokerUrl, generation), createAuthMetadata(fast.token)]),
                    signal,
                );
                return { client, credentials: fast, metadata, generation };
            }
        }

        let inFlight = this.inFlightMints.get(key);
        if (!inFlight || inFlight.generation !== generation) {
            const mintPromise = (async (): Promise<SessionCredentials> => {
                const minted = scopes
                    ? await this.mintSession(sandboxId, replica, scopes)
                    : await this.mintSession(sandboxId, replica);
                if (this.closeGeneration === generation) {
                    this.credentials.set(key, minted);
                }
                return minted;
            })();
            const created: InFlightMint = {
                generation,
                promise: mintPromise.finally(() => {
                    if (this.inFlightMints.get(key) === created) {
                        this.inFlightMints.delete(key);
                    }
                }),
            };
            // Attach a no-op handler so early caller aborts never produce unhandled rejections.
            void created.promise.catch(() => {});
            this.inFlightMints.set(key, created);
            inFlight = created;
        }

        const creds = await raceWithSignal(inFlight.promise, signal);
        if (this.closeGeneration !== generation) {
            throw new SandboxStreamError("cancelled", "session manager has been closed");
        }

        const [client, metadata] = await raceWithSignal(
            Promise.all([this.getOrCreateClient(creds.brokerUrl, generation), createAuthMetadata(creds.token)]),
            signal,
        );
        return { client, credentials: creds, metadata, generation };
    }

    public trackCall(call: { cancel(): void }, generation?: number): () => void {
        if (generation !== undefined && this.closeGeneration !== generation) {
            try {
                call.cancel();
            } catch {
                // Ignore cancel errors on already-finished calls.
            }
            return () => {};
        }
        this.activeCalls.add(call);
        return () => {
            this.activeCalls.delete(call);
        };
    }

    public registerCloseHook(hook: () => void): void {
        this.onCloseHooks.add(hook);
    }

    public registerReopenHook(hook: () => void): void {
        this.onReopenHooks.add(hook);
    }

    public invalidate(sandboxId: string, replica = 0, token?: string, scopes?: readonly string[]): void {
        if (token === undefined && scopes === undefined) {
            const prefix = `${sandboxId}\u0000${replica}\u0000`;
            for (const key of Array.from(this.credentials.keys())) {
                if (key.startsWith(prefix)) {
                    this.credentials.delete(key);
                }
            }
            return;
        }
        const key = this.keyFor(sandboxId, replica, scopes);
        const cached = this.credentials.get(key);
        if (!cached) {
            return;
        }
        if (token !== undefined && cached.token !== token) {
            return;
        }
        this.credentials.delete(key);
    }

    public close(): void {
        this.closeGeneration++;
        const calls = Array.from(this.activeCalls);
        this.activeCalls.clear();
        for (const call of calls) {
            try {
                call.cancel();
            } catch {
                // Ignore cancel errors during shutdown.
            }
        }
        const clients = Array.from(this.clients.values());
        this.clients.clear();
        this.credentials.clear();
        this.inFlightMints.clear();
        for (const client of clients) {
            try {
                client.close();
            } catch {
                // Ignore close errors during shutdown.
            }
        }
        const hooks = Array.from(this.onCloseHooks);
        this.onCloseHooks.clear();
        for (const hook of hooks) {
            try {
                hook();
            } catch {
                // Ignore cleanup hook errors during shutdown.
            }
        }
    }
}

/** Have `manager.close()` cancel `call`, until the call ends by itself. */
export function trackUntilEnd(
    manager: SandboxSessionManager,
    call: { cancel(): void; once(event: string, listener: () => void): unknown },
    generation?: number,
): void {
    if (typeof manager.trackCall !== "function") {
        return;
    }
    const untrack = manager.trackCall(call, generation);
    for (const event of ["status", "error", "end"]) {
        call.once(event, untrack);
    }
}

Object.defineProperty(SandboxSessionManager.prototype, Symbol.for("nodejs.util.inspect.custom"), {
    value(this: SandboxSessionManager): string {
        return this.toString();
    },
    enumerable: false,
    configurable: true,
});

interface ClientSessionManagerEntry {
    defaultManager?: SandboxSessionManager;
    customManagers: Map<string, SandboxSessionManager>;
    all: Set<SandboxSessionManager>;
}

const clientSessionManagers = new WeakMap<object, ClientSessionManagerEntry>();

function getOrCreateClientEntry(client: SandboxHttpClient): ClientSessionManagerEntry {
    let entry = clientSessionManagers.get(client);
    if (!entry) {
        entry = { customManagers: new Map(), all: new Set() };
        clientSessionManagers.set(client, entry);
    }
    return entry;
}

function bytesToHex(bytes: Uint8Array): string {
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
        out += bytes[i].toString(16).padStart(2, "0");
    }
    return out;
}

function customManagerCacheKey(options: SandboxSessionManagerOptions): string | undefined {
    if (options.clock !== undefined) {
        return undefined;
    }
    const insecure = options.insecure ?? false;
    const refreshMarginMs = options.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS;
    const certHex = options.rootCertificates ? bytesToHex(options.rootCertificates) : null;
    const mergedGrpc = options.grpcOptions
        ? { ...DEFAULT_GRPC_OPTIONS, ...options.grpcOptions }
        : { ...DEFAULT_GRPC_OPTIONS };
    const sortedGrpc = Object.keys(mergedGrpc)
        .sort()
        .map((k) => [k, mergedGrpc[k]]);
    return JSON.stringify([insecure, refreshMarginMs, certHex, sortedGrpc]);
}

export function getSessionManagerForClient(
    client: SandboxHttpClient,
    options?: SandboxSessionManagerOptions,
): SandboxSessionManager {
    const entry = getOrCreateClientEntry(client);
    if (
        options &&
        (options.insecure !== undefined ||
            options.rootCertificates !== undefined ||
            options.grpcOptions !== undefined ||
            options.refreshMarginMs !== undefined ||
            options.clock !== undefined)
    ) {
        const cacheKey = customManagerCacheKey(options);
        if (cacheKey !== undefined) {
            const cached = entry.customManagers.get(cacheKey);
            if (cached) {
                return cached;
            }
        }
        const custom = new SandboxSessionManager(createSessionMinter(client), options);
        const detach = (): void => {
            entry.all.delete(custom);
            if (cacheKey !== undefined && entry.customManagers.get(cacheKey) === custom) {
                entry.customManagers.delete(cacheKey);
            }
        };
        const attach = (): void => {
            entry.all.add(custom);
            if (cacheKey !== undefined && !entry.customManagers.has(cacheKey)) {
                entry.customManagers.set(cacheKey, custom);
            }
            custom.registerCloseHook(detach);
        };
        custom.registerReopenHook(attach);
        attach();
        return custom;
    }
    if (entry.defaultManager) {
        return entry.defaultManager;
    }
    const created = new SandboxSessionManager(createSessionMinter(client));
    entry.defaultManager = created;
    entry.all.add(created);
    return created;
}

export function closeSandboxStreams(client?: SandboxHttpClient): void {
    if (client !== undefined) {
        const entry = clientSessionManagers.get(client);
        if (entry) {
            for (const manager of Array.from(entry.all)) {
                manager.close();
            }
        }
        return;
    }
    for (const defaultClient of getDefaultSandboxClients()) {
        const entry = clientSessionManagers.get(defaultClient);
        if (entry) {
            for (const manager of Array.from(entry.all)) {
                manager.close();
            }
        }
    }
}
