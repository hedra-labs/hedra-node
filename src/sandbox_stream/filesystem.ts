import { fromGrpcError, isGrpcAuthError, isGrpcUnimplementedError, SandboxStreamError } from "./errors.js";
import { writeGrpcFrame } from "./process.js";
import {
    type FsFileInfoProto,
    FsFileType,
    type FsListChunk,
    type FsListRequest,
    type FsMkdirRequest,
    type FsMkdirResponse,
    type FsReadChunk,
    type FsReadRequest,
    type FsRemoveRequest,
    type FsRenameRequest,
    type FsRenameResponse,
    type FsStatRequest,
    type FsStatResponse,
    type FsWatchEventProto,
    FsWatchEventType,
    type FsWatchRequest,
    type FsWriteChunk,
    type FsWriteHeader,
    type FsWriteResponse,
    type ProtoTimestamp,
} from "./proto.js";
import type { SandboxSessionManager } from "./session.js";
import { concatUint8Arrays } from "./tar.js";

const FS_WRITE_CHUNK_SIZE = 256 << 10;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export type FileOpenMode = "r" | "rb" | "w" | "wb" | "a" | "ab";
const VALID_OPEN_MODES = new Set<string>(["r", "rb", "w", "wb", "a", "ab"]);

export type SandboxFileType = "unspecified" | "file" | "directory" | "symlink" | "other";
export type SandboxWatchEventType = "unspecified" | "create" | "modify" | "delete" | "rename" | "overflow";

const FILE_TYPE_TO_STR: Record<number, SandboxFileType> = {
    [FsFileType.UNSPECIFIED]: "unspecified",
    [FsFileType.FILE]: "file",
    [FsFileType.DIRECTORY]: "directory",
    [FsFileType.SYMLINK]: "symlink",
    [FsFileType.OTHER]: "other",
};

const WATCH_EVENT_TO_STR: Record<number, SandboxWatchEventType> = {
    [FsWatchEventType.UNSPECIFIED]: "unspecified",
    [FsWatchEventType.CREATE]: "create",
    [FsWatchEventType.MODIFY]: "modify",
    [FsWatchEventType.DELETE]: "delete",
    [FsWatchEventType.RENAME]: "rename",
    [FsWatchEventType.OVERFLOW]: "overflow",
};

const STR_TO_WATCH_EVENT: Record<string, number> = {
    create: FsWatchEventType.CREATE,
    modify: FsWatchEventType.MODIFY,
    delete: FsWatchEventType.DELETE,
    rename: FsWatchEventType.RENAME,
    overflow: FsWatchEventType.OVERFLOW,
};

function tsToDate(ts?: ProtoTimestamp): Date | undefined {
    if (!ts || (ts.seconds === 0 && ts.nanos === 0)) {
        return undefined;
    }
    return new Date(ts.seconds * 1000 + ts.nanos / 1_000_000);
}

export interface FileInfo {
    readonly path: string;
    readonly name: string;
    readonly fileType: SandboxFileType;
    readonly size: number;
    readonly mode: number;
    readonly modifiedTime?: Date;
    readonly symlinkTarget?: string;
    readonly isFile: boolean;
    readonly isDir: boolean;
    readonly isSymlink: boolean;
}

export interface FileWatchEvent {
    readonly eventType: SandboxWatchEventType;
    readonly paths: readonly string[];
    readonly at?: Date;
}

function fileInfoFromProto(pb?: FsFileInfoProto): FileInfo {
    const fileType: SandboxFileType = pb ? (FILE_TYPE_TO_STR[pb.type] ?? "unspecified") : "unspecified";
    return {
        path: pb?.path ?? "",
        name: pb?.name ?? "",
        fileType,
        size: pb?.size ?? 0,
        mode: pb?.mode ?? 0,
        modifiedTime: tsToDate(pb?.modifiedTime),
        symlinkTarget: pb?.symlinkTarget ? pb.symlinkTarget : undefined,
        isFile: fileType === "file",
        isDir: fileType === "directory",
        isSymlink: fileType === "symlink",
    };
}

