/**
 * Modal-style `Volume` handle with out-of-band content-addressed file I/O
 * over the `/v3/sandboxes/volumes*` endpoints.
 */

import { SandboxStreamError } from "./errors.js";
import {
    apiRequest,
    asRecord,
    fetchArrayBufferWithTimeout,
    fetchWithTimeout,
    getDefaultSandboxClient,
    isRouteUnavailableError,
    isSandboxHttpClient,
    parseOptionalDate,
    raceWithAbortSignal,
    type SandboxHttpClient,
} from "./http.js";
import { copyInputBytes, normalizeInputBytes } from "./process.js";
import { assertWithinBufferedCopyLimit, MAX_BUFFERED_COPY_BYTES } from "./tar.js";

/** Settles when the last commit queued on a handle is done; never rejects. */
const commitTails = new WeakMap<Volume, Promise<void>>();

const VOLUME_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
function hasControlChar(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) {
            return true;
        }
    }
    return false;
}
const VERIFY_THRESHOLD_BYTES = 8 * 1024 * 1024;
const MAX_COMMIT_RETRIES = 3;

export interface SandboxVolumeMount {
    readonly name: string;
    readonly path: string;
}

export interface VolumeInfo {
    readonly name: string;
    readonly id?: string;
    readonly generation?: number;
    readonly fileCount?: number;
    readonly totalBytes?: number;
    readonly sizeBytes?: number;
    readonly storageClass?: string;
    readonly region?: string;
    readonly status?: string;
    readonly createdAt?: Date;
    readonly updatedAt?: Date;
}

export interface VolumeCommit {
    readonly id: string;
    readonly volumeId: string;
    readonly generation: number;
    readonly parentGeneration?: number;
    readonly manifestKey?: string;
    readonly manifestSha256?: string;
    readonly totalBytes: number;
    readonly fileCount: number;
    readonly committedBy?: string;
    readonly createdAt?: Date;
}

export interface VolumeFileEntry {
    readonly path: string;
    readonly name: string;
    readonly type: string;
    readonly size: number;
    readonly mode?: number;
    readonly sha256?: string;
    readonly modifiedAt?: Date;
}

export interface VolumeCreateOptions {
    storageClass?: "STANDARD";
    createIfMissing?: boolean;
}

export interface VolumeListFilesOptions {
    path?: string;
    /** When `false` (default), returns direct child files plus synthesized `{ type: "dir" }` entries for nested prefixes. */
    recursive?: boolean;
    generation?: number;
    client?: SandboxHttpClient;
}

export interface VolumePutOptions {
    mode?: number;
    client?: SandboxHttpClient;
    /**
     * Idle transfer timeout in seconds for the presigned upload. The upload fails when
     * no chunk moves for this long, plus the time the bytes already handed to the OS (at most 4 MiB) need at
     * 64 KiB/s. Through a custom `fetch`, or on Bun and Deno, progress is not visible, so the
     * limit covers the whole upload instead: this value plus the payload size at 64 KiB/s.
     */
    timeoutSeconds?: number;
    /** Maximum buffered payload size in bytes (defaults to 512 MiB). */
    maxBytes?: number;
    signal?: AbortSignal;
}

export interface VolumeReadFileOptions {
    generation?: number;
    client?: SandboxHttpClient;
    /** Idle transfer timeout in seconds for the presigned download. */
    timeoutSeconds?: number;
    /** Maximum buffered download size in bytes (defaults to 512 MiB). */
    maxBytes?: number;
    signal?: AbortSignal;
}

export interface VolumeRemoveFileOptions {
    client?: SandboxHttpClient;
    signal?: AbortSignal;
}

export interface VolumeCommitsOptions {
    limit?: number;
    client?: SandboxHttpClient;
}

export function validateVolumeName(name: string): string {
    if (typeof name !== "string" || !VOLUME_NAME_RE.test(name)) {
        throw new Error(`invalid volume name ${JSON.stringify(name)}; must match ${VOLUME_NAME_RE.source}`);
    }
    return name;
}

function validateMountPath(mountPath: string): string {
    if (typeof mountPath !== "string" || !mountPath.startsWith("/") || mountPath === "/") {
        throw new Error(`volume mount path must be an absolute non-root path, got ${JSON.stringify(mountPath)}`);
    }
    if (mountPath.includes("\0") || mountPath.split("/").includes("..")) {
        throw new Error(`invalid volume mount path ${JSON.stringify(mountPath)}`);
    }
    return mountPath;
}

