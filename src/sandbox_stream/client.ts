import type { BaseClientOptions, BaseRequestOptions } from "../BaseClient.js";
import { HedraClient as GeneratedHedraClient } from "../Client.js";
import { SandboxStreamError } from "./errors.js";
import { apiRequest, asRecord, type SandboxHttpClient } from "./http.js";
import {
    Sandbox,
    type SandboxCreateOptions,
    type SandboxHandleOptions,
    type SandboxListOptions,
    type SandboxSnapshot,
} from "./sandbox.js";
import {
    closeSandboxStreams,
    type SandboxSessionManager,
    type SandboxSessionManagerOptions,
} from "./session.js";
import { createSandboxStream, type SandboxStream } from "./stream.js";

export interface ClientSandboxStreamOptions extends SandboxSessionManagerOptions {
    replica?: number;
    sessionManager?: SandboxSessionManager;
}

export interface ListEnvVarsOptions {
    type?: "config" | "secret";
}

export interface SandboxMetricsOptions {
    window?: "1h" | "24h" | "7d";
}

/**
 * High-level Modal-ergonomic `client.sandboxes` namespace bound to a `HedraClient`.
 */
export class SandboxesClient {
    private readonly _client: SandboxHttpClient;

    constructor(client: SandboxHttpClient) {
        this._client = client;
    }

    public async create(options?: SandboxCreateOptions): Promise<Sandbox> {
        return Sandbox.create(this._client, options);
    }

    public async createIfNotExists(
        name: string,
        options?: Omit<SandboxCreateOptions, "name">,
    ): Promise<Sandbox> {
        return Sandbox.createIfNotExists(this._client, name, options);
    }

    public async get(
        sandboxIdOrName: string,
        options?: SandboxHandleOptions,
    ): Promise<Sandbox> {
        return Sandbox.fromId(this._client, sandboxIdOrName, options);
    }

    public async fromId(
        sandboxId: string,
        options?: SandboxHandleOptions,
    ): Promise<Sandbox> {
        return Sandbox.fromId(this._client, sandboxId, options);
    }

    public async fromName(
        name: string,
        options?: SandboxHandleOptions,
    ): Promise<Sandbox> {
        return Sandbox.fromName(this._client, name, options);
    }

    public async list(options?: SandboxListOptions): Promise<Sandbox[]> {
        return Sandbox.list(this._client, options);
    }

    public async resume(
        snapshot: Sandbox | SandboxSnapshot | string,
        options?: Omit<SandboxCreateOptions, "image">,
    ): Promise<Sandbox> {
        return Sandbox.resume(this._client, snapshot, options);
    }

    public async listSnapshots(): Promise<SandboxSnapshot[]> {
        return Sandbox.listSnapshots(this._client);
    }

    public async deleteSnapshot(snapshotId: string): Promise<void> {
        return Sandbox.deleteSnapshot(this._client, snapshotId);
    }

    // ------------------------------------------------------------ Workspace Endpoints

    public async listGpus(): Promise<Record<string, unknown>[]> {
        const { data } = await apiRequest(this._client, "GET", "sandboxes/gpus");
        if (Array.isArray(data)) {
            return data.map((item) => asRecord(item));
        }
        const rec = asRecord(data);
        const items = Array.isArray(rec.data)
            ? rec.data
            : Array.isArray(rec.gpus)
              ? rec.gpus
              : [];
        return items.map((item) => asRecord(item));
    }

    public async getQuota(): Promise<Record<string, unknown>> {
        const { data } = await apiRequest(this._client, "GET", "sandboxes/quota");
        return asRecord(data);
    }

