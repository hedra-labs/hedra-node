/**
 * Modal-style `Volume` handle aligned with `hedra-compute#1314` Tigris Volumes.
 */

import { SandboxStreamError } from "./errors.js";
import {
    apiRequest,
    asRecord,
    getDefaultSandboxClient,
    isSandboxHttpClient,
    parseOptionalDate,
    type SandboxHttpClient,
} from "./http.js";

const VOLUME_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export interface SandboxVolumeMount {
    readonly name: string;
    readonly path: string;
}

export interface VolumeInfo {
    readonly name: string;
    readonly id?: string;
    readonly sizeBytes?: number;
    readonly region?: string;
    readonly status?: string;
    readonly createdAt?: Date;
    readonly updatedAt?: Date;
}

export interface VolumeFileEntry {
    readonly path: string;
    readonly name: string;
    readonly type: string;
    readonly size: number;
    readonly modifiedAt?: Date;
}

export interface VolumeCreateOptions {
    region?: string;
    sizeGb?: number;
}

export interface VolumeListFilesOptions {
    path?: string;
    recursive?: boolean;
}

export function validateVolumeName(name: string): string {
    if (typeof name !== "string" || !VOLUME_NAME_RE.test(name)) {
        throw new Error(
            `invalid volume name ${JSON.stringify(name)}; must match ${VOLUME_NAME_RE.source}`,
        );
    }
    return name;
}

function validateMountPath(mountPath: string): string {
    if (typeof mountPath !== "string" || !mountPath.startsWith("/") || mountPath === "/") {
        throw new Error(
            `volume mount path must be an absolute non-root path, got ${JSON.stringify(mountPath)}`,
        );
    }
    if (mountPath.includes("\0") || mountPath.split("/").includes("..")) {
        throw new Error(`invalid volume mount path ${JSON.stringify(mountPath)}`);
    }
    return mountPath;
}

function volumeInfoFromRecord(raw: Record<string, unknown>, fallbackName?: string): VolumeInfo {
    const name = String(raw.name ?? fallbackName ?? "");
    return {
        name,
        id: raw.id != null ? String(raw.id) : undefined,
        sizeBytes: raw.size_bytes != null ? Number(raw.size_bytes) : undefined,
        region: raw.region != null ? String(raw.region) : undefined,
        status: raw.status != null ? String(raw.status) : undefined,
        createdAt: parseOptionalDate(raw.created_at),
        updatedAt: parseOptionalDate(raw.updated_at),
    };
}

function volumeFileFromRecord(raw: Record<string, unknown>): VolumeFileEntry {
    const filePath = String(raw.path ?? "");
    const fallbackName = filePath ? filePath.slice(filePath.lastIndexOf("/") + 1) : "";
    return {
        path: filePath,
        name: String(raw.name ?? fallbackName),
        type: String(raw.type ?? "file"),
        size: raw.size != null ? Number(raw.size) : 0,
        modifiedAt: parseOptionalDate(raw.modified_at ?? raw.modified_time),
    };
}

function mapVolumeError(err: unknown, op: string, allowDomainNotFound = false): never {
    if (err instanceof SandboxStreamError) {
        const httpStatus = err.details.http_status;
        if (httpStatus === 405 || httpStatus === 501 || err.code === "unimplemented") {
            throw new SandboxStreamError(
                "unimplemented",
                `sandbox volumes API is not enabled on this endpoint (${op})`,
                err.details,
            );
        }
        if (httpStatus === 404) {
            const msgLower = err.message.toLowerCase();
            const isDomainVolumeNotFound =
                allowDomainNotFound &&
                err.code === "not_found" &&
                msgLower.includes("volume") &&
                !msgLower.includes("unhandled") &&
                !msgLower.includes("not enabled") &&
                !msgLower.includes("disabled");
            if (!isDomainVolumeNotFound) {
                throw new SandboxStreamError(
                    "unimplemented",
                    `sandbox volumes API is not enabled on this endpoint (${op})`,
                    err.details,
                );
            }
        }
    }
    throw err;
}

/**
 * First-class persistent volume handle for mounting into sandboxes and managing
 * workspace volumes via `/v3/sandboxes/volumes*`.
 */
export class Volume {
    public readonly name: string;
    public readonly info?: VolumeInfo;

    private constructor(name: string, info?: VolumeInfo) {
        this.name = validateVolumeName(name);
        this.info = info;
    }