export function normalizeVolumeFilePath(remotePath: string): string {
    if (typeof remotePath !== "string") {
        throw new Error("volume file path must be a string");
    }
    if (remotePath.includes("\\") || hasControlChar(remotePath)) {
        throw new Error(`invalid volume file path ${JSON.stringify(remotePath)}`);
    }
    const stripped = remotePath.replace(/^\/+/, "");
    if (!stripped || stripped.endsWith("/")) {
        throw new Error(`volume file path must name a file, got ${JSON.stringify(remotePath)}`);
    }
    const parts = stripped.split("/").filter((p) => p.length > 0);
    if (parts.length === 0) {
        throw new Error(`volume file path must name a file, got ${JSON.stringify(remotePath)}`);
    }
    for (const part of parts) {
        if (part === "." || part === "..") {
            throw new Error(`volume file path must not contain '.' or '..': ${JSON.stringify(remotePath)}`);
        }
    }
    return parts.join("/");
}

async function computeSha256Hex(data: Uint8Array): Promise<string> {
    const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
    if (subtle && typeof subtle.digest === "function") {
        const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
        const hashBuf = await subtle.digest("SHA-256", buf);
        const bytes = new Uint8Array(hashBuf);
        let hex = "";
        for (let i = 0; i < bytes.length; i++) {
            hex += bytes[i].toString(16).padStart(2, "0");
        }
        return hex;
    }
    const crypto = await import("crypto");
    return crypto.createHash("sha256").update(data).digest("hex");
}

function extractStrHeaders(raw: unknown): Record<string, string> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (v !== undefined && v !== null) {
            out[k] = String(v);
        }
    }
    return out;
}

function volumeInfoFromRecord(raw: Record<string, unknown>, fallbackName?: string): VolumeInfo {
    const name = String(raw.name ?? fallbackName ?? "");
    const totalBytesVal = raw.total_bytes ?? raw.size_bytes;
    const totalBytes = totalBytesVal != null ? Number(totalBytesVal) : undefined;
    return {
        name,
        id: raw.id != null ? String(raw.id) : undefined,
        generation: raw.generation != null ? Number(raw.generation) : undefined,
        fileCount: raw.file_count != null ? Number(raw.file_count) : undefined,
        totalBytes,
        sizeBytes: totalBytes,
        storageClass: raw.storage_class != null ? String(raw.storage_class) : undefined,
        region: raw.region != null ? String(raw.region) : undefined,
        status: raw.status != null ? String(raw.status) : undefined,
        createdAt: parseOptionalDate(raw.created_at),
        updatedAt: parseOptionalDate(raw.updated_at),
    };
}

function volumeCommitFromRecord(raw: Record<string, unknown>): VolumeCommit {
    return {
        id: String(raw.id ?? ""),
        volumeId: String(raw.volume_id ?? ""),
        generation: raw.generation != null ? Number(raw.generation) : 0,
        parentGeneration: raw.parent_generation != null ? Number(raw.parent_generation) : undefined,
        manifestKey: raw.manifest_key != null ? String(raw.manifest_key) : undefined,
        manifestSha256: raw.manifest_sha256 != null ? String(raw.manifest_sha256) : undefined,
        totalBytes: raw.total_bytes != null ? Number(raw.total_bytes) : 0,
        fileCount: raw.file_count != null ? Number(raw.file_count) : 0,
        committedBy: raw.committed_by != null ? String(raw.committed_by) : undefined,
        createdAt: parseOptionalDate(raw.created_at),
    };
}

function volumeFileFromRecord(raw: Record<string, unknown>): VolumeFileEntry {
    const filePath = String(raw.path ?? "");
    const fallbackName = filePath ? filePath.slice(filePath.lastIndexOf("/") + 1) : "";
    const sizeVal = raw.size_bytes ?? raw.size;
    return {
        path: filePath,
        name: String(raw.name ?? fallbackName),
        type: String(raw.type ?? "file"),
        size: sizeVal != null ? Number(sizeVal) : 0,
        mode: raw.mode != null ? Number(raw.mode) : undefined,
        sha256: raw.sha256 != null ? String(raw.sha256) : undefined,
        modifiedAt: parseOptionalDate(raw.updated_at ?? raw.modified_at ?? raw.modified_time),
    };
}

function mapVolumeError(err: unknown, op: string, allowDomainNotFound = false): never {
    if (err instanceof SandboxStreamError) {
        const keywords = allowDomainNotFound ? ["volume", "file", "path"] : undefined;
        if (isRouteUnavailableError(err, keywords)) {
            throw new SandboxStreamError(
                "unimplemented",
                `sandbox volumes API is not enabled on this endpoint (${op})`,
                err.details,
            );
        }
    }
    throw err;
}