function watchEventFromProto(pb: FsWatchEventProto): FileWatchEvent {
    return {
        eventType: WATCH_EVENT_TO_STR[pb.type] ?? "unspecified",
        paths: [...pb.paths],
        at: tsToDate(pb.at),
    };
}

function checkAbsPath(path: string): string {
    if (typeof path !== "string" || !path.startsWith("/")) {
        throw new Error(`sandbox filesystem path must be absolute, got ${JSON.stringify(path)}`);
    }
    if (path.includes("\0")) {
        throw new Error("sandbox filesystem path must not contain NUL bytes");
    }
    return path;
}

export interface FsListOptions {
    recursive?: boolean;
    maxEntries?: number;
}

export interface FsReadOptions {
    offset?: number;
    length?: number;
}

export interface FsWriteOptions {
    createParents?: boolean;
    mode?: number;
    append?: boolean;
    atomic?: boolean;
}

export interface FsMkdirOptions {
    createParents?: boolean;
    mode?: number;
}

export interface FsRemoveOptions {
    recursive?: boolean;
}

export interface FsWatchOptions {
    recursive?: boolean;
    filter?: readonly string[];
    timeoutSeconds?: number;
    signal?: AbortSignal;
}

export interface FileOpenOptions {
    createParents?: boolean;
}

/**
 * File-like handle backed by native `FsRead` / `FsWrite` RPCs.
 */
export class SandboxFile {
    private readonly fs: SandboxFilesystem;
    private readonly _path: string;
    private readonly _mode: FileOpenMode;
    private readonly binary: boolean;
    private readonly readable: boolean;
    private readonly writable: boolean;
    private readonly appendMode: boolean;
    private readonly createParents: boolean;
    private _closed = false;
    private _closing = false;

    private bytePos = 0;
    private textBuf: string | undefined;
    private textPos = 0;

    private writeChunks: Uint8Array[] = [];
    private flushedOnce = false;
    private flushTail: Promise<void> = Promise.resolve();

    constructor(fs: SandboxFilesystem, path: string, mode: FileOpenMode = "r", options?: FileOpenOptions) {
        if (!VALID_OPEN_MODES.has(mode)) {
            throw new Error(
                `unsupported file mode ${JSON.stringify(mode)}; expected one of ${Array.from(VALID_OPEN_MODES).sort().join(", ")}`,
            );
        }
        this.fs = fs;
        this._path = checkAbsPath(path);
        this._mode = mode;
        this.binary = mode.includes("b");
        this.readable = mode.includes("r");
        this.writable = mode.includes("w") || mode.includes("a");
        this.appendMode = mode.includes("a");
        this.createParents = options?.createParents ?? true;
    }

    public get path(): string {
        return this._path;
    }

    public get mode(): FileOpenMode {
        return this._mode;
    }

    public get closed(): boolean {
        return this._closed;
    }

    private ensureOpen(): void {
        if (this._closed || this._closing) {
            throw new Error("I/O operation on closed sandbox file");
        }
    }

    public async read(size = -1): Promise<string | Uint8Array> {
        this.ensureOpen();
        if (!this.readable) {
            throw new Error(`file ${JSON.stringify(this._path)} is not open for reading (mode=${this._mode})`);
        }
        if (this.binary) {
            if (size === 0) {
                return new Uint8Array(0);
            }
            const length = size < 0 ? 0 : size;
            const data = await this.fs.read(this._path, { offset: this.bytePos, length });
            this.bytePos += data.length;
            return data;
        }
        if (this.textBuf === undefined) {
            const raw = await this.fs.read(this._path);
            this.textBuf = textDecoder.decode(raw);
            this.textPos = 0;
        }
        if (size === 0) {
            return "";
        }
        if (size < 0) {
            const out = this.textBuf.slice(this.textPos);
            this.textPos = this.textBuf.length;
            return out;
        }
        const end = this.textPos + size;
        const out = this.textBuf.slice(this.textPos, end);
        this.textPos = Math.min(end, this.textBuf.length);
        return out;
    }

