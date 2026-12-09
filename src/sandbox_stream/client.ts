import type { BaseClientOptions, BaseRequestOptions } from "../BaseClient.js";
import { HedraClient as GeneratedHedraClient } from "../Client.js";
import type { SandboxHttpClient } from "./http.js";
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
        snapshot: SandboxSnapshot | string,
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