    /**
     * Create a lazy mountable handle referencing a volume by name (no network call).
     */
    public static fromName(name: string): Volume {
        return new Volume(name);
    }

    /**
     * Build a `SandboxVolumeMount` for mounting this volume at `mountPath`.
     */
    public mount(mountPath: string): SandboxVolumeMount {
        return { name: this.name, path: validateMountPath(mountPath) };
    }

    public static create(name: string, options?: VolumeCreateOptions): Promise<Volume>;
    public static create(
        client: SandboxHttpClient,
        name: string,
        options?: VolumeCreateOptions,
    ): Promise<Volume>;
    public static async create(
        clientOrName: SandboxHttpClient | string,
        nameOrOptions?: string | VolumeCreateOptions,
        maybeOptions?: VolumeCreateOptions,
    ): Promise<Volume> {
        const hasClient = isSandboxHttpClient(clientOrName);
        const client: SandboxHttpClient = hasClient ? clientOrName : getDefaultSandboxClient();
        const name = validateVolumeName(hasClient ? (nameOrOptions as string) : clientOrName);
        const options = hasClient ? maybeOptions : (nameOrOptions as VolumeCreateOptions | undefined);

        const payload: Record<string, unknown> = { name };
        if (options?.region !== undefined) {
            payload.region = options.region;
        }
        if (options?.sizeGb !== undefined) {
            payload.size_gb = options.sizeGb;
        }

        try {
            const { data } = await apiRequest(client, "POST", "sandboxes/volumes", { json: payload });
            const info = volumeInfoFromRecord(asRecord(data), name);
            return new Volume(info.name || name, info);
        } catch (err) {
            mapVolumeError(err, "POST /sandboxes/volumes", false);
        }
    }

    public static get(name: string): Promise<Volume>;
    public static get(client: SandboxHttpClient, name: string): Promise<Volume>;
    public static async get(
        clientOrName: SandboxHttpClient | string,
        maybeName?: string,
    ): Promise<Volume> {
        const hasClient = isSandboxHttpClient(clientOrName);
        const client: SandboxHttpClient = hasClient ? clientOrName : getDefaultSandboxClient();
        const name = validateVolumeName(hasClient ? (maybeName as string) : clientOrName);

        try {
            const { data } = await apiRequest(
                client,
                "GET",
                `sandboxes/volumes/${encodeURIComponent(name)}`,
            );
            const info = volumeInfoFromRecord(asRecord(data), name);
            return new Volume(info.name || name, info);
        } catch (err) {
            mapVolumeError(err, `GET /sandboxes/volumes/${name}`, true);
        }
    }

    public static ensure(name: string, options?: VolumeCreateOptions): Promise<Volume>;
    public static ensure(
        client: SandboxHttpClient,
        name: string,
        options?: VolumeCreateOptions,
    ): Promise<Volume>;
    public static async ensure(
        clientOrName: SandboxHttpClient | string,
        nameOrOptions?: string | VolumeCreateOptions,
        maybeOptions?: VolumeCreateOptions,
    ): Promise<Volume> {
        const hasClient = isSandboxHttpClient(clientOrName);
        const client: SandboxHttpClient = hasClient ? clientOrName : getDefaultSandboxClient();
        const name = validateVolumeName(hasClient ? (nameOrOptions as string) : clientOrName);
        const options = hasClient ? maybeOptions : (nameOrOptions as VolumeCreateOptions | undefined);

        try {
            return await Volume.get(client, name);
        } catch (err) {
            if (err instanceof SandboxStreamError && err.code === "not_found") {
                try {
                    return await Volume.create(client, name, options);
                } catch (createErr) {
                    if (
                        createErr instanceof SandboxStreamError &&
                        (createErr.details.http_status === 409 ||
                            createErr.code === "conflict" ||
                            createErr.code === "already_exists")
                    ) {
                        return await Volume.get(client, name);
                    }
                    throw createErr;
                }
            }
            throw err;
        }
    }