    public async write(data: string | Uint8Array): Promise<number> {
        this.ensureOpen();
        if (!this.writable) {
            throw new Error(`file ${JSON.stringify(this._path)} is not open for writing (mode=${this._mode})`);
        }
        if (this.binary) {
            if (typeof data === "string") {
                throw new TypeError("binary file write() requires Uint8Array, not string");
            }
            this.writeChunks.push(data.slice());
            return data.length;
        }
        if (typeof data !== "string") {
            throw new TypeError("text file write() requires string");
        }
        this.writeChunks.push(textEncoder.encode(data));
        return data.length;
    }

    public async flush(): Promise<void> {
        this.ensureOpen();
        return this.flushInternal();
    }

    private async flushInternal(): Promise<void> {
        if (!this.writable) {
            return;
        }
        const run = async (): Promise<void> => {
            if (this._closed) {
                return;
            }
            if (this.writeChunks.length === 0 && (this.flushedOnce || this.appendMode)) {
                return;
            }
            const pendingCount = this.writeChunks.length;
            const payload = concatUint8Arrays(this.writeChunks);
            const useAppend = this.appendMode || this.flushedOnce;
            await this.fs.write(this._path, payload, {
                createParents: this.createParents,
                append: useAppend,
            });
            this.writeChunks.splice(0, pendingCount);
            this.flushedOnce = true;
        };
        const next = this.flushTail.then(run, run);
        this.flushTail = next.catch(() => {});
        return next;
    }

    public async close(): Promise<void> {
        if (this._closed) {
            return;
        }
        this._closing = true;
        try {
            if (this.writable) {
                await this.flushInternal();
            }
            this._closed = true;
        } finally {
            this._closing = false;
        }
    }

    public async [Symbol.asyncDispose](): Promise<void> {
        await this.close();
    }
}

export type ExecFallbackFn = (argv: readonly string[]) => Promise<{ exitCode: number; stderr: Uint8Array }>;

let createSandboxFilesystemImpl!: (
    manager: SandboxSessionManager,
    sandboxId: string,
    replica?: number,
    execFallback?: ExecFallbackFn,
) => SandboxFilesystem;

/**
 * Native gRPC `SessionService.Fs*` filesystem client bound to one sandbox replica.
 */
export class SandboxFilesystem {
    private readonly manager: SandboxSessionManager;
    private readonly sandboxId: string;
    private readonly replica: number;
    private readonly execFallback: ExecFallbackFn | undefined;

    private constructor(manager: SandboxSessionManager, sandboxId: string, replica = 0, execFallback?: ExecFallbackFn) {
        this.manager = manager;
        this.sandboxId = sandboxId;
        this.replica = replica;
        this.execFallback = execFallback;
        for (const prop of ["manager", "execFallback"] as const) {
            Object.defineProperty(this, prop, {
                value: this[prop],
                enumerable: false,
                writable: false,
                configurable: true,
            });
        }
    }

    public toJSON(): { sandboxId: string; replica: number } {
        return { sandboxId: this.sandboxId, replica: this.replica };
    }

    public toString(): string {
        return `SandboxFilesystem(sandboxId=${JSON.stringify(this.sandboxId)}, replica=${this.replica})`;
    }

    static {
        createSandboxFilesystemImpl = (
            manager: SandboxSessionManager,
            sandboxId: string,
            replica = 0,
            execFallback?: ExecFallbackFn,
        ): SandboxFilesystem => new SandboxFilesystem(manager, sandboxId, replica, execFallback);
    }

