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
import type { ActiveSession, GetSessionOptions, SandboxSessionManager } from "./session.js";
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

export interface FsCallOptions {
    timeoutSeconds?: number;
    signal?: AbortSignal;
}

export interface FsStatOptions extends FsCallOptions {}

export interface FsListOptions extends FsCallOptions {
    recursive?: boolean;
    maxEntries?: number;
}

export interface FsReadOptions extends FsCallOptions {
    offset?: number;
    length?: number;
}

export interface FsWriteOptions extends FsCallOptions {
    createParents?: boolean;
    mode?: number;
    append?: boolean;
    atomic?: boolean;
}

export interface FsMkdirOptions extends FsCallOptions {
    createParents?: boolean;
    mode?: number;
}

export interface FsRemoveOptions extends FsCallOptions {
    recursive?: boolean;
}

export interface FsRenameOptions extends FsCallOptions {}

export interface FsWatchOptions {
    recursive?: boolean;
    filter?: readonly string[];
    timeoutSeconds?: number;
    signal?: AbortSignal;
}

function resolveFsDeadlineMs(options?: FsCallOptions): number | undefined {
    const timeoutSeconds = options?.timeoutSeconds;
    if (timeoutSeconds === undefined) {
        return undefined;
    }
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || Math.ceil(timeoutSeconds) > 0xffffffff) {
        throw new Error(`timeoutSeconds must be a positive number <= ${0xffffffff}`);
    }
    return Date.now() + timeoutSeconds * 1000;
}

function makeGrpcCallOptions(deadlineMs: number | undefined): { deadline: Date } | undefined {
    if (deadlineMs === undefined) {
        return undefined;
    }
    if (Date.now() >= deadlineMs) {
        throw new SandboxStreamError("timeout", "filesystem operation timed out");
    }
    return { deadline: new Date(deadlineMs) };
}