    public static async list(client?: SandboxHttpClient): Promise<Volume[]> {
        const resolvedClient = client ?? getDefaultSandboxClient();
        const results: Volume[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;

        try {
            while (true) {
                const params = cursor !== undefined ? { cursor } : undefined;
                const { data } = await apiRequest(resolvedClient, "GET", "sandboxes/volumes", { params });
                if (Array.isArray(data)) {
                    for (const item of data) {
                        const info = volumeInfoFromRecord(asRecord(item));
                        results.push(new Volume(info.name, info));
                    }
                    return results;
                }
                const page = asRecord(data);
                const items = Array.isArray(page.data) ? page.data : [];
                for (const item of items) {
                    const info = volumeInfoFromRecord(asRecord(item));
                    results.push(new Volume(info.name, info));
                }
                const nextCursor = page.next_cursor;
                if (typeof nextCursor !== "string" || !nextCursor || seenCursors.has(nextCursor)) {
                    return results;
                }
                seenCursors.add(nextCursor);
                cursor = nextCursor;
            }
        } catch (err) {
            mapVolumeError(err, "GET /sandboxes/volumes", false);
        }
    }

    public static delete(name: string): Promise<void>;
    public static delete(client: SandboxHttpClient, name: string): Promise<void>;
    public static async delete(
        clientOrName: SandboxHttpClient | string,
        maybeName?: string,
    ): Promise<void> {
        const hasClient = isSandboxHttpClient(clientOrName);
        const client: SandboxHttpClient = hasClient ? clientOrName : getDefaultSandboxClient();
        const name = validateVolumeName(hasClient ? (maybeName as string) : clientOrName);

        try {
            await apiRequest(
                client,
                "DELETE",
                `sandboxes/volumes/${encodeURIComponent(name)}`,
            );
        } catch (err) {
            if (err instanceof SandboxStreamError && err.details.http_status === 404) {
                const msgLower = err.message.toLowerCase();
                if (
                    err.code === "not_found" &&
                    msgLower.includes("volume") &&
                    !msgLower.includes("unhandled") &&
                    !msgLower.includes("not enabled") &&
                    !msgLower.includes("disabled")
                ) {
                    return;
                }
            }
            mapVolumeError(err, `DELETE /sandboxes/volumes/${name}`, false);
        }
    }

    public fork(newName: string): Promise<Volume>;
    public fork(client: SandboxHttpClient, newName: string): Promise<Volume>;
    public async fork(
        clientOrName: SandboxHttpClient | string,
        maybeNewName?: string,
    ): Promise<Volume> {
        const hasClient = isSandboxHttpClient(clientOrName);
        const client: SandboxHttpClient = hasClient ? clientOrName : getDefaultSandboxClient();
        const newName = validateVolumeName(hasClient ? (maybeNewName as string) : clientOrName);

        try {
            const { data } = await apiRequest(
                client,
                "POST",
                `sandboxes/volumes/${encodeURIComponent(this.name)}/fork`,
                { json: { name: newName } },
            );
            const info = volumeInfoFromRecord(asRecord(data), newName);
            return new Volume(info.name || newName, info);
        } catch (err) {
            mapVolumeError(err, `POST /sandboxes/volumes/${this.name}/fork`, true);
        }
    }

    public listFiles(options?: VolumeListFilesOptions): Promise<VolumeFileEntry[]>;
    public listFiles(
        client: SandboxHttpClient,
        options?: VolumeListFilesOptions,
    ): Promise<VolumeFileEntry[]>;
    public async listFiles(
        clientOrOptions?: SandboxHttpClient | VolumeListFilesOptions,
        maybeOptions?: VolumeListFilesOptions,
    ): Promise<VolumeFileEntry[]> {
        const hasClient = isSandboxHttpClient(clientOrOptions);
        const client: SandboxHttpClient = hasClient ? clientOrOptions : getDefaultSandboxClient();
        const options = hasClient
            ? maybeOptions
            : (clientOrOptions as VolumeListFilesOptions | undefined);

        const params: Record<string, string | boolean | undefined> = {};
        if (options?.path !== undefined) {
            params.path = options.path;
        }
        if (options?.recursive !== undefined) {
            params.recursive = options.recursive;
        }

        try {
            const { data } = await apiRequest(
                client,
                "GET",
                `sandboxes/volumes/${encodeURIComponent(this.name)}/files`,
                { params: Object.keys(params).length > 0 ? params : undefined },
            );
            const rawItems = Array.isArray(data)
                ? data
                : Array.isArray(asRecord(data).data)
                  ? (asRecord(data).data as unknown[])
                  : Array.isArray(asRecord(data).entries)
                    ? (asRecord(data).entries as unknown[])
                    : [];
            return rawItems.map((item) => volumeFileFromRecord(asRecord(item)));
        } catch (err) {
            mapVolumeError(err, `GET /sandboxes/volumes/${this.name}/files`, true);
        }
    }
}
