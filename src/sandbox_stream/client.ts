import type { BaseClientOptions, BaseRequestOptions, NormalizedClientOptionsWithAuth } from "../BaseClient.js";
import { HedraClient as GeneratedHedraClient } from "../Client.js";
import { HedraEnvironment } from "../environments.js";
import { apiRequest, asRecord, mapFeatureUnavailableError, type SandboxHttpClient } from "./http.js";
import {
    Sandbox,
    type SandboxCreateOptions,
    type SandboxHandleOptions,
    type SandboxListOptions,
    type SandboxSnapshot,
} from "./sandbox.js";
import { closeSandboxStreams, type SandboxSessionManagerOptions } from "./session.js";
import { createSandboxStream, type SandboxStream } from "./stream.js";

export interface ClientSandboxStreamOptions extends SandboxSessionManagerOptions {
    replica?: number;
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
        Object.defineProperty(this, "_client", {
            value: client,
            enumerable: false,
            writable: false,
            configurable: false,
        });
    }

    public toJSON(): Record<string, never> {
        return {};
    }

    public toString(): string {
        return "SandboxesClient {}";
    }

    public async create(options?: SandboxCreateOptions): Promise<Sandbox> {
        return Sandbox.create(this._client, options);
    }

    public async createIfNotExists(name: string, options?: Omit<SandboxCreateOptions, "name">): Promise<Sandbox> {
        return Sandbox.createIfNotExists(this._client, name, options);
    }

    public async get(sandboxIdOrName: string, options?: SandboxHandleOptions): Promise<Sandbox> {
        return Sandbox.fromId(this._client, sandboxIdOrName, options);
    }

    public async fromId(sandboxId: string, options?: SandboxHandleOptions): Promise<Sandbox> {
        return Sandbox.fromId(this._client, sandboxId, options);
    }

    public async fromName(name: string, options?: SandboxHandleOptions): Promise<Sandbox> {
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
        const items = Array.isArray(rec.data) ? rec.data : Array.isArray(rec.gpus) ? rec.gpus : [];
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
            mapFeatureUnavailableError(err, "sandbox metrics");
        }
    }
}

Object.defineProperty(SandboxesClient.prototype, Symbol.for("nodejs.util.inspect.custom"), {
    value(this: SandboxesClient): string {
        return this.toString();
    },
    enumerable: false,
    configurable: true,
});

export type GeneratedSandboxesResource = GeneratedHedraClient extends { readonly sandboxes: infer S }
    ? S
    : Record<never, never>;

export type UnifiedSandboxesClient = SandboxesClient & Omit<GeneratedSandboxesResource, keyof SandboxesClient>;

export declare namespace HedraClient {
    export type Options = BaseClientOptions;

    export interface RequestOptions extends BaseRequestOptions {}
}

type HedraClientBaseInstance = Omit<GeneratedHedraClient, "sandboxes">;

interface HedraClientBaseConstructor {
    new (options?: HedraClient.Options): HedraClientBaseInstance;
}

const HedraClientBase: HedraClientBaseConstructor = GeneratedHedraClient as unknown as HedraClientBaseConstructor;

/**
 * Hand-maintained subclass of the Fern-generated `HedraClient` exposing the
 * unified `client.sandboxes` namespace and streaming helpers without modifying
 * `src/Client.ts`.
 */
export class HedraClient extends HedraClientBase {
    protected declare readonly _options: NormalizedClientOptionsWithAuth<HedraClient.Options>;
    private _sandboxFacade: UnifiedSandboxesClient | undefined;

    constructor(options: HedraClient.Options = {}) {
        super(
            options.baseUrl === undefined && options.environment === undefined
                ? { ...options, environment: HedraEnvironment.Production }
                : options,
        );
    }

    /**
     * High-level sandbox lifecycle client (`create`, `createIfNotExists`, `get`,
     * `fromId`, `fromName`, `list`, `resume`, `listSnapshots`, `deleteSnapshot`),
     * automatically delegating any additional generated `sandboxes` methods when
     * present on the regenerated `GeneratedHedraClient`.
     */
    public get sandboxes(): UnifiedSandboxesClient {
        if (!this._sandboxFacade) {
            const facade = new SandboxesClient(this);
            const protoDesc = Object.getOwnPropertyDescriptor(GeneratedHedraClient.prototype, "sandboxes");
            if (protoDesc?.get) {
                let generated: Record<PropertyKey, unknown> | undefined;
                const getGenerated = (): Record<PropertyKey, unknown> => {
                    if (!generated) {
                        generated = protoDesc.get?.call(this) as Record<PropertyKey, unknown>;
                    }
                    return generated;
                };
                const boundCache = new Map<PropertyKey, { owner: object; method: unknown; bound: unknown }>();
                this._sandboxFacade = new Proxy(facade, {
                    get(target, prop, receiver) {
                        const owner = prop in target ? target : getGenerated();
                        const val = Reflect.get(owner, prop, owner === target ? receiver : owner);
                        // A method the caller assigned (a spy, a stub) comes back as it was given.
                        if (
                            typeof val !== "function" ||
                            (owner === target && Object.getOwnPropertyDescriptor(target, prop) !== undefined)
                        ) {
                            return val;
                        }
                        const cached = boundCache.get(prop);
                        if (cached?.owner === owner && cached.method === val) {
                            return cached.bound;
                        }
                        const bound = val.bind(owner);
                        boundCache.set(prop, { owner, method: val, bound });
                        return bound;
                    },
                    has(target, prop) {
                        if (prop in target) {
                            return true;
                        }
                        const gen = getGenerated();
                        return prop in gen;
                    },
                }) as UnifiedSandboxesClient;
            } else {
                this._sandboxFacade = facade as UnifiedSandboxesClient;
            }
        }
        return this._sandboxFacade;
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
    public sandboxStream(sandboxId: string, options?: ClientSandboxStreamOptions): SandboxStream {
        return createSandboxStream(this, sandboxId, options);
    }

    /**
     * Close all open sandbox broker gRPC channels associated with this client.
     */
    public closeSandboxStreams(): void {
        closeSandboxStreams(this);
    }
}