function attachFsCallLifecycle(
    call: { cancel(): void },
    manager: SandboxSessionManager,
    generation: number | undefined,
    signal: AbortSignal | undefined,
): () => void {
    const untrack = typeof manager.trackCall === "function" ? manager.trackCall(call, generation) : () => {};
    const onAbort = (): void => {
        try {
            call.cancel();
        } catch {
            // ignore
        }
    };
    if (signal) {
        if (signal.aborted) {
            onAbort();
        } else {
            signal.addEventListener("abort", onAbort, { once: true });
        }
    }
    return () => {
        if (signal) {
            signal.removeEventListener("abort", onAbort);
        }
        untrack();
    };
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
            // Not `instanceof`, which refuses a Uint8Array of another realm.
            if (!ArrayBuffer.isView(data)) {
                throw new TypeError(`binary file write() requires Uint8Array, not ${typeof data}`);
            }
            this.writeChunks.push(new Uint8Array(data));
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

export type ExecFallbackFn = (
    argv: readonly string[],
    options?: FsCallOptions,
) => Promise<{ exitCode: number; stderr: Uint8Array; timedOut?: boolean }>;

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

    private async withDeadlineSignal<T>(
        deadlineMs: number | undefined,
        signal: AbortSignal | undefined,
        timeoutMessage: string,
        fn: (effectiveSignal: AbortSignal | undefined, remainingMs: number | undefined) => Promise<T>,
    ): Promise<T> {
        if (deadlineMs === undefined) {
            return fn(signal, undefined);
        }
        const initialRemaining = deadlineMs - Date.now();
        if (initialRemaining <= 0) {
            throw new SandboxStreamError("timeout", timeoutMessage);
        }
        const controller = new AbortController();
        const cancel = (): void => controller.abort();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const arm = (): void => {
            const remaining = deadlineMs - Date.now();
            if (remaining <= 0) {
                timedOut = true;
                controller.abort();
                return;
            }
            // JS timers overflow above 2^31-1 ms, while the API accepts uint32 seconds.
            timer = setTimeout(arm, Math.min(Math.ceil(remaining), 0x7fffffff));
        };
        if (signal?.aborted) {
            controller.abort();
        } else {
            signal?.addEventListener("abort", cancel, { once: true });
        }
        arm();
        try {
            return await fn(controller.signal, deadlineMs - Date.now());
        } catch (err) {
            if (timedOut) {
                throw new SandboxStreamError("timeout", timeoutMessage);
            }
            throw err;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", cancel);
        }
    }

    // Cancel only this caller's wait. Other callers can share the same session mint.
    private async sessionForCall(deadlineMs: number | undefined, options: GetSessionOptions): Promise<ActiveSession> {
        return this.withDeadlineSignal(deadlineMs, options.signal, "filesystem operation timed out", (effSignal) =>
            this.manager.getSession(this.sandboxId, this.replica, {
                ...options,
                signal: effSignal,
            }),
        );
    }

    public async stat(path: string, options?: FsStatOptions): Promise<FileInfo> {
        const clean = checkAbsPath(path);
        const signal = options?.signal;
        const deadlineMs = resolveFsDeadlineMs(options);
        const req: FsStatRequest = { path: clean };
        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            if (signal?.aborted) {
                throw new SandboxStreamError("cancelled", "filesystem stat aborted");
            }
            const session = await this.sessionForCall(deadlineMs, { forceRefresh: attempt > 0, staleToken, signal });
            const callOpts = makeGrpcCallOptions(deadlineMs);
            try {
                const resp = await new Promise<FsStatResponse>((resolve, reject) => {
                    let cleanup: (() => void) | undefined;
                    const cb = (err: unknown, res?: FsStatResponse): void => {
                        cleanup?.();
                        if (err) {
                            reject(err);
                        } else {
                            resolve(res ?? {});
                        }
                    };
                    const call = callOpts
                        ? session.client.FsStat(req, session.metadata, callOpts, cb)
                        : session.client.FsStat(req, session.metadata, cb);
                    cleanup = attachFsCallLifecycle(call, this.manager, session.generation, signal);
                });
                return fileInfoFromProto(resp.info);
            } catch (err) {
                if (signal?.aborted) {
                    throw new SandboxStreamError("cancelled", "filesystem stat aborted");
                }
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

    public async exists(path: string, options?: FsStatOptions): Promise<boolean> {
        try {
            await this.stat(path, options);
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
        const signal = options?.signal;
        const deadlineMs = resolveFsDeadlineMs(options);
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
            if (signal?.aborted) {
                throw new SandboxStreamError("cancelled", "filesystem list aborted");
            }
            const session = await this.sessionForCall(deadlineMs, { forceRefresh: attempt > 0, staleToken, signal });
            const callOpts = makeGrpcCallOptions(deadlineMs);
            const entries: FileInfo[] = [];
            try {
                await new Promise<void>((resolve, reject) => {
                    const call = callOpts
                        ? session.client.FsList(req, session.metadata, callOpts)
                        : session.client.FsList(req, session.metadata);
                    const cleanup = attachFsCallLifecycle(call, this.manager, session.generation, signal);
                    call.on("data", (chunk: FsListChunk) => {
                        for (const entry of chunk.entries) {
                            entries.push(fileInfoFromProto(entry));
                        }
                    });
                    call.on("error", (err: unknown) => {
                        cleanup();
                        reject(err);
                    });
                    call.on("end", () => {
                        cleanup();
                        resolve();
                    });
                });
                return entries;
            } catch (err) {
                if (signal?.aborted) {
                    throw new SandboxStreamError("cancelled", "filesystem list aborted");
                }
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
        const signal = options?.signal;
        const deadlineMs = resolveFsDeadlineMs(options);
        const offset = options?.offset ?? 0;
        const length = options?.length ?? 0;
        if (offset < 0 || length < 0) {
            throw new Error("offset and length must be >= 0");
        }
        const req: FsReadRequest = { path: clean, offset, length };
        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            if (signal?.aborted) {
                throw new SandboxStreamError("cancelled", "filesystem read aborted");
            }
            const session = await this.sessionForCall(deadlineMs, { forceRefresh: attempt > 0, staleToken, signal });
            const callOpts = makeGrpcCallOptions(deadlineMs);
            const chunks: Uint8Array[] = [];
            try {
                await new Promise<void>((resolve, reject) => {
                    const call = callOpts
                        ? session.client.FsRead(req, session.metadata, callOpts)
                        : session.client.FsRead(req, session.metadata);
                    const cleanup = attachFsCallLifecycle(call, this.manager, session.generation, signal);
                    call.on("data", (chunk: FsReadChunk) => {
                        if (chunk.data.length > 0) {
                            chunks.push(chunk.data);
                        }
                    });
                    call.on("error", (err: unknown) => {
                        cleanup();
                        reject(err);
                    });
                    call.on("end", () => {
                        cleanup();
                        resolve();
                    });
                });
                return concatUint8Arrays(chunks);
            } catch (err) {
                if (signal?.aborted) {
                    throw new SandboxStreamError("cancelled", "filesystem read aborted");
                }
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

    public async readText(path: string, options?: FsReadOptions): Promise<string> {
        const raw = await this.read(path, options);
        return textDecoder.decode(raw);
    }

    public async write(path: string, data: Uint8Array | string, options?: FsWriteOptions): Promise<FileInfo> {
        const clean = checkAbsPath(path);
        const signal = options?.signal;
        const deadlineMs = resolveFsDeadlineMs(options);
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
            if (signal?.aborted) {
                throw new SandboxStreamError("cancelled", "filesystem write aborted");
            }
            const session = await this.sessionForCall(deadlineMs, { forceRefresh: attempt > 0, staleToken, signal });
            const callOpts = makeGrpcCallOptions(deadlineMs);
            try {
                const resp = await new Promise<FsWriteResponse>((resolve, reject) => {
                    let settled = false;
                    let cleanup: (() => void) | undefined;
                    const done = (fn: () => void): void => {
                        if (!settled) {
                            settled = true;
                            cleanup?.();
                            fn();
                        }
                    };
                    const cb = (err: unknown, res?: FsWriteResponse): void => {
                        if (err) {
                            done(() => reject(err));
                        } else {
                            done(() => resolve(res ?? { bytesWritten: raw.length }));
                        }
                    };
                    const call = callOpts
                        ? session.client.FsWrite(session.metadata, callOpts, cb)
                        : session.client.FsWrite(session.metadata, cb);
                    cleanup = attachFsCallLifecycle(call, this.manager, session.generation, signal);
                    call.on("error", (err) => {
                        done(() => reject(err));
                    });
                    (async () => {
                        try {
                            if (settled || signal?.aborted) {
                                return;
                            }
                            const headerFrame: FsWriteChunk = { frame: "header", header };
                            await writeGrpcFrame(call, headerFrame);
                            for (let offset = 0; offset < raw.length; offset += FS_WRITE_CHUNK_SIZE) {
                                if (settled || signal?.aborted) {
                                    return;
                                }
                                const slice = raw.subarray(offset, Math.min(offset + FS_WRITE_CHUNK_SIZE, raw.length));
                                await writeGrpcFrame(call, { frame: "data", data: slice });
                            }
                            if (settled || signal?.aborted) {
                                return;
                            }
                            await writeGrpcFrame(call, { frame: "finish", finish: true });
                            if (settled || signal?.aborted) {
                                return;
                            }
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
                if (signal?.aborted) {
                    throw new SandboxStreamError("cancelled", "filesystem write aborted");
                }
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
        const signal = options?.signal;
        const deadlineMs = resolveFsDeadlineMs(options);
        const req: FsMkdirRequest = {
            path: clean,
            createParents: options?.createParents ?? true,
            mode: options?.mode ?? 0,
        };
        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            if (signal?.aborted) {
                throw new SandboxStreamError("cancelled", "filesystem mkdir aborted");
            }
            const session = await this.sessionForCall(deadlineMs, { forceRefresh: attempt > 0, staleToken, signal });
            const callOpts = makeGrpcCallOptions(deadlineMs);
            try {
                const resp = await new Promise<FsMkdirResponse>((resolve, reject) => {
                    let cleanup: (() => void) | undefined;
                    const cb = (err: unknown, res?: FsMkdirResponse): void => {
                        cleanup?.();
                        if (err) {
                            reject(err);
                        } else {
                            resolve(res ?? {});
                        }
                    };
                    const call = callOpts
                        ? session.client.FsMkdir(req, session.metadata, callOpts, cb)
                        : session.client.FsMkdir(req, session.metadata, cb);
                    cleanup = attachFsCallLifecycle(call, this.manager, session.generation, signal);
                });
                return fileInfoFromProto(resp.info);
            } catch (err) {
                if (signal?.aborted) {
                    throw new SandboxStreamError("cancelled", "filesystem mkdir aborted");
                }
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
        const signal = options?.signal;
        const deadlineMs = resolveFsDeadlineMs(options);
        const req: FsRemoveRequest = {
            path: clean,
            recursive: options?.recursive ?? false,
        };
        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            if (signal?.aborted) {
                throw new SandboxStreamError("cancelled", "filesystem remove aborted");
            }
            const session = await this.sessionForCall(deadlineMs, { forceRefresh: attempt > 0, staleToken, signal });
            const callOpts = makeGrpcCallOptions(deadlineMs);
            try {
                await new Promise<void>((resolve, reject) => {
                    let cleanup: (() => void) | undefined;
                    const cb = (err: unknown): void => {
                        cleanup?.();
                        if (err) {
                            reject(err);
                        } else {
                            resolve();
                        }
                    };
                    const call = callOpts
                        ? session.client.FsRemove(req, session.metadata, callOpts, cb)
                        : session.client.FsRemove(req, session.metadata, cb);
                    cleanup = attachFsCallLifecycle(call, this.manager, session.generation, signal);
                });
                return;
            } catch (err) {
                if (signal?.aborted) {
                    throw new SandboxStreamError("cancelled", "filesystem remove aborted");
                }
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

    public async rename(oldPath: string, newPath: string, options?: FsRenameOptions): Promise<FileInfo | undefined> {
        const cleanOld = checkAbsPath(oldPath);
        const cleanNew = checkAbsPath(newPath);
        const signal = options?.signal;
        const deadlineMs = resolveFsDeadlineMs(options);
        const req: FsRenameRequest = { oldPath: cleanOld, newPath: cleanNew };
        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            if (signal?.aborted) {
                throw new SandboxStreamError("cancelled", "filesystem rename aborted");
            }
            const session = await this.sessionForCall(deadlineMs, { forceRefresh: attempt > 0, staleToken, signal });
            const callOpts = makeGrpcCallOptions(deadlineMs);
            try {
                const resp = await new Promise<FsRenameResponse>((resolve, reject) => {
                    let cleanup: (() => void) | undefined;
                    const cb = (err: unknown, res?: FsRenameResponse): void => {
                        cleanup?.();
                        if (err) {
                            reject(err);
                        } else {
                            resolve(res ?? {});
                        }
                    };
                    const call = callOpts
                        ? session.client.FsRename(req, session.metadata, callOpts, cb)
                        : session.client.FsRename(req, session.metadata, cb);
                    cleanup = attachFsCallLifecycle(call, this.manager, session.generation, signal);
                });
                return resp.info ? fileInfoFromProto(resp.info) : undefined;
            } catch (err) {
                if (signal?.aborted) {
                    throw new SandboxStreamError("cancelled", "filesystem rename aborted");
                }
                if (isGrpcAuthError(err)) {
                    this.manager.invalidate(this.sandboxId, this.replica, session.credentials.token);
                    if (attempt === 0) {
                        staleToken = session.credentials.token;
                        continue;
                    }
                }
                if (isGrpcUnimplementedError(err) && this.execFallback) {
                    const execFallback = this.execFallback;
                    const timeoutMsg = `rename ${cleanOld} to ${cleanNew} timed out`;
                    const res = await this.withDeadlineSignal(
                        deadlineMs,
                        signal,
                        timeoutMsg,
                        (effSignal, remainingMs) => {
                            if (remainingMs !== undefined && remainingMs <= 0) {
                                throw new SandboxStreamError("timeout", timeoutMsg);
                            }
                            return execFallback(
                                [
                                    "sh",
                                    "-c",
                                    'if [ -d "$2" ]; then exit 3; fi; exec mv -- "$1" "$2"',
                                    "_",
                                    cleanOld,
                                    cleanNew,
                                ],
                                {
                                    signal: effSignal,
                                    timeoutSeconds: remainingMs !== undefined ? remainingMs / 1000 : undefined,
                                },
                            );
                        },
                    );
                    if (res.timedOut || res.exitCode === 124) {
                        throw new SandboxStreamError("timeout", timeoutMsg);
                    }
                    if (res.exitCode === 3) {
                        throw new SandboxStreamError(
                            "failed_precondition",
                            `cannot rename ${cleanOld} onto existing directory ${cleanNew}`,
                        );
                    }
                    if (res.exitCode !== 0) {
                        const detail = textDecoder.decode(res.stderr).trim();
                        const code = detail.toLowerCase().includes("no such file") ? "not_found" : "invalid_argument";
                        throw new SandboxStreamError(
                            code,
                            detail || `mv ${cleanOld} ${cleanNew} exited ${res.exitCode}`,
                        );
                    }
                    const statRemainingMs = deadlineMs !== undefined ? deadlineMs - Date.now() : undefined;
                    if (statRemainingMs !== undefined && statRemainingMs <= 0) {
                        return undefined;
                    }
                    try {
                        return await this.stat(cleanNew, {
                            signal,
                            timeoutSeconds: statRemainingMs !== undefined ? statRemainingMs / 1000 : undefined,
                        });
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
        if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0 || Math.ceil(timeoutSeconds) > 0xffffffff) {
            throw new Error(`timeoutSeconds must be >= 0 and <= ${0xffffffff}`);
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
                signal: options?.signal,
            });
            const call = session.client.FsWatch(req, session.metadata);
            const untrack =
                typeof this.manager.trackCall === "function"
                    ? this.manager.trackCall(call, session.generation)
                    : () => {};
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
                untrack();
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