function isCasConflict(err: unknown): boolean {
    if (!(err instanceof SandboxStreamError)) {
        return false;
    }
    return (
        err.details.http_status === 409 ||
        err.code === "conflict" ||
        err.code === "aborted" ||
        err.code === "failed_precondition"
    );
}

/**
 * First-class persistent volume handle for mounting into sandboxes, managing
 * workspace volumes, and performing out-of-band content-addressed file I/O
 * via `/v3/sandboxes/volumes*`.
 */
export class Volume {
    public readonly name: string;
    private _info: VolumeInfo | undefined;
    private _id: string | undefined;
    private _generation: number | undefined;
    private _fileCount: number | undefined;
    private _totalBytes: number | undefined;
    private _storageClass: string | undefined;

    private constructor(name: string, info?: VolumeInfo) {
        this.name = validateVolumeName(name);
        if (info) {
            this.applyInfo(info);
        }
    }

    private applyInfo(info: VolumeInfo): void {
        this._info = info;
        if (info.id !== undefined) {
            this._id = info.id;
        }
        if (info.generation !== undefined) {
            this._generation = info.generation;
        }
        if (info.fileCount !== undefined) {
            this._fileCount = info.fileCount;
        }
        if (info.totalBytes !== undefined) {
            this._totalBytes = info.totalBytes;
        }
        if (info.storageClass !== undefined) {
            this._storageClass = info.storageClass;
        }
    }

    private applyCommit(commit: VolumeCommit): void {
        if (commit.volumeId) {
            this._id = commit.volumeId;
        }
        this._generation = commit.generation;
        this._fileCount = commit.fileCount;
        this._totalBytes = commit.totalBytes;
        this._info = {
            ...(this._info ?? { name: this.name }),
            name: this.name,
            id: this._id,
            generation: this._generation,
            fileCount: this._fileCount,
            totalBytes: this._totalBytes,
            sizeBytes: this._totalBytes,
            storageClass: this._storageClass,
        };
    }

    public get info(): VolumeInfo | undefined {
        return this._info;
    }

    public get id(): string | undefined {
        return this._id;
    }

    public get generation(): number | undefined {
        return this._generation;
    }

    public get fileCount(): number | undefined {
        return this._fileCount;
    }

    public get totalBytes(): number | undefined {
        return this._totalBytes;
    }

