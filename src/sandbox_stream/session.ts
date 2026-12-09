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

export type SessionMinter = (sandboxId: string, replica: number) => Promise<SessionCredentials>;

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
    FsMkdir(
        request: FsMkdirRequest,
        metadata: grpc.Metadata,
        callback: (err: grpc.ServiceError | null, response?: FsMkdirResponse) => void,
    ): grpc.ClientUnaryCall;
    FsRemove(
        request: FsRemoveRequest,
        metadata: grpc.Metadata,
        callback: (err: grpc.ServiceError | null, response?: FsRemoveResponse) => void,
    ): grpc.ClientUnaryCall;
    FsRename(
        request: FsRenameRequest,
        metadata: grpc.Metadata,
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

class AsyncMutex {
    private tail: Promise<void> = Promise.resolve();

    async run<T>(fn: () => Promise<T>): Promise<T> {
        const prev = this.tail;
        let release!: () => void;
        this.tail = new Promise<void>((resolve) => {
            release = resolve;
        });
        await prev;
        try {
            return await fn();
        } finally {
            release();
        }
    }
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
    return async (sandboxId: string, replica: number): Promise<SessionCredentials> => {
        const quoted = encodeURIComponent(sandboxId);
        const { data } = await apiRequest(client, "POST", `sandboxes/${quoted}/session`, {
            params: { replica },
        });
        return parseSessionCredentials(data);
    };
}

export interface GetSessionOptions {
    forceRefresh?: boolean;
    staleToken?: string;
}

export interface ActiveSession {
    readonly client: SessionServiceGrpcClient;
    readonly credentials: SessionCredentials;
    readonly metadata: grpc.Metadata;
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
    private readonly keyLocks: Map<string, AsyncMutex> = new Map();
    private closed = false;

    constructor(mintSession: SessionMinter, options?: SandboxSessionManagerOptions) {
        this.mintSession = mintSession;
        this.insecure = options?.insecure ?? false;
        this.rootCertificates = options?.rootCertificates;
        this.refreshMarginMs = options?.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS;
        this.clock = options?.clock ?? (() => new Date());
        this.grpcOptions = options?.grpcOptions ? { ...options.grpcOptions } : { ...DEFAULT_GRPC_OPTIONS };
    }

    private keyFor(sandboxId: string, replica: number): string {
        return `${sandboxId}\u0000${replica}`;
    }

    private isValid(creds: SessionCredentials): boolean {
        return this.clock().getTime() < creds.expiresAt.getTime() - this.refreshMarginMs;
    }

    private lockFor(key: string): AsyncMutex {
        let lock = this.keyLocks.get(key);
        if (!lock) {
            lock = new AsyncMutex();
            this.keyLocks.set(key, lock);
        }
        return lock;
    }

    private async getOrCreateClient(brokerUrl: string): Promise<SessionServiceGrpcClient> {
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
        const recheck = this.clients.get(brokerUrl);
        if (recheck) {
            return recheck;
        }
        const channelCreds = insecure
            ? g.credentials.createInsecure()
            : g.credentials.createSsl(this.rootCertificates ? Buffer.from(this.rootCertificates) : undefined);
        const grpcClient = new ClientCtor(target, channelCreds, this.grpcOptions);
        if (this.closed) {
            try {
                grpcClient.close();
            } catch {
                // ignore
            }
            throw new SandboxStreamError("cancelled", "session manager has been closed");
        }
        this.clients.set(brokerUrl, grpcClient);
        return grpcClient;
    }

    public async getSession(sandboxId: string, replica = 0, options?: GetSessionOptions): Promise<ActiveSession> {
        const forceRefresh = options?.forceRefresh ?? false;
        const staleToken = options?.staleToken;
        const key = this.keyFor(sandboxId, replica);

        const fast = this.credentials.get(key);
        if (!forceRefresh && fast && this.isValid(fast)) {
            const [client, metadata] = await Promise.all([
                this.getOrCreateClient(fast.brokerUrl),
                createAuthMetadata(fast.token),
            ]);
            return { client, credentials: fast, metadata };
        }

        const creds = await this.lockFor(key).run(async () => {
            const cached = this.credentials.get(key);
            if (cached && this.isValid(cached)) {
                if (!forceRefresh) {
                    return cached;
                }
                if (staleToken !== undefined && cached.token !== staleToken) {
                    return cached;
                }
            }
            const minted = await this.mintSession(sandboxId, replica);
            this.credentials.set(key, minted);
            return minted;
        });

        const [client, metadata] = await Promise.all([
            this.getOrCreateClient(creds.brokerUrl),
            createAuthMetadata(creds.token),
        ]);
        return { client, credentials: creds, metadata };
    }

    public invalidate(sandboxId: string, replica = 0, token?: string): void {
        const key = this.keyFor(sandboxId, replica);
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
        this.closed = true;
        const clients = Array.from(this.clients.values());
        this.clients.clear();
        this.credentials.clear();
        this.keyLocks.clear();
        for (const client of clients) {
            try {
                client.close();
            } catch {
                // Ignore close errors during shutdown.
            }
        }
    }
}

const clientSessionManagers = new WeakMap<object, SandboxSessionManager>();

export function getSessionManagerForClient(
    client: SandboxHttpClient,
    options?: SandboxSessionManagerOptions,
): SandboxSessionManager {
    if (
        options &&
        (options.insecure !== undefined ||
            options.rootCertificates !== undefined ||
            options.grpcOptions !== undefined ||
            options.refreshMarginMs !== undefined ||
            options.clock !== undefined)
    ) {
        return new SandboxSessionManager(createSessionMinter(client), options);
    }
    const existing = clientSessionManagers.get(client);
    if (existing) {
        return existing;
    }
    const created = new SandboxSessionManager(createSessionMinter(client));
    clientSessionManagers.set(client, created);
    return created;
}

export function closeSandboxStreams(client?: SandboxHttpClient): void {
    if (client !== undefined) {
        const manager = clientSessionManagers.get(client);
        if (manager) {
            clientSessionManagers.delete(client);
            manager.close();
        }
        return;
    }
    for (const defaultClient of getDefaultSandboxClients()) {
        const manager = clientSessionManagers.get(defaultClient);
        if (manager) {
            clientSessionManagers.delete(defaultClient);
            manager.close();
        }
    }
}