    public async stat(path: string): Promise<FileInfo> {
        const clean = checkAbsPath(path);
        const req: FsStatRequest = { path: clean };
        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            const session = await this.manager.getSession(this.sandboxId, this.replica, {
                forceRefresh: attempt > 0,
                staleToken,
            });
            try {
                const resp = await new Promise<FsStatResponse>((resolve, reject) => {
                    session.client.FsStat(req, session.metadata, (err, res) => {
                        if (err) {
                            reject(err);
                        } else {
                            resolve(res ?? {});
                        }
                    });
                });
                return fileInfoFromProto(resp.info);
            } catch (err) {
                if (isGrpcAuthError(err)) {
                    this.manager.invalidate(this.sandboxId, this.replica, session.credentials.token);
                    if (attempt === 0) {
                        staleToken = session.credentials.token;
                        continue;
                    }
                }
                throw fromGrpcError(err);
            }
        }
        throw new SandboxStreamError("unauthenticated", "authentication failed after session refresh");
    }

    public async exists(path: string): Promise<boolean> {
        try {
            await this.stat(path);
            return true;
        } catch (err) {
            if (err instanceof SandboxStreamError && err.code === "not_found") {
                return false;
            }
            throw err;
        }
    }

    public async list(path: string, options?: FsListOptions): Promise<FileInfo[]> {
        const clean = checkAbsPath(path);
        const maxEntries = options?.maxEntries ?? 0;
        if (maxEntries < 0) {
            throw new Error("maxEntries must be >= 0");
        }
        const req: FsListRequest = {
            path: clean,
            recursive: options?.recursive ?? false,
            maxEntries,
        };
        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            const session = await this.manager.getSession(this.sandboxId, this.replica, {
                forceRefresh: attempt > 0,
                staleToken,
            });
            const entries: FileInfo[] = [];
            try {
                await new Promise<void>((resolve, reject) => {
                    const call = session.client.FsList(req, session.metadata);
                    call.on("data", (chunk: FsListChunk) => {
                        for (const entry of chunk.entries) {
                            entries.push(fileInfoFromProto(entry));
                        }
                    });
                    call.on("error", reject);
                    call.on("end", resolve);
                });
                return entries;
            } catch (err) {
                if (isGrpcAuthError(err)) {
                    this.manager.invalidate(this.sandboxId, this.replica, session.credentials.token);
                    if (attempt === 0 && entries.length === 0) {
                        staleToken = session.credentials.token;
                        continue;
                    }
                }
                throw fromGrpcError(err);
            }
        }
        throw new SandboxStreamError("unauthenticated", "authentication failed after session refresh");
    }

    public async listFiles(path: string, options?: FsListOptions): Promise<FileInfo[]> {
        return this.list(path, options);
    }

    public async read(path: string, options?: FsReadOptions): Promise<Uint8Array> {
        const clean = checkAbsPath(path);
        const offset = options?.offset ?? 0;
        const length = options?.length ?? 0;
        if (offset < 0 || length < 0) {
            throw new Error("offset and length must be >= 0");
        }
        const req: FsReadRequest = { path: clean, offset, length };
        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            const session = await this.manager.getSession(this.sandboxId, this.replica, {
                forceRefresh: attempt > 0,
                staleToken,
            });
            const chunks: Uint8Array[] = [];
            try {
                await new Promise<void>((resolve, reject) => {
                    const call = session.client.FsRead(req, session.metadata);
                    call.on("data", (chunk: FsReadChunk) => {
                        if (chunk.data.length > 0) {
                            chunks.push(chunk.data);
                        }
                    });
                    call.on("error", reject);
                    call.on("end", resolve);
                });
                return concatUint8Arrays(chunks);
            } catch (err) {
                if (isGrpcAuthError(err)) {
                    this.manager.invalidate(this.sandboxId, this.replica, session.credentials.token);
                    if (attempt === 0 && chunks.length === 0) {
                        staleToken = session.credentials.token;
                        continue;
                    }
                }
                throw fromGrpcError(err);
            }
        }
        throw new SandboxStreamError("unauthenticated", "authentication failed after session refresh");
    }

    public async readBytes(path: string, options?: FsReadOptions): Promise<Uint8Array> {
        return this.read(path, options);
    }

    public async readText(path: string): Promise<string> {
        const raw = await this.read(path);
        return textDecoder.decode(raw);
    }

    public async write(path: string, data: Uint8Array | string, options?: FsWriteOptions): Promise<FileInfo> {
        const clean = checkAbsPath(path);
        const raw = typeof data === "string" ? textEncoder.encode(data) : data;
        const header: FsWriteHeader = {
            path: clean,
            createParents: options?.createParents ?? true,
            mode: options?.mode ?? 0,
            append: options?.append ?? false,
            atomic: options?.atomic ?? false,
        };

        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            const session = await this.manager.getSession(this.sandboxId, this.replica, {
                forceRefresh: attempt > 0,
                staleToken,
            });
            try {
                const resp = await new Promise<FsWriteResponse>((resolve, reject) => {
                    let settled = false;
                    const done = (fn: () => void): void => {
                        if (!settled) {
                            settled = true;
                            fn();
                        }
                    };
                    const call = session.client.FsWrite(session.metadata, (err, res) => {
                        if (err) {
                            done(() => reject(err));
                        } else {
                            done(() => resolve(res ?? { bytesWritten: raw.length }));
                        }
                    });
                    call.on("error", (err) => {
                        done(() => reject(err));
                    });
                    (async () => {
                        try {
                            const headerFrame: FsWriteChunk = { frame: "header", header };
                            await writeGrpcFrame(call, headerFrame);
                            for (let offset = 0; offset < raw.length; offset += FS_WRITE_CHUNK_SIZE) {
                                const slice = raw.subarray(offset, Math.min(offset + FS_WRITE_CHUNK_SIZE, raw.length));
                                await writeGrpcFrame(call, { frame: "data", data: slice });
                            }
                            await writeGrpcFrame(call, { frame: "finish", finish: true });
                            call.end();
                        } catch (err) {
                            try {
                                call.cancel();
                            } catch {
                                // ignore
                            }
                            done(() => reject(err));
                        }
                    })();
                });
                if (resp.info) {
                    return fileInfoFromProto(resp.info);
                }
                const slash = clean.lastIndexOf("/");
                const name = slash >= 0 ? clean.slice(slash + 1) || "/" : clean;
                return {
                    path: clean,
                    name,
                    fileType: "file",
                    size: resp.bytesWritten,
                    mode: options?.mode || 0o644,
                    isFile: true,
                    isDir: false,
                    isSymlink: false,
                };
            } catch (err) {
                if (isGrpcAuthError(err)) {
                    this.manager.invalidate(this.sandboxId, this.replica, session.credentials.token);
                    if (attempt === 0) {
                        staleToken = session.credentials.token;
                        continue;
                    }
                }
                throw fromGrpcError(err);
            }
        }
        throw new SandboxStreamError("unauthenticated", "authentication failed after session refresh");
    }

    public async writeBytes(path: string, data: Uint8Array, options?: FsWriteOptions): Promise<FileInfo> {
        return this.write(path, data, options);
    }

    public async writeText(path: string, text: string, options?: FsWriteOptions): Promise<FileInfo> {
        return this.write(path, textEncoder.encode(text), options);
    }

    public async mkdir(path: string, options?: FsMkdirOptions): Promise<FileInfo> {
        const clean = checkAbsPath(path);
        const req: FsMkdirRequest = {
            path: clean,
            createParents: options?.createParents ?? true,
            mode: options?.mode ?? 0,
        };
        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            const session = await this.manager.getSession(this.sandboxId, this.replica, {
                forceRefresh: attempt > 0,
                staleToken,
            });
            try {
                const resp = await new Promise<FsMkdirResponse>((resolve, reject) => {
                    session.client.FsMkdir(req, session.metadata, (err, res) => {
                        if (err) {
                            reject(err);
                        } else {
                            resolve(res ?? {});
                        }
                    });
                });
                return fileInfoFromProto(resp.info);
            } catch (err) {
                if (isGrpcAuthError(err)) {
                    this.manager.invalidate(this.sandboxId, this.replica, session.credentials.token);
                    if (attempt === 0) {
                        staleToken = session.credentials.token;
                        continue;
                    }
                }
                throw fromGrpcError(err);
            }
        }
        throw new SandboxStreamError("unauthenticated", "authentication failed after session refresh");
    }

    public async remove(path: string, options?: FsRemoveOptions): Promise<void> {
        const clean = checkAbsPath(path);
        const req: FsRemoveRequest = {
            path: clean,
            recursive: options?.recursive ?? false,
        };
        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            const session = await this.manager.getSession(this.sandboxId, this.replica, {
                forceRefresh: attempt > 0,
                staleToken,
            });
            try {
                await new Promise<void>((resolve, reject) => {
                    session.client.FsRemove(req, session.metadata, (err) => {
                        if (err) {
                            reject(err);
                        } else {
                            resolve();
                        }
                    });
                });
                return;
            } catch (err) {
                if (isGrpcAuthError(err)) {
                    this.manager.invalidate(this.sandboxId, this.replica, session.credentials.token);
                    if (attempt === 0) {
                        staleToken = session.credentials.token;
                        continue;
                    }
                }
                throw fromGrpcError(err);
            }
        }
        throw new SandboxStreamError("unauthenticated", "authentication failed after session refresh");
    }

    public async rename(oldPath: string, newPath: string): Promise<FileInfo | undefined> {
        const cleanOld = checkAbsPath(oldPath);
        const cleanNew = checkAbsPath(newPath);
        const req: FsRenameRequest = { oldPath: cleanOld, newPath: cleanNew };
        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            const session = await this.manager.getSession(this.sandboxId, this.replica, {
                forceRefresh: attempt > 0,
                staleToken,
            });
            try {
                const resp = await new Promise<FsRenameResponse>((resolve, reject) => {
                    session.client.FsRename(req, session.metadata, (err, res) => {
                        if (err) {
                            reject(err);
                        } else {
                            resolve(res ?? {});
                        }
                    });
                });
                return resp.info ? fileInfoFromProto(resp.info) : undefined;
            } catch (err) {
                if (isGrpcAuthError(err)) {
                    this.manager.invalidate(this.sandboxId, this.replica, session.credentials.token);
                    if (attempt === 0) {
                        staleToken = session.credentials.token;
                        continue;
                    }
                }
                if (isGrpcUnimplementedError(err) && this.execFallback) {
                    const existingTarget = await this.stat(cleanNew).catch(() => undefined);
                    if (existingTarget?.isDir) {
                        throw new SandboxStreamError(
                            "failed_precondition",
                            `cannot rename ${cleanOld} onto existing directory ${cleanNew}`,
                        );
                    }
                    const res = await this.execFallback(["mv", "--", cleanOld, cleanNew]);
                    if (res.exitCode !== 0) {
                        const detail = textDecoder.decode(res.stderr).trim();
                        const code = detail.toLowerCase().includes("no such file") ? "not_found" : "invalid_argument";
                        throw new SandboxStreamError(
                            code,
                            detail || `mv ${cleanOld} ${cleanNew} exited ${res.exitCode}`,
                        );
                    }
                    try {
                        return await this.stat(cleanNew);
                    } catch {
                        return undefined;
                    }
                }
                throw fromGrpcError(err);
            }
        }
        throw new SandboxStreamError("unauthenticated", "authentication failed after session refresh");
    }

    public async *watch(path: string, options?: FsWatchOptions): AsyncGenerator<FileWatchEvent> {
        const clean = checkAbsPath(path);
        const timeoutSeconds = options?.timeoutSeconds ?? 0;
        if (timeoutSeconds < 0) {
            throw new Error("timeoutSeconds must be >= 0");
        }
        const enumFilter: number[] = [];
        if (options?.filter) {
            for (const item of options.filter) {
                const key = item.trim().toLowerCase();
                const val = STR_TO_WATCH_EVENT[key];
                if (val === undefined) {
                    throw new Error(
                        `unknown watch filter ${JSON.stringify(item)}; expected one of ${Object.keys(STR_TO_WATCH_EVENT).sort().join(", ")}`,
                    );
                }
                enumFilter.push(val);
            }
        }

        const req: FsWatchRequest = {
            path: clean,
            recursive: options?.recursive ?? false,
            filter: enumFilter,
            timeoutSeconds: timeoutSeconds > 0 ? Math.ceil(timeoutSeconds) : 0,
        };

        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            const session = await this.manager.getSession(this.sandboxId, this.replica, {
                forceRefresh: attempt > 0,
                staleToken,
            });
            const call = session.client.FsWatch(req, session.metadata);
            const buffer: FileWatchEvent[] = [];
            let ended = false;
            let streamErr: unknown;
            let waiter: (() => void) | undefined;
            const notify = (): void => {
                const w = waiter;
                waiter = undefined;
                if (w) {
                    w();
                }
            };

            call.on("data", (ev: FsWatchEventProto) => {
                buffer.push(watchEventFromProto(ev));
                notify();
            });
            call.on("error", (err: unknown) => {
                streamErr = err;
                ended = true;
                notify();
            });
            call.on("end", () => {
                ended = true;
                notify();
            });

            const onAbort = (): void => {
                try {
                    call.cancel();
                } catch {
                    // ignore
                }
            };
            if (options?.signal) {
                if (options.signal.aborted) {
                    onAbort();
                } else {
                    options.signal.addEventListener("abort", onAbort, { once: true });
                }
            }

            let yieldedAny = false;
            let shouldRetry = false;
            try {
                while (true) {
                    while (buffer.length > 0) {
                        yieldedAny = true;
                        yield buffer.shift() as FileWatchEvent;
                    }
                    if (ended) {
                        if (streamErr !== undefined) {
                            if (isGrpcAuthError(streamErr)) {
                                this.manager.invalidate(this.sandboxId, this.replica, session.credentials.token);
                                if (attempt === 0 && !yieldedAny) {
                                    staleToken = session.credentials.token;
                                    shouldRetry = true;
                                    break;
                                }
                            }
                            if (options?.signal?.aborted) {
                                return;
                            }
                            throw fromGrpcError(streamErr);
                        }
                        return;
                    }
                    await new Promise<void>((resolve) => {
                        waiter = resolve;
                    });
                }
            } finally {
                if (options?.signal) {
                    options.signal.removeEventListener("abort", onAbort);
                }
                try {
                    call.cancel();
                } catch {
                    // ignore
                }
            }
            if (!shouldRetry) {
                return;
            }
        }
    }

    public async open(path: string, mode: FileOpenMode = "r", options?: FileOpenOptions): Promise<SandboxFile> {
        return new SandboxFile(this, path, mode, options);
    }
}

export function createSandboxFilesystem(
    manager: SandboxSessionManager,
    sandboxId: string,
    replica = 0,
    execFallback?: ExecFallbackFn,
): SandboxFilesystem {
    return createSandboxFilesystemImpl(manager, sandboxId, replica, execFallback);
}

Object.defineProperty(SandboxFilesystem.prototype, Symbol.for("nodejs.util.inspect.custom"), {
    value(this: SandboxFilesystem): string {
        return this.toString();
    },
    enumerable: false,
    configurable: true,
});
