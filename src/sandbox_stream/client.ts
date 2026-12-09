import type { BaseClientOptions, BaseRequestOptions } from "../BaseClient.js";
import { HedraClient as GeneratedHedraClient } from "../Client.js";
import { Sandbox, type SandboxCreateOptions } from "./sandbox.js";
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

export declare namespace HedraClient {
    export type Options = BaseClientOptions;

    export interface RequestOptions extends BaseRequestOptions {}
}

/**
 * Hand-maintained subclass of the Fern-generated `HedraClient` adding built-in
 * sandbox convenience methods without modifying `src/Client.ts`.
 */
export class HedraClient extends GeneratedHedraClient {
    /**
     * Create a sandbox (building `Image` first if needed) and optionally wait until active.
     */
    public async createSandbox(options?: SandboxCreateOptions): Promise<Sandbox> {
        return Sandbox.create(this, options);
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