    public get storageClass(): string | undefined {
        return this._storageClass;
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

    private async fetchInfo(client: SandboxHttpClient, signal?: AbortSignal): Promise<VolumeInfo> {
        try {
            const { data } = await apiRequest(client, "GET", `sandboxes/volumes/${encodeURIComponent(this.name)}`, {
                abortSignal: signal,
            });
            return volumeInfoFromRecord(asRecord(data), this.name);
        } catch (err) {
            mapVolumeError(err, `GET /sandboxes/volumes/${this.name}`, true);
        }
    }

    /**
     * Reload volume metadata (`id`, `generation`, `fileCount`, `totalBytes`,
     * `storageClass`) from `GET /sandboxes/volumes/{name}`.
     */
    public async reload(client?: SandboxHttpClient): Promise<Volume> {
        const resolvedClient = client ?? getDefaultSandboxClient();
        const info = await this.fetchInfo(resolvedClient);
        this.applyInfo(info);
        return this;
    }

    // ------------------------------------------------------------ Static Lifecycle

    public static create(name: string, options?: VolumeCreateOptions): Promise<Volume>;
    public static create(client: SandboxHttpClient, name: string, options?: VolumeCreateOptions): Promise<Volume>;
    public static async create(
        clientOrName: SandboxHttpClient | string,
        nameOrOptions?: string | VolumeCreateOptions,
        maybeOptions?: VolumeCreateOptions,
    ): Promise<Volume> {
        const hasClient = isSandboxHttpClient(clientOrName);
        const client: SandboxHttpClient = hasClient ? clientOrName : getDefaultSandboxClient();
        const name = validateVolumeName(hasClient ? (nameOrOptions as string) : clientOrName);
        const options = hasClient ? maybeOptions : (nameOrOptions as VolumeCreateOptions | undefined);

        const payload: Record<string, unknown> = {
            name,
            create_if_missing: options?.createIfMissing ?? false,
            storage_class: options?.storageClass ?? "STANDARD",
        };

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
    public static async get(clientOrName: SandboxHttpClient | string, maybeName?: string): Promise<Volume> {
        const hasClient = isSandboxHttpClient(clientOrName);
        const client: SandboxHttpClient = hasClient ? clientOrName : getDefaultSandboxClient();
        const name = validateVolumeName(hasClient ? (maybeName as string) : clientOrName);

        try {
            const { data } = await apiRequest(client, "GET", `sandboxes/volumes/${encodeURIComponent(name)}`);
            const info = volumeInfoFromRecord(asRecord(data), name);
            return new Volume(info.name || name, info);
        } catch (err) {
            mapVolumeError(err, `GET /sandboxes/volumes/${name}`, true);
        }
    }

    public static ensure(name: string, options?: VolumeCreateOptions): Promise<Volume>;
    public static ensure(client: SandboxHttpClient, name: string, options?: VolumeCreateOptions): Promise<Volume>;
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
            return await Volume.create(client, name, {
                ...options,
                createIfMissing: true,
            });
        } catch (err) {
            if (
                err instanceof SandboxStreamError &&
                (err.details.http_status === 409 || err.code === "conflict" || err.code === "already_exists")
            ) {
                return await Volume.get(client, name);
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
                const items = Array.isArray(page.data) ? page.data : Array.isArray(page.volumes) ? page.volumes : [];
                for (const item of items) {
                    const info = volumeInfoFromRecord(asRecord(item));
                    results.push(new Volume(info.name, info));
                }
                const nextCursor = page.next_cursor ?? page.next;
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
    public static async delete(clientOrName: SandboxHttpClient | string, maybeName?: string): Promise<void> {
        const hasClient = isSandboxHttpClient(clientOrName);
        const client: SandboxHttpClient = hasClient ? clientOrName : getDefaultSandboxClient();
        const name = validateVolumeName(hasClient ? (maybeName as string) : clientOrName);

        try {
            await apiRequest(client, "DELETE", `sandboxes/volumes/${encodeURIComponent(name)}`);
        } catch (err) {
            if (err instanceof SandboxStreamError && err.details.http_status === 404) {
                if (!isRouteUnavailableError(err, ["volume"])) {
                    return;
                }
            }
            mapVolumeError(err, `DELETE /sandboxes/volumes/${name}`, false);
        }
    }

    public fork(newName: string): Promise<Volume>;
    public fork(client: SandboxHttpClient, newName: string): Promise<Volume>;
    public async fork(clientOrName: SandboxHttpClient | string, maybeNewName?: string): Promise<Volume> {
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

    // ------------------------------------------------------------ Out-of-Band File I/O

    private async commitWithCasRetry(
        client: SandboxHttpClient,
        mutation: {
            puts: Array<{ path: string; sha256: string; size_bytes: number; mode?: number }>;
            deletes?: string[];
        },
        signal?: AbortSignal,
    ): Promise<VolumeCommit> {
        // The generation check covers the whole volume, so parallel writes through one handle
        // would refuse each other. Their commits take turns; the uploads still run in parallel.
        const previous = commitTails.get(this) ?? Promise.resolve();
        let release!: () => void;
        commitTails.set(
            this,
            new Promise<void>((resolve) => {
                release = resolve;
            }),
        );
        try {
            await (signal ? raceWithAbortSignal(previous, signal) : previous);
        } catch {
            // Aborted while waiting: keep the order for the commits behind this one.
            void previous.then(release);
            throw new SandboxStreamError("cancelled", "volume commit aborted");
        }
        try {
            return await this.commitInTurn(client, mutation, signal);
        } finally {
            release();
        }
    }

    private async commitInTurn(
        client: SandboxHttpClient,
        mutation: {
            puts: Array<{ path: string; sha256: string; size_bytes: number; mode?: number }>;
            deletes?: string[];
        },
        signal?: AbortSignal,
    ): Promise<VolumeCommit> {
        if (signal?.aborted) {
            throw new SandboxStreamError("cancelled", "volume commit aborted");
        }
        if (this._generation === undefined) {
            const initialInfo = await this.fetchInfo(client, signal);
            if (this._id !== undefined && initialInfo.id !== undefined && initialInfo.id !== this._id) {
                throw new SandboxStreamError(
                    "conflict",
                    `volume ${this.name} identity changed from ${this._id} to ${initialInfo.id}; refusing to commit against a different volume`,
                    {
                        volume: this.name,
                        expected_volume_id: this._id,
                        current_volume_id: initialInfo.id,
                    },
                );
            }
            this.applyInfo(initialInfo);
        }
        const pinnedVolumeId = this._id;
        const quoted = encodeURIComponent(this.name);

        for (let attempt = 0; attempt <= MAX_COMMIT_RETRIES; attempt++) {
            if (signal?.aborted) {
                throw new SandboxStreamError("cancelled", "volume commit aborted");
            }
            const body: Record<string, unknown> = {
                expected_generation: this._generation ?? 0,
                puts: mutation.puts,
            };
            if (pinnedVolumeId !== undefined) {
                body.expected_volume_id = pinnedVolumeId;
            }
            if (mutation.deletes && mutation.deletes.length > 0) {
                body.deletes = mutation.deletes;
            }

            try {
                const { data } = await apiRequest(client, "POST", `sandboxes/volumes/${quoted}/commit`, {
                    json: body,
                    abortSignal: signal,
                    maxRetries: 0,
                });
                const commit = volumeCommitFromRecord(asRecord(data));
                this.applyCommit(commit);
                return commit;
            } catch (err) {
                if (signal?.aborted) {
                    const details =
                        err instanceof SandboxStreamError
                            ? { ...err.details, volume: this.name, outcome_unknown: true }
                            : { volume: this.name, outcome_unknown: true };
                    throw new SandboxStreamError(
                        "cancelled",
                        "volume commit aborted after request was submitted; outcome is unknown",
                        details,
                    );
                }
                if (err instanceof SandboxStreamError && isRouteUnavailableError(err, ["volume"])) {
                    mapVolumeError(err, `POST /sandboxes/volumes/${this.name}/commit`, true);
                }
                if (
                    err instanceof SandboxStreamError &&
                    (err.details.http_status === undefined || err.statusCode === 429 || (err.statusCode ?? 0) >= 500)
                ) {
                    // Transport errors (connection reset, client timeout, truncated 200 body)
                    // and 429/5xx responses may arrive after the write reached the service.
                    // Preserve a definitive server outcome if one was provided.
                    if (err.details.outcome === undefined && err.details.outcome_unknown === undefined) {
                        err.details.outcome_unknown = true;
                    }
                    throw err;
                }
                if (isCasConflict(err) && attempt < MAX_COMMIT_RETRIES) {
                    if (signal?.aborted) {
                        throw new SandboxStreamError("cancelled", "volume commit aborted");
                    }
                    const freshInfo = await this.fetchInfo(client, signal);
                    if (pinnedVolumeId !== undefined && freshInfo.id !== undefined && freshInfo.id !== pinnedVolumeId) {
                        throw new SandboxStreamError(
                            "conflict",
                            `volume ${this.name} identity changed from ${pinnedVolumeId} to ${freshInfo.id}; refusing to retry commit against a different volume`,
                            {
                                volume: this.name,
                                expected_volume_id: pinnedVolumeId,
                                current_volume_id: freshInfo.id,
                            },
                        );
                    }
                    this.applyInfo(freshInfo);
                    continue;
                }
                mapVolumeError(err, `POST /sandboxes/volumes/${this.name}/commit`, true);
            }
        }
        throw new SandboxStreamError("conflict", `volume ${this.name} commit failed after CAS retries`);
    }

    /**
     * Upload bytes to `remotePath` inside the volume via presigned object storage
     * and commit a new generation. Automatic CAS retries on 409 conflict are
     * last-writer-wins for concurrent writes to the same path.
     */
    public async putBytes(
        remotePath: string,
        data: Uint8Array | string,
        options?: VolumePutOptions,
    ): Promise<VolumeCommit> {
        const cleanPath = normalizeVolumeFilePath(remotePath);
        const rawBytes = normalizeInputBytes(data);
        const maxBytes = options?.maxBytes ?? MAX_BUFFERED_COPY_BYTES;
        assertWithinBufferedCopyLimit(rawBytes.length, `volume upload ${JSON.stringify(cleanPath)}`, maxBytes);
        const bytes = typeof data === "string" ? rawBytes : copyInputBytes(rawBytes);
        return this.putOwnedBytes(cleanPath, bytes, options);
    }

    private async putOwnedBytes(
        cleanPath: string,
        bytes: Uint8Array,
        options?: VolumePutOptions,
    ): Promise<VolumeCommit> {
        const sizeBytes = bytes.length;
        const sha256 = await computeSha256Hex(bytes);
        const client = options?.client ?? getDefaultSandboxClient();
        const quoted = encodeURIComponent(this.name);

        let uploadResp: Record<string, unknown>;
        try {
            const res = await apiRequest(client, "POST", `sandboxes/volumes/${quoted}/files/upload-url`, {
                json: { sha256, size_bytes: sizeBytes },
                abortSignal: options?.signal,
            });
            uploadResp = asRecord(res.data);
        } catch (err) {
            mapVolumeError(err, `POST /sandboxes/volumes/${this.name}/files/upload-url`, true);
        }

        const exists = Boolean(uploadResp.exists);
        const uploadObj =
            typeof uploadResp.upload === "object" && uploadResp.upload !== null && !Array.isArray(uploadResp.upload)
                ? (uploadResp.upload as Record<string, unknown>)
                : undefined;

        if (!exists && uploadObj && typeof uploadObj.url === "string" && uploadObj.url) {
            const uploadHeaders = extractStrHeaders(uploadObj.headers);
            const bodyBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
            const putResp = await fetchWithTimeout(
                client,
                uploadObj.url,
                {
                    method: "PUT",
                    headers: uploadHeaders,
                    body: bodyBuf,
                    timeoutInSeconds: options?.timeoutSeconds,
                    signal: options?.signal,
                },
                "volume blob upload",
            );
            if (putResp.status >= 300) {
                throw new SandboxStreamError("upload_failed", `volume blob upload refused: HTTP ${putResp.status}`, {
                    http_status: putResp.status,
                });
            }
        }

        if (options?.signal?.aborted) {
            throw new SandboxStreamError("cancelled", "volume upload aborted");
        }

        if (sizeBytes > VERIFY_THRESHOLD_BYTES) {
            try {
                await apiRequest(client, "POST", `sandboxes/volumes/${quoted}/files/verify`, {
                    json: { sha256, size_bytes: sizeBytes },
                    abortSignal: options?.signal,
                });
            } catch (err) {
                mapVolumeError(err, `POST /sandboxes/volumes/${this.name}/files/verify`, true);
            }
        }

        const putEntry: { path: string; sha256: string; size_bytes: number; mode?: number } = {
            path: cleanPath,
            sha256,
            size_bytes: sizeBytes,
        };
        if (options?.mode !== undefined) {
            putEntry.mode = options.mode;
        }
        return this.commitWithCasRetry(client, { puts: [putEntry] }, options?.signal);
    }

    /**
     * Read a local file (lazy-loading `node:fs/promises`) and upload it into the volume.
     *
     * Note: buffered uploads default to a 512 MiB limit (`MAX_BUFFERED_COPY_BYTES`)
     * to prevent accidental OOM; pass `{ maxBytes }` to raise the cap for larger
     * files such as model weights.
     */
    public async putFile(localPath: string, remotePath: string, options?: VolumePutOptions): Promise<VolumeCommit> {
        const fs = await import("fs/promises");
        const st = await fs.stat(localPath);
        const maxBytes = options?.maxBytes ?? MAX_BUFFERED_COPY_BYTES;
        assertWithinBufferedCopyLimit(st.size, `local file ${JSON.stringify(localPath)}`, maxBytes);
        const content = await fs.readFile(localPath);
        const cleanPath = normalizeVolumeFilePath(remotePath);
        assertWithinBufferedCopyLimit(content.byteLength, `volume upload ${JSON.stringify(cleanPath)}`, maxBytes);
        const mode = options?.mode !== undefined ? options.mode : st.mode & 0o777;
        const bytes = new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
        return this.putOwnedBytes(cleanPath, bytes, {
            mode,
            client: options?.client,
            timeoutSeconds: options?.timeoutSeconds,
            maxBytes,
            signal: options?.signal,
        });
    }

    /**
     * Download `remotePath` from the volume via presigned URL and verify its SHA-256 digest.
     */
    public async readFile(remotePath: string, options?: VolumeReadFileOptions): Promise<Uint8Array> {
        const cleanPath = normalizeVolumeFilePath(remotePath);
        const client = options?.client ?? getDefaultSandboxClient();
        const quoted = encodeURIComponent(this.name);
        const maxBytes = options?.maxBytes ?? MAX_BUFFERED_COPY_BYTES;

        const params: Record<string, string | number | undefined> = { path: cleanPath };
        if (options?.generation !== undefined) {
            params.generation = options.generation;
        }

        let dlResp: Record<string, unknown>;
        try {
            const res = await apiRequest(client, "GET", `sandboxes/volumes/${quoted}/files/download-url`, {
                params,
                abortSignal: options?.signal,
            });
            dlResp = asRecord(res.data);
        } catch (err) {
            mapVolumeError(err, `GET /sandboxes/volumes/${this.name}/files/download-url`, true);
        }

        if (typeof dlResp.size_bytes === "number" && Number.isFinite(dlResp.size_bytes)) {
            assertWithinBufferedCopyLimit(dlResp.size_bytes, `volume file ${JSON.stringify(cleanPath)}`, maxBytes);
        }

        let downloadUrl: string | undefined;
        let downloadHeaders: Record<string, string> = {};
        if (typeof dlResp.url === "string") {
            downloadUrl = dlResp.url;
            downloadHeaders = extractStrHeaders(dlResp.headers);
        } else if (typeof dlResp.url === "object" && dlResp.url !== null && !Array.isArray(dlResp.url)) {
            const urlObj = dlResp.url as Record<string, unknown>;
            if (typeof urlObj.url === "string") {
                downloadUrl = urlObj.url;
            }
            downloadHeaders = extractStrHeaders(urlObj.headers);
        }
        if (!downloadUrl) {
            throw new SandboxStreamError("internal", "volume download-url response omitted url");
        }

        const { status: dlStatus, data: bytes } = await fetchArrayBufferWithTimeout(
            client,
            downloadUrl,
            {
                method: "GET",
                headers: downloadHeaders,
                timeoutInSeconds: options?.timeoutSeconds,
                maxBytes,
                signal: options?.signal,
            },
            "volume blob download",
        );
        if (dlStatus >= 300) {
            throw new SandboxStreamError("internal", `volume blob download failed: HTTP ${dlStatus}`, {
                http_status: dlStatus,
            });
        }
        const expectedSha = typeof dlResp.sha256 === "string" ? dlResp.sha256.trim().toLowerCase() : "";
        if (expectedSha) {
            const actualSha = await computeSha256Hex(bytes);
            if (actualSha !== expectedSha) {
                throw new SandboxStreamError(
                    "internal",
                    `volume file ${JSON.stringify(cleanPath)} SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`,
                    { path: cleanPath, expected_sha256: expectedSha, actual_sha256: actualSha },
                );
            }
        }
        return bytes;
    }

    /**
     * Download and SHA-256 verify `remotePath`, then write it atomically to `localPath`.
     */
    public async downloadFile(remotePath: string, localPath: string, options?: VolumeReadFileOptions): Promise<void> {
        const bytes = await this.readFile(remotePath, options);
        const fs = await import("fs/promises");
        const path = await import("path");
        const absLocal = path.resolve(localPath);
        const parent = path.dirname(absLocal);
        await fs.mkdir(parent, { recursive: true });
        const tmpPath = path.join(
            parent,
            `.hedra-vol-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
        );
        try {
            await fs.writeFile(tmpPath, bytes);
            await fs.rename(tmpPath, absLocal);
        } catch (err) {
            await fs.unlink(tmpPath).catch(() => {});
            throw err;
        }
    }

    /**
     * Delete `remotePath` from the volume by committing a new generation.
     * Automatic CAS retries on 409 conflict are last-writer-wins for concurrent
     * writes or deletes to the same path.
     */
    public async removeFile(remotePath: string, options?: VolumeRemoveFileOptions): Promise<VolumeCommit> {
        const cleanPath = normalizeVolumeFilePath(remotePath);
        const client = options?.client ?? getDefaultSandboxClient();
        return this.commitWithCasRetry(client, { puts: [], deletes: [cleanPath] }, options?.signal);
    }

    /**
     * List commit history for this volume (`GET /sandboxes/volumes/{name}/commits`).
     */
    public async commits(options?: VolumeCommitsOptions): Promise<VolumeCommit[]> {
        const client = options?.client ?? getDefaultSandboxClient();
        const quoted = encodeURIComponent(this.name);
        const params = options?.limit !== undefined ? { limit: options.limit } : undefined;
        try {
            const { data } = await apiRequest(client, "GET", `sandboxes/volumes/${quoted}/commits`, {
                params,
            });
            const rawItems = Array.isArray(data)
                ? data
                : Array.isArray(asRecord(data).data)
                  ? (asRecord(data).data as unknown[])
                  : Array.isArray(asRecord(data).commits)
                    ? (asRecord(data).commits as unknown[])
                    : [];
            return rawItems.map((item) => volumeCommitFromRecord(asRecord(item)));
        } catch (err) {
            mapVolumeError(err, `GET /sandboxes/volumes/${this.name}/commits`, true);
        }
    }

    /**
     * List entries under `options.path` via `GET /sandboxes/volumes/{name}/files`.
     *
     * When `options.recursive` is `false` (default), returns direct child files
     * plus one synthesized `{ type: "dir", size: 0 }` entry per distinct nested
     * child segment. Pass `{ recursive: true }` to list all descendant files.
     */
    public listFiles(options?: VolumeListFilesOptions): Promise<VolumeFileEntry[]>;
    public listFiles(client: SandboxHttpClient, options?: VolumeListFilesOptions): Promise<VolumeFileEntry[]>;
    public async listFiles(
        clientOrOptions?: SandboxHttpClient | VolumeListFilesOptions,
        maybeOptions?: VolumeListFilesOptions,
    ): Promise<VolumeFileEntry[]> {
        const hasClient = isSandboxHttpClient(clientOrOptions);
        const options = hasClient ? maybeOptions : (clientOrOptions as VolumeListFilesOptions | undefined);
        const client: SandboxHttpClient = hasClient ? clientOrOptions : (options?.client ?? getDefaultSandboxClient());

        if (options?.generation !== undefined) {
            throw new SandboxStreamError(
                "unimplemented",
                "listing files for a specific volume generation is not supported by /v3/sandboxes/volumes/{name}/files; only the current generation can be listed",
                { volume: this.name, generation: options.generation },
            );
        }

        const baseParams: Record<string, string | number | boolean | undefined> = {};
        if (options?.path !== undefined) {
            const prefix = options.path.replace(/^\/+/, "");
            if (prefix) {
                baseParams.prefix = prefix;
            }
            baseParams.path = options.path;
        }

        const recursive = options?.recursive ?? false;
        const results: VolumeFileEntry[] = [];
        const seenAfter = new Set<string>();
        let after: string | undefined;

        const filterResults = (entries: VolumeFileEntry[]): VolumeFileEntry[] => {
            if (recursive) {
                return entries;
            }
            const rawPrefix = options?.path ? options.path.replace(/^\/+/, "").replace(/\/+$/, "") : "";
            const dirPrefix = rawPrefix ? `${rawPrefix}/` : "";
            const out: VolumeFileEntry[] = [];
            const seenDirs = new Set<string>();
            for (const entry of entries) {
                const leadingSlash = entry.path.startsWith("/");
                const normPath = entry.path.replace(/^\/+/, "").replace(/\/+$/, "");
                if (!normPath) {
                    continue;
                }
                let rel: string;
                if (!dirPrefix) {
                    rel = normPath;
                } else if (normPath === rawPrefix) {
                    out.push(entry);
                    continue;
                } else if (!normPath.startsWith(dirPrefix)) {
                    continue;
                } else {
                    rel = normPath.slice(dirPrefix.length);
                }
                if (!rel) {
                    continue;
                }
                const slash = rel.indexOf("/");
                if (slash < 0) {
                    if (entry.type === "dir" || entry.type === "directory") {
                        const dirKey = `${dirPrefix}${rel}`;
                        if (seenDirs.has(dirKey)) {
                            continue;
                        }
                        seenDirs.add(dirKey);
                    }
                    out.push(entry);
                } else {
                    const childDir = rel.slice(0, slash);
                    if (!childDir) {
                        continue;
                    }
                    const dirKey = `${dirPrefix}${childDir}`;
                    if (seenDirs.has(dirKey)) {
                        continue;
                    }
                    seenDirs.add(dirKey);
                    out.push({
                        path: leadingSlash ? `/${dirKey}` : dirKey,
                        name: childDir,
                        type: "dir",
                        size: 0,
                    });
                }
            }
            return out;
        };

        try {
            while (true) {
                const params: Record<string, string | number | boolean | undefined> = { ...baseParams };
                if (after !== undefined) {
                    params.after = after;
                }
                const { data } = await apiRequest(
                    client,
                    "GET",
                    `sandboxes/volumes/${encodeURIComponent(this.name)}/files`,
                    { params: Object.keys(params).length > 0 ? params : undefined },
                );
                if (Array.isArray(data)) {
                    for (const item of data) {
                        results.push(volumeFileFromRecord(asRecord(item)));
                    }
                    return filterResults(results);
                }
                const rec = asRecord(data);
                const rawItems = Array.isArray(rec.files)
                    ? (rec.files as unknown[])
                    : Array.isArray(rec.data)
                      ? (rec.data as unknown[])
                      : Array.isArray(rec.entries)
                        ? (rec.entries as unknown[])
                        : [];
                for (const item of rawItems) {
                    results.push(volumeFileFromRecord(asRecord(item)));
                }
                const nextToken = rec.next;
                if (typeof nextToken !== "string" || !nextToken || seenAfter.has(nextToken)) {
                    return filterResults(results);
                }
                seenAfter.add(nextToken);
                after = nextToken;
            }
        } catch (err) {
            mapVolumeError(err, `GET /sandboxes/volumes/${this.name}/files`, true);
        }
    }
}