    public async listEnvVars(options?: ListEnvVarsOptions): Promise<Record<string, unknown>[]> {
        const results: Record<string, unknown>[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;

        while (true) {
            const params: Record<string, string | undefined> = {};
            if (options?.type !== undefined) {
                params.type = options.type;
            }
            if (cursor !== undefined) {
                params.cursor = cursor;
            }
            const { data } = await apiRequest(this._client, "GET", "sandboxes/environment-variables", {
                params: Object.keys(params).length > 0 ? params : undefined,
            });
            if (Array.isArray(data)) {
                for (const item of data) {
                    results.push(asRecord(item));
                }
                return results;
            }
            const page = asRecord(data);
            const items = Array.isArray(page.data) ? page.data : [];
            for (const item of items) {
                results.push(asRecord(item));
            }
            const nextCursor = page.next_cursor;
            if (typeof nextCursor !== "string" || !nextCursor || seenCursors.has(nextCursor)) {
                return results;
            }
            seenCursors.add(nextCursor);
            cursor = nextCursor;
        }
    }

    public async getEnvVar(name: string): Promise<Record<string, unknown>> {
        const { data } = await apiRequest(
            this._client,
            "GET",
            `sandboxes/environment-variables/${encodeURIComponent(name)}`,
        );
        return asRecord(data);
    }

    public async setEnvVar(
        name: string,
        value: string,
        type: "config" | "secret" = "config",
    ): Promise<Record<string, unknown>> {
        const { data } = await apiRequest(this._client, "POST", "sandboxes/environment-variables", {
            json: { name, type, value },
        });
        return asRecord(data);
    }

    public async deleteEnvVar(name: string): Promise<Record<string, unknown>> {
        const { data } = await apiRequest(
            this._client,
            "DELETE",
            `sandboxes/environment-variables/${encodeURIComponent(name)}`,
        );
        return asRecord(data);
    }

    public async rotateSigningKey(): Promise<Record<string, unknown>> {
        const { data } = await apiRequest(this._client, "POST", "sandboxes/signing-key/rotate");
        return asRecord(data);
    }

    public async metrics(options?: SandboxMetricsOptions): Promise<Record<string, unknown>> {
        const params = options?.window !== undefined ? { window: options.window } : undefined;
        try {
            const { data } = await apiRequest(this._client, "GET", "sandboxes/metrics", { params });
            return asRecord(data);
        } catch (err) {
            if (err instanceof SandboxStreamError) {
                const status = err.details.http_status;
                if (status === 404 || status === 405 || status === 501 || err.code === "unimplemented") {
                    throw new SandboxStreamError(
                        "unimplemented",
                        "sandbox metrics are not enabled on this server",
                        err.details,
                    );
                }
            }
            throw err;
        }
    }
}

export declare namespace HedraClient {
    export type Options = BaseClientOptions;

    export interface RequestOptions extends BaseRequestOptions {}
}

/** @internal */
export type GeneratedHedraClientWithoutSandboxes = Omit<GeneratedHedraClient, "sandboxes">;

/** @internal */
export const GeneratedHedraClientBase: new (
    options?: HedraClient.Options,
) => GeneratedHedraClientWithoutSandboxes = GeneratedHedraClient as unknown as new (
    options?: HedraClient.Options,
) => GeneratedHedraClientWithoutSandboxes;

/**
 * Hand-maintained subclass of the Fern-generated `HedraClient` exposing the
 * unified `client.sandboxes` namespace and streaming helpers without modifying
 * `src/Client.ts` or colliding with future Fern-generated `sandboxes` getters.
 */
export class HedraClient extends GeneratedHedraClientBase {
    private _sandboxes: SandboxesClient | undefined;

    /**
     * High-level sandbox lifecycle client (`create`, `createIfNotExists`, `get`,
     * `fromId`, `fromName`, `list`, `resume`, `listSnapshots`, `deleteSnapshot`).
     */
    public get sandboxes(): SandboxesClient {
        return (this._sandboxes ??= new SandboxesClient(this));
    }

    /**
     * Thin alias for `client.sandboxes.create(options)`.
     */
    public async createSandbox(options?: SandboxCreateOptions): Promise<Sandbox> {
        return this.sandboxes.create(options);
    }

    /**
     * Return a gRPC `SandboxStream` bound to `(sandboxId, replica)` sharing this
     * client's pooled broker channels and cached session JWTs.
     */
    public sandboxStream(
        sandboxId: string,
        options?: ClientSandboxStreamOptions,
    ): SandboxStream {
        return createSandboxStream(this, sandboxId, options);
    }

    /**
     * Close all open sandbox broker gRPC channels associated with this client.
     */
    public closeSandboxStreams(): void {
        closeSandboxStreams(this);
    }
}
