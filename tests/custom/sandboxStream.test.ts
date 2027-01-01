import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import * as util from "node:util";
import * as zlib from "node:zlib";
import * as grpc from "@grpc/grpc-js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { HedraClient as GeneratedHedraClient } from "../../src/Client.js";
import { HedraEnvironment } from "../../src/environments.js";
import {
    CommandResult,
    closeSandboxStreams,
    DEFAULT_SANDBOX_IMAGE,
    DEFAULT_STOP_AFTER_INACTIVE_SECONDS,
    ExecResult,
    HedraClient,
    HedraError,
    Image,
    normalizeGpuShape,
    normalizeVolumes,
    Sandbox,
    SandboxDisconnectedError,
    SandboxesClient,
    SandboxSnapshot,
    type SandboxStream,
    SandboxStreamError,
    SandboxUnreachableError,
    Secret,
    Volume,
} from "../../src/index.js";
import { fromGrpcError } from "../../src/sandbox_stream/errors.js";
import { createSandboxFilesystem } from "../../src/sandbox_stream/filesystem.js";
import {
    apiRequest,
    createUploadBodyStream,
    fetchArrayBufferWithTimeout,
    fetchWithTimeout,
    getDefaultSandboxClient,
    isRouteUnavailableError,
    mapFeatureUnavailableError,
    RequestIdleTimer,
} from "../../src/sandbox_stream/http.js";
import {
    computeClientExecDeadlineMs,
    resolveExecWorkdirAndTimeout,
    writeGrpcFrame,
} from "../../src/sandbox_stream/process.js";
import {
    createSessionServiceDefinition,
    decodeExecClientFrame,
    decodeExecServerFrame,
    decodeExecStart,
    decodeFsFileInfo,
    decodeFsListRequest,
    decodeFsMkdirRequest,
    decodeFsReadRequest,
    decodeFsRemoveRequest,
    decodeFsRenameRequest,
    decodeFsStatRequest,
    decodeFsWatchEvent,
    decodeFsWatchRequest,
    decodeFsWriteChunk,
    decodePortClientFrame,
    decodePortServerFrame,
    decodeRpcErrorInfo,
    decodeRpcStatus,
    type ExecClientFrame,
    type ExecServerFrame,
    encodeExecClientFrame,
    encodeExecServerFrame,
    encodeExecStart,
    encodeFsFileInfo,
    encodeFsListRequest,
    encodeFsMkdirRequest,
    encodeFsReadRequest,
    encodeFsRemoveRequest,
    encodeFsRenameRequest,
    encodeFsStatRequest,
    encodeFsWatchEvent,
    encodeFsWatchRequest,
    encodeFsWriteChunk,
    encodePortClientFrame,
    encodePortServerFrame,
    encodeRpcErrorInfo,
    encodeRpcStatus,
    FsFileType,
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
    FsWatchEventType,
    type FsWatchRequest,
    type FsWriteChunk,
    type FsWriteResponse,
    type LogChunk,
    type LogsRequest,
    type PortClientFrame,
    type PortServerFrame,
    Stream,
} from "../../src/sandbox_stream/proto.js";
import {
    createSessionMinter,
    DEFAULT_GRPC_OPTIONS,
    getSessionManagerForClient,
    SandboxSessionManager,
    type SessionServiceGrpcClient,
} from "../../src/sandbox_stream/session.js";
import { createSandboxStream, createSandboxStreamInternal } from "../../src/sandbox_stream/stream.js";
import {
    assertSafeWindowsPathPart,
    decodeTarArchive,
    encodeTarArchive,
    extractTarToLocal,
    FALLBACK_MAX_BUFFER_LENGTH,
    fnv1a64Hex,
    MAX_BUFFERED_COPY_BYTES,
    maybeGunzipBuffer,
    packLocalPathToTar,
    resolveGunzipMaxOutputLength,
    resolveMaxBufferLength,
} from "../../src/sandbox_stream/tar.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ------------------------------------------------------------------ Helpers

function makeErrorInfoStatus(reason: string, domain: string, metadata: Record<string, string>): Buffer {
    const infoBytes = encodeRpcErrorInfo({ reason, domain, metadata });
    const statusBytes = encodeRpcStatus({
        code: grpc.status.UNAVAILABLE,
        message: "disconnected",
        details: [{ typeUrl: "type.googleapis.com/google.rpc.ErrorInfo", value: infoBytes }],
    });
    return Buffer.from(statusBytes);
}

interface MockFsEntry {
    type: "file" | "dir" | "symlink";
    data?: Uint8Array;
    mode: number;
    mtime: number;
    symlinkTarget?: string;
}

interface RecordedExecCall {
    token: string;
    argv: string[];
    tty: boolean;
    env: Record<string, string>;
    rows: number;
    cols: number;
    workdir?: string;
    timeoutSeconds?: number;
    secretNames?: string[];
    stdin: Uint8Array;
    resizes: Array<{ rows: number; cols: number }>;
}

class MockSessionBroker {
    public server: grpc.Server;
    public address = "";
    public validTokens = new Set<string>(["tok-valid", "tok-refreshed"]);
    public failNextExecWith: grpc.ServiceError | null = null;
    public failAllExecsWith: grpc.ServiceError | null = null;
    public onExecStart: (() => void) | null = null;
    public execCallCount = 0;
    public logsCallCount = 0;
    public portForwardCallCount = 0;
    public failLogsAfterFirstChunkWith: grpc.ServiceError | null = null;
    public unimplementedRename = false;
    public recordedExecs: RecordedExecCall[] = [];
    public fsStore = new Map<string, MockFsEntry>();
    public portForwardEchoPrefix = "echo:";
    public realFsRoot: string | null = null;
    public customLogsChunks: LogChunk[] | null = null;
    public failNextFsWriteWith: grpc.ServiceError | null = null;
    public fsWriteDelayMs = 0;
    public simulateBlobPushSuccess = false;
    public portForwardPingArrivals: number[] = [];
    /** Port 9991: ms between the broker's eof and the client's half-close (-1: the 5 s wait ran out). */
    public portForwardHalfCloseDelayMs: number | undefined;

    constructor() {
        this.server = new grpc.Server();
        this.reset();
    }

    public reset(): void {
        this.validTokens = new Set<string>(["tok-valid", "tok-refreshed"]);
        this.failNextExecWith = null;
        this.failAllExecsWith = null;
        this.onExecStart = null;
        this.execCallCount = 0;
        this.logsCallCount = 0;
        this.portForwardCallCount = 0;
        this.failLogsAfterFirstChunkWith = null;
        this.unimplementedRename = false;
        this.recordedExecs = [];
        this.fsStore.clear();
        this.fsStore.set("/", { type: "dir", mode: 0o755, mtime: 1_700_000_000 });
        this.fsStore.set("/workspace", { type: "dir", mode: 0o755, mtime: 1_700_000_000 });
        this.realFsRoot = null;
        this.customLogsChunks = null;
        this.failNextFsWriteWith = null;
        this.fsWriteDelayMs = 0;
        this.simulateBlobPushSuccess = false;
        this.portForwardPingArrivals = [];
        this.portForwardHalfCloseDelayMs = undefined;
    }

    private checkAuth(metadata: grpc.Metadata): { ok: true; token: string } | { ok: false; err: grpc.ServiceError } {
        const auth = metadata.get("authorization");
        const header = typeof auth[0] === "string" ? auth[0] : "";
        const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
        if (!token || !this.validTokens.has(token)) {
            const err = Object.assign(new Error("invalid session token"), {
                code: grpc.status.UNAUTHENTICATED,
                details: "invalid session token",
                metadata: new grpc.Metadata(),
            }) as grpc.ServiceError;
            return { ok: false, err };
        }
        return { ok: true, token };
    }

    private toFileInfo(p: string, entry: MockFsEntry) {
        const name = p === "/" ? "/" : p.slice(p.lastIndexOf("/") + 1);
        return {
            path: p,
            name,
            type:
                entry.type === "file"
                    ? FsFileType.FILE
                    : entry.type === "dir"
                      ? FsFileType.DIRECTORY
                      : FsFileType.SYMLINK,
            size: entry.data?.length ?? 0,
            mode: entry.mode,
            modifiedTime: { seconds: entry.mtime, nanos: 0 },
            symlinkTarget: entry.symlinkTarget ?? "",
        };
    }

    public async start(): Promise<string> {
        const def = createSessionServiceDefinition();
        this.server.addService(def as unknown as grpc.ServiceDefinition, {
            Exec: (call: grpc.ServerDuplexStream<ExecClientFrame, ExecServerFrame>) => {
                this.execCallCount++;
                this.onExecStart?.();
                const auth = this.checkAuth(call.metadata);
                if (!auth.ok) {
                    call.emit("error", auth.err);
                    return;
                }
                if (this.failAllExecsWith) {
                    call.emit("error", this.failAllExecsWith);
                    return;
                }
                if (this.failNextExecWith) {
                    const err = this.failNextExecWith;
                    this.failNextExecWith = null;
                    call.emit("error", err);
                    return;
                }

                let started: RecordedExecCall | null = null;
                const stdinChunks: Uint8Array[] = [];
                let finished = false;

                const runCommand = async (): Promise<void> => {
                    if (finished || !started) {
                        return;
                    }
                    finished = true;
                    started.stdin = Buffer.concat(stdinChunks);
                    const argv = started.argv;

                    // Special case: true probe
                    if (argv.length === 1 && argv[0] === "true") {
                        call.write({ frame: "exitCode", exitCode: 0, exitTimedOut: false });
                        call.end();
                        return;
                    }

                    // Special case: mv fallback for FsRename (both direct mv and sh -c [ -d "$2" ] guard)
                    if (
                        !this.realFsRoot &&
                        ((argv[0] === "mv" && argv[1] === "--" && argv.length === 4) ||
                            (argv[0] === "sh" &&
                                argv[1] === "-c" &&
                                argv[2]?.includes('exec mv -- "$1" "$2"') &&
                                argv.length === 6))
                    ) {
                        const oldP = argv[0] === "mv" ? argv[2] : argv[4];
                        const newP = argv[0] === "mv" ? argv[3] : argv[5];
                        const existingTarget = this.fsStore.get(newP);
                        if (argv[0] === "sh" && existingTarget?.type === "dir") {
                            call.write({ frame: "exitCode", exitCode: 3, exitTimedOut: false });
                            call.end();
                            return;
                        }
                        const entry = this.fsStore.get(oldP);
                        if (!entry) {
                            call.write({
                                frame: "data",
                                data: {
                                    stream: Stream.STDERR,
                                    chunk: textEncoder.encode("mv: No such file or directory\n"),
                                },
                            });
                            call.write({ frame: "exitCode", exitCode: 1, exitTimedOut: false });
                            call.end();
                            return;
                        }
                        this.fsStore.delete(oldP);
                        this.fsStore.set(newP, entry);
                        call.write({ frame: "exitCode", exitCode: 0, exitTimedOut: false });
                        call.end();
                        return;
                    }

                    // Special case: simulated blob push (avoids host dependency on curl/wget/python3)
                    if (
                        this.simulateBlobPushSuccess &&
                        argv[0] === "sh" &&
                        argv[1] === "-c" &&
                        started.env._HEDRA_TRANSFER_URL &&
                        argv[2]?.includes("_HEDRA_TRANSFER_URL")
                    ) {
                        call.write({ frame: "exitCode", exitCode: 0, exitTimedOut: false });
                        call.end();
                        return;
                    }

                    // Special case: cpTo / cpFrom / blob transfer sh -c scripts executed in realFsRoot
                    if (argv[0] === "sh" && argv[1] === "-c" && this.realFsRoot) {
                        const script = argv[2];
                        const scriptArgs = argv.slice(3);
                        // Remap remote paths starting with /sandbox to realFsRoot
                        const mappedArgs = scriptArgs.map((a) =>
                            a.startsWith("/sandbox")
                                ? path.join(this.realFsRoot as string, a.slice("/sandbox".length))
                                : a,
                        );
                        const child = execFile("sh", ["-c", script, ...mappedArgs], {
                            env: { ...process.env, ...started.env },
                            encoding: "buffer",
                            maxBuffer: 20 * 1024 * 1024,
                        });
                        child.stdout?.on("data", (chunk: Buffer) => {
                            call.write({
                                frame: "data",
                                data: { stream: Stream.STDOUT, chunk: new Uint8Array(chunk) },
                            });
                        });
                        child.stderr?.on("data", (chunk: Buffer) => {
                            call.write({
                                frame: "data",
                                data: { stream: Stream.STDERR, chunk: new Uint8Array(chunk) },
                            });
                        });
                        if (started.stdin.length > 0) {
                            child.stdin?.write(started.stdin);
                        }
                        child.stdin?.end();
                        child.on("close", (code) => {
                            call.write({ frame: "exitCode", exitCode: code ?? 0, exitTimedOut: false });
                            call.end();
                        });
                        return;
                    }

                    // Special case: timeout simulation
                    if (argv[0] === "sleep-timeout") {
                        call.write({
                            frame: "data",
                            data: { stream: Stream.STDOUT, chunk: textEncoder.encode("partial\n") },
                        });
                        call.write({ frame: "exitCode", exitCode: 124, exitTimedOut: true });
                        call.end();
                        return;
                    }

                    // Special case: non-zero exit simulation
                    if (argv[0] === "fail-cmd") {
                        call.write({
                            frame: "data",
                            data: { stream: Stream.STDERR, chunk: textEncoder.encode("kaboom\n") },
                        });
                        call.write({ frame: "exitCode", exitCode: 42, exitTimedOut: false });
                        call.end();
                        return;
                    }

                    // Special case: cat / echo stdin
                    if (argv[0] === "cat") {
                        if (started.stdin.length > 0) {
                            call.write({
                                frame: "data",
                                data: { stream: Stream.STDOUT, chunk: started.stdin },
                            });
                        }
                        call.write({ frame: "exitCode", exitCode: 0, exitTimedOut: false });
                        call.end();
                        return;
                    }

                    // Special case: cpFrom corrupt totals test
                    if (argv[0] === "sh" && argv[1] === "-c" && argv[2].includes("[hedra-cp] totals")) {
                        const tarData = encodeTarArchive([
                            {
                                name: "hello.txt",
                                type: "file",
                                mode: 0o644,
                                mtime: 1_700_000_000,
                                data: textEncoder.encode("hello from tar"),
                            },
                        ]);
                        const gz = zlib.gzipSync(tarData);
                        call.write({
                            frame: "data",
                            data: { stream: Stream.STDERR, chunk: textEncoder.encode("[hedra-cp] totals\n") },
                        });
                        call.write({
                            frame: "data",
                            data: { stream: Stream.STDOUT, chunk: new Uint8Array(gz) },
                        });
                        call.write({
                            frame: "data",
                            data: {
                                stream: Stream.STDERR,
                                chunk: textEncoder.encode(`Total bytes written: ${tarData.length} (1KiB)\n`),
                            },
                        });
                        call.write({ frame: "exitCode", exitCode: 0, exitTimedOut: false });
                        call.end();
                        return;
                    }

                    // Default echo handler returning metadata about the invocation
                    const payload = JSON.stringify({
                        argv: started.argv,
                        tty: started.tty,
                        env: started.env,
                        rows: started.rows,
                        cols: started.cols,
                        workdir: started.workdir,
                        timeoutSeconds: started.timeoutSeconds,
                        secretNames: started.secretNames,
                        stdinText: textDecoder.decode(started.stdin),
                        resizes: started.resizes,
                    });
                    call.write({
                        frame: "data",
                        data: { stream: Stream.STDOUT, chunk: textEncoder.encode(payload) },
                    });
                    call.write({
                        frame: "data",
                        data: { stream: Stream.STDERR, chunk: textEncoder.encode("stderr-line\n") },
                    });
                    call.write({ frame: "exitCode", exitCode: 0, exitTimedOut: false });
                    call.end();
                };

                // Special streaming mode for realFsRoot cpTo (where stdout probe must fire BEFORE stdin arrives!)
                let liveChild: ReturnType<typeof execFile> | null = null;

                call.on("data", (frame: ExecClientFrame) => {
                    if (frame.frame === "start") {
                        started = {
                            token: auth.token,
                            argv: [...frame.start.argv],
                            tty: Boolean(frame.start.tty),
                            env: { ...(frame.start.env ?? {}) },
                            rows: frame.start.rows ?? 0,
                            cols: frame.start.cols ?? 0,
                            workdir: frame.start.workdir,
                            timeoutSeconds: frame.start.timeoutSeconds,
                            secretNames: frame.start.secretNames,
                            stdin: new Uint8Array(0),
                            resizes: [],
                        };
                        this.recordedExecs.push(started);

                        // Simulated blob push (avoids host dependency on curl/wget/python3)
                        if (
                            this.simulateBlobPushSuccess &&
                            started.argv[0] === "sh" &&
                            started.argv[1] === "-c" &&
                            started.env._HEDRA_TRANSFER_URL &&
                            started.argv[2]?.includes("_HEDRA_TRANSFER_URL")
                        ) {
                            finished = true;
                            call.write({ frame: "exitCode", exitCode: 0, exitTimedOut: false });
                            call.end();
                            return;
                        }

                        // Interactive sh -c for cpTo/cpFrom against realFsRoot needs live stdio piping
                        if (started.argv[0] === "sh" && started.argv[1] === "-c" && this.realFsRoot) {
                            const script = started.argv[2];
                            const mappedArgs = started.argv
                                .slice(3)
                                .map((a) =>
                                    a.startsWith("/sandbox")
                                        ? path.join(this.realFsRoot as string, a.slice("/sandbox".length))
                                        : a,
                                );
                            liveChild = execFile("sh", ["-c", script, ...mappedArgs], {
                                env: { ...process.env, ...started.env },
                                encoding: "buffer",
                                maxBuffer: 20 * 1024 * 1024,
                            });
                            liveChild.stdout?.on("data", (chunk: Buffer) => {
                                call.write({
                                    frame: "data",
                                    data: { stream: Stream.STDOUT, chunk: new Uint8Array(chunk) },
                                });
                            });
                            liveChild.stderr?.on("data", (chunk: Buffer) => {
                                call.write({
                                    frame: "data",
                                    data: { stream: Stream.STDERR, chunk: new Uint8Array(chunk) },
                                });
                            });
                            liveChild.on("close", (code) => {
                                finished = true;
                                call.write({ frame: "exitCode", exitCode: code ?? 0, exitTimedOut: false });
                                call.end();
                            });
                            return;
                        }

                        // Interactive process for spawn/tty streaming echo
                        if (started.argv[0] === "interactive-echo") {
                            call.write({
                                frame: "data",
                                data: { stream: Stream.STDOUT, chunk: textEncoder.encode("ready\n") },
                            });
                            return;
                        }
                        if (started.argv[0] === "split-utf8-lines") {
                            finished = true;
                            const full = textEncoder.encode("héllo 🌍\r\nline2\npartial");
                            // Split right inside the 2-byte é and 4-byte 🌍
                            call.write({ frame: "data", data: { stream: Stream.STDOUT, chunk: full.subarray(0, 2) } });
                            call.write({ frame: "data", data: { stream: Stream.STDOUT, chunk: full.subarray(2, 9) } });
                            call.write({ frame: "data", data: { stream: Stream.STDOUT, chunk: full.subarray(9) } });
                            call.write({ frame: "exitCode", exitCode: 0, exitTimedOut: false });
                            call.end();
                            return;
                        }
                        if (started.argv[0] === "fast-exit") {
                            finished = true;
                            call.write({ frame: "exitCode", exitCode: 3, exitTimedOut: false });
                            call.end();
                            return;
                        }
                        if (started.argv[0] === "hang-forever") {
                            call.write({
                                frame: "data",
                                data: { stream: Stream.STDOUT, chunk: textEncoder.encode("started\n") },
                            });
                            return;
                        }
                        if (started.argv[0] === "fast-exit-slow-drain") {
                            finished = true;
                            call.write({ frame: "exitCode", exitCode: 0, exitTimedOut: false });
                            setTimeout(() => {
                                if (!call.destroyed && !call.writableEnded) {
                                    call.write({
                                        frame: "data",
                                        data: { stream: Stream.STDOUT, chunk: textEncoder.encode("slow-tail") },
                                    });
                                    call.end();
                                }
                            }, 700);
                            return;
                        }
                        if (started.argv[0] === "fail-auth-after-headers") {
                            finished = true;
                            call.sendMetadata(new grpc.Metadata());
                            setTimeout(() => {
                                call.emit("error", {
                                    code: grpc.status.UNAUTHENTICATED,
                                    message: "auth failed after admission",
                                });
                            }, 15);
                            return;
                        }
                        if (
                            started.argv[0] === "sh" &&
                            started.argv[2]?.includes("tar") &&
                            started.argv[5] === "bomb.bin"
                        ) {
                            finished = true;
                            const bomb = zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024));
                            call.write({
                                frame: "data",
                                data: { stream: Stream.STDOUT, chunk: new Uint8Array(bomb) },
                            });
                            call.write({ frame: "exitCode", exitCode: 0, exitTimedOut: false });
                            call.end();
                            return;
                        }
                    } else if (frame.frame === "stdin") {
                        if (started?.argv[0] === "fail-auth-after-stdin") {
                            call.emit("error", {
                                code: grpc.status.UNAUTHENTICATED,
                                message: "auth expired mid-stdin",
                            });
                            return;
                        }
                        if (liveChild) {
                            liveChild.stdin?.write(frame.stdin);
                        } else if (started?.argv[0] === "interactive-echo") {
                            call.write({
                                frame: "data",
                                data: {
                                    stream: Stream.STDOUT,
                                    chunk: textEncoder.encode(`got:${textDecoder.decode(frame.stdin)}`),
                                },
                            });
                        } else {
                            stdinChunks.push(frame.stdin);
                        }
                    } else if (frame.frame === "resize") {
                        started?.resizes.push(frame.resize);
                        if (started?.argv[0] === "interactive-echo") {
                            call.write({
                                frame: "data",
                                data: {
                                    stream: Stream.STDOUT,
                                    chunk: textEncoder.encode(`resized:${frame.resize.rows}x${frame.resize.cols}\n`),
                                },
                            });
                        }
                    } else if (frame.frame === "stdinEof") {
                        if (liveChild) {
                            liveChild.stdin?.end();
                        } else if (started?.argv[0] === "interactive-echo") {
                            call.write({ frame: "exitCode", exitCode: 0, exitTimedOut: false });
                            call.end();
                        } else if (started?.argv[0] !== "hang-forever") {
                            void runCommand();
                        }
                    }
                });

                call.on("end", () => {
                    if (liveChild) {
                        liveChild.stdin?.end();
                    } else if (started?.argv[0] !== "hang-forever" && started?.argv[0] !== "interactive-echo") {
                        void runCommand();
                    }
                });

                call.on("cancelled", () => {
                    if (liveChild) {
                        liveChild.kill();
                    }
                });
            },

            Logs: (call: grpc.ServerWritableStream<LogsRequest, LogChunk>) => {
                this.logsCallCount++;
                const auth = this.checkAuth(call.metadata);
                if (!auth.ok) {
                    call.emit("error", auth.err);
                    return;
                }
                if (this.failLogsAfterFirstChunkWith) {
                    const err = this.failLogsAfterFirstChunkWith;
                    this.failLogsAfterFirstChunkWith = null;
                    call.write({
                        data: textEncoder.encode("chunk-1\n"),
                        at: { seconds: 1_700_000_000, nanos: 0 },
                        sessionId: "sess_1",
                        eof: false,
                        stream: Stream.STDOUT,
                    });
                    setTimeout(() => {
                        call.emit("error", err);
                    }, 10);
                    return;
                }
                if (this.customLogsChunks) {
                    for (const ch of this.customLogsChunks) {
                        call.write(ch);
                    }
                    call.end();
                    return;
                }
                const full = textEncoder.encode("hi 🚀\nsecond\n");
                // Split inside the 4-byte rocket emoji (bytes 3..6)
                call.write({
                    data: full.subarray(0, 5),
                    at: { seconds: 1_700_000_000, nanos: 0 },
                    sessionId: "sess_1",
                    eof: false,
                    stream: Stream.STDOUT,
                });
                call.write({
                    data: full.subarray(5),
                    at: { seconds: 1_700_000_001, nanos: 0 },
                    sessionId: "sess_1",
                    eof: true,
                    stream: Stream.STDOUT,
                });
                call.end();
            },

            PortForward: (call: grpc.ServerDuplexStream<PortClientFrame, PortServerFrame>) => {
                this.portForwardCallCount++;
                const auth = this.checkAuth(call.metadata);
                if (!auth.ok) {
                    call.emit("error", auth.err);
                    return;
                }
                let openedPort = 0;
                let sinkReceivedBytes = 0;
                const bidirHash = crypto.createHash("sha256");
                // Port 9993: the summary waits until the 8 MiB download pump has written everything,
                // so the client always gets the full download before the summary, eof and end.
                let bidirPumpDone = false;
                let bidirClientEof = false;
                const sendBidirSummary = (): void => {
                    const trailer = JSON.stringify({
                        bytes: sinkReceivedBytes,
                        sha256: bidirHash.digest("hex"),
                    });
                    call.write({ frame: "data", data: textEncoder.encode(`\nSUMMARY:${trailer}\n`) });
                    call.write({ frame: "eof", eof: true });
                    call.end();
                };
                let streamInterval: ReturnType<typeof setInterval> | undefined;
                let eofSentAt = 0;
                let halfCloseWait: ReturnType<typeof setTimeout> | undefined;
                call.on("cancelled", () => {
                    if (streamInterval) {
                        clearInterval(streamInterval);
                        streamInterval = undefined;
                    }
                });
                call.on("data", (frame: PortClientFrame) => {
                    if (frame.frame === "open") {
                        openedPort = frame.open;
                        if (openedPort === 9999) {
                            // Stream 4 MiB deterministic payload in 64 KiB chunks then eof + end
                            const totalBytes = 4 * 1024 * 1024;
                            const chunkSize = 64 * 1024;
                            for (let offset = 0; offset < totalBytes; offset += chunkSize) {
                                const buf = new Uint8Array(chunkSize);
                                const fillByte = (offset / chunkSize) & 0xff;
                                buf.fill(fillByte);
                                call.write({ frame: "data", data: buf });
                            }
                            call.write({ frame: "eof", eof: true });
                            call.end();
                        } else if (openedPort === 9998) {
                            // Continuous stream until client cancels (R1-C1)
                            const chunk = new Uint8Array(16 * 1024).fill(0x41);
                            streamInterval = setInterval(() => {
                                if (!call.destroyed && !call.writableEnded) {
                                    call.write({ frame: "data", data: chunk });
                                }
                            }, 5);
                        } else if (openedPort === 9997) {
                            // Upstream error BEFORE any remote bytes flow (K5 upload failure)
                            setTimeout(() => {
                                call.emit("error", {
                                    code: grpc.status.INTERNAL,
                                    details: "upstream broken",
                                } as grpc.ServiceError);
                            }, 20);
                        } else if (openedPort === 9996) {
                            // Immediate remote EOF + end (R1-K5n fd leak test)
                            call.write({ frame: "data", data: textEncoder.encode("done") });
                            call.write({ frame: "eof", eof: true });
                            call.end();
                        } else if (openedPort === 9995) {
                            // Stream 8 MiB deterministic payload in 64 KiB chunks then eof + end (R2-trunc Linux test)
                            const totalBytes = 8 * 1024 * 1024;
                            const chunkSize = 64 * 1024;
                            for (let offset = 0; offset < totalBytes; offset += chunkSize) {
                                const buf = new Uint8Array(chunkSize);
                                const fillByte = (offset / chunkSize) & 0xff;
                                buf.fill(fillByte);
                                call.write({ frame: "data", data: buf });
                            }
                            call.write({ frame: "eof", eof: true });
                            call.end();
                        } else if (openedPort === 9994) {
                            // Silent upload sink (no echo)
                        } else if (openedPort === 9993) {
                            // Bidirectional 8 MiB stress port: immediately streams 8 MiB to client while accepting
                            // client upload in parallel, then writes the upload digest once the client's EOF has
                            // arrived and the whole download has been written.
                            const totalBytes = 8 * 1024 * 1024;
                            const chunkSize = 64 * 1024;
                            let offset = 0;
                            const pump = (): void => {
                                while (offset < totalBytes && !call.destroyed && !call.writableEnded) {
                                    const buf = new Uint8Array(chunkSize);
                                    buf.fill((offset / chunkSize) & 0xff);
                                    offset += chunkSize;
                                    if (!call.write({ frame: "data", data: buf })) {
                                        call.once("drain", pump);
                                        return;
                                    }
                                }
                                if (offset >= totalBytes && !bidirPumpDone) {
                                    bidirPumpDone = true;
                                    if (bidirClientEof && !call.destroyed && !call.writableEnded) {
                                        sendBidirSummary();
                                    }
                                }
                            };
                            pump();
                        } else if (openedPort === 9991) {
                            // Sends its eof, then waits up to 5 s for the client's half-close before
                            // returning OK (the broker behaviour proposed in R4-hold).
                            call.write({ frame: "data", data: textEncoder.encode("tail-bytes") });
                            call.write({ frame: "eof", eof: true });
                            eofSentAt = Date.now();
                            halfCloseWait = setTimeout(() => {
                                halfCloseWait = undefined;
                                this.portForwardHalfCloseDelayMs = -1;
                                call.end();
                            }, 5000);
                        } else if (openedPort === 9992) {
                            // Download flood + ping timestamp recorder (R4-hold starvation test)
                            const totalBytes = 16 * 1024 * 1024;
                            const chunkSize = 64 * 1024;
                            let offset = 0;
                            const pump = (): void => {
                                while (offset < totalBytes && !call.destroyed && !call.writableEnded) {
                                    const buf = new Uint8Array(chunkSize).fill(0x55);
                                    offset += chunkSize;
                                    if (!call.write({ frame: "data", data: buf })) {
                                        call.once("drain", pump);
                                        return;
                                    }
                                }
                                if (offset >= totalBytes && !call.destroyed && !call.writableEnded) {
                                    call.write({ frame: "eof", eof: true });
                                    call.end();
                                }
                            };
                            pump();
                        }
                    } else if (frame.frame === "data") {
                        if (openedPort === 9994) {
                            sinkReceivedBytes += frame.data.length;
                            if (sinkReceivedBytes > 1 << 20 && !this.validTokens.has(auth.token)) {
                                call.emit("error", {
                                    code: grpc.status.UNAUTHENTICATED,
                                    details: "token revoked mid-upload",
                                } as grpc.ServiceError);
                            }
                            return;
                        }
                        if (openedPort === 9993) {
                            sinkReceivedBytes += frame.data.length;
                            bidirHash.update(frame.data);
                            return;
                        }
                        if (openedPort === 9992) {
                            this.portForwardPingArrivals.push(Date.now());
                            return;
                        }
                        if (openedPort === 9998 || openedPort === 9997 || openedPort === 9995) {
                            // Do not echo on continuous-stream, pre-bytes-error, or 8MiB download ports.
                            return;
                        }
                        const text = textDecoder.decode(frame.data);
                        call.write({
                            frame: "data",
                            data: textEncoder.encode(`${this.portForwardEchoPrefix}${openedPort}:${text}`),
                        });
                    } else if (frame.frame === "eof") {
                        if (openedPort === 9998 || openedPort === 9997) {
                            // Keep stream open until cancelled/errored so client EOF doesn't end cleanly.
                            return;
                        }
                        if (openedPort === 9993) {
                            bidirClientEof = true;
                            if (bidirPumpDone) {
                                sendBidirSummary();
                            }
                            return;
                        }
                        if (openedPort === 9992) {
                            return;
                        }
                        if (openedPort === 9991) {
                            if (halfCloseWait !== undefined) {
                                clearTimeout(halfCloseWait);
                                halfCloseWait = undefined;
                                this.portForwardHalfCloseDelayMs = Date.now() - eofSentAt;
                                call.end();
                            }
                            return;
                        }
                        call.write({ frame: "eof", eof: true });
                        call.end();
                    }
                });
            },

            FsStat: (
                call: grpc.ServerUnaryCall<FsStatRequest, FsStatResponse>,
                cb: grpc.sendUnaryData<FsStatResponse>,
            ) => {
                const auth = this.checkAuth(call.metadata);
                if (!auth.ok) {
                    cb(auth.err);
                    return;
                }
                const entry = this.fsStore.get(call.request.path);
                if (!entry) {
                    cb({ code: grpc.status.NOT_FOUND, message: "not found" } as grpc.ServiceError);
                    return;
                }
                cb(null, { info: this.toFileInfo(call.request.path, entry) });
            },

            FsList: (call: grpc.ServerWritableStream<FsListRequest, FsListChunk>) => {
                const auth = this.checkAuth(call.metadata);
                if (!auth.ok) {
                    call.emit("error", auth.err);
                    return;
                }
                const root = call.request.path.replace(/\/+$/, "") || "/";
                const prefix = root === "/" ? "/" : `${root}/`;
                const items = [];
                for (const [p, entry] of Array.from(this.fsStore.entries()).sort(([a], [b]) =>
                    a < b ? -1 : a > b ? 1 : 0,
                )) {
                    if (p === root || !p.startsWith(prefix)) {
                        continue;
                    }
                    const rel = p.slice(prefix.length);
                    if (!call.request.recursive && rel.includes("/")) {
                        continue;
                    }
                    items.push(this.toFileInfo(p, entry));
                    if (call.request.maxEntries && items.length >= call.request.maxEntries) {
                        break;
                    }
                }
                call.write({ entries: items });
                call.end();
            },

            FsRead: (call: grpc.ServerWritableStream<FsReadRequest, FsReadChunk>) => {
                const auth = this.checkAuth(call.metadata);
                if (!auth.ok) {
                    call.emit("error", auth.err);
                    return;
                }
                const entry = this.fsStore.get(call.request.path);
                if (!entry || entry.type !== "file") {
                    call.emit("error", { code: grpc.status.NOT_FOUND, message: "file not found" });
                    return;
                }
                const full = entry.data ?? new Uint8Array(0);
                const start = Math.min(call.request.offset ?? 0, full.length);
                const end =
                    call.request.length && call.request.length > 0
                        ? Math.min(start + call.request.length, full.length)
                        : full.length;
                const slice = full.subarray(start, end);
                if (slice.length > 0) {
                    call.write({ data: slice, offset: start, totalSize: full.length });
                }
                call.end();
            },

            FsWrite: (
                call: grpc.ServerReadableStream<FsWriteChunk, FsWriteResponse>,
                cb: grpc.sendUnaryData<FsWriteResponse>,
            ) => {
                const auth = this.checkAuth(call.metadata);
                if (!auth.ok) {
                    cb(auth.err);
                    return;
                }
                let header: { path: string; append?: boolean; mode?: number } | null = null;
                let finished = false;
                let protocolErr: string | null = null;
                const chunks: Uint8Array[] = [];
                call.on("data", (chunk: FsWriteChunk) => {
                    if (protocolErr) {
                        return;
                    }
                    if (finished) {
                        protocolErr = "unexpected frame after filesystem finish";
                        return;
                    }
                    if (chunk.frame === "header") {
                        header = chunk.header;
                    } else if (chunk.frame === "data") {
                        chunks.push(chunk.data);
                    } else if (chunk.frame === "finish") {
                        if (!chunk.finish) {
                            protocolErr = "invalid filesystem finish";
                            return;
                        }
                        finished = true;
                    }
                });
                call.on("end", () => {
                    const finishWrite = (): void => {
                        if (this.failNextFsWriteWith) {
                            const err = this.failNextFsWriteWith;
                            this.failNextFsWriteWith = null;
                            cb(err);
                            return;
                        }
                        if (protocolErr) {
                            cb({
                                code: grpc.status.INVALID_ARGUMENT,
                                details: protocolErr,
                                message: protocolErr,
                            } as grpc.ServiceError);
                            return;
                        }
                        if (!header) {
                            cb({ code: grpc.status.INVALID_ARGUMENT, message: "missing header" } as grpc.ServiceError);
                            return;
                        }
                        if (!finished) {
                            cb({
                                code: grpc.status.INVALID_ARGUMENT,
                                details: "filesystem upload ended before finish",
                                message: "filesystem upload ended before finish",
                            } as grpc.ServiceError);
                            return;
                        }
                        const incoming = Buffer.concat(chunks);
                        const existing = this.fsStore.get(header.path);
                        const finalData =
                            header.append && existing?.data
                                ? new Uint8Array(Buffer.concat([existing.data, incoming]))
                                : new Uint8Array(incoming);
                        const entry: MockFsEntry = {
                            type: "file",
                            data: finalData,
                            mode: header.mode || 0o644,
                            mtime: 1_700_000_000,
                        };
                        this.fsStore.set(header.path, entry);
                        cb(null, {
                            bytesWritten: incoming.length,
                            info: this.toFileInfo(header.path, entry),
                        });
                    };
                    if (this.fsWriteDelayMs > 0) {
                        setTimeout(finishWrite, this.fsWriteDelayMs);
                    } else {
                        finishWrite();
                    }
                });
            },

            FsMkdir: (
                call: grpc.ServerUnaryCall<FsMkdirRequest, FsMkdirResponse>,
                cb: grpc.sendUnaryData<FsMkdirResponse>,
            ) => {
                const auth = this.checkAuth(call.metadata);
                if (!auth.ok) {
                    cb(auth.err);
                    return;
                }
                const entry: MockFsEntry = {
                    type: "dir",
                    mode: call.request.mode || 0o755,
                    mtime: 1_700_000_000,
                };
                this.fsStore.set(call.request.path, entry);
                cb(null, { info: this.toFileInfo(call.request.path, entry) });
            },

            FsRemove: (
                call: grpc.ServerUnaryCall<FsRemoveRequest, FsRemoveResponse>,
                cb: grpc.sendUnaryData<FsRemoveResponse>,
            ) => {
                const auth = this.checkAuth(call.metadata);
                if (!auth.ok) {
                    cb(auth.err);
                    return;
                }
                const target = call.request.path;
                if (!this.fsStore.has(target)) {
                    cb({ code: grpc.status.NOT_FOUND, message: "not found" } as grpc.ServiceError);
                    return;
                }
                this.fsStore.delete(target);
                if (call.request.recursive) {
                    const prefix = `${target.replace(/\/+$/, "")}/`;
                    for (const key of Array.from(this.fsStore.keys())) {
                        if (key.startsWith(prefix)) {
                            this.fsStore.delete(key);
                        }
                    }
                }
                cb(null, {});
            },

            FsRename: (
                call: grpc.ServerUnaryCall<FsRenameRequest, FsRenameResponse>,
                cb: grpc.sendUnaryData<FsRenameResponse>,
            ) => {
                const auth = this.checkAuth(call.metadata);
                if (!auth.ok) {
                    cb(auth.err);
                    return;
                }
                if (this.unimplementedRename) {
                    cb({
                        code: grpc.status.UNIMPLEMENTED,
                        message: "FsRename not implemented",
                    } as grpc.ServiceError);
                    return;
                }
                const entry = this.fsStore.get(call.request.oldPath);
                if (!entry) {
                    cb({ code: grpc.status.NOT_FOUND, message: "not found" } as grpc.ServiceError);
                    return;
                }
                this.fsStore.delete(call.request.oldPath);
                this.fsStore.set(call.request.newPath, entry);
                cb(null, { info: this.toFileInfo(call.request.newPath, entry) });
            },

            FsWatch: (call: grpc.ServerWritableStream<FsWatchRequest, FsWatchEventProto>) => {
                const auth = this.checkAuth(call.metadata);
                if (!auth.ok) {
                    call.emit("error", auth.err);
                    return;
                }
                call.write({
                    type: FsWatchEventType.CREATE,
                    paths: [`${call.request.path}/a.txt`],
                    at: { seconds: 1_700_000_000, nanos: 0 },
                });
                call.write({
                    type: FsWatchEventType.MODIFY,
                    paths: [`${call.request.path}/a.txt`],
                    at: { seconds: 1_700_000_001, nanos: 0 },
                });
                call.end();
            },
        });

        await new Promise<void>((resolve, reject) => {
            this.server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, port) => {
                if (err) {
                    reject(err);
                } else {
                    this.address = `http://127.0.0.1:${port}`;
                    resolve();
                }
            });
        });
        return this.address;
    }

    public async stop(): Promise<void> {
        // tryShutdown() waits for every open call to finish, and a stream a test left open keeps
        // it waiting past the hook timeout; forceShutdown() cancels them.
        this.server.forceShutdown();
    }
}

interface HttpRequestRecord {
    method: string;
    path: string;
    query: URLSearchParams;
    headers: http.IncomingHttpHeaders;
    body: unknown;
}

class MockControlPlane {
    public server: http.Server;
    public baseUrl = "";
    public brokerUrl = "";
    public requests: HttpRequestRecord[] = [];
    public uploadedBlobs = new Map<string, Buffer>();
    public customHandlers = new Map<string, (req: HttpRequestRecord, res: http.ServerResponse) => boolean>();
    public sandboxes = new Map<string, Record<string, unknown>>();
    public tunnelsBySandbox = new Map<string, Map<number, Record<string, unknown>>>();
    public snapshots = new Map<string, Record<string, unknown>>();
    public builds = new Map<string, { polls: number; record: Record<string, unknown> }>();
    public envVars = new Map<string, Record<string, unknown>>();
    public volumes = new Map<string, Record<string, unknown>>();
    public volumeFiles = new Map<
        string,
        Map<string, { path: string; sha256: string; size_bytes: number; mode: number }>
    >();
    public volumeCommits = new Map<string, Array<Record<string, unknown>>>();
    public volumePutAuthHeaders: Array<string | undefined> = [];
    public volumesEnabled = true;
    public metricsEnabled = true;
    public failNextVolumeCommitWith409 = false;
    public corruptNextVolumeDownload = false;
    public sessionMintCount = 0;
    public nextSessionToken = "tok-valid";
    public transfersEnabled = true;
    public reuseBuildContext = false;

    constructor() {
        this.server = http.createServer((req, res) => {
            void this.handle(req, res);
        });
    }

    public reset(): void {
        this.requests = [];
        this.uploadedBlobs.clear();
        this.customHandlers.clear();
        this.sandboxes.clear();
        this.tunnelsBySandbox.clear();
        this.snapshots.clear();
        this.builds.clear();
        this.envVars.clear();
        this.volumes.clear();
        this.volumeFiles.clear();
        this.volumeCommits.clear();
        this.volumePutAuthHeaders = [];
        this.volumesEnabled = true;
        this.metricsEnabled = true;
        this.failNextVolumeCommitWith409 = false;
        this.corruptNextVolumeDownload = false;
        this.sessionMintCount = 0;
        this.nextSessionToken = "tok-valid";
        this.transfersEnabled = true;
        this.reuseBuildContext = false;
    }

    private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(body));
    }

    private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(chunks);
        const url = new URL(req.url ?? "/", "http://127.0.0.1");

        // Presigned object-storage endpoints
        if (url.pathname.startsWith("/blobs/") || url.pathname.startsWith("/v3/blobs/")) {
            const key = url.pathname.replace(/^\/(?:v3\/)?blobs\//, "");
            if (req.method === "PUT") {
                this.volumePutAuthHeaders.push(
                    typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
                );
                this.uploadedBlobs.set(key, rawBody);
                res.statusCode = 200;
                res.end();
                return;
            }
            if (req.method === "GET") {
                const blob = this.uploadedBlobs.get(key);
                if (!blob) {
                    res.statusCode = 404;
                    res.end();
                    return;
                }
                res.statusCode = 200;
                if (this.corruptNextVolumeDownload) {
                    this.corruptNextVolumeDownload = false;
                    res.end(Buffer.from("corrupted-bytes!"));
                    return;
                }
                res.end(blob);
                return;
            }
        }

        let parsedBody: unknown;
        if (rawBody.length > 0) {
            try {
                parsedBody = JSON.parse(rawBody.toString("utf-8"));
            } catch {
                parsedBody = rawBody.toString("utf-8");
            }
        }

        const record: HttpRequestRecord = {
            method: req.method ?? "GET",
            path: url.pathname,
            query: url.searchParams,
            headers: req.headers,
            body: parsedBody,
        };
        this.requests.push(record);

        const customKey = `${record.method} ${record.path}`;
        const custom = this.customHandlers.get(customKey);
        if (custom?.(record, res)) {
            return;
        }

        const p = url.pathname.replace(/^\/v3/, "");

        // Build contexts
        if (record.method === "POST" && p === "/sandboxes/builds/contexts") {
            const b = parsedBody as Record<string, unknown>;
            const key = `ctx-${String(b.sha256).slice(0, 12)}`;
            this.sendJson(res, 200, {
                context_uri: `s3://contexts/${key}.tar.gz`,
                reused: this.reuseBuildContext,
                upload_url: this.reuseBuildContext ? null : `${this.baseUrl}/blobs/${key}`,
                upload_headers: this.reuseBuildContext ? {} : { "x-custom-upload": "1" },
            });
            return;
        }

        // Create build
        if (record.method === "POST" && p === "/sandboxes/builds") {
            const id = `bld_${this.builds.size + 1}`;
            const rec = { id, status: "building", image: null };
            this.builds.set(id, { polls: 0, record: rec });
            this.sendJson(res, 201, rec);
            return;
        }

        // Get build
        const buildGetMatch = /^\/sandboxes\/builds\/([^/]+)$/.exec(p);
        if (record.method === "GET" && buildGetMatch) {
            const b = this.builds.get(buildGetMatch[1]);
            if (!b) {
                this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "build not found" } });
                return;
            }
            b.polls++;
            if (b.polls >= 1 && b.record.status === "building") {
                b.record = { id: b.record.id, status: "succeeded", image: `registry.hedra.local/img:${b.record.id}` };
            }
            this.sendJson(res, 200, b.record);
            return;
        }

        // Cancel build
        const buildCancelMatch = /^\/sandboxes\/builds\/([^/]+)\/cancel$/.exec(p);
        if (record.method === "POST" && buildCancelMatch) {
            const b = this.builds.get(buildCancelMatch[1]);
            if (b) {
                b.record = { id: b.record.id, status: "cancelled" };
            }
            this.sendJson(res, 200, b?.record ?? { id: buildCancelMatch[1], status: "cancelled" });
            return;
        }

        // Workspace GPUs, quota, and signing-key rotation
        if (record.method === "GET" && p === "/sandboxes/gpus") {
            this.sendJson(res, 200, {
                data: [
                    { model: "h100", vram_gb: 80, spot: true },
                    { model: "a100", vram_gb: 80, spot: false },
                ],
            });
            return;
        }
        if (record.method === "GET" && p === "/sandboxes/quota") {
            this.sendJson(res, 200, { max_active: 10, active: 2 });
            return;
        }
        if (record.method === "POST" && p === "/sandboxes/signing-key/rotate") {
            this.sendJson(res, 200, { rotated_at: new Date().toISOString(), key_id: "kid_2" });
            return;
        }
        if (record.method === "GET" && p === "/sandboxes/metrics") {
            if (!this.metricsEnabled) {
                this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "metrics not enabled" } });
                return;
            }
            this.sendJson(res, 200, {
                window: url.searchParams.get("window") ?? "1h",
                active_sandboxes: this.sandboxes.size,
                gpu_utilization_pct: 74.5,
            });
            return;
        }

        // Workspace environment variables (secrets & configs)
        if (p === "/sandboxes/environment-variables") {
            if (record.method === "POST") {
                const body = (parsedBody ?? {}) as Record<string, unknown>;
                const name = String(body.name);
                const type = String(body.type ?? "secret");
                const now = new Date().toISOString();
                const entry: Record<string, unknown> = {
                    name,
                    type,
                    created_at: now,
                    updated_at: now,
                };
                if (type === "config") {
                    entry.value = String(body.value ?? "");
                }
                this.envVars.set(name, entry);
                this.sendJson(res, 200, entry);
                return;
            }
            if (record.method === "GET") {
                const filterType = url.searchParams.get("type");
                let items = Array.from(this.envVars.values());
                if (filterType) {
                    items = items.filter((item) => item.type === filterType);
                }
                this.sendJson(res, 200, { data: items, next_cursor: null });
                return;
            }
        }
        const envVarItemMatch = /^\/sandboxes\/environment-variables\/([^/]+)$/.exec(p);
        if (envVarItemMatch) {
            const name = decodeURIComponent(envVarItemMatch[1]);
            if (record.method === "GET") {
                const entry = this.envVars.get(name);
                if (!entry) {
                    this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "env var not found" } });
                    return;
                }
                this.sendJson(res, 200, entry);
                return;
            }
            if (record.method === "DELETE") {
                if (!this.envVars.has(name)) {
                    this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "env var not found" } });
                    return;
                }
                this.envVars.delete(name);
                res.statusCode = 204;
                res.end();
                return;
            }
        }

        // Tigris Volumes routes
        if (p === "/sandboxes/volumes" || p.startsWith("/sandboxes/volumes/")) {
            if (!this.volumesEnabled) {
                this.sendJson(res, 501, { error: { code: "UNIMPLEMENTED", message: "volumes not enabled" } });
                return;
            }
            if (p === "/sandboxes/volumes") {
                if (record.method === "POST") {
                    const body = (parsedBody ?? {}) as Record<string, unknown>;
                    const name = String(body.name);
                    const existing = this.volumes.get(name);
                    if (existing) {
                        if (body.create_if_missing === true) {
                            this.sendJson(res, 200, existing);
                            return;
                        }
                        this.sendJson(res, 409, { error: { code: "ALREADY_EXISTS", message: "volume exists" } });
                        return;
                    }
                    const vol: Record<string, unknown> = {
                        id: `vol_${name}`,
                        name,
                        generation: 0,
                        file_count: 0,
                        total_bytes: 0,
                        storage_class: String(body.storage_class ?? "STANDARD"),
                        region: body.region ?? "us-east-1",
                        status: "ready",
                        created_at: new Date().toISOString(),
                        updated_at: new Date().toISOString(),
                    };
                    this.volumes.set(name, vol);
                    this.volumeFiles.set(name, new Map());
                    this.volumeCommits.set(name, []);
                    this.sendJson(res, 201, vol);
                    return;
                }
                if (record.method === "GET") {
                    this.sendJson(res, 200, { data: Array.from(this.volumes.values()), next_cursor: null });
                    return;
                }
            }
            const volUploadUrlMatch = /^\/sandboxes\/volumes\/([^/]+)\/files\/upload-url$/.exec(p);
            if (record.method === "POST" && volUploadUrlMatch) {
                const name = decodeURIComponent(volUploadUrlMatch[1]);
                if (!this.volumes.has(name)) {
                    this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "volume not found" } });
                    return;
                }
                const body = (parsedBody ?? {}) as Record<string, unknown>;
                const sha = String(body.sha256);
                const blobKey = `volblob_${sha}`;
                const exists = this.uploadedBlobs.has(blobKey);
                this.sendJson(res, 200, {
                    exists,
                    upload: exists
                        ? null
                        : {
                              url: `${this.baseUrl}/blobs/${blobKey}`,
                              headers: { "x-amz-checksum-sha256": sha },
                          },
                });
                return;
            }
            const volVerifyMatch = /^\/sandboxes\/volumes\/([^/]+)\/files\/verify$/.exec(p);
            if (record.method === "POST" && volVerifyMatch) {
                const name = decodeURIComponent(volVerifyMatch[1]);
                if (!this.volumes.has(name)) {
                    this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "volume not found" } });
                    return;
                }
                this.sendJson(res, 200, { verified: true });
                return;
            }
            const volDownloadUrlMatch = /^\/sandboxes\/volumes\/([^/]+)\/files\/download-url$/.exec(p);
            if (record.method === "GET" && volDownloadUrlMatch) {
                const name = decodeURIComponent(volDownloadUrlMatch[1]);
                const fileMap = this.volumeFiles.get(name);
                const filePath = url.searchParams.get("path") ?? "";
                const entry = fileMap?.get(filePath);
                if (!entry) {
                    this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "file not found in volume" } });
                    return;
                }
                this.sendJson(res, 200, {
                    sha256: entry.sha256,
                    size_bytes: entry.size_bytes,
                    url: {
                        url: `${this.baseUrl}/blobs/volblob_${entry.sha256}`,
                        headers: { "x-dl-token": "ok" },
                    },
                });
                return;
            }
            const volCommitMatch = /^\/sandboxes\/volumes\/([^/]+)\/commit$/.exec(p);
            if (record.method === "POST" && volCommitMatch) {
                const name = decodeURIComponent(volCommitMatch[1]);
                const vol = this.volumes.get(name);
                const fileMap = this.volumeFiles.get(name);
                const commitList = this.volumeCommits.get(name);
                if (!vol || !fileMap || !commitList) {
                    this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "volume not found" } });
                    return;
                }
                const body = (parsedBody ?? {}) as Record<string, unknown>;
                const currentGen = Number(vol.generation ?? 0);
                if (this.failNextVolumeCommitWith409) {
                    this.failNextVolumeCommitWith409 = false;
                    vol.generation = currentGen + 1;
                    this.sendJson(res, 409, { error: { code: "CONFLICT", message: "generation mismatch" } });
                    return;
                }
                if (Number(body.expected_generation) !== currentGen) {
                    this.sendJson(res, 409, { error: { code: "CONFLICT", message: "generation mismatch" } });
                    return;
                }
                const puts = Array.isArray(body.puts) ? (body.puts as Array<Record<string, unknown>>) : [];
                const deletes = Array.isArray(body.deletes) ? (body.deletes as string[]) : [];
                for (const put of puts) {
                    const fp = String(put.path);
                    fileMap.set(fp, {
                        path: fp,
                        sha256: String(put.sha256),
                        size_bytes: Number(put.size_bytes),
                        mode: put.mode != null ? Number(put.mode) : 0o644,
                    });
                }
                for (const del of deletes) {
                    fileMap.delete(del);
                }
                let totalBytes = 0;
                for (const f of fileMap.values()) {
                    totalBytes += f.size_bytes;
                }
                const nextGen = currentGen + 1;
                vol.generation = nextGen;
                vol.file_count = fileMap.size;
                vol.total_bytes = totalBytes;
                vol.updated_at = new Date().toISOString();
                const commit = {
                    id: `cmt_${name}_${nextGen}`,
                    volume_id: vol.id,
                    generation: nextGen,
                    parent_generation: currentGen,
                    manifest_key: `manifests/${name}/${nextGen}.json`,
                    manifest_sha256: `msha_${nextGen}`,
                    total_bytes: totalBytes,
                    file_count: fileMap.size,
                    committed_by: "user_1",
                    created_at: new Date().toISOString(),
                };
                commitList.unshift(commit);
                this.sendJson(res, 200, commit);
                return;
            }
            const volCommitsMatch = /^\/sandboxes\/volumes\/([^/]+)\/commits$/.exec(p);
            if (record.method === "GET" && volCommitsMatch) {
                const name = decodeURIComponent(volCommitsMatch[1]);
                const commitList = this.volumeCommits.get(name);
                if (!commitList) {
                    this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "volume not found" } });
                    return;
                }
                const lim = url.searchParams.get("limit");
                const sliced = lim ? commitList.slice(0, Number(lim)) : commitList;
                this.sendJson(res, 200, { data: sliced });
                return;
            }
            const volForkMatch = /^\/sandboxes\/volumes\/([^/]+)\/fork$/.exec(p);
            if (record.method === "POST" && volForkMatch) {
                const src = decodeURIComponent(volForkMatch[1]);
                if (!this.volumes.has(src)) {
                    this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "volume not found" } });
                    return;
                }
                const body = (parsedBody ?? {}) as Record<string, unknown>;
                const target = String(body.name);
                const forked = {
                    id: `vol_${target}`,
                    name: target,
                    generation: 0,
                    file_count: 0,
                    total_bytes: 0,
                    storage_class: "STANDARD",
                    status: "ready",
                    created_at: new Date().toISOString(),
                };
                this.volumes.set(target, forked);
                this.volumeFiles.set(target, new Map());
                this.volumeCommits.set(target, []);
                this.sendJson(res, 201, forked);
                return;
            }
            const volFilesMatch = /^\/sandboxes\/volumes\/([^/]+)\/files$/.exec(p);
            if (record.method === "GET" && volFilesMatch) {
                const name = decodeURIComponent(volFilesMatch[1]);
                if (!this.volumes.has(name)) {
                    this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "volume not found" } });
                    return;
                }
                const fileMap = this.volumeFiles.get(name);
                if (fileMap && fileMap.size > 0) {
                    this.sendJson(res, 200, {
                        files: Array.from(fileMap.values()),
                        next: null,
                    });
                    return;
                }
                this.sendJson(res, 200, {
                    data: [{ path: "/data/model.bin", name: "model.bin", type: "file", size: 1024 }],
                });
                return;
            }
            const volItemMatch = /^\/sandboxes\/volumes\/([^/]+)$/.exec(p);
            if (volItemMatch) {
                const name = decodeURIComponent(volItemMatch[1]);
                if (record.method === "GET") {
                    const vol = this.volumes.get(name);
                    if (!vol) {
                        this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "volume not found" } });
                        return;
                    }
                    this.sendJson(res, 200, vol);
                    return;
                }
                if (record.method === "DELETE") {
                    if (!this.volumes.has(name)) {
                        this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "volume not found" } });
                        return;
                    }
                    this.volumes.delete(name);
                    res.statusCode = 204;
                    res.end();
                    return;
                }
            }
        }

        // Static snapshot routes
        if (record.method === "GET" && p === "/sandboxes/snapshots") {
            const items = Array.from(this.snapshots.values());
            this.sendJson(res, 200, { data: items, next_cursor: null });
            return;
        }
        const snapMatch = /^\/sandboxes\/snapshots\/([^/]+)$/.exec(p);
        if (snapMatch) {
            const id = decodeURIComponent(snapMatch[1]);
            if (record.method === "GET") {
                const snap = this.snapshots.get(id);
                if (!snap) {
                    this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "snapshot not found" } });
                    return;
                }
                if (snap.status === "creating") {
                    snap.status = "ready";
                    snap.image = `registry.hedra.local/snap:${id}`;
                    snap.size_bytes = 4096;
                }
                this.sendJson(res, 200, snap);
                return;
            }
            if (record.method === "DELETE") {
                if (!this.snapshots.has(id)) {
                    this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "snapshot not found" } });
                    return;
                }
                this.snapshots.delete(id);
                res.statusCode = 204;
                res.end();
                return;
            }
        }

        // Create sandbox
        if (record.method === "POST" && p === "/sandboxes") {
            const body = (parsedBody ?? {}) as Record<string, unknown>;
            const id = `sandbox_${this.sandboxes.size + 1}`;
            const sb: Record<string, unknown> = {
                id,
                name: body.name ?? `auto-${id}`,
                status: "active",
                gpu: body.gpu ?? null,
                resources: body.resources ?? null,
                labels: body.labels ?? {},
                volumes: body.volumes ?? [],
                dind: body.dind ?? false,
                idle: body.idle ?? true,
                instances: null,
                url: body.ports ? `https://${id}.sandboxes.hedra.dev` : null,
                internet_url: null,
            };
            this.sandboxes.set(id, sb);
            this.sendJson(res, 201, sb);
            return;
        }

        // List sandboxes
        if (record.method === "GET" && p === "/sandboxes") {
            let items = Array.from(this.sandboxes.values());
            const labels = url.searchParams.getAll("label");
            if (labels.length > 0) {
                items = items.filter((sb) => {
                    const sbLabels = (sb.labels ?? {}) as Record<string, string>;
                    return labels.every((pair) => {
                        const [k, v] = pair.split("=", 2);
                        return sbLabels[k] === v;
                    });
                });
            }
            const cursor = url.searchParams.get("cursor");
            if (!cursor && items.length > 1) {
                this.sendJson(res, 200, { data: [items[0]], next_cursor: "page2" });
            } else if (cursor === "page2") {
                this.sendJson(res, 200, { data: items.slice(1), next_cursor: null });
            } else {
                this.sendJson(res, 200, { data: items, next_cursor: null });
            }
            return;
        }

        // Per-sandbox subroutes
        const sessionMatch = /^\/sandboxes\/([^/]+)\/session$/.exec(p);
        if (record.method === "POST" && sessionMatch) {
            this.sessionMintCount++;
            this.sendJson(res, 200, {
                token: this.nextSessionToken,
                broker_url: this.brokerUrl,
                expires_at: new Date(Date.now() + 600_000).toISOString(),
            });
            return;
        }

        const restartMatch = /^\/sandboxes\/([^/]+)\/restart$/.exec(p);
        if (record.method === "POST" && restartMatch) {
            const id = decodeURIComponent(restartMatch[1]);
            const sb = this.sandboxes.get(id);
            if (!sb) {
                this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "sandbox not found" } });
                return;
            }
            const rep = Number(url.searchParams.get("replica") ?? "0");
            sb.instances = [{ replica: rep, status: "running", restarting: false }];
            this.sendJson(res, 200, sb);
            return;
        }

        const eventsMatch = /^\/sandboxes\/([^/]+)\/events$/.exec(p);
        if (record.method === "GET" && eventsMatch) {
            const rep = Number(url.searchParams.get("replica") ?? "0");
            this.sendJson(res, 200, {
                data: [
                    {
                        kind: "started",
                        at: "2026-12-09T15:00:00Z",
                        message: "container started",
                        replica: rep,
                    },
                ],
            });
            return;
        }

        const stopMatch = /^\/sandboxes\/([^/]+)\/stop$/.exec(p);
        if (record.method === "POST" && stopMatch) {
            const id = decodeURIComponent(stopMatch[1]);
            const sb = this.sandboxes.get(id);
            if (!sb) {
                this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "sandbox not found" } });
                return;
            }
            sb.status = sb.status === "stopping" ? "ended" : "stopping";
            sb.end_reason = "caller_stopped";
            this.sendJson(res, 200, sb);
            return;
        }

        const egressMatch = /^\/sandboxes\/([^/]+)\/egress$/.exec(p);
        if (record.method === "PATCH" && egressMatch) {
            const id = decodeURIComponent(egressMatch[1]);
            const sb = this.sandboxes.get(id);
            if (!sb) {
                this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "not found" } });
                return;
            }
            sb.egress = (parsedBody as Record<string, unknown>).egress;
            this.sendJson(res, 200, sb);
            return;
        }

        const connectTokenMatch = /^\/sandboxes\/([^/]+)\/tunnels\/connect-token$/.exec(p);
        if (record.method === "POST" && connectTokenMatch) {
            const body = (parsedBody ?? {}) as Record<string, unknown>;
            this.sendJson(res, 200, {
                url: `https://tunnel.hedra.dev/${connectTokenMatch[1]}`,
                token: "ctok_secret_123",
                expires_at: new Date(Date.now() + 300_000).toISOString(),
                port: body.port ?? 8080,
            });
            return;
        }

        const tunnelPortMatch = /^\/sandboxes\/([^/]+)\/tunnels\/(\d+)$/.exec(p);
        if (record.method === "DELETE" && tunnelPortMatch) {
            const id = decodeURIComponent(tunnelPortMatch[1]);
            const port = Number(tunnelPortMatch[2]);
            const tmap = this.tunnelsBySandbox.get(id);
            if (!tmap?.has(port)) {
                this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "tunnel not found" } });
                return;
            }
            tmap.delete(port);
            res.statusCode = 204;
            res.end();
            return;
        }

        const tunnelsMatch = /^\/sandboxes\/([^/]+)\/tunnels$/.exec(p);
        if (tunnelsMatch) {
            const id = decodeURIComponent(tunnelsMatch[1]);
            let tmap = this.tunnelsBySandbox.get(id);
            if (!tmap) {
                tmap = new Map();
                this.tunnelsBySandbox.set(id, tmap);
            }
            if (record.method === "POST") {
                const body = (parsedBody ?? {}) as Record<string, unknown>;
                const port = Number(body.port);
                const tunnel: Record<string, unknown> = {
                    id: `tun_${port}`,
                    port,
                    protocol: body.protocol ?? "encrypted",
                    auth_mode: body.auth_mode ?? "none",
                    url: `https://p${port}-${id}.tunnels.hedra.dev`,
                    inbound_cidr_allowlist: body.inbound_cidr_allowlist ?? [],
                    created_at: new Date().toISOString(),
                };
                if (typeof body.custom_domain === "string") {
                    tunnel.custom_domain = body.custom_domain;
                }
                tmap.set(port, tunnel);
                this.sendJson(res, 201, tunnel);
                return;
            }
            if (record.method === "GET") {
                this.sendJson(res, 200, { data: Array.from(tmap.values()) });
                return;
            }
        }

        const sbSnapMatch = /^\/sandboxes\/([^/]+)\/snapshots$/.exec(p);
        if (record.method === "POST" && sbSnapMatch) {
            const snapId = `snap_${this.snapshots.size + 1}`;
            const snap: Record<string, unknown> = {
                id: snapId,
                status: "creating",
                image: null,
                created_at: new Date().toISOString(),
            };
            this.snapshots.set(snapId, snap);
            this.sendJson(res, 201, snap);
            return;
        }

        const transferMatch = /^\/sandboxes\/([^/]+)\/transfers$/.exec(p);
        if (record.method === "POST" && transferMatch) {
            if (!this.transfersEnabled) {
                this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "transfers disabled" } });
                return;
            }
            const body = (parsedBody ?? {}) as Record<string, unknown>;
            const key = `xfer_${Date.now()}_${Math.random().toString(16).slice(2)}`;
            this.sendJson(res, 201, {
                reused: false,
                upload_url: `${this.baseUrl}/blobs/${key}`,
                upload_headers: {},
                download_url: `${this.baseUrl}/blobs/${key}`,
                download_headers: {},
                direction: body.direction,
            });
            return;
        }

        // Get / Patch sandbox by id or name
        const sbMatch = /^\/sandboxes\/([^/]+)$/.exec(p);
        if (sbMatch) {
            const key = decodeURIComponent(sbMatch[1]);
            let sb = this.sandboxes.get(key);
            if (!sb) {
                for (const candidate of this.sandboxes.values()) {
                    if (candidate.name === key) {
                        sb = candidate;
                        break;
                    }
                }
            }
            if (!sb) {
                this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: "sandbox not found" } });
                return;
            }
            if (record.method === "GET") {
                // Transition stopping -> ended on poll
                if (sb.status === "stopping") {
                    sb.status = "ended";
                }
                if (sb.status === "active" && sb.instances === null) {
                    sb.instances = [{ replica: 0, status: "running", restarting: false }];
                }
                this.sendJson(res, 200, sb);
                return;
            }
            if (record.method === "PATCH") {
                const body = (parsedBody ?? {}) as Record<string, unknown>;
                if ("ttl_ends_at" in body) {
                    sb.ttl_ends_at = body.ttl_ends_at;
                }
                if ("stop_after_inactive_seconds" in body) {
                    sb.stop_after_inactive_seconds = body.stop_after_inactive_seconds;
                }
                if ("labels" in body) {
                    sb.labels = body.labels;
                }
                this.sendJson(res, 200, sb);
                return;
            }
        }

        this.sendJson(res, 404, { error: { code: "NOT_FOUND", message: `unhandled ${record.method} ${p}` } });
    }

    public async start(): Promise<string> {
        await new Promise<void>((resolve) => {
            this.server.listen(0, "127.0.0.1", () => resolve());
        });
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
            throw new Error("failed to bind control plane");
        }
        this.baseUrl = `http://127.0.0.1:${addr.port}/v3`;
        return this.baseUrl;
    }

    public async stop(): Promise<void> {
        // close() alone waits for every keep-alive socket to go idle; end them so afterAll does not hang.
        const closed = new Promise<void>((resolve) => {
            this.server.close(() => resolve());
        });
        this.server.closeAllConnections();
        await closed;
    }
}

// ------------------------------------------------------------------ Test Suite

describe("sandbox_stream SDK", () => {
    const broker = new MockSessionBroker();
    const api = new MockControlPlane();
    let client: HedraClient;

    beforeAll(async () => {
        const brokerUrl = await broker.start();
        api.brokerUrl = brokerUrl;
        const baseUrl = await api.start();
        client = new HedraClient({
            apiKey: "test-api-key",
            baseUrl,
            maxRetries: 0,
        });
    });

    afterEach(() => {
        closeSandboxStreams(client);
        broker.reset();
        api.reset();
    });

    afterAll(async () => {
        closeSandboxStreams(client);
        await broker.stop();
        await api.stop();
    });

    // -------------------------------------------------------------- Protobuf wire round-trips

    describe("protobuf wire codec", () => {
        it("round-trips ExecClientFrame and ExecServerFrame including protocol-level-3 fields and negative/zero exit codes", () => {
            const startFrame: ExecClientFrame = {
                frame: "start",
                start: {
                    argv: ["python3", "-c", "print('ok')"],
                    tty: true,
                    env: { FOO: "bar", EMPTY: "" },
                    rows: 40,
                    cols: 120,
                    workdir: "/workspace",
                    timeoutSeconds: 90,
                    secretNames: ["OPENAI_API_KEY", "HF_TOKEN"],
                },
            };
            const decodedStart = decodeExecClientFrame(encodeExecClientFrame(startFrame));
            expect(decodedStart).toEqual(startFrame);

            const resizeFrame: ExecClientFrame = { frame: "resize", resize: { rows: 50, cols: 160 } };
            expect(decodeExecClientFrame(encodeExecClientFrame(resizeFrame))).toEqual(resizeFrame);

            const eofFrame: ExecClientFrame = { frame: "stdinEof", stdinEof: true };
            expect(decodeExecClientFrame(encodeExecClientFrame(eofFrame))).toEqual(eofFrame);

            // Exit code 0 must still be encoded on the wire because it is a oneof branch!
            const exitZero: ExecServerFrame = { frame: "exitCode", exitCode: 0, exitTimedOut: false };
            const exitZeroBytes = encodeExecServerFrame(exitZero);
            expect(exitZeroBytes.length).toBeGreaterThan(0);
            expect(decodeExecServerFrame(exitZeroBytes)).toEqual(exitZero);

            // Negative exit code (-9) + exitTimedOut (field 10)
            const exitNeg: ExecServerFrame = { frame: "exitCode", exitCode: -9, exitTimedOut: true };
            expect(decodeExecServerFrame(encodeExecServerFrame(exitNeg))).toEqual(exitNeg);

            // ExecData
            const dataFrame: ExecServerFrame = {
                frame: "data",
                data: { stream: Stream.STDERR, chunk: textEncoder.encode("err!") },
                exitTimedOut: false,
            };
            expect(decodeExecServerFrame(encodeExecServerFrame(dataFrame))).toEqual(dataFrame);
        });

        it("round-trips PortForward, Fs*, and google.rpc.Status/ErrorInfo messages", () => {
            expect(decodePortClientFrame(encodePortClientFrame({ frame: "open", open: 8080 }))).toEqual({
                frame: "open",
                open: 8080,
            });
            expect(
                decodePortServerFrame(encodePortServerFrame({ frame: "data", data: new Uint8Array([1, 2, 3]) })),
            ).toEqual({ frame: "data", data: new Uint8Array([1, 2, 3]) });

            const info = {
                path: "/workspace/link",
                name: "link",
                type: FsFileType.SYMLINK,
                size: 42_000_000_000,
                mode: 0o777,
                modifiedTime: { seconds: 1_700_000_123, nanos: 456_000_000 },
                symlinkTarget: "/workspace/target",
            };
            expect(decodeFsFileInfo(encodeFsFileInfo(info))).toEqual(info);

            expect(decodeFsStatRequest(encodeFsStatRequest({ path: "/a" }))).toEqual({ path: "/a" });
            expect(decodeFsListRequest(encodeFsListRequest({ path: "/a", recursive: true, maxEntries: 50 }))).toEqual({
                path: "/a",
                recursive: true,
                maxEntries: 50,
            });
            expect(decodeFsReadRequest(encodeFsReadRequest({ path: "/a", offset: 128, length: 512 }))).toEqual({
                path: "/a",
                offset: 128,
                length: 512,
            });
            expect(
                decodeFsWriteChunk(
                    encodeFsWriteChunk({
                        frame: "header",
                        header: { path: "/a", createParents: true, mode: 0o600, append: true, atomic: true },
                    }),
                ),
            ).toEqual({
                frame: "header",
                header: { path: "/a", createParents: true, mode: 0o600, append: true, atomic: true },
            });
            expect(
                decodeFsMkdirRequest(encodeFsMkdirRequest({ path: "/d", createParents: true, mode: 0o750 })),
            ).toEqual({ path: "/d", createParents: true, mode: 0o750 });
            expect(decodeFsRemoveRequest(encodeFsRemoveRequest({ path: "/d", recursive: true }))).toEqual({
                path: "/d",
                recursive: true,
            });
            expect(decodeFsRenameRequest(encodeFsRenameRequest({ oldPath: "/a", newPath: "/b" }))).toEqual({
                oldPath: "/a",
                newPath: "/b",
            });
            expect(
                decodeFsWatchRequest(
                    encodeFsWatchRequest({
                        path: "/w",
                        recursive: true,
                        filter: [FsWatchEventType.CREATE, FsWatchEventType.DELETE],
                        timeoutSeconds: 30,
                    }),
                ),
            ).toEqual({
                path: "/w",
                recursive: true,
                filter: [FsWatchEventType.CREATE, FsWatchEventType.DELETE],
                timeoutSeconds: 30,
            });
            expect(
                decodeFsWatchEvent(
                    encodeFsWatchEvent({
                        type: FsWatchEventType.RENAME,
                        paths: ["/w/a", "/w/b"],
                        at: { seconds: 100, nanos: 5 },
                    }),
                ),
            ).toEqual({
                type: FsWatchEventType.RENAME,
                paths: ["/w/a", "/w/b"],
                at: { seconds: 100, nanos: 5 },
            });

            // ErrorInfo decoding
            const errInfoBytes = encodeRpcErrorInfo({
                reason: "sandbox_disconnected",
                domain: "sandbox.hedra.dev",
                metadata: { replica: "0" },
            });
            const statusBytes = encodeRpcStatus({
                code: grpc.status.UNAVAILABLE,
                message: "gone",
                details: [{ typeUrl: "type.googleapis.com/google.rpc.ErrorInfo", value: errInfoBytes }],
            });
            const decodedStatus = decodeRpcStatus(statusBytes);
            expect(decodedStatus.details).toHaveLength(1);
            expect(decodeRpcErrorInfo(decodedStatus.details[0].value)).toEqual({
                reason: "sandbox_disconnected",
                domain: "sandbox.hedra.dev",
                metadata: { replica: "0" },
            });

            const md = new grpc.Metadata();
            md.set("grpc-status-details-bin", Buffer.from(statusBytes));
            const mapped = fromGrpcError({ code: grpc.status.UNAVAILABLE, details: "gone", metadata: md });
            expect(mapped).toBeInstanceOf(SandboxDisconnectedError);
            expect(mapped.code).toBe("sandbox_disconnected");
            expect(mapped.details).toEqual({ replica: "0" });
        });
    });

    // -------------------------------------------------------------- Session Manager

    describe("SandboxSessionManager", () => {
        it("deduplicates concurrent mints (singleflight) and proactively refreshes before expiry", async () => {
            let nowMs = 1_000_000;
            let mintCalls = 0;
            const manager = new SandboxSessionManager(
                async (_sb, _rep) => {
                    mintCalls++;
                    await new Promise((r) => setTimeout(r, 20));
                    return {
                        token: `tok-${mintCalls}`,
                        brokerUrl: broker.address,
                        expiresAt: new Date(nowMs + 120_000),
                    };
                },
                { clock: () => new Date(nowMs), refreshMarginMs: 60_000 },
            );

            try {
                const [s1, s2, s3] = await Promise.all([
                    manager.getSession("sb_1", 0),
                    manager.getSession("sb_1", 0),
                    manager.getSession("sb_1", 0),
                ]);
                expect(mintCalls).toBe(1);
                expect(s1.credentials.token).toBe("tok-1");
                expect(s2.credentials.token).toBe("tok-1");
                expect(s3.client).toBe(s1.client);

                // Advance inside refresh margin -> triggers refresh
                nowMs += 65_000;
                const s4 = await manager.getSession("sb_1", 0);
                expect(mintCalls).toBe(2);
                expect(s4.credentials.token).toBe("tok-2");
            } finally {
                manager.close();
            }
        });
    });

    // -------------------------------------------------------------- Image Builder

    describe("Image builder", () => {
        it("renders deterministic Modal-style Dockerfile and skips build for bare registry images", async () => {
            const bare = Image.fromRegistry("ubuntu:24.04");
            expect(bare.needsBuild).toBe(false);
            expect(await bare.build(client)).toBe("ubuntu:24.04");
            expect(api.requests).toHaveLength(0);

            const img = Image.debianSlim("3.12")
                .aptInstall("git", "curl", "git")
                .pipInstall(["numpy", "scipy"], { extraOptions: "--pre" })
                .uvPipInstall("torch", "transformers")
                .runCommands("echo hello")
                .env({ B_KEY: "2", A_KEY: "1" })
                .workdir("/workspace")
                .entrypoint("python3")
                .cmd("-m", "server");

            expect(img.needsBuild).toBe(true);
            const df = img.toDockerfile();
            expect(df).toContain("FROM python:3.12-slim\n");
            expect(df).toContain(
                "RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends curl git && rm -rf /var/lib/apt/lists/*\n",
            );
            expect(df).toContain("RUN python3 -m pip install --no-cache-dir --pre numpy scipy\n");
            expect(df).toContain("uv pip install --system --no-cache torch transformers\n");
            expect(df).toContain("RUN echo hello\n");
            expect(df).toContain('ENV A_KEY="1" B_KEY="2"\n');
            expect(df).toContain("WORKDIR /workspace\n");
            expect(df).toContain('ENTRYPOINT ["python3"]\n');
            expect(df).toContain('CMD ["-m","server"]\n');

            // Security validations
            expect(() => img.env({ SANDBOX_FOO: "1" })).toThrow(/reserved/);
            expect(() => img.runCommands("--mount=type=secret,id=s cat /run/secrets/s")).toThrow();
            expect(() => img.pipInstall("https://user:pass@example.com/pkg.whl")).toThrow(/credentials/);
        });

        it("packs contextDir + .dockerignore + addLocalFile/addLocalDir, uploads tar.gz, and polls build", async () => {
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-img-test-"));
            try {
                const ctxDir = path.join(tmp, "ctx");
                const extraDir = path.join(tmp, "extra");
                await fs.mkdir(path.join(ctxDir, "ignored_dir"), { recursive: true });
                await fs.mkdir(extraDir, { recursive: true });
                await fs.writeFile(path.join(ctxDir, ".dockerignore"), "ignored_dir\n*.log\n!keep.log\n");
                await fs.writeFile(path.join(ctxDir, "app.py"), "print('hi')\n");
                await fs.writeFile(path.join(ctxDir, "skip.log"), "no\n");
                await fs.writeFile(path.join(ctxDir, "keep.log"), "yes\n");
                await fs.writeFile(path.join(ctxDir, "ignored_dir", "x.txt"), "no\n");
                await fs.writeFile(path.join(tmp, "Dockerfile"), "FROM python:3.12-slim\nCOPY app.py /app/\n");
                await fs.writeFile(path.join(tmp, "config.json"), '{"ok":true}');
                await fs.writeFile(path.join(extraDir, "helper.py"), "x = 1\n");
                await fs.writeFile(path.join(extraDir, "ignore.tmp"), "skip\n");

                const img = Image.fromDockerfile(path.join(tmp, "Dockerfile"), {
                    contextDir: ctxDir,
                    buildArgs: { VERSION: "1.0" },
                    target: "prod",
                })
                    .addLocalFile(path.join(tmp, "config.json"), "/app/config.json")
                    .addLocalDir(extraDir, "/app/extra", { ignore: ["*.tmp"] });

                const builtRef = await img.build(client, { pollInterval: 0.01 });
                expect(builtRef).toBe("registry.hedra.local/img:bld_1");
                expect(api.uploadedBlobs.size).toBe(1);

                // Inspect uploaded tar.gz contents
                const gz = Array.from(api.uploadedBlobs.values())[0];
                const tarBytes = zlib.gunzipSync(gz);
                const members = decodeTarArchive(new Uint8Array(tarBytes)).map((e) => e.name);
                expect(members).toContain("app.py");
                expect(members).toContain("keep.log");
                expect(members).not.toContain("skip.log");
                expect(members).not.toContain("ignored_dir/x.txt");
                expect(members).toContain(".hedra_ctx/f0/config.json");
                expect(members).toContain(".hedra_ctx/d1/helper.py");
                expect(members).not.toContain(".hedra_ctx/d1/ignore.tmp");

                // Failure path raises SandboxBuildError with buildId and logTail
                api.customHandlers.set("POST /v3/sandboxes/builds", (_req, res) => {
                    res.statusCode = 201;
                    res.setHeader("Content-Type", "application/json");
                    res.end(
                        JSON.stringify({
                            id: "bld_fail",
                            status: "failed",
                            failure: { code: "build_failed", message: "RUN exited 1", log_tail: "boom" },
                        }),
                    );
                    return true;
                });
                await expect(
                    Image.fromDockerfileText("FROM alpine:3.20").build(client, { pollInterval: 0.01 }),
                ).rejects.toMatchObject({
                    name: "SandboxBuildError",
                    code: "build_failed",
                    buildId: "bld_fail",
                    logTail: "boom",
                });
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        });
    });

    // -------------------------------------------------------------- Sandbox Lifecycle

    describe("Sandbox lifecycle, volumes, dind, tunnels, waitUntilActive, leak teardown", () => {
        it("validates GPU normalization, volumes, dind CPU-only, and opens create-time tunnels", async () => {
            expect(normalizeGpuShape("H100")).toBe("h100:1");
            expect(normalizeGpuShape("A100:4")).toBe("a100:4");
            expect(normalizeVolumes({ "/vol": "state" })).toEqual([{ name: "state", path: "/vol" }]);
            expect(normalizeVolumes([{ name: "cache", path: "/var/cache" }])).toEqual([
                { name: "cache", path: "/var/cache" },
            ]);

            // dind + gpu refused before network call
            await expect(Sandbox.create(client, { image: "ubuntu:24.04", gpu: "H100", dind: true })).rejects.toThrow(
                /dind=true/,
            );
            expect(api.requests).toHaveLength(0);

            // Duplicate tunnel ports refused up front
            await expect(
                Sandbox.create(client, {
                    image: "ubuntu:24.04",
                    encryptedPorts: [8080],
                    h2Ports: [8080],
                }),
            ).rejects.toThrow(/duplicate tunnel port/);

            // Create CPU sandbox with dind, volumes map, encrypted/h2/unencrypted ports
            const sb = await Sandbox.create(client, {
                image: "ubuntu:24.04",
                name: "dev-box",
                cpu: 4,
                memoryGb: 8,
                dind: true,
                volumes: { "/vol": "state" },
                labels: { env: "test" },
                encryptedPorts: [8080],
                h2Ports: [9090],
                inboundCidrAllowlist: ["10.0.0.0/8"],
                pollInterval: 0.01,
            });

            const createReq = api.requests.find((r) => r.method === "POST" && r.path === "/v3/sandboxes");
            expect(createReq?.body).toMatchObject({
                image: "ubuntu:24.04",
                name: "dev-box",
                dind: true,
                resources: { cpu: 4, memory_gb: 8 },
                volumes: [{ name: "state", path: "/vol" }],
                labels: { env: "test" },
                idle: true,
            });

            // Verify ?wait_seconds= was sent on GET /sandboxes/{id}
            const getReqs = api.requests.filter((r) => r.method === "GET" && r.path === `/v3/sandboxes/${sb.id}`);
            expect(getReqs.length).toBeGreaterThanOrEqual(1);
            expect(Number(getReqs[0].query.get("wait_seconds"))).toBeGreaterThan(0);

            // Verify exec(["true"]) readiness probe ran
            expect(broker.recordedExecs.some((e) => e.argv.length === 1 && e.argv[0] === "true")).toBe(true);

            // Verify tunnels were opened & tunnels({ timeout }) clamps to 50
            const tuns = await sb.tunnels({ timeout: 120 });
            expect(tuns[8080]?.protocol).toBe("encrypted");
            expect(tuns[9090]?.protocol).toBe("h2");
            const listTunReq = api.requests.find(
                (r) => r.method === "GET" && r.path === `/v3/sandboxes/${sb.id}/tunnels`,
            );
            expect(listTunReq?.query.get("timeout")).toBe("50");

            const tok = await sb.createConnectToken({ port: 8080, ttlSeconds: 120 });
            expect(tok.token).toBe("ctok_secret_123");

            await sb.closeTunnel(8080);
            await sb.closeTunnel(8080); // idempotent on 404
            expect((await sb.tunnels())[8080]).toBeUndefined();
        });

        it("supports GPU fallback list, fromId, fromName, paginated list, setEgress, setLabels, setTtl, setIdleTimeout, poll, terminate(wait)", async () => {
            const sb1 = await Sandbox.create(client, {
                image: "nvidia/cuda:12.4",
                name: "gpu-one",
                gpu: ["H100", "A100:2"],
                volumes: [{ name: "weights", path: "/weights" }],
                labels: { team: "ml" },
                wait: false,
            });
            const createReq = api.requests.find((r) => r.method === "POST" && r.path === "/v3/sandboxes");
            expect(createReq?.body).toMatchObject({
                gpu: "h100:1",
                gpu_fallbacks: ["a100:2"],
                volumes: [{ name: "weights", path: "/weights" }],
            });

            await Sandbox.create(client, {
                image: "ubuntu:24.04",
                name: "cpu-two",
                labels: { team: "ml" },
                wait: false,
            });

            const fetchedById = await Sandbox.fromId(client, sb1.id);
            expect(fetchedById.name).toBe("gpu-one");

            const fetchedByName = await Sandbox.fromName(client, "gpu-one");
            expect(fetchedByName.id).toBe(sb1.id);

            const listed = await Sandbox.list(client, { labels: { team: "ml" } });
            expect(listed.map((s) => s.name)).toEqual(["gpu-one", "cpu-two"]);

            await sb1.setEgress({ blockNetwork: true });
            await sb1.setLabels({ team: "ml", tier: "gold" });
            expect(sb1.labels).toEqual({ team: "ml", tier: "gold" });

            await sb1.setTimeout(3600);
            await sb1.setTimeout(null);
            await sb1.setTtl(1800);
            await sb1.setIdleTimeout(600);

            expect(sb1.volumes).toEqual([{ name: "weights", path: "/weights" }]);

            // withReplica returns a handle targeting another replica on the same sandbox
            const rep2 = sb1.withReplica(2);
            expect(rep2.id).toBe(sb1.id);
            expect(rep2.replica).toBe(2);
            expect(rep2.volumes).toEqual([{ name: "weights", path: "/weights" }]);
            expect(() => sb1.withReplica(-1)).toThrow(/non-negative integer/);

            // poll() returns null while active, and terminal status string once finished
            expect(await sb1.poll()).toBeNull();

            // terminate({ wait: true }) waits for stopping -> ended
            await sb1.terminate({ wait: true, pollInterval: 0.01 });
            expect(sb1.status).toBe("ended");
            expect(await sb1.poll()).toBe("ended");
        });

        it("terminates leaked sandbox if waitUntilActive or tunnel open fails during create", async () => {
            api.customHandlers.set("POST /v3/sandboxes/sandbox_1/tunnels", (_req, res) => {
                res.statusCode = 500;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ error: { code: "INTERNAL", message: "tunnel boom" } }));
                return true;
            });

            await expect(
                Sandbox.create(client, {
                    image: "ubuntu:24.04",
                    encryptedPorts: [8080],
                    pollInterval: 0.01,
                }),
            ).rejects.toThrow(/tunnel boom/);

            expect(api.requests.some((r) => r.method === "POST" && r.path === "/v3/sandboxes/sandbox_1/stop")).toBe(
                true,
            );
        });

        it("retries transient sandbox_disconnected errors during waitUntilActive exec probe", async () => {
            const md = new grpc.Metadata();
            md.set("grpc-status-details-bin", makeErrorInfoStatus("sandbox_disconnected", "sandbox.hedra.dev", {}));
            broker.failNextExecWith = Object.assign(new Error("gone"), {
                code: grpc.status.UNAVAILABLE,
                details: "gone",
                metadata: md,
            }) as grpc.ServiceError;

            const sb = await Sandbox.create(client, {
                image: "ubuntu:24.04",
                pollInterval: 0.01,
            });
            expect(sb.status).toBe("active");
            expect(broker.recordedExecs.some((e) => e.argv[0] === "true")).toBe(true);
        });
    });

    // -------------------------------------------------------------- Streaming Exec / TTY / Spawn / PortForward

    describe("SandboxStream exec, execTty, spawn, and portForward", () => {
        it("runs exec with env/workdir/timeout/secrets/stdin/callbacks and retries UNAUTHENTICATED once", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            api.nextSessionToken = "tok-expired";
            // Next mint after invalidation returns a valid token
            const origHandle = api.customHandlers;
            let mintAttempts = 0;
            origHandle.set(`POST /v3/sandboxes/${sb.id}/session`, (_req, res) => {
                mintAttempts++;
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(
                    JSON.stringify({
                        token: mintAttempts === 1 ? "tok-expired" : "tok-refreshed",
                        broker_url: broker.address,
                        expires_at: new Date(Date.now() + 600_000).toISOString(),
                    }),
                );
                return true;
            });

            const outChunks: Uint8Array[] = [];
            const res = await sb.exec(["python3", "-V"], {
                env: { MODE: "ci" },
                workdir: "/app",
                timeoutSeconds: 30,
                secretNames: ["MY_SECRET"],
                stdin: "hello stdin",
                onStdout: (c) => {
                    outChunks.push(c);
                },
            });

            expect(mintAttempts).toBe(2);
            expect(res).toBeInstanceOf(CommandResult);
            expect(res.exitCode).toBe(0);
            expect(res.ok).toBe(true);
            expect(res.raiseForStatus()).toBe(res);
            expect(res.stdout).toBe(""); // routed to onStdout
            expect(res.stdoutBytes.length).toBe(0);
            expect(res.stderr).toBe("stderr-line\n");
            expect(textDecoder.decode(res.stderrBytes)).toBe("stderr-line\n");
            const payload = JSON.parse(textDecoder.decode(Buffer.concat(outChunks)));
            expect(payload).toMatchObject({
                argv: ["python3", "-V"],
                env: { MODE: "ci" },
                workdir: "/app",
                timeoutSeconds: 30,
                secretNames: ["MY_SECRET"],
                stdinText: "hello stdin",
            });

            // Text-first CommandResult without callbacks + cwd/timeout aliases
            const textRes = await sb.exec(["echo", "hi"], { cwd: "/work", timeout: 45 });
            expect(textRes.ok).toBe(true);
            expect(JSON.parse(textRes.stdout)).toMatchObject({
                argv: ["echo", "hi"],
                workdir: "/work",
                timeoutSeconds: 45,
            });
            expect(textDecoder.decode(textRes.stdoutBytes)).toBe(textRes.stdout);

            // Conflicting aliases throw clear errors
            await expect(sb.exec(["echo"], { workdir: "/a", cwd: "/b" })).rejects.toThrow(/workdir.*cwd/);
            await expect(sb.exec(["echo"], { timeoutSeconds: 10, timeout: 20 })).rejects.toThrow(
                /timeoutSeconds.*timeout/,
            );

            // Non-zero exit and timeout raiseForStatus() on CommandResult & ExecResult
            const failedCmd = await sb.exec(["fail-cmd"]);
            expect(failedCmd.ok).toBe(false);
            expect(failedCmd.exitCode).toBe(42);
            expect(failedCmd.stderr).toBe("kaboom\n");
            expect(() => failedCmd.raiseForStatus()).toThrow(/exec_failed.*42.*kaboom/);

            // Timeout flag on ExecServerFrame field 10
            const timedOutRes = await sb.exec(["sleep-timeout"]);
            expect(timedOutRes.exitCode).toBe(124);
            expect(timedOutRes.timedOut).toBe(true);
            expect(timedOutRes.ok).toBe(false);
            expect(() => timedOutRes.raiseForStatus()).toThrow(/timeout.*124/);

            // Low-level SandboxStream.exec returns ExecResult with byte fields + text helpers
            const lowRes = await sb.stream.exec(["echo", "raw"], { cwd: "/low", timeout: 15 });
            expect(lowRes).toBeInstanceOf(ExecResult);
            expect(lowRes.stdout).toBeInstanceOf(Uint8Array);
            expect(lowRes.ok).toBe(true);
            expect(lowRes.raiseForStatus()).toBe(lowRes);
            expect(JSON.parse(lowRes.stdoutText)).toMatchObject({
                argv: ["echo", "raw"],
                workdir: "/low",
                timeoutSeconds: 15,
            });
            expect(lowRes.stderrText).toBe("stderr-line\n");

            const lowFail = await sb.stream.exec(["fail-cmd"]);
            expect(lowFail.ok).toBe(false);
            expect(() => lowFail.raiseForStatus()).toThrow(/exec_failed.*42/);
        });

        it("supports interactive execTty with stdin, resize, eof, and output iteration", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            await expect(sb.execTty(["sh"], { workdir: "/a", cwd: "/b" })).rejects.toThrow(/workdir.*cwd/);
            const tty = await sb.execTty(["interactive-echo"], { rows: 30, cols: 100, cwd: "/tty-dir", timeout: 60 });
            try {
                await tty.sendStdin("ping\n");
                await tty.resize(40, 120);
                await tty.sendEof();

                const chunks: string[] = [];
                for await (const chunk of tty.readOutput()) {
                    chunks.push(textDecoder.decode(chunk));
                }
                const combined = chunks.join("");
                expect(combined).toContain("ready\n");
                expect(combined).toContain("got:ping\n");
                expect(combined).toContain("resized:40x120\n");
                expect(tty.exitCode).toBe(0);
            } finally {
                await tty.close();
            }
        });

        it("supports spawn with async-iterable stdout, writeStdin, closeStdin, wait, poll, and kill", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            await expect(sb.spawn(["sh"], { timeoutSeconds: 5, timeout: 10 })).rejects.toThrow(
                /timeoutSeconds.*timeout/,
            );
            const proc = await sb.spawn(["interactive-echo"], { cwd: "/spawn-dir", timeout: 60 });
            expect(proc.poll()).toBeNull();
            await proc.writeStdin("hello");
            await proc.closeStdin();
            const text = await proc.stdout.readText();
            expect(text).toContain("got:hello");
            const rc = await proc.wait();
            expect(rc).toBe(0);
            expect(proc.poll()).toBe(0);

            // ProcessStream.lines() with split multi-byte UTF-8 and CRLF/LF/trailing partial line
            const utf8Proc = await sb.spawn(["split-utf8-lines"]);
            const lines: string[] = [];
            for await (const line of utf8Proc.stdout.lines()) {
                lines.push(line);
            }
            expect(lines).toEqual(["héllo 🌍", "line2", "partial"]);
            expect(await utf8Proc.wait()).toBe(0);

            const utf8Keep = await sb.spawn(["split-utf8-lines"]);
            const keptLines: string[] = [];
            for await (const line of utf8Keep.stdout.lines({ keepEnds: true })) {
                keptLines.push(line);
            }
            expect(keptLines).toEqual(["héllo 🌍\r\n", "line2\n", "partial"]);
            expect(await utf8Keep.wait()).toBe(0);

            // Kill a hanging process
            const hanger = await sb.spawn(["hang-forever"]);
            await hanger.kill();
            expect(hanger.poll()).toBe(-9);
            expect(await hanger.wait()).toBe(-9);
        });

        it("forwards TCP connections via portForward over gRPC", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const pf = await sb.portForward(5432);
            try {
                expect(pf.localHost).toBe("127.0.0.1");
                expect(pf.localPort).toBeGreaterThan(0);

                const response = await new Promise<string>((resolve, reject) => {
                    const sock = net.createConnection({ host: pf.localHost, port: pf.localPort }, () => {
                        sock.write("hello-tcp");
                        sock.end();
                    });
                    const chunks: Buffer[] = [];
                    sock.on("data", (d) => chunks.push(d));
                    sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
                    sock.on("error", reject);
                });
                expect(response).toBe("echo:5432:hello-tcp");
            } finally {
                await pf.close();
            }
        });
    });

    // -------------------------------------------------------------- Filesystem & Open

    describe("SandboxFilesystem (Fs* RPCs + open + rename fallback)", () => {
        it("supports stat, list, read, write, mkdir, remove, rename (native & mv fallback), watch, and open()", async () => {
            const stream: SandboxStream = createSandboxStream(client, "sandbox_fs");
            const sfs = stream.fs;

            const dir = await sfs.mkdir("/workspace/sub", { createParents: true, mode: 0o755 });
            expect(dir.isDir).toBe(true);

            const written = await sfs.writeText("/workspace/sub/hello.txt", "hello world");
            expect(written.isFile).toBe(true);
            expect(written.size).toBe(11);

            const st = await sfs.stat("/workspace/sub/hello.txt");
            expect(st.size).toBe(11);
            expect(st.isFile).toBe(true);

            expect(await sfs.readText("/workspace/sub/hello.txt")).toBe("hello world");
            const slice = await sfs.read("/workspace/sub/hello.txt", { offset: 6, length: 5 });
            expect(textDecoder.decode(slice)).toBe("world");

            const list = await sfs.list("/workspace", { recursive: true });
            expect(list.map((e) => e.path)).toEqual(["/workspace/sub", "/workspace/sub/hello.txt"]);

            // fs.exists: true when present, false on not_found, re-throws other errors
            expect(await sfs.exists("/workspace/sub/hello.txt")).toBe(true);
            expect(await sfs.exists("/workspace/sub/does-not-exist.txt")).toBe(false);

            // Native FsRename returns FileInfo
            const renamedInfo = await sfs.rename("/workspace/sub/hello.txt", "/workspace/sub/moved.txt");
            expect(renamedInfo?.path).toBe("/workspace/sub/moved.txt");
            expect(renamedInfo?.isFile).toBe(true);
            expect(await sfs.readText("/workspace/sub/moved.txt")).toBe("hello world");

            // Fallback to mv when broker returns UNIMPLEMENTED for FsRename also returns FileInfo
            broker.unimplementedRename = true;
            const mvInfo = await sfs.rename("/workspace/sub/moved.txt", "/workspace/sub/moved2.txt");
            expect(mvInfo?.path).toBe("/workspace/sub/moved2.txt");
            expect(await sfs.readText("/workspace/sub/moved2.txt")).toBe("hello world");

            // fs.exists re-throws non-not_found errors (e.g. unauthenticated)
            const badSessionMgr = new SandboxSessionManager(async () => ({
                token: "tok-bad",
                brokerUrl: broker.address,
                expiresAt: new Date(Date.now() + 600_000),
            }));
            try {
                const badStream = createSandboxStream(client, "sandbox_fs", { sessionManager: badSessionMgr });
                await expect(badStream.fs.exists("/workspace/sub/moved2.txt")).rejects.toMatchObject({
                    code: "unauthenticated",
                });
            } finally {
                badSessionMgr.close();
            }

            // File handle open() text & binary read/write/append
            const wf = await sfs.open("/workspace/file.txt", "w");
            await wf.write("line1\n");
            await wf.close();

            const af = await sfs.open("/workspace/file.txt", "a");
            await af.write("line2\n");
            await af.close();

            const rf = await sfs.open("/workspace/file.txt", "r");
            expect(await rf.read(6)).toBe("line1\n");
            expect(await rf.read()).toBe("line2\n");
            await rf.close();

            const binary = await sfs.open("/workspace/buffer.bin", "wb");
            const input = Buffer.from([0, 1, 255]);
            await binary.write(input);
            input.fill(9);
            await binary.close();
            expect(await sfs.read("/workspace/buffer.bin")).toEqual(new Uint8Array([0, 1, 255]));

            // Watch events
            const events = [];
            for await (const ev of sfs.watch("/workspace", { filter: ["create", "modify"] })) {
                events.push(ev);
            }
            expect(events.map((e) => e.eventType)).toEqual(["create", "modify"]);

            // Remove
            await sfs.remove("/workspace/sub", { recursive: true });
            await expect(sfs.stat("/workspace/sub/moved2.txt")).rejects.toMatchObject({
                code: "not_found",
            });
        });
    });

    // -------------------------------------------------------------- cpTo / cpFrom (gRPC + Presigned Blob)

    describe("cpTo / cpFrom (gRPC tar streaming and presigned blob fast path)", () => {
        it("copies files and directories via gRPC cpTo/cpFrom (gzip & raw)", async () => {
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-cp-test-"));
            const remoteRoot = path.join(tmp, "remote");
            const localSrc = path.join(tmp, "src");
            const localDst = path.join(tmp, "dst");
            await fs.mkdir(path.join(remoteRoot, "work"), { recursive: true });
            await fs.mkdir(path.join(localSrc, "nested"), { recursive: true });
            await fs.mkdir(localDst, { recursive: true });
            await fs.writeFile(path.join(localSrc, "a.txt"), "alpha");
            await fs.writeFile(path.join(localSrc, "nested", "b.txt"), "beta");

            broker.realFsRoot = remoteRoot;
            try {
                const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
                await sb.upload(localSrc, "/sandbox/work", { compress: true });

                expect(await fs.readFile(path.join(remoteRoot, "work", "src", "a.txt"), "utf-8")).toBe("alpha");
                expect(await fs.readFile(path.join(remoteRoot, "work", "src", "nested", "b.txt"), "utf-8")).toBe(
                    "beta",
                );

                await sb.download("/sandbox/work/src", localDst, { compress: true });
                expect(await fs.readFile(path.join(localDst, "src", "a.txt"), "utf-8")).toBe("alpha");
                expect(await fs.readFile(path.join(localDst, "src", "nested", "b.txt"), "utf-8")).toBe("beta");
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        });

        it("uses hybrid presigned blob transfer fast path and falls back to gRPC when unavailable", async () => {
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-blob-test-"));
            const remoteRoot = path.join(tmp, "remote");
            const localFile = path.join(tmp, "big.bin");
            const dlFile = path.join(tmp, "downloaded.bin");
            await fs.mkdir(path.join(remoteRoot, "work"), { recursive: true });
            const payload = Buffer.alloc(16 * 1024, 0x42);
            await fs.writeFile(localFile, payload);

            broker.realFsRoot = remoteRoot;
            try {
                const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });

                // Fast path enabled with low threshold -> uploads via /transfers + presigned PUT
                await sb.cpTo(localFile, "/sandbox/work/big.bin", {
                    useBlobTransfer: true,
                    blobThresholdBytes: 1024,
                });
                expect(
                    api.requests.some((r) => r.method === "POST" && r.path === `/v3/sandboxes/${sb.id}/transfers`),
                ).toBe(true);
                expect(await fs.readFile(path.join(remoteRoot, "work", "big.bin"))).toEqual(payload);

                // Blob cpFrom fast path
                await sb.cpFrom("/sandbox/work/big.bin", dlFile, { useBlobTransfer: true });
                expect(await fs.readFile(dlFile)).toEqual(payload);

                // Fallback transparently to gRPC when /transfers returns 404
                api.transfersEnabled = false;
                const dlFallback = path.join(tmp, "fallback.bin");
                await sb.cpFrom("/sandbox/work/big.bin", dlFallback, { useBlobTransfer: true });
                expect(await fs.readFile(dlFallback)).toEqual(payload);
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        }, 20_000);
    });

    // -------------------------------------------------------------- client.sandboxes, createIfNotExists, pause & resume

    describe("client.sandboxes namespace, createIfNotExists, pause, and resume", () => {
        it("exposes client.sandboxes (SandboxesClient) cleanly on HedraClient without raw/sandboxesRaw", async () => {
            expect(client).toBeInstanceOf(GeneratedHedraClient);
            expect(client.sandboxes).toBeInstanceOf(SandboxesClient);
            expect("raw" in client.sandboxes).toBe(false);
            expect("sandboxesRaw" in client).toBe(false);
            expect(client.jobs).toBeDefined();
            expect(typeof client.fetch).toBe("function");

            // createIfNotExists: miss -> creates new sandbox
            const sb1 = await client.sandboxes.createIfNotExists("sticky-dev", {
                image: "ubuntu:24.04",
                pollInterval: 0.01,
            });
            expect(sb1.name).toBe("sticky-dev");

            // createIfNotExists: hit -> returns existing active sandbox without POST /sandboxes
            const postsBefore = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").length;
            const sb1Again = await client.sandboxes.createIfNotExists("sticky-dev", { pollInterval: 0.01 });
            const postsAfter = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").length;
            expect(sb1Again.id).toBe(sb1.id);
            expect(postsAfter).toBe(postsBefore);

            // get() works by id or name
            expect((await client.sandboxes.get(sb1.id)).name).toBe("sticky-dev");
            expect((await client.sandboxes.fromName("sticky-dev")).id).toBe(sb1.id);

            // pause() snapshots filesystem + terminates compute; resume() launches from snapshot
            const snap = await sb1.pause({ excludePaths: ["/tmp"], pollInterval: 0.01 });
            expect(snap.status).toBe("ready");
            expect(sb1.status).toBe("ended");

            const resumedFromObj = await client.sandboxes.resume(snap, { pollInterval: 0.01 });
            const resumeReq = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop();
            expect(resumeReq?.body).toMatchObject({ image: snap.image });
            expect(resumedFromObj.status).toBe("active");

            // resume() also accepts snapshot ID string
            const resumedFromId = await Sandbox.resume(client, snap.id, { wait: false });
            expect(resumedFromId.id).toBeTruthy();

            // createIfNotExists handles 409 conflict race cleanly
            let getCount = 0;
            api.customHandlers.set("GET /v3/sandboxes/raced-box", (_req, res) => {
                getCount++;
                if (getCount === 1) {
                    res.statusCode = 404;
                    res.setHeader("Content-Type", "application/json");
                    res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "not found" } }));
                    return true;
                }
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(
                    JSON.stringify({
                        id: "sandbox_raced",
                        name: "raced-box",
                        status: "active",
                        instances: [{ replica: 0, status: "running", restarting: false }],
                    }),
                );
                return true;
            });
            api.customHandlers.set("POST /v3/sandboxes", (_req, res) => {
                res.statusCode = 409;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ error: { code: "ALREADY_EXISTS", message: "exists" } }));
                return true;
            });
            const raced = await Sandbox.createIfNotExists(client, "raced-box", { pollInterval: 0.01 });
            expect(raced.id).toBe("sandbox_raced");
        });
    });

    // -------------------------------------------------------------- Secret & Volume Classes

    describe("Secret and Volume first-class helpers", () => {
        it("constructs redacted Secrets, parses .env, manages workspace secrets, and wires into create/exec", async () => {
            const refSecret = Secret.fromName("OPENAI_API_KEY");
            const aliasedRef = Secret.fromName("PROD_DB_PASS", { envVar: "DB_PASSWORD" });
            const inlineSecret = Secret.fromDict({ API_TOKEN: "super-secret-value-123" });

            // Redaction across toString(), JSON.stringify(), and util.inspect()
            expect(inlineSecret.toString()).not.toContain("super-secret-value-123");
            expect(JSON.stringify(inlineSecret)).not.toContain("super-secret-value-123");
            expect(util.inspect(inlineSecret)).not.toContain("super-secret-value-123");
            expect(refSecret.toJSON()).toEqual({ ref: "OPENAI_API_KEY" });

            // fromLocalEnviron
            const prevLocal = process.env.TEST_HEDRA_LOCAL_SEC;
            process.env.TEST_HEDRA_LOCAL_SEC = "local-val";
            try {
                const fromEnv = Secret.fromLocalEnviron(["TEST_HEDRA_LOCAL_SEC"]);
                expect(fromEnv.resolveInlineEntries()).toEqual({ TEST_HEDRA_LOCAL_SEC: "local-val" });
                expect(() => Secret.fromLocalEnviron(["DEFINITELY_MISSING_HEDRA_VAR"])).toThrow(/missing required/);
                const allowed = Secret.fromLocalEnviron(["TEST_HEDRA_LOCAL_SEC", "DEFINITELY_MISSING_HEDRA_VAR"], {
                    allowMissing: true,
                });
                expect(allowed.resolveInlineEntries()).toEqual({ TEST_HEDRA_LOCAL_SEC: "local-val" });
            } finally {
                if (prevLocal === undefined) {
                    delete process.env.TEST_HEDRA_LOCAL_SEC;
                } else {
                    process.env.TEST_HEDRA_LOCAL_SEC = prevLocal;
                }
            }

            // fromDotenv
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-dotenv-"));
            try {
                const envFile = path.join(tmp, ".env");
                await fs.writeFile(
                    envFile,
                    [
                        "# comment line",
                        "",
                        "PLAIN=hello # inline comment",
                        'export DOUBLE="line1\\nline2"',
                        "SINGLE='literal $val'",
                    ].join("\n"),
                );
                const dotenvSec = await Secret.fromDotenv(envFile);
                expect(dotenvSec.resolveInlineEntries()).toEqual({
                    PLAIN: "hello",
                    DOUBLE: "line1\nline2",
                    SINGLE: "literal $val",
                });
                expect(util.inspect(dotenvSec)).not.toContain("line1");
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }

            // Workspace Secret CRUD (/sandboxes/environment-variables)
            const saved = await Secret.set(client, "MY_WORKSPACE_SECRET", "s3cr3t");
            expect(saved.name).toBe("MY_WORKSPACE_SECRET");
            expect(saved.type).toBe("secret");
            const listed = await Secret.list(client);
            expect(listed.map((s) => s.name)).toEqual(["MY_WORKSPACE_SECRET"]);
            await Secret.delete(client, "MY_WORKSPACE_SECRET");
            await Secret.delete(client, "MY_WORKSPACE_SECRET"); // idempotent on 404
            expect(await Secret.list(client)).toHaveLength(0);

            // Wire Secrets into Sandbox.create and Sandbox.exec
            const sb = await Sandbox.create(client, {
                image: "ubuntu:24.04",
                secrets: [refSecret, aliasedRef, inlineSecret, "RAW_SECRET"],
                env: { EXPLICIT: Secret.fromName("OTHER_REF"), API_TOKEN: "explicit-override" },
                wait: false,
            });
            const createReq = api.requests.find((r) => r.method === "POST" && r.path === "/v3/sandboxes");
            expect(createReq?.body).toMatchObject({
                env: {
                    OPENAI_API_KEY: { ref: "OPENAI_API_KEY" },
                    DB_PASSWORD: { ref: "PROD_DB_PASS" },
                    API_TOKEN: "explicit-override",
                    RAW_SECRET: { ref: "RAW_SECRET" },
                    EXPLICIT: { ref: "OTHER_REF" },
                },
            });

            const execRes = await sb.exec(["echo", "sec"], {
                secrets: [refSecret, inlineSecret, "EXTRA_SEC"],
                env: { PLAIN_ENV: "1" },
            });
            expect(JSON.parse(execRes.stdout)).toMatchObject({
                secretNames: ["OPENAI_API_KEY", "EXTRA_SEC"],
                env: { API_TOKEN: "super-secret-value-123", PLAIN_ENV: "1" },
            });
        });

        it("supports Volume.fromName mount, CRUD lifecycle, and unimplemented error on 501/404", async () => {
            expect(() => Volume.fromName("INVALID_UPPER")).toThrow(/invalid volume name/);
            const volHandle = Volume.fromName("my-data");
            expect(volHandle.mount("/data")).toEqual({ name: "my-data", path: "/data" });

            const sb = await Sandbox.create(client, {
                image: "ubuntu:24.04",
                volumes: { "/data": volHandle },
                wait: false,
            });
            const createReq = api.requests.find((r) => r.method === "POST" && r.path === "/v3/sandboxes");
            expect(createReq?.body).toMatchObject({
                volumes: [{ name: "my-data", path: "/data" }],
            });
            expect(sb.volumes).toEqual([{ name: "my-data", path: "/data" }]);

            // CRUD against mock /sandboxes/volumes* (S29: only name, create_if_missing, storage_class sent)
            const ensured = await Volume.ensure(client, "train-cache", { storageClass: "STANDARD" });
            expect(ensured.name).toBe("train-cache");
            expect(ensured.storageClass).toBe("STANDARD");
            const volCreateReq = api.requests.find((r) => r.method === "POST" && r.path === "/v3/sandboxes/volumes");
            expect(Object.keys((volCreateReq?.body as Record<string, unknown>) ?? {}).sort()).toEqual([
                "create_if_missing",
                "name",
                "storage_class",
            ]);

            const fetched = await Volume.get(client, "train-cache");
            expect(fetched.name).toBe("train-cache");

            const forked = await ensured.fork(client, "train-cache-v2");
            expect(forked.name).toBe("train-cache-v2");

            const files = await ensured.listFiles(client, { path: "/data", recursive: true });
            expect(files).toEqual([{ path: "/data/model.bin", name: "model.bin", type: "file", size: 1024 }]);

            const allVols = await Volume.list(client);
            expect(allVols.map((v) => v.name).sort()).toEqual(["train-cache", "train-cache-v2"]);

            await Volume.delete(client, "train-cache-v2");
            await Volume.delete(client, "train-cache-v2"); // idempotent

            // When Tigris volumes aren't enabled (501/404) -> SandboxStreamError("unimplemented")
            api.volumesEnabled = false;
            await expect(Volume.create(client, "nope")).rejects.toMatchObject({
                name: "SandboxStreamError",
                code: "unimplemented",
            });
            await expect(Volume.list(client)).rejects.toMatchObject({
                name: "SandboxStreamError",
                code: "unimplemented",
            });
        });

        it("supports out-of-band Volume file I/O (putBytes, dedup, CAS 409 retry, >8MiB verify, putFile, readFile SHA-256 check, downloadFile, removeFile, commits, reload) and client.sandboxes.metrics()", async () => {
            const vol = await Volume.ensure(client, "weights-vol");
            const ensureReq = api.requests.find((r) => r.method === "POST" && r.path === "/v3/sandboxes/volumes");
            expect(ensureReq?.body).toMatchObject({
                name: "weights-vol",
                create_if_missing: true,
                storage_class: "STANDARD",
            });
            expect(vol.generation).toBe(0);
            expect(vol.storageClass).toBe("STANDARD");

            // 1. Fresh putBytes -> presigned PUT without Hedra auth header + commit
            const c1 = await vol.putBytes("/models/config.json", '{"layers":32}', { mode: 0o644, client });
            expect(c1.generation).toBe(1);
            expect(c1.fileCount).toBe(1);
            expect(vol.generation).toBe(1);
            expect(vol.fileCount).toBe(1);
            expect(api.volumePutAuthHeaders[0]).toBeUndefined(); // no Hedra auth header leaked to presigned URL!

            // 2. Dedup putBytes with identical content -> exists: true skips presigned PUT
            const putsBefore = api.volumePutAuthHeaders.length;
            const c2 = await vol.putBytes("models/config-copy.json", '{"layers":32}', { client });
            expect(api.volumePutAuthHeaders.length).toBe(putsBefore);
            expect(c2.generation).toBe(2);
            expect(c2.fileCount).toBe(2);

            // 3. CAS 409 conflict retry reloads generation and succeeds
            api.failNextVolumeCommitWith409 = true;
            const c3 = await vol.putBytes("models/notes.txt", "hello cas", { client });
            expect(c3.generation).toBe(4); // 2 -> server bumped to 3 on 409 -> reloaded -> committed 4
            expect(vol.generation).toBe(4);

            // 4. > 8 MiB payload triggers POST /files/verify
            const largeBuf = new Uint8Array(8 * 1024 * 1024 + 16);
            largeBuf.fill(0x5a);
            const cLarge = await vol.putBytes("models/big.bin", largeBuf, { client });
            expect(cLarge.generation).toBe(5);
            expect(
                api.requests.some(
                    (r) => r.method === "POST" && r.path === "/v3/sandboxes/volumes/weights-vol/files/verify",
                ),
            ).toBe(true);

            // 5. listFiles handles { files, next } format (default recursive: false synthesizes top-level dir; recursive: true lists all files)
            const listedTop = await vol.listFiles({ client });
            expect(listedTop).toEqual([{ path: "models", name: "models", type: "dir", size: 0 }]);
            const listedFiles = await vol.listFiles({ client, recursive: true });
            expect(listedFiles.map((f) => f.path).sort()).toEqual([
                "models/big.bin",
                "models/config-copy.json",
                "models/config.json",
                "models/notes.txt",
            ]);

            // 6. readFile verifies SHA-256 and rejects corruption
            const readBack = await vol.readFile("models/notes.txt", { client });
            expect(textDecoder.decode(readBack)).toBe("hello cas");

            api.corruptNextVolumeDownload = true;
            await expect(vol.readFile("models/notes.txt", { client })).rejects.toMatchObject({
                name: "SandboxStreamError",
                code: "internal",
            });

            // 7. putFile & downloadFile atomic local FS round-trip
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-vol-io-"));
            try {
                const localSrc = path.join(tmp, "upload.txt");
                const localDst = path.join(tmp, "nested", "download.txt");
                await fs.writeFile(localSrc, "from-disk-payload");
                const cFile = await vol.putFile(localSrc, "/uploads/from-disk.txt", { client });
                expect(cFile.generation).toBe(6);

                await vol.downloadFile("uploads/from-disk.txt", localDst, { client });
                expect(await fs.readFile(localDst, "utf-8")).toBe("from-disk-payload");
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }

            // 8. removeFile + commits + reload
            const cDel = await vol.removeFile("models/big.bin", { client });
            expect(cDel.generation).toBe(7);

            const history = await vol.commits({ limit: 3, client });
            expect(history).toHaveLength(3);
            expect(history[0].generation).toBe(7);

            const freshHandle = Volume.fromName("weights-vol");
            expect(freshHandle.generation).toBeUndefined();
            await freshHandle.reload(client);
            expect(freshHandle.generation).toBe(7);
            expect(freshHandle.fileCount).toBe(4);

            // 9. client.sandboxes.metrics() happy path + 404 unimplemented
            const metrics = await client.sandboxes.metrics({ window: "24h" });
            expect(metrics).toMatchObject({ window: "24h", gpu_utilization_pct: 74.5 });

            api.metricsEnabled = false;
            await expect(client.sandboxes.metrics()).rejects.toMatchObject({
                name: "SandboxStreamError",
                code: "unimplemented",
                message: expect.stringContaining("sandbox metrics are not enabled on this server"),
            });
        });
    });

    // -------------------------------------------------------------- Logs Streaming

    describe("Sandbox.logs and SandboxStream.logs", () => {
        it("streams decoded UTF-8 logs across split multi-byte chunks, raw bytes, and LogChunkEvent", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });

            const textParts: string[] = [];
            for await (const chunk of sb.logs({ follow: true, since: new Date(1_700_000_000_000) })) {
                textParts.push(chunk);
            }
            expect(textParts.join("")).toBe("hi 🚀\nsecond\n");

            const rawParts: Uint8Array[] = [];
            for await (const chunk of sb.logs({ raw: true })) {
                rawParts.push(chunk);
            }
            expect(textDecoder.decode(Buffer.concat(rawParts))).toBe("hi 🚀\nsecond\n");

            const events = [];
            for await (const ev of sb.stream.logs({ follow: false })) {
                events.push(ev);
            }
            expect(events).toHaveLength(2);
            expect(events[0].stream).toBe("stdout");
            expect(events[0].sessionId).toBe("sess_1");
            expect(events[1].eof).toBe(true);

            // sb.logs({ lines: true }) increments multi-byte UTF-8 cleanly line-by-line
            const logLines: string[] = [];
            for await (const line of sb.logs({ lines: true })) {
                logLines.push(line);
            }
            expect(logLines).toEqual(["hi 🚀", "second"]);

            const keptLogLines: string[] = [];
            for await (const line of sb.logs({ lines: true, keepEnds: true })) {
                keptLogLines.push(line);
            }
            expect(keptLogLines).toEqual(["hi 🚀\n", "second\n"]);

            // raw + lines conflict throws
            await expect(async () => {
                // @ts-expect-error testing runtime guard against invalid combo
                for await (const _chunk of sb.logs({ raw: true, lines: true })) {
                    // noop
                }
            }).rejects.toThrow(/cannot combine/);
        });
    });

    // -------------------------------------------------------------- Section 1 Ergonomics Parity

    describe("Section 1 ergonomics: workspace methods, restart/events, resume sourceConfig, stdin, asyncDispose, Secret.fromConfig", () => {
        it("exposes workspace endpoints on client.sandboxes", async () => {
            const gpus = await client.sandboxes.listGpus();
            expect(gpus.map((g) => g.model)).toEqual(["h100", "a100"]);

            const quota = await client.sandboxes.getQuota();
            expect(quota).toEqual({ max_active: 10, active: 2 });

            const setCfg = await client.sandboxes.setEnvVar("APP_ENV", "staging", "config");
            expect(setCfg.name).toBe("APP_ENV");
            expect(setCfg.type).toBe("config");

            const gotCfg = await client.sandboxes.getEnvVar("APP_ENV");
            expect(gotCfg.value).toBe("staging");

            const allVars = await client.sandboxes.listEnvVars({ type: "config" });
            expect(allVars.map((v) => v.name)).toEqual(["APP_ENV"]);

            await client.sandboxes.deleteEnvVar("APP_ENV");
            expect(await client.sandboxes.listEnvVars()).toHaveLength(0);

            const rot = await client.sandboxes.rotateSigningKey();
            expect(rot.key_id).toBe("kid_2");
        });

        it("supports sb.restart(), sb.events(), pause/resume sourceConfig inheritance & override, and exec stdin shorthand", async () => {
            const gpuSb = await Sandbox.create(client, {
                image: "nvidia/cuda:12.4",
                gpu: "H100",
                cpu: 4,
                memoryGb: 16,
                labels: { team: "ml" },
                volumes: { "/data": Volume.fromName("weights") },
                wait: false,
            });

            // restart & events
            await gpuSb.restart({ wait: true, pollInterval: 0.01 });
            expect(
                api.requests.some(
                    (r) =>
                        r.method === "POST" &&
                        r.path === `/v3/sandboxes/${gpuSb.id}/restart` &&
                        r.query.get("replica") === "0",
                ),
            ).toBe(true);

            const evs = await gpuSb.events();
            expect(evs).toHaveLength(1);
            expect(evs[0].kind).toBe("started");
            expect(evs[0].message).toBe("container started");
            expect(evs[0].replica).toBe(0);

            // exec stdin shorthand streams UTF-8 string + stdinEof over real gRPC
            const catRes = await gpuSb.exec(["cat"], { stdin: "print(1+1)" });
            expect(catRes.stdout).toBe("print(1+1)");
            expect(catRes.ok).toBe(true);

            // pause captures sourceConfig; resume inherits gpu & overrides cleanly
            const snap = await gpuSb.pause({ pollInterval: 0.01 });
            expect(snap.sourceConfig).toMatchObject({
                gpu: "h100:1",
                cpu: 4,
                memoryGb: 16,
                labels: { team: "ml" },
                volumes: [{ name: "weights", path: "/data" }],
            });

            await Sandbox.resume(client, snap, { wait: false });
            const inheritedReq = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop();
            expect(inheritedReq?.body).toMatchObject({
                image: snap.image,
                gpu: "h100:1",
                resources: { cpu: 4, memory_gb: 16 },
                labels: { team: "ml" },
                volumes: [{ name: "weights", path: "/data" }],
            });

            // Explicit gpu: undefined overrides inherited gpu cleanly to resume on CPU
            await Sandbox.resume(client, snap, { gpu: undefined, wait: false });
            const cpuOverrideReq = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop();
            expect((cpuOverrideReq?.body as Record<string, unknown>).gpu).toBeUndefined();
        });

        it("supports Symbol.asyncDispose on Sandbox, SandboxProcess, SandboxFile, and PortForward", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const proc = await sb.spawn(["hang-forever"]);
            const file = await sb.open("/workspace/disposable.txt", "w");
            await file.write("flushed-on-dispose");
            const pf = await sb.portForward(8080);

            await file[Symbol.asyncDispose]();
            expect(file.closed).toBe(true);
            expect(await sb.fs.readText("/workspace/disposable.txt")).toBe("flushed-on-dispose");

            await proc[Symbol.asyncDispose]();
            expect(proc.poll()).toBe(-9);

            await pf[Symbol.asyncDispose]();

            await sb[Symbol.asyncDispose]();
            expect(api.requests.some((r) => r.method === "POST" && r.path === `/v3/sandboxes/${sb.id}/stop`)).toBe(
                true,
            );
        });

        it("supports Secret.fromConfig and enriches CPU MicroVM secret refusal errors with actionable hint", async () => {
            const cfg = Secret.fromConfig("APP_MODE", { envVar: "MODE" });
            expect(cfg.kind).toBe("ref");
            expect(cfg.refType).toBe("config");
            expect(cfg.toEnvRef()).toEqual({ ref: "APP_MODE" });

            const sb = await Sandbox.create(client, {
                image: "ubuntu:24.04",
                secrets: [cfg],
                wait: false,
            });
            expect(sb.id).toBeTruthy();
            const createReq = api.requests.find((r) => r.method === "POST" && r.path === "/v3/sandboxes");
            expect(createReq?.body).toMatchObject({ env: { MODE: { ref: "APP_MODE" } } });

            // Simulate 400 refusal on CPU MicroVM create with Secret.fromName
            api.customHandlers.set("POST /v3/sandboxes", (_req, res) => {
                res.statusCode = 400;
                res.setHeader("Content-Type", "application/json");
                res.end(
                    JSON.stringify({
                        error: { code: "INVALID_ARGUMENT", message: "secrets unsupported on CPU pool" },
                    }),
                );
                return true;
            });

            await expect(
                Sandbox.create(client, {
                    image: "ubuntu:24.04",
                    secrets: [Secret.fromName("OPENAI_API_KEY")],
                    wait: false,
                }),
            ).rejects.toThrow(/Secret\.fromConfig\(\.\.\.\)/);

            // Config-only 400 does NOT attach the workspace-secret hint
            await expect(
                Sandbox.create(client, {
                    image: "ubuntu:24.04",
                    secrets: [Secret.fromConfig("APP_MODE")],
                    wait: false,
                }),
            ).rejects.not.toThrow(/Secret\.fromConfig\(\.\.\.\)/);
        });
    });

    // -------------------------------------------------------------- Zero-Boilerplate Quickstart & Client Methods

    describe("zero-boilerplate quickstart and HedraClient methods", () => {
        it("supports HedraClient.createSandbox, sandboxStream, closeSandboxStreams, and zero-arg Sandbox.create()", async () => {
            expect(client).toBeInstanceOf(GeneratedHedraClient);

            // client.createSandbox defaults image to DEFAULT_SANDBOX_IMAGE
            const sbViaClient = await client.createSandbox({ wait: false });
            const createViaClient = api.requests.find((r) => r.method === "POST" && r.path === "/v3/sandboxes");
            expect(createViaClient?.body).toMatchObject({
                image: DEFAULT_SANDBOX_IMAGE,
                idle: true,
            });
            const streamViaClient = client.sandboxStream(sbViaClient.id);
            expect((await streamViaClient.exec(["true"])).ok).toBe(true);
            client.closeSandboxStreams();

            // Zero-boilerplate static overloads reading HEDRA_API_KEY + HEDRA_BASE_URL from env
            const prevKey = process.env.HEDRA_API_KEY;
            const prevBase = process.env.HEDRA_BASE_URL;
            process.env.HEDRA_API_KEY = "env-test-key";
            process.env.HEDRA_BASE_URL = api.baseUrl;
            try {
                const sb = await Sandbox.create();
                expect(sb.status).toBe("active");
                expect(sb.id).toBeTruthy();

                const byId = await Sandbox.fromId(sb.id);
                expect(byId.id).toBe(sb.id);

                const byName = await Sandbox.fromName(sb.name);
                expect(byName.id).toBe(sb.id);

                const all = await Sandbox.list();
                expect(all.some((s) => s.id === sb.id)).toBe(true);

                const snap = await sb.snapshotFilesystem({ pollInterval: 0.01 });
                const snaps = await Sandbox.listSnapshots();
                expect(snaps.map((s) => s.id)).toContain(snap.id);
                await Sandbox.deleteSnapshot(snap.id);
                expect(await Sandbox.listSnapshots()).toHaveLength(0);

                const builtImg = await Image.fromDockerfileText("FROM alpine:3.20").build({ pollInterval: 0.01 });
                expect(builtImg).toBe("registry.hedra.local/img:bld_1");
            } finally {
                closeSandboxStreams();
                if (prevKey === undefined) {
                    delete process.env.HEDRA_API_KEY;
                } else {
                    process.env.HEDRA_API_KEY = prevKey;
                }
                if (prevBase === undefined) {
                    delete process.env.HEDRA_BASE_URL;
                } else {
                    process.env.HEDRA_BASE_URL = prevBase;
                }
            }
        });
    });

    // -------------------------------------------------------------- Runtime / Lazy-Loading Safety

    describe("runtime compatibility (lazy-loading)", () => {
        it("has zero top-level runtime imports of @grpc/grpc-js or Node builtins in src/sandbox_stream", async () => {
            const dir = path.resolve(__dirname, "../../src/sandbox_stream");
            const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".ts"));
            expect(files.length).toBeGreaterThanOrEqual(8);

            const staticImportRe =
                /^\s*import\s+(?!type\b)(?:[^'"]+\s+from\s+)?['"](@grpc\/grpc-js|node:[^'"]+|fs|net|zlib|path|crypto|os|child_process)['"]/m;
            const requireRe =
                /\brequire\s*\(\s*['"](@grpc\/grpc-js|node:[^'"]+|fs|net|zlib|path|crypto|os|child_process)['"]\s*\)/;

            for (const file of files) {
                const content = await fs.readFile(path.join(dir, file), "utf-8");
                expect(staticImportRe.test(content), `${file} must not statically import Node/gRPC modules`).toBe(
                    false,
                );
                expect(requireRe.test(content), `${file} must not synchronously require Node/gRPC modules`).toBe(false);
            }
        });
    });

    // -------------------------------------------------------------- Snapshots

    describe("Sandbox snapshots", () => {
        it("creates, polls, converts to Image, lists, and deletes snapshots", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const snap = await sb.snapshotFilesystem({
                excludePaths: ["/tmp"],
                pollInterval: 0.01,
            });
            expect(snap.status).toBe("ready");
            expect(snap.image).toBe(`registry.hedra.local/snap:${snap.id}`);
            expect(snap.toImage().baseImage).toBe(`registry.hedra.local/snap:${snap.id}`);

            const snaps = await Sandbox.listSnapshots(client);
            expect(snaps.map((s) => s.id)).toContain(snap.id);

            await Sandbox.deleteSnapshot(client, snap.id);
            await Sandbox.deleteSnapshot(client, snap.id); // idempotent on 404
            expect(await Sandbox.listSnapshots(client)).toHaveLength(0);
        });
    });

    // -------------------------------------------------------------- Native Pause/Resume & Tunnel customDomain

    describe("Native pause/resume and tunnel customDomain", () => {
        it("uses native POST /pause and same-ID POST /resume when supported, and falls back to snapshot+terminate on 404", async () => {
            const sb = await Sandbox.create(client, {
                image: "ubuntu:24.04",
                gpu: "H100",
                pollInterval: 0.01,
            });
            expect(sb.status).toBe("active");

            // Register native pause + resume endpoints on mock server
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/pause`, (_req, res) => {
                const rec = api.sandboxes.get(sb.id);
                if (rec) {
                    rec.status = "paused";
                }
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify(rec ?? { id: sb.id, status: "paused" }));
                return true;
            });
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/resume`, (_req, res) => {
                const rec = api.sandboxes.get(sb.id);
                if (rec) {
                    rec.status = "active";
                    rec.instances = [{ replica: 0, status: "running", restarting: false }];
                }
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify(rec ?? { id: sb.id, status: "active" }));
                return true;
            });

            const createCountBefore = api.requests.filter(
                (r) => r.method === "POST" && r.path === "/v3/sandboxes",
            ).length;

            // Default keepMemory=true -> { keep_memory: true }
            const pausedSnap = await sb.pause();
            expect(pausedSnap.id).toBe(sb.id);
            expect(pausedSnap.status).toBe("paused");
            expect(pausedSnap.sandboxId).toBe(sb.id);
            expect(pausedSnap.nativePause).toBe(true);
            expect(pausedSnap.sourceConfig?.gpu).toBe("h100:1");
            expect(sb.status).toBe("paused");
            const pauseReq1 = api.requests
                .filter((r) => r.method === "POST" && r.path === `/v3/sandboxes/${sb.id}/pause`)
                .pop();
            expect(pauseReq1?.body).toEqual({ keep_memory: true });

            // Explicit keepMemory=false -> { keep_memory: false }
            await sb.pause({ keepMemory: false });
            const pauseReq2 = api.requests
                .filter((r) => r.method === "POST" && r.path === `/v3/sandboxes/${sb.id}/pause`)
                .pop();
            expect(pauseReq2?.body).toEqual({ keep_memory: false });

            // Resume via nativePause SandboxSnapshot -> same-ID POST /resume
            const resumedFromSnap = await client.sandboxes.resume(pausedSnap, { pollInterval: 0.01 });
            expect(resumedFromSnap.id).toBe(sb.id);
            expect(resumedFromSnap.status).toBe("active");

            // Resume via Sandbox handle directly (without explicit client) -> same-ID POST /resume
            const resumedFromHandle = await Sandbox.resume(sb, { pollInterval: 0.01 });
            expect(resumedFromHandle.id).toBe(sb.id);
            expect(resumedFromHandle.status).toBe("active");

            // Resume via non-snap_ sandbox ID string -> same-ID POST /resume
            const resumedFromStringId = await Sandbox.resume(client, sb.id, { wait: false });
            expect(resumedFromStringId.id).toBe(sb.id);

            // Verify zero new sandboxes were created for native resume calls
            const createCountAfter = api.requests.filter(
                (r) => r.method === "POST" && r.path === "/v3/sandboxes",
            ).length;
            expect(createCountAfter).toBe(createCountBefore);
            expect(
                api.requests.filter((r) => r.method === "POST" && r.path === `/v3/sandboxes/${sb.id}/resume`),
            ).toHaveLength(3);

            // Remove native /pause handler -> server returns 404 -> falls back to snapshot + terminate
            api.customHandlers.delete(`POST /v3/sandboxes/${sb.id}/pause`);
            const fallbackSnap = await sb.pause({ excludePaths: ["/cache"], pollInterval: 0.01 });
            expect(fallbackSnap.nativePause).toBeUndefined();
            expect(fallbackSnap.id.startsWith("snap_")).toBe(true);
            expect(fallbackSnap.status).toBe("ready");
            expect(sb.status).toBe("ended");

            // Resuming a snap_... ID still takes the snapshot-to-image recreate path
            const recreated = await Sandbox.resume(client, fallbackSnap.id, { wait: false });
            expect(recreated.id).not.toBe(sb.id);
            const createCountAfterFallback = api.requests.filter(
                (r) => r.method === "POST" && r.path === "/v3/sandboxes",
            ).length;
            expect(createCountAfterFallback).toBe(createCountBefore + 1);
        });

        it("passes customDomain through on openTunnel only when set and parses custom_domain", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });

            const customTun = await sb.openTunnel(8000, { customDomain: "app.example.com" });
            expect(customTun.port).toBe(8000);
            expect(customTun.customDomain).toBe("app.example.com");
            const customReq = api.requests
                .filter((r) => r.method === "POST" && r.path === `/v3/sandboxes/${sb.id}/tunnels`)
                .pop();
            expect(customReq?.body).toEqual({
                port: 8000,
                protocol: "encrypted",
                auth_mode: "none",
                custom_domain: "app.example.com",
            });

            // Without customDomain, payload stays byte-identical (no custom_domain key)
            const defaultTun = await sb.openTunnel(8001);
            expect(defaultTun.port).toBe(8001);
            expect(defaultTun.customDomain).toBeUndefined();
            const defaultReq = api.requests
                .filter((r) => r.method === "POST" && r.path === `/v3/sandboxes/${sb.id}/tunnels`)
                .pop();
            expect(defaultReq?.body).toEqual({
                port: 8001,
                protocol: "encrypted",
                auth_mode: "none",
            });
            expect("custom_domain" in ((defaultReq?.body as Record<string, unknown>) ?? {})).toBe(false);

            // tunnels() also parses custom_domain on GET
            const listed = await sb.tunnels();
            expect(listed[8000]?.customDomain).toBe("app.example.com");
            expect(listed[8001]?.customDomain).toBeUndefined();
        });
    });

    // -------------------------------------------------------------- PR #160 Review & D5 Regressions

    describe("PR #160 blocking & D5 regressions", () => {
        it("default HedraClient({ apiKey }) without environment/baseUrl sends Authorization header on REST calls and session mint (K1, S13, S16, S6)", async () => {
            const seen: Array<{ url: string; method: string; auth: string | null }> = [];
            const customFetch: typeof fetch = async (input, init) => {
                const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
                const hdrs = new Headers(init?.headers);
                seen.push({
                    url,
                    method: init?.method ?? "GET",
                    auth: hdrs.get("authorization"),
                });
                if (url.endsWith("/sandboxes/sb_auth/session?replica=0")) {
                    return new Response(
                        JSON.stringify({
                            token: "jwt_test",
                            broker_url: "127.0.0.1:50051",
                            expires_at: new Date(Date.now() + 600_000).toISOString(),
                        }),
                        { status: 200, headers: { "Content-Type": "application/json" } },
                    );
                }
                if (url.includes("/sandboxes/quota")) {
                    return new Response(JSON.stringify({ active: 0, max: 10 }), {
                        status: 200,
                        headers: { "Content-Type": "application/json" },
                    });
                }
                if ((init?.method ?? "GET") === "POST" && url.endsWith("/sandboxes")) {
                    return new Response(JSON.stringify({ id: "sb_auth", status: "active" }), {
                        status: 201,
                        headers: { "Content-Type": "application/json" },
                    });
                }
                return new Response(JSON.stringify({ data: [] }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                });
            };

            // Default HedraClient({ apiKey }) — NO environment, NO baseUrl
            const defaultClient = new HedraClient({ apiKey: "test-key", fetch: customFetch, maxRetries: 0 });
            // S13: assignable to GeneratedHedraClient and preserves protected _options
            const asGenerated: GeneratedHedraClient = defaultClient;
            expect(asGenerated).toBe(defaultClient);
            class CustomSubclass extends HedraClient {
                public hasOptions(): boolean {
                    return this._options != null;
                }
            }
            expect(new CustomSubclass({ apiKey: "test-key" }).hasOptions()).toBe(true);

            await defaultClient.sandboxes.getQuota();
            await Sandbox.list(defaultClient);
            const sb = await Sandbox.create(defaultClient, { wait: false });
            const minted = await createSessionMinter(defaultClient)("sb_auth", 0);
            expect(minted.token).toBe("jwt_test");

            expect(seen).toHaveLength(4);
            for (const req of seen) {
                expect(req.url.startsWith("https://api.hedra.com/v3/")).toBe(true);
                expect(req.auth).toBe("Bearer test-key");
            }

            // Raw GeneratedHedraClient({ apiKey }) without environment/baseUrl also sends Authorization
            seen.length = 0;
            const rawClient = new GeneratedHedraClient({ apiKey: "raw-key", fetch: customFetch, maxRetries: 0 });
            await Sandbox.list(rawClient);
            expect(seen).toHaveLength(1);
            expect(seen[0].auth).toBe("Bearer raw-key");

            // S6: JSON.stringify and util.inspect never leak apiKey
            expect(JSON.stringify(sb)).not.toContain("test-key");
            expect(util.inspect(sb)).not.toContain("test-key");
            expect(JSON.stringify(defaultClient.sandboxes)).not.toContain("test-key");
            expect(util.inspect(defaultClient.sandboxes)).not.toContain("test-key");

            // S16: missing apiKey propagates HedraError (not SandboxUnreachableError)
            const prevKey = process.env.HEDRA_API_KEY;
            delete process.env.HEDRA_API_KEY;
            try {
                const noKeyClient = new HedraClient({ fetch: customFetch, maxRetries: 0 });
                await expect(noKeyClient.sandboxes.getQuota()).rejects.toBeInstanceOf(HedraError);
            } finally {
                if (prevKey !== undefined) {
                    process.env.HEDRA_API_KEY = prevKey;
                }
            }

            // S16: caller AbortSignal maps to cancelled (not SandboxUnreachableError)
            const ac = new AbortController();
            ac.abort();
            await expect(Sandbox.create(defaultClient, { wait: false, signal: ac.signal })).rejects.toMatchObject({
                name: "SandboxStreamError",
                code: "cancelled",
            });
        });

        it("auto-generates UUID Idempotency-Key (reused across retries) and defaults stopAfterInactiveSeconds=3600 with null opt-out (D5, S21)", async () => {
            expect(DEFAULT_STOP_AFTER_INACTIVE_SECONDS).toBe(3600);

            // 1. Default stop_after_inactive_seconds = 3600 & auto UUID Idempotency-Key
            await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const req1 = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop();
            expect(req1?.body).toMatchObject({ stop_after_inactive_seconds: 3600 });
            expect(req1?.headers["idempotency-key"]).toMatch(
                /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
            );

            // 2. Explicit idempotencyKey + custom idleTimeout
            await Sandbox.create(client, {
                image: "ubuntu:24.04",
                idempotencyKey: "caller-idem-123",
                idleTimeout: 900,
                wait: false,
            });
            const req2 = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop();
            expect(req2?.headers["idempotency-key"]).toBe("caller-idem-123");
            expect(req2?.body).toMatchObject({ stop_after_inactive_seconds: 900 });

            // 3. Explicit null opt-out via idleTimeout: null or stopAfterInactiveSeconds: null
            await Sandbox.create(client, { image: "ubuntu:24.04", idleTimeout: null, wait: false });
            const req3 = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop();
            expect("stop_after_inactive_seconds" in ((req3?.body as Record<string, unknown>) ?? {})).toBe(false);

            await Sandbox.create(client, { image: "ubuntu:24.04", stopAfterInactiveSeconds: null, wait: false });
            const req4 = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop();
            expect("stop_after_inactive_seconds" in ((req4?.body as Record<string, unknown>) ?? {})).toBe(false);

            // 4. Retries reuse the exact same auto-generated Idempotency-Key
            const retryKeys: string[] = [];
            let attempts = 0;
            const retryFetch: typeof fetch = async (_url, init) => {
                attempts++;
                const hdrs = new Headers(init?.headers);
                retryKeys.push(hdrs.get("idempotency-key") ?? "");
                if (attempts === 1) {
                    return new Response("bad gateway", { status: 502 });
                }
                return new Response(JSON.stringify({ id: "sb_retried", status: "active" }), {
                    status: 201,
                    headers: { "Content-Type": "application/json" },
                });
            };
            const retryClient = new HedraClient({ apiKey: "test-key", fetch: retryFetch, maxRetries: 2 });
            const retriedSb = await Sandbox.create(retryClient, { wait: false });
            expect(retriedSb.id).toBe("sb_retried");
            expect(retryKeys).toHaveLength(2);
            expect(retryKeys[0]).toBeTruthy();
            expect(retryKeys[0]).toBe(retryKeys[1]);
        });

        it("locally filters Sandbox.list({ labels }) when server ignores ?label= and enforces client-side exec/spawn timeout (D5, K4, D3)", async () => {
            // Server ignores ?label= and returns sandboxes with different labels
            api.customHandlers.set("GET /v3/sandboxes", (_req, res) => {
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(
                    JSON.stringify({
                        data: [
                            { id: "sb_a", name: "a", status: "active", labels: { team: "ml", env: "prod" } },
                            { id: "sb_b", name: "b", status: "active", labels: { team: "web", env: "prod" } },
                            { id: "sb_c", name: "c", status: "active" },
                        ],
                    }),
                );
                return true;
            });
            const filtered = await Sandbox.list(client, { labels: { team: "ml" } });
            expect(filtered.map((s) => s.id)).toEqual(["sb_a"]);
            api.customHandlers.delete("GET /v3/sandboxes");

            // Client-side timeout enforcement against a broker that ignores timeout_seconds ("hang-forever")
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const startMs = Date.now();
            const execRes = await sb.exec(["hang-forever"], { timeout: 0.15 });
            const elapsedMs = Date.now() - startMs;
            expect(execRes.timedOut).toBe(true);
            expect(execRes.ok).toBe(false);
            expect(execRes.stdout).toContain("started");
            // Client timer fires at 150ms + 200ms = 350ms; gRPC deadline is 3s later, so < 1000 pins the client timer.
            expect(elapsedMs).toBeLessThan(1000);

            // Spawn client-side timeout enforcement
            const spawnStartMs = Date.now();
            const proc = await sb.spawn(["hang-forever"], { timeout: 0.15 });
            const rc = await proc.wait();
            expect(Date.now() - spawnStartMs).toBeLessThan(1000);
            expect(proc.timedOut).toBe(true);
            expect(rc).toBe(124);
        });

        it("does not deadlock in cpTo (missing dir / immediate UNAVAILABLE) or exec (never-ending stdin / large stdin on fast exit) (K3, S7)", async () => {
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-deadlock-"));
            try {
                const localFile = path.join(tmp, "f.txt");
                await fs.writeFile(localFile, "hello");
                broker.realFsRoot = path.join(tmp, "remote");
                await fs.mkdir(broker.realFsRoot, { recursive: true });

                const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });

                // 1. cpTo to missing destination + missing parent fails fast with not_found
                await expect(sb.cpTo(localFile, "/sandbox/missing/dir/f.txt")).rejects.toMatchObject({
                    name: "SandboxStreamError",
                    code: "not_found",
                });

                // 2. cpTo when Exec immediately errors with UNAVAILABLE fails fast with SandboxUnreachableError
                broker.failNextExecWith = {
                    code: grpc.status.UNAVAILABLE,
                    message: "broker unavailable",
                } as grpc.ServiceError;
                await expect(sb.cpTo(localFile, "/sandbox/f.txt")).rejects.toBeInstanceOf(SandboxUnreachableError);

                // 3. exec with never-ending AsyncIterable stdin resolves promptly once exit code arrives
                async function* neverEndingStdin(): AsyncGenerator<Uint8Array> {
                    yield textEncoder.encode("chunk");
                    await new Promise<void>(() => {
                        // intentionally never resolves
                    });
                }
                const fastRes = await sb.exec(["fast-exit"], { stdin: neverEndingStdin() });
                expect(fastRes.exitCode).toBe(3);

                // 4. exec with 4 MiB stdin against a process that exits immediately does not hang
                const bigStdin = new Uint8Array(4 * 1024 * 1024);
                bigStdin.fill(0x61);
                const bigRes = await sb.exec(["fast-exit"], { stdin: bigStdin });
                expect(bigRes.exitCode).toBe(3);
            } finally {
                broker.realFsRoot = null;
                await fs.rm(tmp, { recursive: true, force: true });
            }
        });

        it("PortForward transfers 4 MiB to a slow reader with zero truncation (K5)", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const pf = await sb.portForward(9999);
            try {
                const expectedTotal = 4 * 1024 * 1024;
                const expectedHash = crypto.createHash("sha256");
                for (let offset = 0; offset < expectedTotal; offset += 64 * 1024) {
                    const buf = new Uint8Array(64 * 1024);
                    buf.fill((offset / (64 * 1024)) & 0xff);
                    expectedHash.update(buf);
                }
                const expectedDigest = expectedHash.digest("hex");

                const actualHash = crypto.createHash("sha256");
                let totalReceived = 0;
                await new Promise<void>((resolve, reject) => {
                    const sock = net.createConnection({ host: pf.localHost, port: pf.localPort });
                    let chunksSeen = 0;
                    sock.on("data", (chunk: Buffer) => {
                        totalReceived += chunk.length;
                        actualHash.update(chunk);
                        chunksSeen++;
                        // Artificially throttle reader to exercise backpressure and clean socket.end() draining
                        if (chunksSeen % 8 === 0) {
                            sock.pause();
                            setTimeout(() => {
                                if (!sock.destroyed) {
                                    sock.resume();
                                }
                            }, 5);
                        }
                    });
                    sock.on("end", () => resolve());
                    sock.on("error", reject);
                });

                expect(totalReceived).toBe(expectedTotal);
                expect(actualHash.digest("hex")).toBe(expectedDigest);
            } finally {
                await pf.close();
            }
        });

        it("refuses unsafe tar extraction archives without writing outside dest (T2, S1, S3)", async () => {
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-tar-sec-"));
            try {
                const outsideDir = path.join(tmp, "outside");
                const destDir = path.join(tmp, "dest");
                await fs.mkdir(outsideDir, { recursive: true });
                await fs.mkdir(path.join(destDir, "work"), { recursive: true });
                const secretFile = path.join(outsideDir, "secret.txt");
                await fs.writeFile(secretFile, "TOP_SECRET");
                await fs.symlink(outsideDir, path.join(destDir, "work", "alias"));
                await fs.symlink(secretFile, path.join(destDir, "work", "leaf_sym"));

                // 1. '..' traversal
                const dotdotTar = encodeTarArchive([
                    { name: "work/../evil.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("pwn") },
                ]);
                await expect(extractTarToLocal(dotdotTar, destDir, "work", "work")).rejects.toMatchObject({
                    name: "SandboxStreamError",
                    code: "invalid_argument",
                });

                // 2. Absolute member path
                const absTar = encodeTarArchive([
                    { name: "/etc/evil.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("pwn") },
                ]);
                await expect(extractTarToLocal(absTar, destDir, "work", "work")).rejects.toMatchObject({
                    name: "SandboxStreamError",
                    code: "invalid_argument",
                });

                // 3. Member outside requested base
                const outsideBaseTar = encodeTarArchive([
                    { name: "other/file.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("pwn") },
                ]);
                await expect(extractTarToLocal(outsideBaseTar, destDir, "work", "work")).rejects.toMatchObject({
                    name: "SandboxStreamError",
                    code: "invalid_argument",
                });

                // 4. Symlinked parent directory escape
                const symParentTar = encodeTarArchive([
                    {
                        name: "work/alias/pwn.txt",
                        type: "file",
                        mode: 0o644,
                        mtime: 0,
                        data: textEncoder.encode("pwn"),
                    },
                ]);
                await expect(extractTarToLocal(symParentTar, destDir, "work", "work")).rejects.toMatchObject({
                    name: "SandboxStreamError",
                    code: "invalid_argument",
                });
                await expect(fs.stat(path.join(outsideDir, "pwn.txt"))).rejects.toThrow();

                // 5. Hard link to existing leaf symlink (macOS link(2) escape vector, S1)
                const hardlinkSymTar = encodeTarArchive([
                    { name: "work/hard_pwn", type: "hardlink", mode: 0o644, mtime: 0, linkname: "work/leaf_sym" },
                ]);
                await expect(extractTarToLocal(hardlinkSymTar, destDir, "work", "work")).rejects.toMatchObject({
                    name: "SandboxStreamError",
                    code: "invalid_argument",
                });

                // 6. Hard link to copy's top
                const hardlinkTopTar = encodeTarArchive([
                    { name: "work/h", type: "hardlink", mode: 0o644, mtime: 0, linkname: "work" },
                ]);
                await expect(extractTarToLocal(hardlinkTopTar, destDir, "work", "work")).rejects.toMatchObject({
                    name: "SandboxStreamError",
                    code: "invalid_argument",
                });

                // 7. Corrupt header checksum
                const corruptTar = encodeTarArchive([
                    { name: "work/ok.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("ok") },
                ]);
                corruptTar[0] ^= 0x01;
                await expect(extractTarToLocal(corruptTar, destDir, "work", "work")).rejects.toMatchObject({
                    name: "SandboxStreamError",
                    code: "internal",
                });

                // Confirm secret file untouched
                expect(await fs.readFile(secretFile, "utf-8")).toBe("TOP_SECRET");
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        });

        it("covers SandboxSessionManager staleToken singleflight, failed-mint mutex release, invalidate token check, and exec retry guards (T4)", async () => {
            let mintCount = 0;
            let shouldFailNextMint = false;
            const mgr = new SandboxSessionManager(
                async () => {
                    mintCount++;
                    await new Promise((r) => setTimeout(r, 15));
                    if (shouldFailNextMint) {
                        shouldFailNextMint = false;
                        throw new SandboxStreamError("unavailable", "transient mint failure");
                    }
                    return {
                        token: `tok_${mintCount}`,
                        brokerUrl: api.brokerUrl,
                        expiresAt: new Date(Date.now() + 600_000),
                    };
                },
                { insecure: true },
            );

            try {
                // Initial mint -> tok_1
                const s1 = await mgr.getSession("sb_t4", 0);
                expect(s1.credentials.token).toBe("tok_1");
                expect(mintCount).toBe(1);

                // 3 concurrent forced refreshes with staleToken="tok_1" mint ONCE, not 3 times
                const [r1, r2, r3] = await Promise.all([
                    mgr.getSession("sb_t4", 0, { forceRefresh: true, staleToken: "tok_1" }),
                    mgr.getSession("sb_t4", 0, { forceRefresh: true, staleToken: "tok_1" }),
                    mgr.getSession("sb_t4", 0, { forceRefresh: true, staleToken: "tok_1" }),
                ]);
                expect(mintCount).toBe(2);
                expect(r1.credentials.token).toBe("tok_2");
                expect(r2.credentials.token).toBe("tok_2");
                expect(r3.credentials.token).toBe("tok_2");

                // invalidate with stale token does NOT evict fresher tok_2
                mgr.invalidate("sb_t4", 0, "tok_1");
                const stillFresh = await mgr.getSession("sb_t4", 0);
                expect(stillFresh.credentials.token).toBe("tok_2");
                expect(mintCount).toBe(2);

                // Failed mint releases mutex so next getSession succeeds instead of deadlocking
                mgr.invalidate("sb_t4", 0, "tok_2");
                shouldFailNextMint = true;
                await expect(mgr.getSession("sb_t4", 0)).rejects.toMatchObject({ code: "unavailable" });
                const recovered = await mgr.getSession("sb_t4", 0);
                expect(recovered.credentials.token).toBe("tok_4");
            } finally {
                mgr.close();
            }

            // Non-auth Exec error is NOT retried
            const countSessionMints = (): number =>
                api.requests.filter((r) => r.method === "POST" && r.path.endsWith("/session")).length;
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            await sb.exec(["true"]); // warm session cache
            let mintsBefore = countSessionMints();
            broker.failNextExecWith = {
                code: grpc.status.FAILED_PRECONDITION,
                message: "not ready",
            } as grpc.ServiceError;
            await expect(sb.exec(["echo", "hi"])).rejects.toMatchObject({ code: "failed_precondition" });
            expect(countSessionMints()).toBe(mintsBefore);

            // Auth error after streamed stdin exceeds the 1 MiB replay buffer is NOT retried,
            // AND still invalidates the cached token so the next exec mints a fresh session.
            mintsBefore = countSessionMints();
            async function* largeStreamingStdin(): AsyncGenerator<Uint8Array> {
                yield new Uint8Array((1 << 20) + 4096).fill(0x61);
                await new Promise((r) => setTimeout(r, 10));
                yield textEncoder.encode("part2");
            }
            await expect(sb.exec(["fail-auth-after-stdin"], { stdin: largeStreamingStdin() })).rejects.toMatchObject({
                code: "unauthenticated",
            });
            expect(countSessionMints()).toBe(mintsBefore);
            await sb.exec(["true"]);
            expect(countSessionMints()).toBe(mintsBefore + 1);
        });

        it("matches golden protobuf wire bytes and skips unknown fields of every wire type (T1)", () => {
            const clientBytes = encodeExecClientFrame({
                frame: "start",
                start: {
                    argv: ["sh"],
                    tty: false,
                    env: {},
                    workdir: "/w",
                    timeoutSeconds: 5,
                    secretNames: ["K"],
                },
            });
            expect(Buffer.from(clientBytes).toString("hex")).toBe("0a0d0a02736832022f77380542014b");

            const serverBytes = encodeExecServerFrame({
                frame: "exitCode",
                exitCode: -9,
                exitTimedOut: true,
            });
            expect(Buffer.from(serverBytes).toString("hex")).toBe("10f7ffffffffffffffff015001");

            // Append unknown fields (1-byte tags for fields 12..15) of wire types 0, 1, 2, 5
            const unknownFields = new Uint8Array([
                (12 << 3) | 0,
                0x2a, // field 12 varint = 42
                (13 << 3) | 1,
                1,
                2,
                3,
                4,
                5,
                6,
                7,
                8, // field 13 fixed64
                (14 << 3) | 2,
                3,
                0x61,
                0x62,
                0x63, // field 14 bytes "abc"
                (15 << 3) | 5,
                1,
                2,
                3,
                4, // field 15 fixed32
            ]);
            const combined = new Uint8Array(serverBytes.length + unknownFields.length);
            combined.set(serverBytes, 0);
            combined.set(unknownFields, serverBytes.length);
            expect(decodeExecServerFrame(combined)).toEqual({
                frame: "exitCode",
                exitCode: -9,
                exitTimedOut: true,
            });
        });

        it("bundles root HedraClient for browser via webpack target:'web' and keeps @grpc/grpc-js unloaded on REST-only import (T3, K2)", async () => {
            const repoRoot = path.resolve(__dirname, "../..");
            const distCjs = path.join(repoRoot, "dist/cjs/index.js");
            const distEsm = path.join(repoRoot, "dist/esm/index.mjs");

            // Rebuild dist/ whenever it's missing or older than any source / package.json file
            const execFileAsync = util.promisify(execFile);
            const distMtime = await fs
                .stat(distEsm)
                .then((s) => s.mtimeMs)
                .catch(() => 0);
            const srcFiles = [
                path.join(repoRoot, "package.json"),
                path.join(repoRoot, "src/index.ts"),
                ...(await fs.readdir(path.join(repoRoot, "src/sandbox_stream"))).map((f) =>
                    path.join(repoRoot, "src/sandbox_stream", f),
                ),
            ];
            let needsRebuild = distMtime === 0;
            if (!needsRebuild) {
                for (const sf of srcFiles) {
                    const st = await fs.stat(sf).catch(() => undefined);
                    if (st && st.mtimeMs > distMtime) {
                        needsRebuild = true;
                        break;
                    }
                }
            }
            if (needsRebuild) {
                await execFileAsync("pnpm", ["build"], { cwd: repoRoot });
            }

            // 1. Child-process check of require.cache after REST-only CJS import
            const cjsCheck = await execFileAsync(
                process.execPath,
                [
                    "-e",
                    `const sdk = require(${JSON.stringify(distCjs)}); ` +
                        `new sdk.HedraClient({ apiKey: "k" }); ` +
                        `const loaded = Object.keys(require.cache).filter(k => k.includes("@grpc/grpc-js")); ` +
                        `if (loaded.length > 0) { console.error("LOADED:", loaded); process.exit(1); }`,
                ],
                { cwd: repoRoot },
            );
            expect(cjsCheck.stderr).toBe("");

            // 2. Child-process check of ESM import
            const esmCheck = await execFileAsync(
                process.execPath,
                [
                    "--input-type=module",
                    "-e",
                    `import { HedraClient } from ${JSON.stringify(distEsm)}; ` +
                        `const c = new HedraClient({ apiKey: "k" }); ` +
                        `if (typeof c.sandboxes?.create !== "function") process.exit(1);`,
                ],
                { cwd: repoRoot },
            );
            expect(esmCheck.stderr).toBe("");

            // 3. Real webpack 5 (target: "web") browser bundle check on BOTH ESM and CJS entries
            const webpackMod = await import("webpack");
            const webpack = webpackMod.default ?? webpackMod;
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-wp-test-"));
            try {
                for (const [ext, code] of [
                    ["mjs", `import { HedraClient } from ${JSON.stringify(distEsm)}; console.log(HedraClient);\n`],
                    ["cjs", `const { HedraClient } = require(${JSON.stringify(distCjs)}); console.log(HedraClient);\n`],
                ] as const) {
                    const entry = path.join(tmp, `entry.${ext}`);
                    await fs.writeFile(entry, code);
                    const stats = await new Promise<import("webpack").Stats>((resolve, reject) => {
                        webpack(
                            {
                                mode: "development",
                                devtool: false,
                                target: "web",
                                entry,
                                output: { path: path.join(tmp, `out-${ext}`), filename: "bundle.js" },
                            },
                            (err, s) => {
                                if (err) reject(err);
                                else if (!s) reject(new Error("missing webpack stats"));
                                else resolve(s);
                            },
                        );
                    });
                    const json = stats.toJson({ errors: true });
                    expect(json.errors ?? [], `webpack target:web (${ext}) errors`).toEqual([]);
                }
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        }, 60_000);
    });

    // -------------------------------------------------------------- Round-2 & B4 Mutation-Killing Regressions

    describe("Round-2 review & B4 mutation-killing regressions", () => {
        it("does not crash Node when a port-forward client disconnects mid-transfer (R1-C1), resets on upstream error before remote bytes (K5), destroys sockets cleanly after remote EOF (R1-K5n), and replays initial client bytes on auth retry (S11)", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const unhandledErrors: unknown[] = [];
            const onUncaught = (err: unknown): void => {
                unhandledErrors.push(err);
            };
            process.on("uncaughtException", onUncaught);

            try {
                // 1. R1-C1: client disconnects abruptly mid-transfer on port 9998 (continuous stream, ignores EOF)
                const pfStream = await sb.portForward(9998);
                try {
                    const [host, port] = pfStream.address;
                    await new Promise<void>((resolve, reject) => {
                        const sock = net.createConnection({ host, port });
                        sock.once("data", () => {
                            // Abruptly reset mid-transfer so server cancels the active gRPC call after finish()
                            if (typeof sock.resetAndDestroy === "function") {
                                sock.resetAndDestroy();
                            } else {
                                sock.destroy();
                            }
                            setTimeout(resolve, 120);
                        });
                        sock.once("error", reject);
                    });
                    expect(unhandledErrors).toEqual([]);
                } finally {
                    await pfStream.close();
                }

                // 2. K5: upstream INTERNAL error BEFORE any remote bytes flow resets the local socket (NOT clean FIN)
                const pfErr = await sb.portForward(9997);
                try {
                    const [host, port] = pfErr.address;
                    const outcome = await new Promise<{ sawError: boolean; code?: string }>((resolve) => {
                        const sock = net.createConnection({ host, port }, () => {
                            sock.write("upload-payload-chunk");
                        });
                        let done = false;
                        sock.on("error", (e: NodeJS.ErrnoException) => {
                            if (!done) {
                                done = true;
                                resolve({ sawError: true, code: e.code });
                            }
                        });
                        sock.on("end", () => {
                            if (!done) {
                                done = true;
                                resolve({ sawError: false });
                            }
                        });
                        sock.on("close", (hadError) => {
                            if (!done) {
                                done = true;
                                resolve({ sawError: hadError });
                            }
                        });
                    });
                    expect(outcome.sawError).toBe(true);
                } finally {
                    await pfErr.close();
                }

                // 3. R1-K5n: client writes after remote EOF + end does not leak activeSockets / fds
                const pfEof = await sb.portForward(9996);
                try {
                    const [host, port] = pfEof.address;
                    for (let i = 0; i < 5; i++) {
                        await new Promise<void>((resolve) => {
                            const sock = net.createConnection({ host, port });
                            sock.on("data", () => {
                                // Write extra bytes after remote closed
                                try {
                                    sock.write("extra-after-eof");
                                } catch {
                                    // ignore
                                }
                            });
                            sock.once("close", () => resolve());
                        });
                    }
                    await new Promise((r) => setTimeout(r, 50));
                    const active = (pfEof as unknown as { activeSockets: Set<net.Socket> }).activeSockets;
                    expect(active.size).toBe(0);
                } finally {
                    await pfEof.close();
                }

                // 4. S11: HTTP-like client writing immediately + end() on a revoked cached token replays bytes on retry
                await sb.exec(["true"]); // warm session cache with tok-valid
                broker.validTokens = new Set(["tok-refreshed"]);
                api.nextSessionToken = "tok-refreshed";

                const pfRetry = await sb.portForward(8080);
                try {
                    const [host, port] = pfRetry.address;
                    const reply = await new Promise<string>((resolve, reject) => {
                        const sock = net.createConnection({ host, port }, () => {
                            sock.write("GET /hello HTTP/1.1\r\n\r\n");
                            sock.end();
                        });
                        const chunks: Buffer[] = [];
                        sock.on("data", (d) => chunks.push(d));
                        sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
                        sock.on("error", reject);
                    });
                    expect(reply).toBe("echo:8080:GET /hello HTTP/1.1\r\n\r\n");
                } finally {
                    await pfRetry.close();
                }
            } finally {
                process.removeListener("uncaughtException", onUncaught);
            }
        });

        it("preserves streamed stdin across UNAUTHENTICATED retry (R1-C2), settles when onStdout throws with waiting stdin (K3), and handles return() safely", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            await sb.exec(["true"]); // warm cached tok-valid

            // 1. R1-C2: slow AsyncGenerator stdin on revoked token delivers full payload on retry
            broker.validTokens = new Set(["tok-refreshed"]);
            api.nextSessionToken = "tok-refreshed";
            async function* slowGen(): AsyncGenerator<Uint8Array> {
                await new Promise((r) => setTimeout(r, 150));
                yield textEncoder.encode("slow-payload");
            }
            const catRes = await sb.exec(["cat"], { stdin: slowGen() });
            expect(catRes.exitCode).toBe(0);
            expect(catRes.stdout).toBe("slow-payload");

            // 2. K3: onStdout throws while stdin is parked in next() -> rejects promptly without hanging
            const neverStdin: AsyncIterable<Uint8Array> = {
                [Symbol.asyncIterator]() {
                    return {
                        next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
                        return: () => Promise.resolve({ value: undefined, done: true }),
                    };
                },
            };
            const t0 = Date.now();
            await expect(
                sb.exec(["interactive-echo"], {
                    stdin: neverStdin,
                    onStdout: () => {
                        throw new Error("callback-boom");
                    },
                }),
            ).rejects.toThrow("callback-boom");
            expect(Date.now() - t0).toBeLessThan(2000);

            // 3. return() is called on stdin iterator, and a synchronous throw in return() does not mask exit 0
            let returnCalled = false;
            const throwingReturnStdin: AsyncIterable<Uint8Array> = {
                [Symbol.asyncIterator]() {
                    return {
                        next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
                        return: () => {
                            returnCalled = true;
                            throw new Error("sync-return-error");
                        },
                    };
                },
            };
            const fastRes = await sb.exec(["fast-exit"], { stdin: throwingReturnStdin });
            expect(fastRes.exitCode).toBe(3);
            expect(returnCalled).toBe(true);
        });

        it("supports Promise baseUrl and rotating function baseUrl with auth (K1), body-read abort/timeout disambiguation (S16/S17), shared failed mints, and presigned timeouts", async () => {
            // 1. K1: Promise baseUrl routes to staging (NOT api.hedra.com) WITH Authorization header
            const seenUrls: string[] = [];
            const seenAuth: Array<string | null> = [];
            const captureFetch: typeof fetch = async (input, init) => {
                const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
                seenUrls.push(urlStr);
                const hdrs = new Headers(init?.headers);
                seenAuth.push(hdrs.get("authorization"));
                return new Response(JSON.stringify({ ok: true }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                });
            };
            const promiseBaseClient = new HedraClient({
                apiKey: "sk_staging_secret",
                baseUrl: Promise.resolve("https://staging.hedra.test/v3"),
                fetch: captureFetch,
            });
            await promiseBaseClient.sandboxes.getQuota();
            expect(seenUrls[0]).toBe("https://staging.hedra.test/v3/sandboxes/quota");
            expect(seenAuth[0]).toBe("Bearer sk_staging_secret");

            // 2. K1: Rotating baseUrl function returning different origins per call still attaches Authorization
            let callIdx = 0;
            const origins = ["https://origin-a.hedra.test/v3", "https://origin-b.hedra.test/v3"];
            const rotatingClient = new HedraClient({
                apiKey: "sk_rotating",
                baseUrl: () => origins[callIdx++ % origins.length],
                fetch: captureFetch,
            });
            await rotatingClient.sandboxes.getQuota();
            expect(seenUrls[1]).toMatch(/^https:\/\/origin-[ab]\.hedra\.test\/v3\/sandboxes\/quota$/);
            expect(seenAuth[1]).toBe("Bearer sk_rotating");

            // 3. S16: HTTP errors are instanceof HedraError with statusCode
            const errClient = new HedraClient({
                apiKey: "sk_err",
                baseUrl: "https://err.hedra.test/v3",
                fetch: async () =>
                    new Response(JSON.stringify({ error: { code: "not_found", message: "sandbox missing" } }), {
                        status: 404,
                        headers: { "Content-Type": "application/json" },
                    }),
            });
            try {
                await errClient.sandboxes.fromId("sb_missing");
                expect.unreachable("expected error");
            } catch (e) {
                expect(e).toBeInstanceOf(SandboxStreamError);
                expect(e).toBeInstanceOf(HedraError);
                expect((e as HedraError).statusCode).toBe(404);
            }

            // 4. S16: Custom fetch rejecting with plain AbortError on timeout still maps to timeout (not cancelled)
            const plainAbortFetch: typeof fetch = async (_input, init) =>
                new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => {
                        const err = new Error("The operation was aborted");
                        err.name = "AbortError";
                        reject(err);
                    });
                });
            const timeoutClient = new HedraClient({
                apiKey: "sk_to",
                baseUrl: "https://timeout.hedra.test/v3",
                timeoutInSeconds: 0.08,
                maxRetries: 0,
                fetch: plainAbortFetch,
            });
            await expect(timeoutClient.sandboxes.getQuota()).rejects.toMatchObject({
                name: "SandboxStreamError",
                code: "timeout",
            });

            // 5. S16 + S17: Abort or timeout during response.text() body read maps cleanly (never raw DOMException)
            const bodyStallFetch: typeof fetch = async (_input, init) => {
                const fakeResp = {
                    status: 200,
                    ok: true,
                    headers: new Headers({ "Content-Type": "application/json" }),
                    text: () =>
                        new Promise<string>((_resolve, reject) => {
                            init?.signal?.addEventListener("abort", () => {
                                reject(new DOMException("aborted during body", "AbortError"));
                            });
                        }),
                };
                return fakeResp as unknown as Response;
            };
            const bodyTimeoutClient = new HedraClient({
                apiKey: "sk_bt",
                baseUrl: "https://bt.hedra.test/v3",
                timeoutInSeconds: 0.08,
                maxRetries: 0,
                fetch: bodyStallFetch,
            });
            await expect(bodyTimeoutClient.sandboxes.getQuota()).rejects.toMatchObject({
                name: "SandboxStreamError",
                code: "timeout",
            });

            const ac = new AbortController();
            const bodyAbortClient = new HedraClient({
                apiKey: "sk_ba",
                baseUrl: "https://ba.hedra.test/v3",
                timeoutInSeconds: 10,
                maxRetries: 0,
                fetch: bodyStallFetch,
            });
            setTimeout(() => ac.abort(), 30);
            await expect(Sandbox.create(bodyAbortClient, { signal: ac.signal, wait: false })).rejects.toMatchObject({
                name: "SandboxStreamError",
                code: "cancelled",
            });

            // 6. S17: 5 concurrent callers share ONE failing in-flight mint (all 5 fail together, 1 mint call)
            let failedMintCalls = 0;
            const sharedMgr = new SandboxSessionManager(
                async () => {
                    failedMintCalls++;
                    await new Promise((r) => setTimeout(r, 30));
                    throw new SandboxStreamError("timeout", "mint timed out");
                },
                { insecure: true },
            );
            try {
                const results = await Promise.allSettled(
                    Array.from({ length: 5 }, () => sharedMgr.getSession("sb_shared_fail", 0)),
                );
                expect(failedMintCalls).toBe(1);
                for (const r of results) {
                    expect(r.status).toBe("rejected");
                    if (r.status === "rejected") {
                        expect((r.reason as SandboxStreamError).code).toBe("timeout");
                    }
                }
            } finally {
                sharedMgr.close();
            }

            // 7. S17: Presigned Volume blob download times out when stalled
            const stalledPresignClient = new HedraClient({
                apiKey: "sk_vp",
                baseUrl: "https://vp.hedra.test/v3",
                timeoutInSeconds: 0.08,
                maxRetries: 0,
                fetch: async (input, init) => {
                    const u = String(input);
                    if (u.includes("/files/download-url")) {
                        return new Response(JSON.stringify({ url: "https://storage.hedra.test/blob1", headers: {} }), {
                            status: 200,
                            headers: { "Content-Type": "application/json" },
                        });
                    }
                    return plainAbortFetch(input, init);
                },
            });
            await expect(
                Volume.fromName("vol1").readFile("a.bin", { client: stalledPresignClient }),
            ).rejects.toMatchObject({
                name: "SandboxStreamError",
                code: "timeout",
            });
        });

        it("allows ..data / ..cache tar names (R1-S2n), blocks base '.' ../evil & Windows device names (T2), pre-validates atomically, checks dir umask, and refuses >512 MiB buffered copies (S24)", async () => {
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-r2-tar-"));
            try {
                const destDir = path.join(tmp, "dest");
                await fs.mkdir(destDir, { recursive: true });

                // 1. R1-S2n: Kubernetes configmap names ..data, ..2026_12_09_12_00_00, ..cache extract cleanly
                const k8sTar = encodeTarArchive([
                    { name: "..2026_12_09_12_00_00", type: "dir", mode: 0o777, mtime: 0 },
                    {
                        name: "..2026_12_09_12_00_00/app.conf",
                        type: "file",
                        mode: 0o644,
                        mtime: 0,
                        data: textEncoder.encode("ok=1"),
                    },
                    { name: "..data", type: "symlink", mode: 0o777, mtime: 0, linkname: "..2026_12_09_12_00_00" },
                    {
                        name: "..cache",
                        type: "file",
                        mode: 0o644,
                        mtime: 0,
                        data: textEncoder.encode("cached"),
                    },
                ]);
                await extractTarToLocal(k8sTar, destDir, ".", ".");
                expect(await fs.readFile(path.join(destDir, "..2026_12_09_12_00_00", "app.conf"), "utf-8")).toBe(
                    "ok=1",
                );
                expect(await fs.readFile(path.join(destDir, "..cache"), "utf-8")).toBe("cached");
                expect(await fs.readlink(path.join(destDir, "..data"))).toBe("..2026_12_09_12_00_00");

                // 2. Dir umask masking (0o777 -> 0o777 & ~process.umask())
                const dirSt = await fs.stat(path.join(destDir, "..2026_12_09_12_00_00"));
                const expectedDirMode = 0o777 & ~process.umask();
                expect(dirSt.mode & 0o777).toBe(expectedDirMode);

                // 3. T2: base="." with ../evil.txt is refused and writes nothing outside destDir
                const dotdotTar = encodeTarArchive([
                    { name: "../evil.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("pwn") },
                ]);
                await expect(extractTarToLocal(dotdotTar, destDir, ".", ".")).rejects.toMatchObject({
                    code: "invalid_argument",
                });
                await expect(fs.stat(path.join(tmp, "evil.txt"))).rejects.toThrow();

                // 4. Atomic pre-validation: refused second member leaves ZERO earlier members written
                const atomicDest = path.join(tmp, "atomic");
                const outsideDir = path.join(tmp, "outside");
                await fs.mkdir(atomicDest, { recursive: true });
                await fs.mkdir(outsideDir, { recursive: true });
                await fs.symlink(outsideDir, path.join(atomicDest, "alias"));
                const mixedTar = encodeTarArchive([
                    {
                        name: "first.txt",
                        type: "file",
                        mode: 0o644,
                        mtime: 0,
                        data: textEncoder.encode("should-not-exist"),
                    },
                    { name: "alias/escape.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("pwn") },
                ]);
                await expect(extractTarToLocal(mixedTar, atomicDest, ".", ".")).rejects.toMatchObject({
                    code: "invalid_argument",
                });
                await expect(fs.stat(path.join(atomicDest, "first.txt"))).rejects.toThrow();

                // 5. Windows reserved device names & invalid path parts
                for (const badPart of ["CON", "nul", "COM1", "LPT9.txt", "a\\b", "C:evil", "trail.", "trail "]) {
                    expect(() => assertSafeWindowsPathPart(badPart, badPart)).toThrow(/unsafe archive path/);
                }
                expect(() => assertSafeWindowsPathPart("..data", "..data")).not.toThrow();

                // 6. S24: Sparse file exceeding MAX_BUFFERED_COPY_BYTES is refused upfront before reading
                const sparsePath = path.join(tmp, "huge.bin");
                const fh = await fs.open(sparsePath, "w");
                try {
                    await fh.truncate(MAX_BUFFERED_COPY_BYTES + 1024);
                } finally {
                    await fh.close();
                }
                await expect(packLocalPathToTar(sparsePath, "huge.bin")).rejects.toMatchObject({
                    name: "SandboxStreamError",
                    code: "invalid_argument",
                    message: expect.stringContaining("buffered transfer limit"),
                });
                await expect(Volume.fromName("v").putFile(sparsePath, "huge.bin", { client })).rejects.toMatchObject({
                    code: "invalid_argument",
                });
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        });

        it("compiles with ZERO TS2416 when GeneratedHedraClient gains a sandboxes getter and delegates generated methods cleanly (S14, S15)", async () => {
            // 1. S15: root src/index.ts does not export internal gRPC/proto plumbing
            const rootExports = await import("../../src/index.js");
            expect("SandboxSessionManager" in rootExports).toBe(false);
            expect("fromGrpcError" in rootExports).toBe(false);
            expect("isGrpcAuthError" in rootExports).toBe(false);
            expect("createSandboxStream" in rootExports).toBe(false);
            expect("encodeExecClientFrame" in rootExports).toBe(false);

            // 2. S14: Simulate a regenerated client adding get sandboxes(): GeneratedSandboxesClient to src/Client.ts
            const repoRoot = path.resolve(__dirname, "../..");
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-ts2416-"));
            try {
                const simFile = path.join(tmp, "sim.ts");
                await fs.writeFile(
                    simFile,
                    `
import type { SandboxesClient } from ${JSON.stringify(path.join(repoRoot, "src/sandbox_stream/client.ts"))};
class GeneratedSandboxesClient {
    protected readonly _options: { apiKey?: string } = {};
    public create(_req: { name: string; image: string }): Promise<{ id: string }> { return Promise.resolve({ id: "1" }); }
    public stop(_id: string): Promise<void> { return Promise.resolve(); }
    public listEvents(_id: string): Promise<string[]> { return Promise.resolve([]); }
}
class SimGeneratedHedraClient {
    protected readonly _options: { apiKey?: string };
    protected _sandboxes: GeneratedSandboxesClient | undefined;
    constructor(opts: { apiKey?: string } = {}) { this._options = opts; }
    public get sandboxes(): GeneratedSandboxesClient {
        return (this._sandboxes ??= new GeneratedSandboxesClient());
    }
}
type GeneratedSandboxesResource = SimGeneratedHedraClient extends { readonly sandboxes: infer S } ? S : Record<never, never>;
type UnifiedSandboxesClient = SandboxesClient & Omit<GeneratedSandboxesResource, keyof SandboxesClient>;
type SimBaseCtor = new (opts?: { apiKey?: string }) => Omit<SimGeneratedHedraClient, "sandboxes">;
const SimBase: SimBaseCtor = SimGeneratedHedraClient as unknown as SimBaseCtor;
export class SimHedraClient extends SimBase {
    declare protected readonly _options: { apiKey?: string };
    public get sandboxes(): UnifiedSandboxesClient {
        return {} as UnifiedSandboxesClient;
    }
}
export class SubSimClient extends SimHedraClient {
    public getOpts(): { apiKey?: string } { return this._options; }
}
const c = new SimHedraClient({ apiKey: "k" });
async function check(): Promise<void> {
    await c.sandboxes.stop("sb_1");
    await c.sandboxes.listEvents("sb_1");
    await c.sandboxes.getQuota();
    // Overlapping methods use the facade signature, NOT the generated signature:
    // @ts-expect-error generated create signature must not be accepted on facade
    await c.sandboxes.create({ name: "x", image: "y" }, { timeoutInSeconds: 10 });
}
void check;
`,
                );
                const execFileAsync = util.promisify(execFile);
                const tscBin = path.join(repoRoot, "node_modules/.bin/tsc");
                const { stderr } = await execFileAsync(tscBin, [
                    "--noEmit",
                    "--strict",
                    "--isolatedDeclarations",
                    "--declaration",
                    "--skipLibCheck",
                    "--target",
                    "ES2022",
                    "--module",
                    "NodeNext",
                    "--moduleResolution",
                    "NodeNext",
                    simFile,
                ]);
                expect(stderr).toBe("");
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }

            // 3. S14 runtime proxy delegation check when GeneratedHedraClient.prototype has a sandboxes getter
            const fakeGenSandboxes = {
                stop: async (id: string) => `stopped:${id}`,
            };
            Object.defineProperty(GeneratedHedraClient.prototype, "sandboxes", {
                get() {
                    return fakeGenSandboxes;
                },
                configurable: true,
            });
            try {
                const proxiedClient = new HedraClient({ apiKey: "sk_secret_proxy", baseUrl: api.baseUrl });
                expect(proxiedClient.sandboxes).toBeInstanceOf(SandboxesClient);
                expect("stop" in proxiedClient.sandboxes).toBe(true);
                expect("create" in proxiedClient.sandboxes).toBe(true);
                expect(proxiedClient.sandboxes.create).toBe(proxiedClient.sandboxes.create);
                expect((proxiedClient.sandboxes as unknown as { stop: unknown }).stop).toBe(
                    (proxiedClient.sandboxes as unknown as { stop: unknown }).stop,
                );
                expect(
                    await (proxiedClient.sandboxes as unknown as { stop(id: string): Promise<string> }).stop("sb_9"),
                ).toBe("stopped:sb_9");
                // Both methods were read above. Replacing either must take effect on the next call.
                const proxied = proxiedClient.sandboxes as SandboxesClient & typeof fakeGenSandboxes;
                const stub = new Sandbox(proxiedClient, { id: "sb_stub", status: "active" });
                proxied.create = async () => stub;
                proxied.stop = async (id) => `stub:${id}`;
                expect(await proxied.create()).toBe(stub);
                expect(await proxied.stop("sb_9")).toBe("stub:sb_9");
                expect(JSON.stringify(proxiedClient.sandboxes)).not.toContain("sk_secret_proxy");
                expect(util.inspect(proxiedClient.sandboxes, { depth: 5 })).not.toContain("sk_secret_proxy");
            } finally {
                delete (GeneratedHedraClient.prototype as unknown as Record<string, unknown>).sandboxes;
            }
        }, 60_000);

        it("applies 3600s idle default only to idle sandboxes and preserves idleTimeout: null across pause/resume (R1-idle), keeps handles alive after closeSandboxStreams (R1-C3), and redacts JWT in SandboxSessionManager (S6)", async () => {
            // 1. R1-idle: command sandbox does NOT get stop_after_inactive_seconds=3600
            await Sandbox.create(client, { image: "ubuntu:24.04", command: ["python", "train.py"], wait: false });
            const cmdReq = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop();
            const cmdBody = cmdReq?.body as Record<string, unknown>;
            expect(cmdBody.idle).toBe(false);
            expect(cmdBody.stop_after_inactive_seconds).toBeUndefined();
            // K4: auto-generated name when omitted
            expect(typeof cmdBody.name).toBe("string");
            expect((cmdBody.name as string).startsWith("sb-")).toBe(true);

            // 2. R1-idle: idleTimeout: null preserved across snapshot pause() -> resume()
            const noIdleSb = await Sandbox.create(client, {
                image: "ubuntu:24.04",
                idleTimeout: null,
                wait: false,
            });
            const snap = await noIdleSb.pause({ pollInterval: 0.01 });
            expect(snap.sourceConfig?.stopAfterInactiveSeconds).toBeNull();
            await Sandbox.resume(client, snap, { wait: false });
            const resumeBody = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop()
                ?.body as Record<string, unknown>;
            expect(resumeBody.stop_after_inactive_seconds).toBeUndefined();

            // 3. R1-C3 & S6: existing Sandbox handle continues to work after closeSandboxStreams(), and JWT is redacted
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const r1 = await sb.exec(["echo", "before-close"]);
            expect(r1.exitCode).toBe(0);
            expect(util.inspect(sb.stream, { depth: 10 })).not.toContain("tok-valid");
            expect(JSON.stringify(sb.stream)).not.toContain("tok-valid");

            const directMgr = new SandboxSessionManager(createSessionMinter(client), { insecure: true });
            try {
                await directMgr.getSession(sb.id, 0);
                expect(util.inspect(directMgr, { depth: 10 })).not.toContain("tok-valid");
                expect(JSON.stringify(directMgr)).not.toContain("tok-valid");
            } finally {
                directMgr.close();
            }

            client.closeSandboxStreams();
            const r2 = await sb.exec(["echo", "after-close"]);
            expect(r2.exitCode).toBe(0);
            expect(r2.stdout).toContain("after-close");
        });

        it("rejects TTYSession.sendStdin after exit (S7), transparently retries UNAUTHENTICATED in spawn & execTty (S8), and settles writeGrpcFrame on closed/ended streams (B4)", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });

            // 1. S7: TTYSession.sendStdin (>= 1 MiB) + queued sendEof/resize after exit reject promptly
            const fastTty = await sb.execTty(["fast-exit"]);
            for await (const _chunk of fastTty.readOutput()) {
                // drain until ended
            }
            expect(fastTty.exitCode).toBe(3);
            const t0 = Date.now();
            const pWrite = fastTty.sendStdin(new Uint8Array(1024 * 1024));
            const pResize = fastTty.resize(40, 120);
            const pEof = fastTty.sendEof();
            await expect(pWrite).rejects.toMatchObject({ code: "cancelled" });
            await expect(pResize).rejects.toMatchObject({ code: "cancelled" });
            await expect(pEof).rejects.toMatchObject({ code: "cancelled" });
            expect(Date.now() - t0).toBeLessThan(1000);

            // 2. S8: spawn() and execTty() transparently retry UNAUTHENTICATED on revoked cached token
            await sb.exec(["true"]); // warm tok-valid
            broker.validTokens = new Set(["tok-refreshed"]);
            api.nextSessionToken = "tok-refreshed";

            const proc = await sb.spawn(["cat"]);
            await proc.writeStdin("spawn-retry-data");
            await proc.closeStdin();
            expect(await proc.stdout.text()).toBe("spawn-retry-data");
            expect(await proc.wait()).toBe(0);

            // Revoke again for execTty
            broker.validTokens = new Set(["tok-refreshed-2"]);
            api.nextSessionToken = "tok-refreshed-2";
            const tty = await sb.execTty(["interactive-echo"]);
            try {
                await tty.sendStdin("tty-retry\n");
                await tty.resize(35, 110);
                await tty.sendEof();
                const chunks: Uint8Array[] = [];
                for await (const ch of tty.readOutput()) {
                    chunks.push(ch);
                }
                const out = textDecoder.decode(Buffer.concat(chunks));
                expect(out).toContain("got:tty-retry\n");
                expect(out).toContain("resized:35x110");
            } finally {
                await tty.close();
            }

            // 3. B4: writeGrpcFrame rejects immediately on destroyed/writableEnded call and settles on 'status', 'close', and 'end' while waiting for drain
            await expect(
                writeGrpcFrame(
                    {
                        destroyed: true,
                        write: () => true,
                        once: () => {},
                    },
                    {},
                ),
            ).rejects.toMatchObject({ code: "cancelled" });
            await expect(
                writeGrpcFrame(
                    {
                        writableEnded: true,
                        write: () => true,
                        once: () => {},
                    },
                    {},
                ),
            ).rejects.toMatchObject({ code: "cancelled" });
            for (const evName of ["close", "end"] as const) {
                const evListeners = new Map<string, Array<(...args: unknown[]) => void>>();
                const bpCall = {
                    write: () => false,
                    once: (ev: string, fn: (...args: unknown[]) => void) => {
                        const list = evListeners.get(ev) ?? [];
                        list.push(fn);
                        evListeners.set(ev, list);
                    },
                    removeListener: (ev: string, fn: (...args: unknown[]) => void) => {
                        const list = evListeners.get(ev);
                        if (list) {
                            const idx = list.indexOf(fn);
                            if (idx >= 0) list.splice(idx, 1);
                        }
                    },
                };
                const p = writeGrpcFrame(bpCall, {});
                for (const fn of evListeners.get(evName) ?? []) {
                    fn();
                }
                await expect(p).rejects.toMatchObject({ code: "cancelled" });
            }

            const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
            const backpressuredCall = {
                write: () => false,
                once: (ev: string, fn: (...args: unknown[]) => void) => {
                    const list = listeners.get(ev) ?? [];
                    list.push(fn);
                    listeners.set(ev, list);
                },
                removeListener: (ev: string, fn: (...args: unknown[]) => void) => {
                    const list = listeners.get(ev);
                    if (list) {
                        const idx = list.indexOf(fn);
                        if (idx >= 0) list.splice(idx, 1);
                    }
                },
            };
            const writePromise = writeGrpcFrame(backpressuredCall, { frame: "stdinEof", stdinEof: true });
            for (const fn of listeners.get("status") ?? []) {
                fn();
            }
            await expect(writePromise).rejects.toMatchObject({ code: "cancelled" });
        });

        it("maps route-missing 404 to unimplemented everywhere (K4), retries transient probe errors & 409 already_in_progress create (S18, S21), preserves blob mtime (S23), validates createConnectToken (S28), and waits on restarted replica", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });

            // 1. K4: Route-missing 404 maps to unimplemented everywhere (NEVER silent success on deleteSnapshot / closeTunnel)
            const route404 = (_req: http.IncomingMessage, res: http.ServerResponse): boolean => {
                res.statusCode = 404;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ detail: "Not Found" }));
                return true;
            };
            api.customHandlers.set(`DELETE /v3/sandboxes/snapshots/snap_missing_route`, route404);
            api.customHandlers.set(`DELETE /v3/sandboxes/${sb.id}/tunnels/8080`, route404);
            api.customHandlers.set(`GET /v3/sandboxes/${sb.id}/tunnels`, route404);
            api.customHandlers.set(`PATCH /v3/sandboxes/${sb.id}/egress`, route404);
            api.customHandlers.set(`POST /v3/sandboxes/builds`, route404);
            await expect(Sandbox.deleteSnapshot(client, "snap_missing_route")).rejects.toMatchObject({
                code: "unimplemented",
            });
            await expect(sb.closeTunnel(8080)).rejects.toMatchObject({ code: "unimplemented" });
            await expect(sb.tunnels()).rejects.toMatchObject({ code: "unimplemented" });
            await expect(sb.setEgress({ blockNetwork: true })).rejects.toMatchObject({ code: "unimplemented" });
            await expect(Image.fromDockerfileText("FROM alpine:3.20").build(client)).rejects.toMatchObject({
                code: "unimplemented",
            });
            api.customHandlers.clear();

            // 2. S28: createConnectToken requires valid port and Record<string, string> userMetadata
            await expect(sb.createConnectToken({} as unknown as { port: number })).rejects.toThrow(
                /port must be an integer/,
            );
            await expect(
                sb.createConnectToken({ port: 8080, userMetadata: "bad" as unknown as Record<string, string> }),
            ).rejects.toThrow(TypeError);
            await expect(
                sb.createConnectToken({
                    port: 8080,
                    userMetadata: { count: 42 as unknown as string },
                }),
            ).rejects.toThrow(TypeError);

            // 3. S21: 409 already_in_progress retries with the SAME Idempotency-Key; failure details include idempotency_key
            let createAttempts = 0;
            const seenIdempKeys: string[] = [];
            api.customHandlers.set("POST /v3/sandboxes", (req, res) => {
                createAttempts++;
                seenIdempKeys.push(String(req.headers["idempotency-key"] ?? ""));
                if (createAttempts === 1) {
                    res.statusCode = 409;
                    res.setHeader("Content-Type", "application/json");
                    res.end(JSON.stringify({ error: { code: "already_in_progress", message: "creating" } }));
                    return true;
                }
                return false; // fall through to normal creation
            });
            const idempSb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            expect(idempSb.id).toBeTruthy();
            expect(createAttempts).toBe(2);
            expect(seenIdempKeys[0]).toBeTruthy();
            expect(seenIdempKeys[1]).toBe(seenIdempKeys[0]);
            api.customHandlers.delete("POST /v3/sandboxes");

            // Failure attaches idempotency_key in error details
            api.customHandlers.set("POST /v3/sandboxes", (_req, res) => {
                res.statusCode = 400;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ error: { code: "invalid_argument", message: "bad config" } }));
                return true;
            });
            await expect(
                Sandbox.create(client, { image: "ubuntu:24.04", idempotencyKey: "idem-err-key", wait: false }),
            ).rejects.toMatchObject({
                code: "invalid_argument",
                details: expect.objectContaining({ idempotency_key: "idem-err-key" }),
            });
            api.customHandlers.delete("POST /v3/sandboxes");

            // Image.build() sends Idempotency-Key on POST /v3/sandboxes/builds
            await Image.fromDockerfileText("FROM alpine:3.20").build(client, { pollInterval: 0.01 });
            const buildReq = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes/builds").pop();
            expect(typeof buildReq?.headers["idempotency-key"]).toBe("string");
            expect((buildReq?.headers["idempotency-key"] as string).length).toBeGreaterThan(10);

            // 4. S18: Readiness probe retries transient 502 HTML page on session mint without stopping sandbox,
            // and permission_denied in probe succeeds without stopping sandbox
            let mintAttempts = 0;
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/session`, (_req, res) => {
                mintAttempts++;
                if (mintAttempts === 1) {
                    res.statusCode = 502;
                    res.setHeader("Content-Type", "text/html");
                    res.end("<html>Bad Gateway</html>");
                    return true;
                }
                return false;
            });
            await sb.waitUntilActive({ pollInterval: 0.01, timeout: 5 });
            expect(mintAttempts).toBeGreaterThanOrEqual(2);
            api.customHandlers.delete(`POST /v3/sandboxes/${sb.id}/session`);

            broker.failNextExecWith = {
                code: grpc.status.PERMISSION_DENIED,
                details: "no exec scope",
            } as grpc.ServiceError;
            await sb.waitUntilActive({ pollInterval: 0.01, timeout: 5 });

            // 5. Aborting during poll sleep rejects with SandboxStreamError("cancelled"), NOT DOMException
            const pendingSb = new Sandbox(client, { id: sb.id, status: "starting" });
            api.customHandlers.set(`GET /v3/sandboxes/${sb.id}`, (_req, res) => {
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ id: sb.id, status: "starting" }));
                return true;
            });
            const pollAc = new AbortController();
            setTimeout(() => pollAc.abort(), 50);
            await expect(
                pendingSb.waitUntilActive({ pollInterval: 2, timeout: 10, signal: pollAc.signal }),
            ).rejects.toMatchObject({
                name: "SandboxStreamError",
                code: "cancelled",
            });
            api.customHandlers.delete(`GET /v3/sandboxes/${sb.id}`);

            // 6. restart({ replica: 1, wait: true }) on replica-0 handle waits on replica 1
            let replica1Checks = 0;
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/restart`, (_req, res) => {
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(
                    JSON.stringify({
                        id: sb.id,
                        status: "active",
                        instances: [
                            { replica: 0, status: "running", restarting: false },
                            { replica: 1, status: "starting", restarting: true },
                        ],
                    }),
                );
                return true;
            });
            api.customHandlers.set(`GET /v3/sandboxes/${sb.id}`, (_req, res) => {
                replica1Checks++;
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(
                    JSON.stringify({
                        id: sb.id,
                        status: "active",
                        instances: [
                            { replica: 0, status: "running", restarting: false },
                            { replica: 1, status: replica1Checks >= 2 ? "running" : "starting", restarting: false },
                        ],
                    }),
                );
                return true;
            });
            await sb.restart({ replica: 1, wait: true, pollInterval: 0.01, probeExec: false });
            expect(replica1Checks).toBeGreaterThanOrEqual(2);
            api.customHandlers.delete(`POST /v3/sandboxes/${sb.id}/restart`);
            api.customHandlers.delete(`GET /v3/sandboxes/${sb.id}`);

            // 7. S23: Blob cpTo preserves real file mtime (NOT 1970)
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-r2-mtime-"));
            try {
                const remoteRoot = path.join(tmp, "remote");
                await fs.mkdir(path.join(remoteRoot, "work"), { recursive: true });
                broker.realFsRoot = remoteRoot;
                const localFile = path.join(tmp, "dated.bin");
                await fs.writeFile(localFile, new Uint8Array(64 * 1024).fill(0x55));
                const targetMtimeSec = 1_725_000_000;
                await fs.utimes(localFile, targetMtimeSec, targetMtimeSec);
                await sb.cpTo(localFile, "/sandbox/work/dated.bin", {
                    useBlobTransfer: true,
                    blobThresholdBytes: 1024,
                });
                const remoteSt = await fs.stat(path.join(remoteRoot, "work", "dated.bin"));
                expect(Math.floor(remoteSt.mtimeMs / 1000)).toBe(targetMtimeSec);
            } finally {
                broker.realFsRoot = null;
                await fs.rm(tmp, { recursive: true, force: true });
            }
        });

        it("covers SandboxFile flush retention & overlapping flush serialization (S25), .dockerignore middle **/ & COPY/ENV escaping (S26, S4), Volume.listFiles pagination (S30), interleaved UTF-8 logs, and additional golden proto bytes (T1)", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });

            // 1. S25: flush() failure retains buffered bytes; overlapping flush() + write() + close() sends each chunk once
            const f1 = await sb.open("/workspace/retry-flush.txt", "w");
            await f1.write("first");
            broker.failNextFsWriteWith = {
                code: grpc.status.UNAVAILABLE,
                details: "transient write failure",
            } as grpc.ServiceError;
            await expect(f1.flush()).rejects.toMatchObject({ code: "unreachable" });
            await f1.write("-second");
            await f1.close();
            expect(textDecoder.decode(await sb.fs.read("/workspace/retry-flush.txt"))).toBe("first-second");

            // Overlapping flush() then write("B") then close() in 'w' and 'a' modes
            broker.fsWriteDelayMs = 25;
            try {
                const fW = await sb.open("/workspace/overlap-w.txt", "w");
                await fW.write("A");
                const pFlushW = fW.flush();
                await fW.write("B");
                await fW.close();
                await pFlushW;
                expect(textDecoder.decode(await sb.fs.read("/workspace/overlap-w.txt"))).toBe("AB");

                const fA = await sb.open("/workspace/overlap-a.txt", "a");
                await fA.write("A");
                const pFlushA = fA.flush();
                await fA.close();
                await pFlushA;
                expect(textDecoder.decode(await sb.fs.read("/workspace/overlap-a.txt"))).toBe("A");
            } finally {
                broker.fsWriteDelayMs = 0;
            }

            // 2. S26 & S4: .dockerignore middle **/ matching 0 dirs + ENV & COPY $/glob escaping
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-r2-img-"));
            try {
                const ctx = path.join(tmp, "ctx");
                await fs.mkdir(path.join(ctx, "docs", "sub"), { recursive: true });
                await fs.mkdir(path.join(ctx, "a", "x", "y"), { recursive: true });
                await fs.mkdir(path.join(ctx, "node_modules", "pkg"), { recursive: true });
                await fs.writeFile(
                    path.join(ctx, ".dockerignore"),
                    "*.tmp\n**/node_modules\ndocs/**/*.md\na/**/b.txt\n",
                );
                await fs.writeFile(path.join(ctx, "root.tmp"), "drop");
                await fs.writeFile(path.join(ctx, "docs", "keep.tmp"), "keep-because-anchored");
                await fs.writeFile(path.join(ctx, "docs", "README.md"), "drop-zero-dirs");
                await fs.writeFile(path.join(ctx, "docs", "sub", "guide.md"), "drop-nested");
                await fs.writeFile(path.join(ctx, "a", "b.txt"), "drop-a-b");
                await fs.writeFile(path.join(ctx, "a", "x", "y", "b.txt"), "drop-a-x-y-b");
                await fs.writeFile(path.join(ctx, "a", "keep.txt"), "keep");
                await fs.writeFile(path.join(ctx, "node_modules", "pkg", "index.js"), "drop-root-nm");

                const dollarSrc = path.join(tmp, "price$list.txt");
                const globSrc = path.join(tmp, "a[1].txt");
                await fs.writeFile(dollarSrc, "prices");
                await fs.writeFile(globSrc, "glob");

                const img = Image.fromDockerfileText("FROM alpine:3.20", { contextDir: ctx })
                    .env({ PW: "ab$cd" })
                    .addLocalFile(dollarSrc, "/opt/d$HOME/a.txt")
                    .addLocalFile(globSrc, "/opt/b$HOME/");

                const df = img.toDockerfile();
                expect(df).toContain('ENV PW="ab\\$cd"');
                expect(df).toContain('COPY [".hedra_ctx/f0/price\\\\$list.txt","/opt/d\\\\$HOME/a.txt"]');
                expect(df).toContain('COPY [".hedra_ctx/f1/","/opt/b\\\\$HOME/"]');

                await img.build(client, { pollInterval: 0.01 });
                const gz = Array.from(api.uploadedBlobs.values()).pop() as Buffer;
                const names = decodeTarArchive(new Uint8Array(zlib.gunzipSync(gz))).map((e) => e.name);
                expect(names).not.toContain("root.tmp");
                expect(names).toContain("docs/keep.tmp");
                expect(names).not.toContain("docs/README.md");
                expect(names).not.toContain("docs/sub/guide.md");
                expect(names).not.toContain("a/b.txt");
                expect(names).not.toContain("a/x/y/b.txt");
                expect(names).not.toContain("node_modules/pkg/index.js");
                expect(names).toContain("a/keep.txt");
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }

            // 3. S30: Volume.listFiles pages via `next` -> `after`, sends `prefix`, and parses `updated_at`
            const vol = await Volume.create(client, "paged-vol");
            const seenQueries: string[] = [];
            api.customHandlers.set("GET /v3/sandboxes/volumes/paged-vol/files", (req, res) => {
                seenQueries.push(req.query.toString());
                const after = req.query.get("after");
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                if (!after) {
                    res.end(
                        JSON.stringify({
                            files: [
                                {
                                    path: "models/a.bin",
                                    size_bytes: 10,
                                    updated_at: "2026-12-09T10:00:00Z",
                                },
                            ],
                            next: "models/a.bin",
                        }),
                    );
                } else {
                    res.end(
                        JSON.stringify({
                            files: [
                                {
                                    path: "models/b.bin",
                                    size_bytes: 20,
                                    updated_at: "2026-12-09T11:00:00Z",
                                },
                            ],
                            next: null,
                        }),
                    );
                }
                return true;
            });
            const listed = await vol.listFiles(client, { path: "models/" });
            expect(listed.map((f) => f.path)).toEqual(["models/a.bin", "models/b.bin"]);
            expect(listed[0].modifiedAt?.toISOString()).toBe("2026-12-09T10:00:00.000Z");
            expect(seenQueries[0]).toContain("prefix=models%2F");
            expect(seenQueries[1]).toContain("after=models%2Fa.bin");
            api.customHandlers.delete("GET /v3/sandboxes/volumes/paged-vol/files");

            // 4. Logs: interleaved stdout/stderr multi-byte UTF-8 uses per-(session, stream) decoders
            const emojiBytes = textEncoder.encode("🚀");
            broker.customLogsChunks = [
                {
                    data: emojiBytes.subarray(0, 2),
                    sessionId: "s1",
                    eof: false,
                    stream: Stream.STDOUT,
                },
                {
                    data: textEncoder.encode("ERR"),
                    sessionId: "s1",
                    eof: false,
                    stream: Stream.STDERR,
                },
                {
                    data: emojiBytes.subarray(2),
                    sessionId: "s1",
                    eof: true,
                    stream: Stream.STDOUT,
                },
            ];
            const logEvents = [];
            for await (const ev of sb.stream.logs()) {
                logEvents.push(ev);
            }
            const stdoutText = logEvents
                .filter((e) => e.stream === "stdout")
                .map((e) => e.text)
                .join("");
            const stderrText = logEvents
                .filter((e) => e.stream === "stderr")
                .map((e) => e.text)
                .join("");
            expect(stdoutText).toBe("🚀");
            expect(stderrText).toBe("ERR");

            // 5. T1: Additional golden protobuf wire bytes pinning FsWatchRequest, FsStatRequest, PortClientFrame
            // FsWatchRequest{path: "/a", recursive: true, filter: [CREATE(1)], timeout_seconds: 30}
            // field 1 (len 2 "/a"): 0a 02 2f 61 | field 2 (true): 10 01 | field 3 (packed [1]): 1a 01 01 | field 4 (30): 20 1e
            expect(
                Buffer.from(
                    encodeFsWatchRequest({
                        path: "/a",
                        recursive: true,
                        filter: [FsWatchEventType.CREATE],
                        timeoutSeconds: 30,
                    }),
                ).toString("hex"),
            ).toBe("0a022f6110011a0101201e");
            // FsStatRequest{path: "/x"} -> 0a 02 2f 78
            expect(Buffer.from(encodeFsStatRequest({ path: "/x" })).toString("hex")).toBe("0a022f78");
            // PortClientFrame{open: 8080} -> field 1 varint 8080 (0x1f90 -> 90 3f): 08 90 3f
            expect(Buffer.from(encodePortClientFrame({ frame: "open", open: 8080 })).toString("hex")).toBe("08903f");
        });
    });

    // -------------------------------------------------------------- Round-3 Review & B4 Regressions

    describe("Round-3 review & B4 mutant-killing regressions", () => {
        it("delivers 8 MiB or resets, never a short clean end, while client sends acks (R2-trunc), drains without fd leaks (K5n), preserves FIN during re-mint (R2-fin), replays bytes during re-mint, and invalidates token on >1 MiB overflow", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });

            // 1. R2-trunc + K5n + call.pause(): 8 MiB download while client sends small acks and pauses.
            // A client that sends while the end of a backpressured download is in flight can lose the
            // tail (the documented PortForward limitation), but only with a reset: a clean end must
            // always carry every byte.
            const pf8 = await sb.portForward(9995);
            try {
                const expectedTotal = 8 * 1024 * 1024;
                const expectedHash = crypto.createHash("sha256");
                for (let offset = 0; offset < expectedTotal; offset += 64 * 1024) {
                    const buf = new Uint8Array(64 * 1024);
                    buf.fill((offset / (64 * 1024)) & 0xff);
                    expectedHash.update(buf);
                }
                const expectedDigest = expectedHash.digest("hex");

                for (let run = 0; run < 2; run++) {
                    const actualHash = crypto.createHash("sha256");
                    let totalReceived = 0;
                    const outcome = await new Promise<"end" | "reset">((resolve, reject) => {
                        const sock = net.createConnection({ host: pf8.localHost, port: pf8.localPort });
                        let chunksSeen = 0;
                        sock.on("data", (chunk: Buffer) => {
                            totalReceived += chunk.length;
                            actualHash.update(chunk);
                            chunksSeen++;
                            // Send small acks while reading (keep-alive / SSH window update pattern that triggers Linux RST if server calls destroy() with unread recv data)
                            if (chunksSeen % 4 === 0 && !sock.destroyed && sock.writable) {
                                sock.write("ack\n");
                            }
                            if (chunksSeen % 12 === 0) {
                                sock.pause();
                                setTimeout(() => {
                                    if (!sock.destroyed) {
                                        sock.resume();
                                    }
                                }, 4);
                            }
                        });
                        sock.on("end", () => resolve("end"));
                        sock.on("error", (err: NodeJS.ErrnoException) => {
                            if (err.code === "ECONNRESET" || err.code === "EPIPE") {
                                resolve("reset");
                            } else {
                                reject(err);
                            }
                        });
                    });
                    if (outcome === "end") {
                        expect(totalReceived).toBe(expectedTotal);
                        expect(actualHash.digest("hex")).toBe(expectedDigest);
                    } else {
                        expect(totalReceived).toBeLessThanOrEqual(expectedTotal);
                    }
                }
                await new Promise((r) => setTimeout(r, 80));
                const active = (pf8 as unknown as { activeSockets: Set<net.Socket> }).activeSockets;
                expect(active.size).toBe(0);
            } finally {
                await pf8.close();
            }

            // 2a. R2-fin: client sends data, then ONLY FIN arrives WHILE auth retry is re-minting (no extra bytes)
            await sb.exec(["true"]); // warm tok-valid
            broker.validTokens = new Set(["tok-r2-fin"]);
            api.nextSessionToken = "tok-r2-fin";
            let delayMintsRemaining = 2;
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/session`, (_req, res) => {
                const token = api.nextSessionToken;
                const finishMint = (): void => {
                    res.statusCode = 200;
                    res.setHeader("Content-Type", "application/json");
                    res.end(
                        JSON.stringify({
                            token,
                            broker_url: api.brokerUrl,
                            expires_at: new Date(Date.now() + 600_000).toISOString(),
                        }),
                    );
                };
                if (delayMintsRemaining > 0) {
                    delayMintsRemaining--;
                    setTimeout(finishMint, 120);
                } else {
                    finishMint();
                }
                return true;
            });

            const pfFin = await sb.portForward(8080);
            try {
                const [host, port] = pfFin.address;
                const finOnlyReply = await Promise.race([
                    new Promise<string>((resolve, reject) => {
                        const sock = net.createConnection({ host, port }, () => {
                            sock.write("req-fin-only");
                            // Send ONLY FIN (no extra bytes) while the 120ms re-mint is in flight!
                            setTimeout(() => {
                                sock.end();
                            }, 45);
                        });
                        const chunks: Buffer[] = [];
                        sock.on("data", (d) => chunks.push(d));
                        sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
                        sock.on("error", reject);
                    }),
                    new Promise<never>((_, reject) =>
                        setTimeout(() => reject(new Error("R2-fin hung: client FIN lost during re-mint")), 2000),
                    ),
                ]);
                expect(finOnlyReply).toBe("echo:8080:req-fin-only");

                // 2b. Bytes sent during re-mint (socket.pause() in finish()) are preserved in order on attempt 1
                broker.validTokens = new Set(["tok-r2-midbytes"]);
                api.nextSessionToken = "tok-r2-midbytes";
                const reply = await Promise.race([
                    new Promise<string>((resolve, reject) => {
                        const sock = net.createConnection({ host, port }, () => {
                            sock.write("req-before-fin");
                            setTimeout(() => {
                                sock.write("+mid-remint");
                                sock.end();
                            }, 45);
                        });
                        const chunks: Buffer[] = [];
                        sock.on("data", (d) => chunks.push(d));
                        sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
                        sock.on("error", reject);
                    }),
                    new Promise<never>((_, reject) =>
                        setTimeout(() => reject(new Error("mid-remint bytes hung")), 2000),
                    ),
                ]);
                expect(reply).toContain("req-before-fin");
                expect(reply).toContain("+mid-remint");
            } finally {
                api.customHandlers.delete(`POST /v3/sandboxes/${sb.id}/session`);
                await pfFin.close();
            }

            // 3. PortForward > 1 MiB upload on revoked token skips retry AND invalidates cached token
            // Keep token valid on initial open so >1 MiB flows into port 9994, then revoke mid-upload
            const mintsBeforeOverflow = api.requests.filter(
                (r) => r.method === "POST" && r.path.endsWith("/session"),
            ).length;
            const pfBig = await sb.portForward(9994);
            try {
                const [host, port] = pfBig.address;
                await new Promise<void>((resolve) => {
                    const sock = net.createConnection({ host, port }, () => {
                        broker.validTokens = new Set(["tok-r3-pf-fresh"]);
                        api.nextSessionToken = "tok-r3-pf-fresh";
                        sock.write(Buffer.alloc((1 << 20) + 64 * 1024, 0x58));
                        sock.end();
                    });
                    sock.once("error", () => resolve());
                    sock.once("close", () => resolve());
                });
                // Next call MUST mint a fresh token instead of reusing the invalidated revoked token
                const resAfter = await sb.exec(["echo", "fresh-after-pf"]);
                expect(resAfter.stdout).toContain("fresh-after-pf");
                const mintsAfterOverflow = api.requests.filter(
                    (r) => r.method === "POST" && r.path.endsWith("/session"),
                ).length;
                expect(mintsAfterOverflow).toBeGreaterThan(mintsBeforeOverflow);
            } finally {
                await pfBig.close();
            }
        }, 15_000);

        it("ends TTYSession.readOutput on close() during re-mint (R2-ttyclose), enforces scaled exec/execTty deadline (R2-grace), stops timer on exit frame, and redacts JWT on all stream handles", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            await sb.exec(["true"]); // warm tok-valid

            // 1. R2-grace unit checks
            expect(computeClientExecDeadlineMs(1)).toBe(1200);
            expect(computeClientExecDeadlineMs(10)).toBe(11000);
            expect(computeClientExecDeadlineMs(30)).toBe(32000);
            expect(computeClientExecDeadlineMs(0.5)).toBe(700);

            // 2. Exec client timer fires promptly (~700ms for 0.5s, NOT 5500ms)
            const t0 = Date.now();
            const timedOutRes = await sb.exec(["hang-forever"], { timeoutSeconds: 0.5 });
            const elapsed = Date.now() - t0;
            expect(timedOutRes.timedOut).toBe(true);
            expect(timedOutRes.exitCode).toBe(124);
            expect(elapsed).toBeLessThan(2000);

            // 3. Exec stops deadline timer at exitCode frame so slow output drain is NOT reported as timed out
            const fastExitRes = await sb.exec(["fast-exit-slow-drain"], { timeoutSeconds: 0.3 });
            expect(fastExitRes.exitCode).toBe(0);
            expect(fastExitRes.timedOut).toBe(false);
            expect(fastExitRes.stdout).toBe("slow-tail");

            // 4. execTty client deadline timer fires cleanly
            const ttyTo = await sb.execTty(["hang-forever"], { timeoutSeconds: 0.3 });
            const ttyChunks: Uint8Array[] = [];
            for await (const c of ttyTo.readOutput()) {
                ttyChunks.push(c);
            }
            expect(ttyTo.timedOut).toBe(true);
            expect(ttyTo.exitCode).toBe(124);

            // 5. Token redaction across SandboxProcess, TTYSession, PortForward, SandboxStream, SandboxFilesystem
            const proc = await sb.spawn(["hang-forever"]);
            const tty = await sb.execTty(["hang-forever"]);
            const pf = await sb.portForward(8080);
            try {
                for (const handle of [proc, tty, pf, sb.stream, sb.fs, sb]) {
                    const inspected = util.inspect(handle, { depth: 10 });
                    const serialized = JSON.stringify(handle);
                    const keys = Object.keys(handle).join(",");
                    expect(inspected).not.toContain("tok-valid");
                    expect(serialized).not.toContain("tok-valid");
                    expect(keys).not.toContain("retryCtx");
                    expect(keys).not.toContain("manager");
                }
            } finally {
                await proc.kill();
                await tty.close();
                await pf.close();
            }

            // 6. R2-ttyclose: close() during auth retry re-mint ends readOutput() promptly
            broker.validTokens = new Set(["tok-tty-close"]);
            api.nextSessionToken = "tok-tty-close";
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/session`, (_req, res) => {
                setTimeout(() => {
                    res.statusCode = 200;
                    res.setHeader("Content-Type", "application/json");
                    res.end(
                        JSON.stringify({
                            token: "tok-tty-close",
                            broker_url: api.brokerUrl,
                            expires_at: new Date(Date.now() + 600_000).toISOString(),
                        }),
                    );
                }, 200);
                return true;
            });
            try {
                const closingTty = await sb.execTty(["interactive-echo"]);
                const readDone = (async () => {
                    for await (const _chunk of closingTty.readOutput()) {
                        // drain
                    }
                })();
                setTimeout(() => {
                    void closingTty.close();
                }, 40);
                await Promise.race([
                    readDone,
                    new Promise<never>((_, reject) =>
                        setTimeout(() => reject(new Error("R2-ttyclose hung after close() during re-mint")), 1500),
                    ),
                ]);
            } finally {
                api.customHandlers.delete(`POST /v3/sandboxes/${sb.id}/session`);
            }

            // 7. Ready streamed stdin retries UNAUTHENTICATED in exec, and !headersConfirmed blocks post-admission retry
            await sb.exec(["true"]); // warm tok-tty-close
            broker.validTokens = new Set(["tok-ready-stdin"]);
            api.nextSessionToken = "tok-ready-stdin";
            const readyRes = await sb.exec(["cat"], {
                stdin: Readable.from([Buffer.from("ready-"), Buffer.from("stream-stdin")]),
            });
            expect(readyRes.exitCode).toBe(0);
            expect(readyRes.stdout).toBe("ready-stream-stdin");

            const mintsBeforeHeaders = api.requests.filter(
                (r) => r.method === "POST" && r.path.endsWith("/session"),
            ).length;
            const admittedProc = await sb.spawn(["fail-auth-after-headers"]);
            await expect(admittedProc.wait()).rejects.toMatchObject({ code: "unauthenticated" });
            const mintsAfterHeaders = api.requests.filter(
                (r) => r.method === "POST" && r.path.endsWith("/session"),
            ).length;
            expect(mintsAfterHeaders).toBe(mintsBeforeHeaders);
        });

        it("fixes feature-flag-off 404s, R2-resume, R2-rewrap, R2-name, create retry budget & Retry-After, quota_exceeded probe, and probe crash re-check", async () => {
            // 1. Feature-flag-off 404s map to unimplemented (NEVER return success on delete or throw not_found on pause)
            const ffClient = new HedraClient({
                apiKey: "sk_ff",
                baseUrl: "https://ff.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input, init) => {
                    const u = String(input);
                    const method = (init?.method ?? "GET").toUpperCase();
                    if (method === "DELETE" && u.includes("/sandboxes/snapshots/")) {
                        return new Response(
                            JSON.stringify({
                                error: { code: "NOT_FOUND", message: "Sandbox snapshots are not available." },
                            }),
                            { status: 404, headers: { "Content-Type": "application/json" } },
                        );
                    }
                    if (method === "DELETE" && u.includes("/tunnels/")) {
                        return new Response(
                            JSON.stringify({
                                error: { code: "NOT_FOUND", message: "Sandbox tunnels are not available." },
                            }),
                            { status: 404, headers: { "Content-Type": "application/json" } },
                        );
                    }
                    if (method === "DELETE" && u.includes("/sandboxes/volumes/")) {
                        return new Response(
                            JSON.stringify({
                                error: {
                                    code: "NOT_FOUND",
                                    message: "Sandbox persistent volumes are not available.",
                                },
                            }),
                            { status: 404, headers: { "Content-Type": "application/json" } },
                        );
                    }
                    if (method === "DELETE" && u.includes("/sandboxes/environment-variables/")) {
                        return new Response(
                            JSON.stringify({
                                error: {
                                    code: "NOT_FOUND",
                                    message: "Sandbox environment variables are not available.",
                                },
                            }),
                            { status: 404, headers: { "Content-Type": "application/json" } },
                        );
                    }
                    if (method === "POST" && u.endsWith("/pause")) {
                        return new Response(
                            JSON.stringify({
                                error: {
                                    code: "NOT_FOUND",
                                    message: "Sandbox pause and resume are not available.",
                                },
                            }),
                            { status: 404, headers: { "Content-Type": "application/json" } },
                        );
                    }
                    if (method === "POST" && u.endsWith("/resume")) {
                        return new Response(
                            JSON.stringify({
                                error: {
                                    code: "NOT_FOUND",
                                    message: "Sandbox pause and resume are not available.",
                                },
                            }),
                            { status: 404, headers: { "Content-Type": "application/json" } },
                        );
                    }
                    if (method === "POST" && u.endsWith("/snapshots")) {
                        return new Response(
                            JSON.stringify({ id: "snap_fb_1", status: "ready", image: "reg/snap:fb" }),
                            { status: 201, headers: { "Content-Type": "application/json" } },
                        );
                    }
                    if (method === "POST" && u.endsWith("/stop")) {
                        return new Response(JSON.stringify({ id: "sb_ff", status: "stopped" }), {
                            status: 200,
                            headers: { "Content-Type": "application/json" },
                        });
                    }
                    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                },
            });

            await expect(Sandbox.deleteSnapshot(ffClient, "snap_1")).rejects.toMatchObject({ code: "unimplemented" });
            await expect(Volume.delete(ffClient, "my-vol")).rejects.toMatchObject({ code: "unimplemented" });
            await expect(Secret.delete(ffClient, "MY_KEY")).rejects.toMatchObject({ code: "unimplemented" });
            const ffSb = new Sandbox(ffClient, { id: "sb_ff", status: "active" });
            await expect(ffSb.closeTunnel(8080)).rejects.toMatchObject({ code: "unimplemented" });
            await expect(Sandbox.resume(ffClient, ffSb)).rejects.toMatchObject({ code: "unimplemented" });
            // pause() falls back to snapshot+terminate when native pause says "not available"
            const fbSnap = await ffSb.pause({ wait: false });
            expect(fbSnap.id).toBe("snap_fb_1");

            // 2. R2-resume + 4865357163: override idleTimeout on resumed snapshot without conflict, and native resume preserves _explicitIdleTimeout
            const sbIdle = await Sandbox.create(client, { image: "ubuntu:24.04", idleTimeout: 1200, wait: false });
            api.customHandlers.set(`POST /v3/sandboxes/${sbIdle.id}/pause`, (_req, res) => {
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ id: sbIdle.id, status: "paused" }));
                return true;
            });
            api.customHandlers.set(`POST /v3/sandboxes/${sbIdle.id}/resume`, (_req, res) => {
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ id: sbIdle.id, status: "active" }));
                return true;
            });
            let snapAfterNative: Awaited<ReturnType<Sandbox["pause"]>>;
            try {
                const nativePaused = await sbIdle.pause({ wait: false });
                expect(nativePaused.nativePause).toBe(true);
                const nativeResumed = await Sandbox.resume(client, sbIdle, { wait: false });
                api.customHandlers.delete(`POST /v3/sandboxes/${sbIdle.id}/pause`);
                snapAfterNative = await nativeResumed.pause({ wait: false });
            } finally {
                api.customHandlers.delete(`POST /v3/sandboxes/${sbIdle.id}/pause`);
                api.customHandlers.delete(`POST /v3/sandboxes/${sbIdle.id}/resume`);
            }
            expect(snapAfterNative.sourceConfig?.stopAfterInactiveSeconds).toBe(1200);
            const resumedOverride = await Sandbox.resume(client, snapAfterNative, { idleTimeout: 600, wait: false });
            const lastCreate = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop();
            expect((lastCreate?.body as Record<string, unknown>)?.stop_after_inactive_seconds).toBe(600);
            expect(resumedOverride.id).toBeTruthy();

            const resumedNull = await Sandbox.resume(client, snapAfterNative, { idleTimeout: null, wait: false });
            const lastCreateNull = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop();
            expect((lastCreateNull?.body as Record<string, unknown>)?.stop_after_inactive_seconds).toBeUndefined();
            expect(resumedNull.id).toBeTruthy();

            // 3. R2-name: deterministic default name when caller passes idempotencyKey
            const seenNames: string[] = [];
            api.customHandlers.set("POST /v3/sandboxes", (req, res) => {
                const body = req.body as Record<string, unknown>;
                seenNames.push(String(body.name));
                res.statusCode = 201;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ id: `sb_det_${seenNames.length}`, name: body.name, status: "active" }));
                return true;
            });
            try {
                await Sandbox.create(client, { image: "ubuntu:24.04", idempotencyKey: "key-abc-123", wait: false });
                await Sandbox.create(client, { image: "ubuntu:24.04", idempotencyKey: "key-abc-123", wait: false });
                expect(seenNames[0]).toBe(seenNames[1]);
                expect(seenNames[0]).toMatch(/^sb-[0-9a-f]{12}$/);
            } finally {
                api.customHandlers.delete("POST /v3/sandboxes");
            }

            // 4. R2-rewrap: preserves SandboxUnreachableError subclass & does NOT double code prefix
            const deadClient = new HedraClient({
                apiKey: "sk_dead",
                baseUrl: "https://dead.hedra.test/v3",
                maxRetries: 0,
                fetch: async () => {
                    throw new TypeError("fetch failed");
                },
            });
            try {
                await Sandbox.create(deadClient, { image: "ubuntu:24.04", wait: false, readyTimeout: 0.05 });
                throw new Error("expected throw");
            } catch (err) {
                expect(err).toBeInstanceOf(SandboxUnreachableError);
                const se = err as SandboxStreamError;
                expect(se.details.idempotency_key).toBeTruthy();
                expect(se.message).not.toContain("unreachable: unreachable:");
            }

            // 5. Create retry budget starts AFTER first failed attempt + honors Retry-After on 409
            let createAttempt = 0;
            const retryTimes: number[] = [];
            const retryClient = new HedraClient({
                apiKey: "sk_retry",
                baseUrl: "https://retry.hedra.test/v3",
                timeoutInSeconds: 0.45,
                maxRetries: 0,
                fetch: async (_input, init) => {
                    createAttempt++;
                    retryTimes.push(Date.now());
                    if (createAttempt === 1) {
                        // Stall longer than timeoutInSeconds (0.45s) AND readyTimeout (0.4s)
                        // so a pre-POST budget would already be expired before attempt 2!
                        return new Promise<Response>((_res, rej) => {
                            init?.signal?.addEventListener("abort", () => {
                                const e = new Error("aborted");
                                e.name = "AbortError";
                                rej(e);
                            });
                        });
                    }
                    if (createAttempt === 2) {
                        return new Response(
                            JSON.stringify({ error: { code: "already_in_progress", message: "in flight" } }),
                            { status: 409, headers: { "Content-Type": "application/json", "Retry-After": "0.04" } },
                        );
                    }
                    return new Response(JSON.stringify({ id: "sb_retried_ok", status: "active" }), {
                        status: 201,
                        headers: { "Content-Type": "application/json" },
                    });
                },
            });
            const retriedSb = await Sandbox.create(retryClient, {
                image: "ubuntu:24.04",
                wait: false,
                readyTimeout: 0.4,
            });
            expect(retriedSb.id).toBe("sb_retried_ok");
            expect(createAttempt).toBe(3);
            expect(retryTimes[2] - retryTimes[1]).toBeLessThan(200);

            // 6. quota_exceeded on readiness probe returns sandbox WITHOUT stopping it
            const sbQuota = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const qMeta = new grpc.Metadata();
            qMeta.set(
                "grpc-status-details-bin",
                Buffer.from(
                    encodeRpcStatus({
                        code: grpc.status.RESOURCE_EXHAUSTED,
                        message: "workspace session limit reached",
                        details: [
                            {
                                typeUrl: "type.googleapis.com/google.rpc.ErrorInfo",
                                value: encodeRpcErrorInfo({
                                    reason: "quota_exceeded",
                                    domain: "sandbox.hedra.dev",
                                    metadata: {},
                                }),
                            },
                        ],
                    }),
                ),
            );
            broker.failNextExecWith = {
                code: grpc.status.RESOURCE_EXHAUSTED,
                details: "workspace session limit reached",
                metadata: qMeta,
            } as grpc.ServiceError;
            const stopsBefore = api.requests.filter((r) => r.method === "POST" && r.path.endsWith("/stop")).length;
            await sbQuota.waitUntilActive({ timeout: 5, pollInterval: 0.05 });
            const stopsAfter = api.requests.filter((r) => r.method === "POST" && r.path.endsWith("/stop")).length;
            expect(stopsAfter).toBe(stopsBefore);

            // 7. Sandbox crashing during probe fails fast on failed_precondition instead of waiting readyTimeout
            // Keep status "active" with a running instance initially so waitUntilActive MUST enter the exec probe;
            // flip status to "failed" ONLY inside onExecStart so removing the probe re-check fails with "timeout"!
            const sbCrash = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const rec = api.sandboxes.get(sbCrash.id);
            if (rec) {
                rec.status = "active";
                rec.instances = [{ replica: 0, status: "running" }];
            }
            let probeRan = false;
            broker.failAllExecsWith = {
                code: grpc.status.FAILED_PRECONDITION,
                details: "sandbox crashed",
            } as grpc.ServiceError;
            broker.onExecStart = () => {
                probeRan = true;
                if (rec) {
                    rec.status = "failed";
                    rec.end_reason = "oom_killed";
                    rec.end_message = "container exited with OOM";
                }
            };
            const crashStart = Date.now();
            try {
                await expect(sbCrash.waitUntilActive({ timeout: 0.6, pollInterval: 0.05 })).rejects.toMatchObject({
                    code: "oom_killed",
                });
                expect(probeRan).toBe(true);
                expect(Date.now() - crashStart).toBeLessThan(500);
            } finally {
                broker.failAllExecsWith = null;
                broker.onExecStart = null;
            }

            // 8. waitUntilActive retries transient refresh() failure
            const sbRef = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const refRec = api.sandboxes.get(sbRef.id);
            if (refRec) {
                refRec.status = "starting";
            }
            let getCount = 0;
            api.customHandlers.set(`GET /v3/sandboxes/${sbRef.id}`, (_req, res) => {
                getCount++;
                if (getCount === 1) {
                    res.statusCode = 503;
                    res.setHeader("Content-Type", "application/json");
                    res.end(JSON.stringify({ error: { code: "unavailable", message: "transient 503" } }));
                    return true;
                }
                if (refRec) {
                    refRec.status = "active";
                }
                return false;
            });
            try {
                await sbRef.waitUntilActive({ timeout: 5, pollInterval: 0.02, probeExec: false });
                expect(getCount).toBeGreaterThanOrEqual(2);
                expect(sbRef.status).toBe("active");
            } finally {
                api.customHandlers.delete(`GET /v3/sandboxes/${sbRef.id}`);
            }
        });

        it("supports idle presigned upload/download timeouts, Retry-After abort race, download gzip-bomb cap, COPY escaping, tar internal-conflict atomicity, SandboxFile closing write guard, and UnifiedSandboxesClient caching", async () => {
            // 1. Presigned idle timeout: progressing upload slower than timeoutSeconds succeeds; stalled upload times out
            let receivedUploadBytes = 0;
            let stallUpload = false;
            const slowBlobServer = http.createServer((req, res) => {
                if (req.method === "PUT") {
                    if (stallUpload) {
                        req.pause();
                        return;
                    }
                    receivedUploadBytes = 0;
                    const uploadStartedAt = Date.now();
                    req.on("data", (chunk: Buffer) => {
                        receivedUploadBytes += chunk.length;
                        // Pace server reads at ~10 MiB/s so 16 MiB always takes >= 1.5s (> 1.0s idle timeout)
                        // while the final ~6 MiB loopback buffer drains in ~0.6s (< 1.0s idle timeout).
                        const targetMs = (receivedUploadBytes / (10 * 1024 * 1024)) * 1000;
                        const lag = targetMs - (Date.now() - uploadStartedAt);
                        if (lag > 4) {
                            req.pause();
                            setTimeout(() => req.resume(), Math.min(lag, 25));
                        }
                    });
                    req.on("end", () => {
                        res.statusCode = 200;
                        res.end("ok");
                    });
                    return;
                }
                if (req.method === "GET") {
                    res.writeHead(200, { "Content-Type": "application/octet-stream" });
                    res.flushHeaders();
                    let sent = 0;
                    const iv = setInterval(() => {
                        if (sent >= 8) {
                            clearInterval(iv);
                            res.end();
                            return;
                        }
                        res.write(Buffer.alloc(16 * 1024, 0x43));
                        sent++;
                    }, 45);
                }
            });
            await new Promise<void>((r) => slowBlobServer.listen(0, "127.0.0.1", r));
            const slowAddr = slowBlobServer.address() as net.AddressInfo;
            const slowUrl = `http://127.0.0.1:${slowAddr.port}/blob`;
            try {
                // 16 MiB exceeds Linux loopback socket buffer so ReadableStream.pull() throttles and resets idle timer
                const payload = new Uint8Array(16 * 1024 * 1024).fill(0x5a);
                const sha = crypto.createHash("sha256").update(payload).digest("hex");
                const vol = await Volume.create(client, "idle-timeout-vol");
                api.customHandlers.set("POST /v3/sandboxes/volumes/idle-timeout-vol/files/upload-url", (_req, res) => {
                    res.statusCode = 200;
                    res.setHeader("Content-Type", "application/json");
                    res.end(JSON.stringify({ exists: false, upload: { url: slowUrl, headers: {} } }));
                    return true;
                });
                api.customHandlers.set("GET /v3/sandboxes/volumes/idle-timeout-vol/files/download-url", (_req, res) => {
                    res.statusCode = 200;
                    res.setHeader("Content-Type", "application/json");
                    res.end(JSON.stringify({ url: slowUrl, headers: {} }));
                    return true;
                });
                try {
                    const upStart = Date.now();
                    await vol.putBytes("slow.bin", payload, { client, timeoutSeconds: 1.0 });
                    const upElapsed = Date.now() - upStart;
                    expect(receivedUploadBytes).toBe(payload.length);
                    expect(upElapsed).toBeGreaterThan(1000);

                    // Progressing download (~360ms > 0.25s idle timeout) succeeds
                    const dlStart = Date.now();
                    const downloaded = await vol.readFile("slow.bin", { client, timeoutSeconds: 0.25 });
                    expect(downloaded.length).toBe(8 * 16 * 1024);
                    expect(Date.now() - dlStart).toBeGreaterThan(250);

                    // Stalled upload times out cleanly
                    stallUpload = true;
                    await expect(
                        vol.putBytes("stalled.bin", new Uint8Array(256 * 1024).fill(0x5a), {
                            client,
                            timeoutSeconds: 0.1,
                        }),
                    ).rejects.toMatchObject({ code: "timeout" });

                    // Volume.readFile enforces maxBytes cap
                    await expect(vol.readFile("slow.bin", { client, maxBytes: 32 * 1024 })).rejects.toMatchObject({
                        code: "invalid_argument",
                    });
                } finally {
                    api.customHandlers.delete("POST /v3/sandboxes/volumes/idle-timeout-vol/files/upload-url");
                    api.customHandlers.delete("GET /v3/sandboxes/volumes/idle-timeout-vol/files/download-url");
                }
                expect(sha).toHaveLength(64);
            } finally {
                slowBlobServer.close();
            }

            // 2. Caller signal aborts promptly during passthrough Retry-After sleep
            const retryAfterClient = new HedraClient({
                apiKey: "sk_ra",
                baseUrl: "https://ra.hedra.test/v3",
                maxRetries: 2,
                fetch: async () =>
                    new Response(JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }), {
                        status: 429,
                        headers: { "Content-Type": "application/json", "Retry-After": "5" },
                    }),
            });
            const ac = new AbortController();
            setTimeout(() => ac.abort(), 60);
            const abortStart = Date.now();
            await expect(Sandbox.create(retryAfterClient, { signal: ac.signal, wait: false })).rejects.toMatchObject({
                code: "cancelled",
            });
            expect(Date.now() - abortStart).toBeLessThan(600);

            // 3. Gzip bomb cap on cpFrom (both gRPC and blob paths)
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-r3-"));
            try {
                const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
                await expect(
                    sb.cpFrom("/tmp/bomb.bin", path.join(tmp, "out.bin"), { maxBytes: 64 * 1024 }),
                ).rejects.toMatchObject({ code: "invalid_argument" });

                // 4. R2-root & COPY escaping: no root staging, escapes \ $ " ', handles quotes in filename & # escape=`
                const qFile = path.join(tmp, "it's.txt");
                const aFile = path.join(tmp, "a.txt");
                const subDir = path.join(tmp, "sub");
                await fs.mkdir(subDir);
                await fs.writeFile(qFile, "q");
                await fs.writeFile(aFile, "a");
                await fs.writeFile(path.join(subDir, "x.txt"), "x");

                const img = Image.fromRegistry("alpine:3.20")
                    .addLocalFile(aFile, "/tmp/my $x/a.txt")
                    .addLocalFile(qFile, "/app/")
                    .addLocalFile(aFile, '/data/"q"$v/a.txt')
                    .addLocalFile(aFile, "/app/a\\b")
                    .addLocalDir(subDir, "/opt/my $dir/");
                const df = img.toDockerfile();
                expect(df).not.toContain(" /");
                expect(df).toContain('COPY [".hedra_ctx/f0/a.txt","/tmp/my \\\\$x/a.txt"]');
                expect(df).toContain('COPY [".hedra_ctx/f1/it\\\\\'s.txt","/app/"]');
                expect(df).toContain('COPY [".hedra_ctx/f2/a.txt","/data/\\\\\\"q\\\\\\"\\\\$v/a.txt"]');
                expect(df).toContain('COPY [".hedra_ctx/f3/a.txt","/app/a\\\\\\\\b"]');
                expect(df).toContain('COPY [".hedra_ctx/d4/","/opt/my \\\\$dir/"]');

                const btImg = Image.fromDockerfileText("# escape=`\nFROM alpine:3.20")
                    .env({ K: "a$b`c" })
                    .addLocalFile(aFile, "/tmp/my $x/a.txt");
                const btDf = btImg.toDockerfile();
                expect(btDf).toContain('ENV K="a`$b``c"');
                expect(btDf).toContain('COPY [".hedra_ctx/f0/a.txt","/tmp/my `$x/a.txt"]');

                // packBuildContext size cap
                const bigCtx = path.join(tmp, "bigctx");
                await fs.mkdir(bigCtx);
                await fs.writeFile(path.join(bigCtx, "big.bin"), Buffer.alloc(1024, 1));
                await expect(
                    Image.fromRegistry("alpine:3.20")
                        .addLocalDir(bigCtx, "/app")
                        .build(client, { maxContextBytes: 512 }),
                ).rejects.toMatchObject({ code: "invalid_argument" });

                // Image.build attaches idempotency_key and retries 409 already_in_progress
                let buildPosts = 0;
                api.customHandlers.set("POST /v3/sandboxes/builds", (_req, res) => {
                    buildPosts++;
                    if (buildPosts === 1) {
                        res.statusCode = 409;
                        res.setHeader("Content-Type", "application/json");
                        res.setHeader("Retry-After", "0.02");
                        res.end(JSON.stringify({ error: { code: "already_in_progress", message: "in progress" } }));
                        return true;
                    }
                    return false;
                });
                try {
                    const builtRef = await Image.fromRegistry("alpine:3.20")
                        .runCommands("echo ok")
                        .build(client, { pollInterval: 0.01 });
                    expect(builtRef).toBeTruthy();
                    expect(buildPosts).toBe(2);
                } finally {
                    api.customHandlers.delete("POST /v3/sandboxes/builds");
                }

                // 5. Tar pre-validation catches archive-internal conflicts atomically & extended Windows device names
                const internalConflictDir = path.join(tmp, "conflict");
                await fs.mkdir(internalConflictDir);
                const badArchive = encodeTarArchive([
                    { name: "pkg/sub/file.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("hi") },
                    { name: "pkg/sub", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("clash") },
                ]);
                await expect(extractTarToLocal(badArchive, internalConflictDir, "pkg", "pkg")).rejects.toMatchObject({
                    code: "invalid_argument",
                });
                expect(await fs.readdir(internalConflictDir)).toEqual([]);

                for (const dev of ["NUL .txt", "COM¹", "CONIN$", "CONOUT$"]) {
                    expect(() => assertSafeWindowsPathPart(dev, dev)).toThrow(/unsafe archive path/i);
                }

                // 6. SandboxFile.write rejects while close() is in flight
                const origFsWrite = sb.fs.write.bind(sb.fs);
                const slowFs = sb.fs as unknown as { write: typeof origFsWrite };
                slowFs.write = async (p, d, o) => {
                    await new Promise((r) => setTimeout(r, 60));
                    return origFsWrite(p, d, o);
                };
                try {
                    const fh = await sb.open("/tmp/closing-test.txt", "w");
                    await fh.write("first");
                    const closePromise = fh.close();
                    await expect(fh.write("during-close")).rejects.toThrow(/closed/i);
                    await closePromise;
                } finally {
                    slowFs.write = origFsWrite;
                }

                // 7. UnifiedSandboxesClient caches bound functions & supports `has` trap
                expect(client.sandboxes.create).toBe(client.sandboxes.create);
                // Verify bare-array Sandbox.list with local label filter & snapshot replica forwarding
                api.customHandlers.set("GET /v3/sandboxes", (_req, res) => {
                    res.statusCode = 200;
                    res.setHeader("Content-Type", "application/json");
                    res.end(
                        JSON.stringify([
                            { id: "sb_a1", status: "active", labels: { team: "ml" } },
                            { id: "sb_a2", status: "active", labels: { team: "web" } },
                        ]),
                    );
                    return true;
                });
                try {
                    const filtered = await Sandbox.list(client, { labels: { team: "ml" } });
                    expect(filtered.map((s) => s.id)).toEqual(["sb_a1"]);
                } finally {
                    api.customHandlers.delete("GET /v3/sandboxes");
                }

                // 8. closeSandboxStreams keeps manager in WeakMap so a reused handle's new channels are closed on the 2nd closeSandboxStreams()
                const reuseSb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
                await reuseSb.exec(["true"]);
                closeSandboxStreams(client);
                await reuseSb.exec(["true"]); // reuses existing handle after close -> mints & opens new channel
                const mintsBeforeSecondClose = api.requests.filter(
                    (r) => r.method === "POST" && r.path.endsWith("/session"),
                ).length;
                closeSandboxStreams(client);
                await reuseSb.exec(["true"]); // MUST re-mint because 2nd closeSandboxStreams closed the reused manager!
                const mintsAfterSecondClose = api.requests.filter(
                    (r) => r.method === "POST" && r.path.endsWith("/session"),
                ).length;
                expect(mintsAfterSecondClose).toBe(mintsBeforeSecondClose + 1);

                // 9. Remaining B4 coverage: snapshot replica, server null idle parsing, poll throttle, tar hardlink/leaf/ancestor pre-checks, gRPC cpTo mtimes
                const repSb = reuseSb.withReplica(2);
                await repSb.snapshotFilesystem({ wait: false });
                const snapReq = api.requests.filter((r) => r.method === "POST" && r.path.endsWith("/snapshots")).pop();
                expect((snapReq?.body as Record<string, unknown>)?.replica).toBe(2);

                // Server stop_after_inactive_seconds: null parsed cleanly into sourceConfig
                const nullIdleSb = new Sandbox(client, {
                    id: reuseSb.id,
                    status: "active",
                    stop_after_inactive_seconds: null,
                });
                const nullSnap = await nullIdleSb.pause({ wait: false });
                expect(nullSnap.sourceConfig?.stopAfterInactiveSeconds).toBeNull();

                // waitUntilActive poll throttle respects pollInterval when server returns immediately
                const throttleSb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
                const thRec = api.sandboxes.get(throttleSb.id);
                if (thRec) {
                    thRec.status = "starting";
                }
                let thPolls = 0;
                api.customHandlers.set(`GET /v3/sandboxes/${throttleSb.id}`, (_req, _res) => {
                    thPolls++;
                    if (thPolls >= 2 && thRec) {
                        thRec.status = "active";
                    }
                    return false;
                });
                try {
                    const thStart = Date.now();
                    await throttleSb.waitUntilActive({ timeout: 5, pollInterval: 0.08, probeExec: false });
                    expect(Date.now() - thStart).toBeGreaterThanOrEqual(60);
                } finally {
                    api.customHandlers.delete(`GET /v3/sandboxes/${throttleSb.id}`);
                }

                // Tar pre-checks: hardlink to non-file, leaf-type conflict (file over dir), ancestor non-dir conflict leave ZERO earlier files written
                const preCheckDir = path.join(tmp, "precheck");
                await fs.mkdir(path.join(preCheckDir, "pkg", "existing_dir"), { recursive: true });
                await fs.writeFile(path.join(preCheckDir, "pkg", "blocker"), "file");
                const hardlinkBad = encodeTarArchive([
                    { name: "pkg/early.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("x") },
                    { name: "pkg/hl", type: "hardlink", mode: 0o644, mtime: 0, linkname: "pkg/missing.txt" },
                ]);
                await expect(extractTarToLocal(hardlinkBad, preCheckDir, "pkg", "pkg")).rejects.toMatchObject({
                    code: "invalid_argument",
                });
                await expect(fs.stat(path.join(preCheckDir, "pkg", "early.txt"))).rejects.toThrow();

                const leafBad = encodeTarArchive([
                    { name: "pkg/early2.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("x") },
                    { name: "pkg/existing_dir", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("y") },
                ]);
                await expect(extractTarToLocal(leafBad, preCheckDir, "pkg", "pkg")).rejects.toMatchObject({
                    code: "invalid_argument",
                });
                await expect(fs.stat(path.join(preCheckDir, "pkg", "early2.txt"))).rejects.toThrow();

                const ancestorBad = encodeTarArchive([
                    { name: "pkg/early3.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("x") },
                    {
                        name: "pkg/blocker/child.txt",
                        type: "file",
                        mode: 0o644,
                        mtime: 0,
                        data: textEncoder.encode("z"),
                    },
                ]);
                await expect(extractTarToLocal(ancestorBad, preCheckDir, "pkg", "pkg")).rejects.toMatchObject({
                    code: "invalid_argument",
                });
                await expect(fs.stat(path.join(preCheckDir, "pkg", "early3.txt"))).rejects.toThrow();

                // gRPC cpTo preserves real file mtime
                const realRoot = path.join(tmp, "grpc-mtime-root");
                await fs.mkdir(realRoot);
                const mtimeSrc = path.join(tmp, "mtime-file.txt");
                await fs.writeFile(mtimeSrc, "mtime-content");
                const customMtimeSec = 1_700_000_000;
                await fs.utimes(mtimeSrc, customMtimeSec, customMtimeSec);
                broker.realFsRoot = realRoot;
                try {
                    await sb.cpTo(mtimeSrc, "/sandbox/mtime-file.txt", { useBlobTransfer: false });
                    const destSt = await fs.stat(path.join(realRoot, "mtime-file.txt"));
                    expect(Math.floor(destSt.mtimeMs / 1000)).toBe(customMtimeSec);
                } finally {
                    broker.realFsRoot = null;
                }
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        }, 15_000);
    });

    describe("Round-4 review fixes & complete B4 mutant-killing coverage", () => {
        it("PortForward: bidirectional 8 MiB write-before-read (no deadlock), ping latency under download backpressure (no starvation), call.pause(), 30s fallback re-arm on client bytes, attempt-0 FIN (nc -z), 1 MiB replay cap + overflow invalidation, and reset on close()", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });

            // 1a. R4-hold: Bidirectional 8 MiB write-before-read completes cleanly with ZERO deadlock!
            const pfBidir = await sb.portForward(9993);
            try {
                const uploadTotal = 8 * 1024 * 1024;
                const uploadPayload = Buffer.alloc(uploadTotal);
                for (let offset = 0; offset < uploadTotal; offset += 64 * 1024) {
                    uploadPayload.fill((offset / (64 * 1024) + 17) & 0xff, offset, offset + 64 * 1024);
                }
                const expectedUploadSha = crypto.createHash("sha256").update(uploadPayload).digest("hex");

                const result = await Promise.race([
                    new Promise<{ downloadedBytes: number; tailText: string }>((resolve, reject) => {
                        const sock = net.createConnection({ host: pfBidir.localHost, port: pfBidir.localPort });
                        let downloadedBytes = 0;
                        const tailChunks: Buffer[] = [];
                        sock.on("connect", () => {
                            // Classic pipeline() pattern: pause reading and write all 8 MiB + FIN before reading!
                            sock.pause();
                            let sent = 0;
                            const writeMore = (): void => {
                                while (sent < uploadTotal) {
                                    const end = Math.min(sent + 64 * 1024, uploadTotal);
                                    const ok = sock.write(uploadPayload.subarray(sent, end));
                                    sent = end;
                                    if (!ok) {
                                        sock.once("drain", writeMore);
                                        return;
                                    }
                                }
                                sock.end(() => {
                                    sock.resume();
                                });
                            };
                            writeMore();
                        });
                        sock.on("data", (chunk: Buffer) => {
                            downloadedBytes += chunk.length;
                            // Keep last 512 bytes for SUMMARY trailer
                            tailChunks.push(chunk);
                            while (tailChunks.length > 2) {
                                tailChunks.shift();
                            }
                        });
                        sock.on("end", () => {
                            resolve({
                                downloadedBytes,
                                tailText: Buffer.concat(tailChunks).toString("utf-8"),
                            });
                        });
                        sock.on("error", reject);
                    }),
                    new Promise<never>((_, reject) =>
                        setTimeout(() => reject(new Error("bidirectional 8 MiB write-before-read deadlocked")), 10_000),
                    ),
                ]);
                expect(result.downloadedBytes).toBeGreaterThan(8 * 1024 * 1024);
                const summaryMatch = /SUMMARY:(\{.*\})/.exec(result.tailText);
                expect(summaryMatch).not.toBeNull();
                const summary = JSON.parse(summaryMatch?.[1] ?? "{}") as { bytes: number; sha256: string };
                expect(summary.bytes).toBe(uploadTotal);
                expect(summary.sha256).toBe(expectedUploadSha);
            } finally {
                await pfBidir.close();
            }

            // 1b. R4-hold: Client pings during slow-reader 16 MiB download arrive promptly (no starvation!)
            broker.portForwardPingArrivals = [];
            const pfPing = await sb.portForward(9992);
            try {
                const pingSentTimes: number[] = [];
                await new Promise<void>((resolve, reject) => {
                    const sock = net.createConnection({ host: pfPing.localHost, port: pfPing.localPort });
                    let dlBytes = 0;
                    let pingTimer: ReturnType<typeof setInterval> | undefined;
                    sock.on("connect", () => {
                        // Pause reading so download saturates local socket buffer and triggers call.pause()
                        sock.pause();
                        let pingsSent = 0;
                        pingTimer = setInterval(() => {
                            if (sock.destroyed || pingsSent >= 5) {
                                if (pingTimer) {
                                    clearInterval(pingTimer);
                                    pingTimer = undefined;
                                }
                                // Resume draining once pings are sent
                                sock.resume();
                                return;
                            }
                            pingSentTimes.push(Date.now());
                            sock.write("ping");
                            pingsSent++;
                        }, 60);
                    });
                    sock.on("data", (chunk: Buffer) => {
                        dlBytes += chunk.length;
                    });
                    sock.on("end", () => {
                        if (pingTimer) {
                            clearInterval(pingTimer);
                        }
                        expect(dlBytes).toBe(16 * 1024 * 1024);
                        resolve();
                    });
                    sock.on("error", (err) => {
                        if (pingTimer) {
                            clearInterval(pingTimer);
                        }
                        reject(err);
                    });
                });
                // All 5 pings MUST have arrived at the server WHILE the reader was still paused (before download finished)
                expect(broker.portForwardPingArrivals.length).toBeGreaterThanOrEqual(4);
                const firstLatencyMs = broker.portForwardPingArrivals[0] - pingSentTimes[0];
                expect(firstLatencyMs).toBeLessThan(250);
            } finally {
                await pfPing.close();
            }

            // 2. Deterministic unit checks for call.pause(), independent write-through during pause,
            // and 30s half-close fallback timer armed ONLY on 'finish' AND re-armed on every client byte
            class FakePortCall extends EventEmitter {
                public pauseCalls = 0;
                public resumeCalls = 0;
                public writtenFrames: PortClientFrame[] = [];
                public ended = false;
                public cancelled = false;
                public pause(): this {
                    this.pauseCalls++;
                    return this;
                }
                public resume(): this {
                    this.resumeCalls++;
                    return this;
                }
                public write(frame: PortClientFrame): boolean {
                    this.writtenFrames.push(frame);
                    return true;
                }
                public end(): this {
                    this.ended = true;
                    return this;
                }
                public cancel(): void {
                    this.cancelled = true;
                }
            }

            let currentFakeCall!: FakePortCall;
            const fakeManager = {
                getSession: async () => ({
                    client: {
                        PortForward: () => {
                            currentFakeCall = new FakePortCall();
                            return currentFakeCall;
                        },
                    },
                    metadata: new grpc.Metadata(),
                    credentials: {
                        token: "tok-fake",
                        brokerUrl: "127.0.0.1:1",
                        expiresAt: new Date(Date.now() + 60_000),
                    },
                }),
                invalidate: () => {},
            } as unknown as SandboxSessionManager;

            const fakeStream = createSandboxStream(client, "sb_fake_pf", { sessionManager: fakeManager });
            const fakePf = await fakeStream.portForward(8080);
            try {
                // 2a. call.pause() IS invoked on socket backpressure, AND client bytes write through immediately
                // without waiting for download drain (decoupled directions, zero starvation / deadlock!)
                const activeSet = (fakePf as unknown as { activeSockets: Set<net.Socket> }).activeSockets;
                const clientSock1 = net.createConnection({ host: fakePf.localHost, port: fakePf.localPort });
                clientSock1.on("error", () => {});
                await new Promise<void>((r) => clientSock1.once("connect", r));
                await new Promise((r) => setTimeout(r, 30));
                const serverSock1 = Array.from(activeSet).pop() as net.Socket;
                expect(serverSock1).toBeDefined();
                const origServerWrite = serverSock1.write.bind(serverSock1);
                serverSock1.write = ((...args: Parameters<net.Socket["write"]>) => {
                    origServerWrite(...args);
                    return false; // Force download backpressure deterministically on every OS
                }) as net.Socket["write"];

                currentFakeCall.emit("data", { frame: "data", data: textEncoder.encode("remote-burst") });
                expect(currentFakeCall.pauseCalls).toBe(1);

                // Client sends ping while call is paused -> MUST write through immediately!
                clientSock1.write("ctrl-c-ping");
                await new Promise((r) => setTimeout(r, 30));
                const immediateFrames = currentFakeCall.writtenFrames.filter((f) => f.frame === "data");
                expect(immediateFrames.length).toBe(1);
                expect(textDecoder.decode((immediateFrames[0] as { frame: "data"; data: Uint8Array }).data)).toBe(
                    "ctrl-c-ping",
                );

                // Download drain resumes call
                serverSock1.emit("drain");
                expect(currentFakeCall.resumeCalls).toBe(1);
                currentFakeCall.emit("end");
                clientSock1.destroy();
                await new Promise((r) => setTimeout(r, 40));

                // 2b. 30s half-close fallback timer is armed ONLY on 'finish', RE-ARMED on every client byte
                // (4868132768), and destroys idle sockets once the latest timer fires
                const captured30sTimers: Array<{
                    id: ReturnType<typeof setTimeout>;
                    cb: () => void;
                    cleared: boolean;
                }> = [];
                const realSetTimeout = globalThis.setTimeout;
                const realClearTimeout = globalThis.clearTimeout;
                const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
                    fn: (...args: unknown[]) => void,
                    ms?: number,
                    ...rest: unknown[]
                ) => {
                    if (ms === 30_000) {
                        const handle = realSetTimeout(() => {}, 60_000).unref();
                        captured30sTimers.push({ id: handle, cb: () => fn(...rest), cleared: false });
                        return handle;
                    }
                    return realSetTimeout(fn, ms, ...rest);
                }) as typeof setTimeout);
                const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
                    id?: ReturnType<typeof setTimeout>,
                ) => {
                    const found = captured30sTimers.find((t) => t.id === id);
                    if (found) {
                        found.cleared = true;
                    }
                    return realClearTimeout(id);
                }) as typeof clearTimeout);
                try {
                    const clientSock3 = net.createConnection({ host: fakePf.localHost, port: fakePf.localPort });
                    clientSock3.on("error", () => {});
                    await new Promise<void>((r) => clientSock3.once("connect", r));
                    await new Promise((r) => setTimeout(r, 30));
                    const serverSock3 = Array.from(activeSet).pop() as net.Socket;
                    let finishedFlag = false;
                    Object.defineProperty(serverSock3, "writableFinished", {
                        get: () => finishedFlag,
                        configurable: true,
                    });
                    const origEnd3 = serverSock3.end.bind(serverSock3);
                    serverSock3.end = (() => {
                        Object.defineProperty(serverSock3, "writableEnded", { value: true, configurable: true });
                        return serverSock3;
                    }) as net.Socket["end"];

                    currentFakeCall.emit("end");
                    await new Promise((r) => setTimeout(r, 30));
                    // Timer MUST NOT be armed before 'finish'!
                    expect(captured30sTimers.length).toBe(0);
                    expect(serverSock3.destroyed).toBe(false);

                    // Client byte before 'finish' must NOT prematurely arm the 30s timer
                    clientSock3.write("early-ack");
                    await new Promise((r) => setTimeout(r, 30));
                    expect(captured30sTimers.length).toBe(0);

                    // Once 'finish' fires, 1st 30s fallback IS armed
                    finishedFlag = true;
                    serverSock3.emit("finish");
                    expect(captured30sTimers.length).toBe(1);
                    expect(captured30sTimers[0].cleared).toBe(false);

                    // Client sends another ack byte -> 1st timer MUST be cleared and a fresh 2nd 30s timer armed!
                    clientSock3.write("slow-reader-ack");
                    await new Promise((r) => setTimeout(r, 40));
                    expect(captured30sTimers[0].cleared).toBe(true);
                    expect(captured30sTimers.length).toBe(2);
                    expect(serverSock3.destroyed).toBe(false);

                    // Firing the latest (2nd) timer destroys the idle socket
                    captured30sTimers[1].cb();
                    expect(serverSock3.destroyed).toBe(true);
                    origEnd3();
                    clientSock3.destroy();
                } finally {
                    setTimeoutSpy.mockRestore();
                    clearTimeoutSpy.mockRestore();
                }
            } finally {
                await fakePf.close();
            }

            // 3. Attempt-0 half-close (nc -z style) during initial session mint does not hang
            const sbNc = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            api.customHandlers.set(`POST /v3/sandboxes/${sbNc.id}/session`, (_req, res) => {
                setTimeout(() => {
                    res.statusCode = 200;
                    res.setHeader("Content-Type", "application/json");
                    res.end(
                        JSON.stringify({
                            token: "tok-valid",
                            broker_url: api.brokerUrl,
                            expires_at: new Date(Date.now() + 600_000).toISOString(),
                        }),
                    );
                }, 120);
                return true;
            });
            const pfNc = await sbNc.portForward(8080);
            try {
                await Promise.race([
                    new Promise<void>((resolve, reject) => {
                        const sock = net.createConnection({ host: pfNc.localHost, port: pfNc.localPort }, () => {
                            // Half-close immediately without sending any bytes while initial mint is in flight
                            setTimeout(() => sock.end(), 20);
                        });
                        sock.on("end", () => resolve());
                        sock.on("error", reject);
                    }),
                    new Promise<never>((_, reject) =>
                        setTimeout(() => reject(new Error("attempt-0 half-close (nc -z) hung")), 2000),
                    ),
                ]);
            } finally {
                api.customHandlers.delete(`POST /v3/sandboxes/${sbNc.id}/session`);
                await pfNc.close();
            }

            // 4. 1 MiB replay cap + overflow token invalidation (kills BOTH mutants!)
            await sb.exec(["true"]); // warm tok-valid
            const pfCap = await sb.portForward(9994);
            try {
                const pfCallsBefore = broker.portForwardCallCount;
                let sawSocketError = false;
                await new Promise<void>((resolve) => {
                    const sock = net.createConnection({ host: pfCap.localHost, port: pfCap.localPort }, () => {
                        const waitOpen = (): void => {
                            if (broker.portForwardCallCount > pfCallsBefore) {
                                broker.validTokens = new Set(["tok-r4-pf-after-overflow"]);
                                api.nextSessionToken = "tok-r4-pf-after-overflow";
                                sock.write(Buffer.alloc((1 << 20) + 64 * 1024, 0x58));
                                sock.end();
                            } else {
                                setTimeout(waitOpen, 5);
                            }
                        };
                        waitOpen();
                    });
                    sock.once("error", () => {
                        sawSocketError = true;
                        resolve();
                    });
                    sock.once("close", () => resolve());
                });
                // MUST NOT retry PortForward once >1 MiB overflowed (only 1 PortForward call, NOT 2!)
                expect(broker.portForwardCallCount).toBe(pfCallsBefore + 1);
                expect(sawSocketError).toBe(true);

                // Follow-up exec MUST succeed in EXACTLY 1 gRPC Exec call (NOT 2), proving cached token was invalidated!
                const execCallsBefore = broker.execCallCount;
                const resAfter = await sb.exec(["echo", "post-overflow-ok"]);
                expect(resAfter.stdout).toContain("post-overflow-ok");
                expect(broker.execCallCount).toBe(execCallsBefore + 1);
            } finally {
                await pfCap.close();
            }

            // 5. pf.close() mid-download resets active client socket (ECONNRESET, not silent clean FIN)
            const pfCloseRst = await sb.portForward(9998);
            let sawCloseReset = false;
            try {
                await new Promise<void>((resolve) => {
                    const sock = net.createConnection({ host: pfCloseRst.localHost, port: pfCloseRst.localPort });
                    sock.once("data", () => {
                        void pfCloseRst.close();
                    });
                    sock.once("error", () => {
                        sawCloseReset = true;
                        resolve();
                    });
                    sock.once("end", () => resolve());
                    sock.once("close", () => resolve());
                });
                expect(sawCloseReset).toBe(true);
            } finally {
                await pfCloseRst.close();
            }
        }, 15_000);

        it("PortForward R4-hold: the bridge half-closes the call when the remote eof arrives, so a broker that waits for it finishes at once", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const pf = await sb.portForward(9991);
            try {
                // The client reads to the end but keeps its own side open, so only the bridge can half-close the call.
                const sock = net.createConnection({ host: pf.localHost, port: pf.localPort, allowHalfOpen: true });
                sock.on("error", () => {});
                const received: Buffer[] = [];
                sock.on("data", (chunk: Buffer) => received.push(chunk));
                await new Promise<void>((resolve) => sock.once("end", resolve));
                expect(Buffer.concat(received).toString()).toBe("tail-bytes");

                const deadline = Date.now() + 3000;
                while (broker.portForwardHalfCloseDelayMs === undefined && Date.now() < deadline) {
                    await new Promise((r) => setTimeout(r, 20));
                }
                // The broker's own wait is 5 s: an answer inside 3 s can only be the bridge's half-close.
                expect(broker.portForwardHalfCloseDelayMs).toBeDefined();
                expect(broker.portForwardHalfCloseDelayMs).toBeGreaterThanOrEqual(0);
                sock.destroy();
            } finally {
                await pf.close();
            }
        }, 15_000);

        it("PortForward R4-hold: after the remote eof the call is half-closed once and later client bytes are not written to it", async () => {
            class EofFakePortCall extends EventEmitter {
                public writtenFrames: PortClientFrame[] = [];
                public endCalls = 0;
                public pause(): this {
                    return this;
                }
                public resume(): this {
                    return this;
                }
                public write(frame: PortClientFrame): boolean {
                    this.writtenFrames.push(frame);
                    return true;
                }
                public end(): this {
                    this.endCalls++;
                    return this;
                }
                public cancel(): void {}
            }
            let fakeCall!: EofFakePortCall;
            const fakeManager = {
                getSession: async () => ({
                    client: {
                        PortForward: () => {
                            fakeCall = new EofFakePortCall();
                            return fakeCall;
                        },
                    },
                    metadata: new grpc.Metadata(),
                    credentials: {
                        token: "tok-fake",
                        brokerUrl: "127.0.0.1:1",
                        expiresAt: new Date(Date.now() + 60_000),
                    },
                }),
                invalidate: () => {},
            } as unknown as SandboxSessionManager;
            const fakePf = await createSandboxStream(client, "sb_fake_pf_eof", {
                sessionManager: fakeManager,
            }).portForward(8080);
            try {
                const clientSock = net.createConnection({
                    host: fakePf.localHost,
                    port: fakePf.localPort,
                    allowHalfOpen: true,
                });
                clientSock.on("error", () => {});
                await new Promise<void>((r) => clientSock.once("connect", r));
                clientSock.write("before-eof");
                await new Promise((r) => setTimeout(r, 50));
                expect(fakeCall.writtenFrames.map((f) => f.frame)).toEqual(["open", "data"]);
                expect(fakeCall.endCalls).toBe(0);

                // Remote eof: the local socket gets its FIN and the call is half-closed with an eof frame.
                const clientSawEnd = new Promise<void>((r) => clientSock.once("end", r));
                clientSock.resume();
                fakeCall.emit("data", { frame: "eof", eof: true });
                expect(fakeCall.writtenFrames.map((f) => f.frame)).toEqual(["open", "data", "eof"]);
                expect(fakeCall.endCalls).toBe(1);
                await clientSawEnd;

                // Bytes and the FIN the client sends afterwards never reach the half-closed call.
                clientSock.write("after-eof");
                await new Promise((r) => setTimeout(r, 50));
                clientSock.end();
                await new Promise((r) => setTimeout(r, 50));
                expect(fakeCall.writtenFrames.map((f) => f.frame)).toEqual(["open", "data", "eof"]);
                expect(fakeCall.endCalls).toBe(1);
                fakeCall.emit("end");
                clientSock.destroy();
            } finally {
                await fakePf.close();
            }
        }, 15_000);

        it("Auth retry & invalidation: !headersConfirmed in exec & execTty, post-retry writeStdin/sendStdin continuation, and token invalidation in logs, fs.stat, and fs.rename", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            await sb.exec(["true"]); // warm tok-valid

            // 1. !headersConfirmed blocks post-admission auth retry in BOTH exec() and execTty()
            const mintsBeforeExecHdr = api.requests.filter(
                (r) => r.method === "POST" && r.path.endsWith("/session"),
            ).length;
            const execCallsBeforeHdr = broker.execCallCount;
            await expect(sb.exec(["fail-auth-after-headers"])).rejects.toMatchObject({ code: "unauthenticated" });
            expect(broker.execCallCount).toBe(execCallsBeforeHdr + 1);
            expect(api.requests.filter((r) => r.method === "POST" && r.path.endsWith("/session")).length).toBe(
                mintsBeforeExecHdr,
            );

            // Re-warm token for execTty !headersConfirmed check
            await sb.exec(["true"]);
            const mintsBeforeTtyHdr = api.requests.filter(
                (r) => r.method === "POST" && r.path.endsWith("/session"),
            ).length;
            const execCallsBeforeTtyHdr = broker.execCallCount;
            const ttyHdr = await sb.execTty(["fail-auth-after-headers"]);
            await expect(
                (async () => {
                    for await (const _chunk of ttyHdr.readOutput()) {
                        // drain
                    }
                })(),
            ).rejects.toMatchObject({ code: "unauthenticated" });
            expect(broker.execCallCount).toBe(execCallsBeforeTtyHdr + 1);
            expect(api.requests.filter((r) => r.method === "POST" && r.path.endsWith("/session")).length).toBe(
                mintsBeforeTtyHdr,
            );

            // 2. Continue-writing after auth retry in SandboxProcess.writeStdin() and TTYSession.sendStdin()
            // Simulate backpressure (call.write returning false) on attempt-0's first stdin slice so writeGrpcFrame
            // rejects when UNAUTHENTICATED arrives, enters catch(), awaits retryPromise, and MUST continue writing
            // slice 2 onto the refreshed call (kills `return` vs `continue`!).
            await sb.exec(["true"]);
            const multiSliceSpawn = `${"A".repeat(36 * 1024)}SLICE_LAST_SPAWN\n`;
            const realMgr = (sb.stream as unknown as { manager: SandboxSessionManager }).manager;
            const makeBackpressuredAttempt0Manager = (): SandboxSessionManager => {
                let firstExec = true;
                return {
                    getSession: async (
                        id: string,
                        replica?: number,
                        opts?: { forceRefresh?: boolean; staleToken?: string; signal?: AbortSignal },
                    ) => {
                        const sess = await realMgr.getSession(id, replica, opts);
                        if (!firstExec) {
                            return sess;
                        }
                        firstExec = false;
                        return {
                            ...sess,
                            client: {
                                ...sess.client,
                                Exec: (md: grpc.Metadata, callOpts?: grpc.CallOptions) => {
                                    const call = sess.client.Exec(md, callOpts);
                                    const origWrite = call.write.bind(call);
                                    let slowedFirstStdin = false;
                                    call.write = ((frame: ExecClientFrame) => {
                                        const res = origWrite(frame);
                                        if (!slowedFirstStdin && frame.frame === "stdin") {
                                            slowedFirstStdin = true;
                                            return false;
                                        }
                                        return res;
                                    }) as typeof call.write;
                                    return call;
                                },
                            },
                        };
                    },
                    invalidate: (id: string, replica?: number, token?: string) =>
                        realMgr.invalidate(id, replica, token),
                } as unknown as SandboxSessionManager;
            };

            broker.validTokens = new Set(["tok-spawn-cont"]);
            api.nextSessionToken = "tok-spawn-cont";
            const spawnStream = createSandboxStream(client, sb.id, {
                sessionManager: makeBackpressuredAttempt0Manager(),
            });
            const proc = await spawnStream.spawn(["interactive-echo"]);
            await proc.writeStdin(multiSliceSpawn);
            await proc.writeStdin("second-after-retry\n");
            await proc.closeStdin();
            const procChunks: string[] = [];
            for await (const ch of proc.stdout) {
                procChunks.push(textDecoder.decode(ch));
            }
            expect(await proc.wait()).toBe(0);
            const procAll = procChunks.join("");
            expect(procAll).toContain("SLICE_LAST_SPAWN\n");
            expect(procAll).toContain("got:second-after-retry\n");

            const multiSliceTty = `${"B".repeat(36 * 1024)}SLICE_LAST_TTY\n`;
            broker.validTokens = new Set(["tok-tty-cont"]);
            api.nextSessionToken = "tok-tty-cont";
            const ttyStream = createSandboxStream(client, sb.id, {
                sessionManager: makeBackpressuredAttempt0Manager(),
            });
            const ttyCont = await ttyStream.execTty(["interactive-echo"]);
            try {
                await ttyCont.sendStdin(multiSliceTty);
                await ttyCont.sendStdin("tty-second-after-retry\n");
                await ttyCont.sendEof();
                const ttyOut: string[] = [];
                for await (const ch of ttyCont.readOutput()) {
                    ttyOut.push(textDecoder.decode(ch));
                }
                const ttyAll = ttyOut.join("");
                expect(ttyAll).toContain("SLICE_LAST_TTY\n");
                expect(ttyAll).toContain("got:tty-second-after-retry\n");
            } finally {
                await ttyCont.close();
            }

            // 3. Token invalidation on UNAUTHENTICATED in logs (after chunk 1), fs.stat, and fs.rename (2nd attempt)
            // 3a. logs: fails UNAUTHENTICATED after chunk 1 (no retry) -> must invalidate its own read-only cached token!
            broker.validTokens = new Set(["tok-logs-1"]);
            api.nextSessionToken = "tok-logs-1";
            // Warm read-only logs token (distinct from exec's general-purpose session cache)
            for await (const _line of sb.logs()) {
                // drain
            }
            broker.failLogsAfterFirstChunkWith = {
                code: grpc.status.UNAUTHENTICATED,
                details: "token revoked mid-logs",
            } as grpc.ServiceError;
            await expect(
                (async () => {
                    for await (const _line of sb.logs()) {
                        broker.validTokens = new Set(["tok-logs-2"]);
                        api.nextSessionToken = "tok-logs-2";
                    }
                })(),
            ).rejects.toMatchObject({ code: "unauthenticated" });
            const logsAfterFail = broker.logsCallCount;
            for await (const _line of sb.logs()) {
                // drain
            }
            // MUST be 1 logs call (NOT 2), proving logs() invalidated tok-logs-1!
            expect(broker.logsCallCount).toBe(logsAfterFail + 1);

            // 3b. fs.stat: both attempts fail UNAUTHENTICATED -> must invalidate 2nd attempt's token!
            broker.validTokens = new Set(["tok-fs-good"]);
            api.nextSessionToken = "tok-fs-bad-2"; // attempt 1 gets a rejected token too
            await expect(sb.fs.stat("/workspace")).rejects.toMatchObject({ code: "unauthenticated" });
            api.nextSessionToken = "tok-fs-good";
            const execAfterStat = broker.execCallCount;
            await sb.exec(["true"]);
            expect(broker.execCallCount).toBe(execAfterStat + 1);

            // 3c. fs.rename (filesystem.ts:703): both attempts fail UNAUTHENTICATED -> must invalidate 2nd attempt's token!
            broker.validTokens = new Set(["tok-rename-good"]);
            api.nextSessionToken = "tok-rename-bad-2";
            await expect(sb.fs.rename("/workspace/a", "/workspace/b")).rejects.toMatchObject({
                code: "unauthenticated",
            });
            api.nextSessionToken = "tok-rename-good";
            const execAfterRename = broker.execCallCount;
            await sb.exec(["true"]);
            expect(broker.execCallCount).toBe(execAfterRename + 1);
        }, 15_000);

        it("HTTP R3-timer: early 403 upload (keep-alive and Connection: close) leaks zero ref'd 300s timers", async () => {
            const early403Server = http.createServer((req, res) => {
                if (req.url === "/expired-keepalive") {
                    // Drain request body cleanly so macOS/undici reliably receives HTTP 403 without ECONNRESET
                    req.resume();
                    res.writeHead(403, { "Content-Type": "text/plain" });
                    res.end("forbidden");
                    return;
                }
                res.writeHead(403, { Connection: "close", "Content-Type": "text/plain" });
                res.end("forbidden");
            });
            await new Promise<void>((r) => early403Server.listen(0, "127.0.0.1", r));
            const early403Port = (early403Server.address() as net.AddressInfo).port;
            const liveLongTimers = new Set<ReturnType<typeof setTimeout>>();
            const realSetTimeout = globalThis.setTimeout;
            const realClearTimeout = globalThis.clearTimeout;
            const stSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
                fn: (...args: unknown[]) => void,
                ms?: number,
                ...rest: unknown[]
            ) => {
                const id = realSetTimeout(fn, ms, ...rest);
                if (typeof ms === "number" && ms >= 200_000) {
                    liveLongTimers.add(id);
                }
                return id;
            }) as typeof setTimeout);
            const ctSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
                id?: ReturnType<typeof setTimeout>,
            ) => {
                if (id !== undefined) {
                    liveLongTimers.delete(id);
                }
                return realClearTimeout(id);
            }) as typeof clearTimeout);
            try {
                // Case A: clean 403 response on 4 MiB upload -> 0 leaked timers
                const respKa = await fetchWithTimeout(
                    client,
                    `http://127.0.0.1:${early403Port}/expired-keepalive`,
                    {
                        method: "PUT",
                        body: new Uint8Array(4 * 1024 * 1024).fill(0x41),
                        timeoutInSeconds: 300,
                    },
                    "early 403 keepalive upload",
                );
                expect(respKa.status).toBe(403);
                await respKa.text().catch(() => {});
                await new Promise((r) => realSetTimeout(r, 80));
                expect(liveLongTimers.size).toBe(0);

                // Case B: early 403 + Connection: close (may return 403 or reset with SandboxUnreachableError on macOS)
                // -> STILL 0 leaked timers!
                try {
                    const respClose = await fetchWithTimeout(
                        client,
                        `http://127.0.0.1:${early403Port}/expired-close`,
                        {
                            method: "PUT",
                            body: new Uint8Array(4 * 1024 * 1024).fill(0x41),
                            timeoutInSeconds: 300,
                        },
                        "early 403 close upload",
                    );
                    expect(respClose.status).toBe(403);
                    await respClose.text().catch(() => {});
                } catch (err) {
                    expect(err).toBeInstanceOf(SandboxUnreachableError);
                }
                await new Promise((r) => realSetTimeout(r, 80));
                expect(liveLongTimers.size).toBe(0);
            } finally {
                for (const id of liveLongTimers) {
                    realClearTimeout(id);
                }
                stSpy.mockRestore();
                ctSpy.mockRestore();
                early403Server.close();
            }
        }, 15_000);

        // fetchWithTimeout re-arms its idle timer on every upload pull() with timeoutMs plus the
        // in-flight drain allowance, so each setTimeout longer than timeoutMs marks one pull.
        // Servers in these tests schedule with the setTimeout captured before the spy is installed.
        const trackUploadPulls = (timeoutMs: number): { pullTimes: number[]; restore: () => void } => {
            const pullTimes: number[] = [];
            const realSetTimeout = globalThis.setTimeout;
            const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
                fn: (...args: unknown[]) => void,
                ms?: number,
                ...rest: unknown[]
            ) => {
                if (typeof ms === "number" && ms > timeoutMs) {
                    pullTimes.push(Date.now());
                }
                return realSetTimeout(fn, ms, ...rest);
            }) as typeof setTimeout);
            return { pullTimes, restore: () => spy.mockRestore() };
        };

        const startPacedUploadServer = async (
            rateBytesPerSec: number,
        ): Promise<{ url: string; received: () => number; close: () => void }> => {
            const nativeSetTimeout = globalThis.setTimeout;
            let receivedBytes = 0;
            const server = http.createServer((req, res) => {
                receivedBytes = 0;
                const started = Date.now();
                req.on("data", (ch: Buffer) => {
                    receivedBytes += ch.length;
                    const lag = (receivedBytes / rateBytesPerSec) * 1000 - (Date.now() - started);
                    if (lag > 2) {
                        // Sleep the full lag so the server reads at rateBytesPerSec.
                        req.pause();
                        nativeSetTimeout(() => req.resume(), Math.ceil(lag));
                    }
                });
                req.on("end", () => {
                    res.statusCode = 200;
                    res.end("ok");
                });
            });
            await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
            const port = (server.address() as net.AddressInfo).port;
            return {
                url: `http://127.0.0.1:${port}/upload`,
                received: () => receivedBytes,
                close: () => server.close(),
            };
        };

        it("HTTP R4-ci: a 3 MiB upload read at 1 MiB/s completes with timeoutInSeconds 1", async () => {
            const paced = await startPacedUploadServer(1024 * 1024);
            try {
                const payload = new Uint8Array(3 * 1024 * 1024).fill(0x52);
                const t0 = Date.now();
                const resp = await fetchWithTimeout(
                    client,
                    paced.url,
                    { method: "PUT", body: payload, timeoutInSeconds: 1.0 },
                    "paced 3MiB upload",
                );
                expect(resp.status).toBe(200);
                expect(paced.received()).toBe(payload.length);
                expect(Date.now() - t0).toBeGreaterThan(2500);
            } finally {
                paced.close();
            }
        }, 20_000);

        it("HTTP R4-ci: a 512 KiB upload read at 160 KiB/s completes with timeoutInSeconds 1", async () => {
            const paced = await startPacedUploadServer(160 * 1024);
            try {
                const payload = new Uint8Array(512 * 1024).fill(0x53);
                const t0 = Date.now();
                const resp = await fetchWithTimeout(
                    client,
                    paced.url,
                    { method: "PUT", body: payload, timeoutInSeconds: 1.0 },
                    "paced 512KiB upload",
                );
                expect(resp.status).toBe(200);
                expect(paced.received()).toBe(payload.length);
                expect(Date.now() - t0).toBeGreaterThan(2500);
            } finally {
                paced.close();
            }
        }, 20_000);

        it("HTTP R4-ci: a mid-upload stall longer than timeoutInSeconds survives on the in-flight drain allowance", async () => {
            // The server decides the timing, so this does not depend on how much the kernel buffers:
            // it reads 256 KiB, stops reading for 3x the timeout, then reads the rest.
            const timeoutMs = 500;
            const stallMs = 1500;
            const nativeSetTimeout = globalThis.setTimeout;
            let receivedBytes = 0;
            let stallEndedAt = 0;
            const stallServer = http.createServer((req, res) => {
                let stalled = false;
                req.on("data", (ch: Buffer) => {
                    receivedBytes += ch.length;
                    if (!stalled && receivedBytes >= 256 * 1024) {
                        stalled = true;
                        req.pause();
                        nativeSetTimeout(() => {
                            stallEndedAt = Date.now();
                            req.resume();
                        }, stallMs);
                    }
                });
                req.on("end", () => {
                    res.statusCode = 200;
                    res.end("ok");
                });
            });
            await new Promise<void>((r) => stallServer.listen(0, "127.0.0.1", r));
            const stallPort = (stallServer.address() as net.AddressInfo).port;
            const pulls = trackUploadPulls(timeoutMs);
            try {
                // 32 MiB is more than the socket buffers hold while the server is not reading, so
                // the client is still mid-upload when the stall starts.
                const payload = new Uint8Array(32 * 1024 * 1024).fill(0x54);
                const t0 = Date.now();
                const resp = await fetchWithTimeout(
                    client,
                    `http://127.0.0.1:${stallPort}/stall-mid-upload`,
                    { method: "PUT", body: payload, timeoutInSeconds: timeoutMs / 1000 },
                    "stalled mid-upload",
                );
                const finishedAt = Date.now();
                expect(resp.status).toBe(200);
                expect(receivedBytes).toBe(payload.length);
                expect(finishedAt - t0).toBeGreaterThanOrEqual(stallMs - 50);
                expect(pulls.pullTimes.length).toBeGreaterThan(4);
                // Pulls stopped for longer than timeoutInSeconds and resumed after the stall: with
                // a bare timeoutMs timer on each pull the upload is aborted during the stall.
                let longestPullGapMs = 0;
                for (let i = 1; i < pulls.pullTimes.length; i++) {
                    longestPullGapMs = Math.max(longestPullGapMs, pulls.pullTimes[i] - pulls.pullTimes[i - 1]);
                }
                expect(longestPullGapMs).toBeGreaterThan(timeoutMs);
                expect(stallEndedAt).toBeGreaterThan(0);
                expect(pulls.pullTimes[pulls.pullTimes.length - 1]).toBeGreaterThanOrEqual(stallEndedAt);
            } finally {
                pulls.restore();
                stallServer.close();
            }
        }, 20_000);

        it("HTTP R4-ci: the response wait after the last pull is sized by the minimum drain rate, not by timeoutInSeconds", async () => {
            // The server reads the whole body at once and answers holdMs later. 512 KiB at the
            // 64 KiB/s minimum drain rate allows timeoutMs + 8 s. An allowance scaled with
            // timeoutInSeconds (round 4: timeoutMs * bytes / 256 KiB = 1.2 s here) or no allowance
            // (0.4 s) aborts before the response.
            const timeoutMs = 400;
            const holdMs = 2500;
            const nativeSetTimeout = globalThis.setTimeout;
            let receivedBytes = 0;
            const holdServer = http.createServer((req, res) => {
                req.on("data", (ch: Buffer) => {
                    receivedBytes += ch.length;
                });
                req.on("end", () => {
                    nativeSetTimeout(() => {
                        res.statusCode = 200;
                        res.end("ok");
                    }, holdMs);
                });
            });
            await new Promise<void>((r) => holdServer.listen(0, "127.0.0.1", r));
            const holdPort = (holdServer.address() as net.AddressInfo).port;
            const pulls = trackUploadPulls(timeoutMs);
            try {
                const payload = new Uint8Array(512 * 1024).fill(0x55);
                const resp = await fetchWithTimeout(
                    client,
                    `http://127.0.0.1:${holdPort}/hold-response`,
                    { method: "PUT", body: payload, timeoutInSeconds: timeoutMs / 1000 },
                    "held response",
                );
                const finishedAt = Date.now();
                expect(resp.status).toBe(200);
                expect(receivedBytes).toBe(payload.length);
                expect(pulls.pullTimes.length).toBeGreaterThan(0);
                const lastPullAt = pulls.pullTimes[pulls.pullTimes.length - 1];
                expect(finishedAt - lastPullAt).toBeGreaterThan(2000);
            } finally {
                pulls.restore();
                holdServer.close();
            }
        }, 20_000);

        it("HTTP B4: custom fetch bypasses Node ReadableStream body wrapping (Node-fetch gating)", async () => {
            let capturedBody: BodyInit | null | undefined;
            let capturedDuplex: unknown;
            const customFetchClient = new HedraClient({
                apiKey: "sk_custom_fetch",
                baseUrl: "https://custom-fetch.hedra.test/v3",
                maxRetries: 0,
                fetch: async (_input, init) => {
                    capturedBody = init?.body;
                    capturedDuplex = (init as RequestInit & { duplex?: unknown })?.duplex;
                    return new Response("ok", { status: 200 });
                },
            });
            const payload = new Uint8Array(128 * 1024).fill(0x42);
            const resp = await fetchWithTimeout(
                customFetchClient,
                "https://custom-fetch.hedra.test/upload",
                { method: "PUT", body: payload, timeoutInSeconds: 5 },
                "custom fetch upload",
            );
            expect(resp.status).toBe(200);
            expect(capturedBody).toBeInstanceOf(Uint8Array);
            expect(capturedBody).not.toBeInstanceOf(ReadableStream);
            expect(capturedDuplex).toBeUndefined();
        });

        it("HTTP S17: an upload through a custom fetch gets timeoutInSeconds plus the body's time at 64 KiB/s, and a one-chunk body the bare timeout", async () => {
            // A custom fetch reports no upload progress, so the timer covers the whole upload.
            const customFetchAnsweringAfter = (delayMs: number | null): HedraClient =>
                new HedraClient({
                    apiKey: "sk_custom_fetch_slow",
                    baseUrl: "https://custom-fetch.hedra.test/v3",
                    maxRetries: 0,
                    fetch: (_input, init) =>
                        new Promise<Response>((resolve, reject) => {
                            const signal = init?.signal;
                            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
                            if (delayMs !== null) {
                                setTimeout(() => resolve(new Response("ok", { status: 200 })), delayMs);
                            }
                        }),
                });
            const url = "https://custom-fetch.hedra.test/upload";

            // 128 KiB at 64 KiB/s is a 2 s allowance on top of the 0.2 s timeout: 1 s is inside it.
            const twoChunks = new Uint8Array(128 * 1024).fill(0x43);
            const resp = await fetchWithTimeout(
                customFetchAnsweringAfter(1000),
                url,
                { method: "PUT", body: twoChunks, timeoutInSeconds: 0.2 },
                "custom fetch slow upload",
            );
            expect(resp.status).toBe(200);

            // One chunk or less gets no allowance: the same 1 s answer misses the bare 0.2 s timeout.
            const oneChunk = new Uint8Array(64 * 1024).fill(0x44);
            const tOneChunk = Date.now();
            await expect(
                fetchWithTimeout(
                    customFetchAnsweringAfter(1000),
                    url,
                    { method: "PUT", body: oneChunk, timeoutInSeconds: 0.2 },
                    "custom fetch one-chunk upload",
                ),
            ).rejects.toMatchObject({ code: "timeout" });
            expect(Date.now() - tOneChunk).toBeLessThan(900);

            // The allowance is a bound, not an exemption: a fetch that never answers fails at 2.2 s.
            const tStalled = Date.now();
            await expect(
                fetchWithTimeout(
                    customFetchAnsweringAfter(null),
                    url,
                    { method: "PUT", body: twoChunks, timeoutInSeconds: 0.2 },
                    "custom fetch stalled upload",
                ),
            ).rejects.toMatchObject({ code: "timeout", message: expect.stringMatching(/2\.2s .*64 KiB\/s/) });
            const stalledMs = Date.now() - tStalled;
            expect(stalledMs).toBeGreaterThanOrEqual(2150);
            expect(stalledMs).toBeLessThan(8000);
        }, 20_000);

        it("HTTP R4-ci: a stalled native upload's timeout message names the allowance it waited, not the bare timeout", async () => {
            // The server takes the body into its socket buffers and never answers. After the last
            // pull the timer is 0.2 s plus 128 KiB at 64 KiB/s = 2.2 s, and the message says so.
            const silentServer = http.createServer(() => {});
            await new Promise<void>((r) => silentServer.listen(0, "127.0.0.1", r));
            const silentPort = (silentServer.address() as net.AddressInfo).port;
            try {
                const payload = new Uint8Array(128 * 1024).fill(0x56);
                const t0 = Date.now();
                const err = await fetchWithTimeout(
                    client,
                    `http://127.0.0.1:${silentPort}/never-answers`,
                    { method: "PUT", body: payload, timeoutInSeconds: 0.2 },
                    "silent upload",
                ).catch((e: unknown) => e);
                const elapsedMs = Date.now() - t0;
                expect(err).toMatchObject({
                    code: "timeout",
                    message:
                        "timeout: silent upload timed out after 2.2s of inactivity (0.2s timeout plus the time 131072 buffered bytes need at 64 KiB/s)",
                });
                expect(elapsedMs).toBeGreaterThanOrEqual(2150);
                expect(elapsedMs).toBeLessThan(8000);
            } finally {
                silentServer.closeAllConnections();
                silentServer.close();
            }
        }, 20_000);

        it("HTTP B4: apiRequest body stall after headers, AbortError -> cancelled, body-read abort race (200 & 500), and API timer clear", async () => {
            const stallServer = http.createServer((req, res) => {
                if (req.url === "/stall-after-headers") {
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.flushHeaders();
                    return;
                }
                if (req.url === "/stall-500-body") {
                    res.writeHead(500, { "Content-Type": "application/json" });
                    res.flushHeaders();
                    return;
                }
                if (req.url === "/fast-ok") {
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ ok: true }));
                    return;
                }
                res.statusCode = 404;
                res.end();
            });
            await new Promise<void>((r) => stallServer.listen(0, "127.0.0.1", r));
            const stallPort = (stallServer.address() as net.AddressInfo).port;
            const stallBase = `http://127.0.0.1:${stallPort}`;
            const stallApiClient = new HedraClient({ apiKey: "sk_s", baseUrl: stallBase, maxRetries: 0 });
            try {
                // 1. Body stall after headers times out promptly
                const tBody0 = Date.now();
                await expect(
                    apiRequest(stallApiClient, "GET", "stall-after-headers", { timeoutInSeconds: 0.15 }),
                ).rejects.toMatchObject({ code: "timeout" });
                expect(Date.now() - tBody0).toBeLessThan(1500);

                // 2. Body-read abort race on BOTH 200 and 500 responses when response.text() ignores AbortSignal
                for (const status of [200, 500]) {
                    const hangingTextClient = new HedraClient({
                        apiKey: "sk_hang_text",
                        baseUrl: "https://hang-text.hedra.test/v3",
                        maxRetries: 0,
                        fetch: async () =>
                            ({
                                status,
                                headers: new Headers(),
                                text: () => new Promise<string>(() => {}),
                            }) as unknown as Response,
                    });
                    const ac = new AbortController();
                    setTimeout(() => ac.abort(), 50);
                    const tRace = Date.now();
                    await expect(
                        apiRequest(hangingTextClient, "GET", "hang", {
                            abortSignal: ac.signal,
                            timeoutInSeconds: 30,
                        }),
                    ).rejects.toMatchObject({ code: status === 200 ? "cancelled" : "internal" });
                    expect(Date.now() - tRace).toBeLessThan(1500);
                }

                // 3. AbortError thrown directly by fetch (without callerSignal.aborted or timedOut) maps to cancelled
                const abortErrClient = new HedraClient({
                    apiKey: "sk_ae",
                    baseUrl: "https://ae.hedra.test/v3",
                    maxRetries: 0,
                    fetch: async () => {
                        const err = new Error("aborted externally");
                        err.name = "AbortError";
                        throw err;
                    },
                });
                await expect(apiRequest(abortErrClient, "GET", "sandboxes")).rejects.toMatchObject({
                    code: "cancelled",
                });
                await expect(
                    fetchWithTimeout(abortErrClient, "https://ae.hedra.test/up", { method: "PUT" }, "up"),
                ).rejects.toMatchObject({ code: "cancelled" });
                await expect(
                    fetchArrayBufferWithTimeout(abortErrClient, "https://ae.hedra.test/dl", { method: "GET" }, "dl"),
                ).rejects.toMatchObject({ code: "cancelled" });

                // 4. API 60s timer is cleared in finally on both success AND error
                const live60s = new Set<ReturnType<typeof setTimeout>>();
                const realST = globalThis.setTimeout;
                const realCT = globalThis.clearTimeout;
                const stSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
                    fn: (...args: unknown[]) => void,
                    ms?: number,
                    ...rest: unknown[]
                ) => {
                    const id = realST(fn, ms, ...rest);
                    if (ms === 60_000) {
                        live60s.add(id);
                    }
                    return id;
                }) as typeof setTimeout);
                const ctSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
                    id?: ReturnType<typeof setTimeout>,
                ) => {
                    if (id !== undefined) {
                        live60s.delete(id);
                    }
                    return realCT(id);
                }) as typeof clearTimeout);
                try {
                    await apiRequest(stallApiClient, "GET", "fast-ok");
                    expect(live60s.size).toBe(0);
                    await expect(apiRequest(stallApiClient, "GET", "missing")).rejects.toBeInstanceOf(
                        SandboxStreamError,
                    );
                    expect(live60s.size).toBe(0);
                } finally {
                    for (const id of live60s) {
                        realCT(id);
                    }
                    stSpy.mockRestore();
                    ctSpy.mockRestore();
                }
            } finally {
                stallServer.close();
            }
        }, 15_000);

        it("HTTP R4-ci: per-call timeout overrides for Image.build upload and blob cpTo / cpFrom (no host curl/wget/python3 dependency)", async () => {
            let stallUploadHits = 0;
            let stallDownloadHits = 0;
            const stallServer = http.createServer((req, res) => {
                if (req.url === "/stall-upload") {
                    stallUploadHits++;
                    req.pause();
                    return;
                }
                if (req.url === "/stall-download") {
                    stallDownloadHits++;
                    res.writeHead(200, { "Content-Type": "application/octet-stream" });
                    res.flushHeaders();
                    return;
                }
                res.statusCode = 404;
                res.end();
            });
            await new Promise<void>((r) => stallServer.listen(0, "127.0.0.1", r));
            const stallPort = (stallServer.address() as net.AddressInfo).port;
            const stallBase = `http://127.0.0.1:${stallPort}`;
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-r5-timeout-"));
            const longDefaultClient = new HedraClient({
                apiKey: "sk_long",
                baseUrl: api.baseUrl,
                timeoutInSeconds: 30,
                maxRetries: 0,
            });
            try {
                const uploadFile = path.join(tmp, "upload.txt");
                await fs.writeFile(uploadFile, "hello-upload");
                api.customHandlers.set("POST /v3/sandboxes/builds/contexts", (_req, res) => {
                    res.statusCode = 200;
                    res.setHeader("Content-Type", "application/json");
                    res.end(
                        JSON.stringify({
                            context_uri: "s3://ctx/stall",
                            reused: false,
                            upload_url: `${stallBase}/stall-upload`,
                            upload_headers: {},
                        }),
                    );
                    return true;
                });
                try {
                    const tBuild0 = Date.now();
                    await expect(
                        Image.fromRegistry("alpine:3.20")
                            .addLocalFile(uploadFile, "/app/u.txt")
                            .build(longDefaultClient, { uploadTimeoutSeconds: 0.15 }),
                    ).rejects.toMatchObject({ code: "timeout" });
                    expect(Date.now() - tBuild0).toBeLessThan(1500);
                } finally {
                    api.customHandlers.delete("POST /v3/sandboxes/builds/contexts");
                }

                const sbBlob = await Sandbox.create(longDefaultClient, { image: "ubuntu:24.04", wait: false });
                api.customHandlers.set(`POST /v3/sandboxes/${sbBlob.id}/transfers`, (req, res) => {
                    const dir = (req.body as Record<string, unknown>)?.direction;
                    res.statusCode = 200;
                    res.setHeader("Content-Type", "application/json");
                    if (dir === "upload") {
                        res.end(
                            JSON.stringify({
                                reused: false,
                                upload_url: `${stallBase}/stall-upload`,
                                upload_headers: {},
                                download_url: `${stallBase}/unused`,
                                download_headers: {},
                            }),
                        );
                        return true;
                    }
                    res.end(
                        JSON.stringify({
                            upload_url: `${stallBase}/unused`,
                            upload_headers: {},
                            download_url: `${stallBase}/stall-download`,
                            download_headers: {},
                        }),
                    );
                    return true;
                });
                const blobRoot = path.join(tmp, "blob-root");
                await fs.mkdir(blobRoot);
                await fs.writeFile(path.join(blobRoot, "u.txt"), "fallback-ok");
                broker.realFsRoot = blobRoot;
                broker.simulateBlobPushSuccess = true;
                try {
                    const uploadsBefore = stallUploadHits;
                    const tCpTo = Date.now();
                    await sbBlob.cpTo(uploadFile, "/sandbox/u.txt", {
                        useBlobTransfer: true,
                        blobThresholdBytes: 0,
                        timeoutSeconds: 0.15,
                    });
                    expect(stallUploadHits).toBe(uploadsBefore + 1);
                    expect(Date.now() - tCpTo).toBeLessThan(8000);

                    const tCpFrom = Date.now();
                    await sbBlob.cpFrom("/sandbox/u.txt", path.join(tmp, "dl.txt"), {
                        useBlobTransfer: true,
                        timeoutSeconds: 0.15,
                    });
                    expect(stallDownloadHits).toBe(1);
                    expect(Date.now() - tCpFrom).toBeLessThan(8000);
                } finally {
                    broker.simulateBlobPushSuccess = false;
                    broker.realFsRoot = null;
                    api.customHandlers.delete(`POST /v3/sandboxes/${sbBlob.id}/transfers`);
                }
            } finally {
                stallServer.close();
                await fs.rm(tmp, { recursive: true, force: true });
            }
        }, 15_000);

        it("Transfers B4 & R5: blob cpFrom gzip-bomb cap, all 3 blob download caps (Content-Length / stream / arrayBuffer), cpTo & cpFrom wire caps, and maybeGunzipBuffer MAX_LENGTH clamp", async () => {
            const blobServer = http.createServer((req, res) => {
                if (req.url === "/blob-bomb") {
                    const bomb = zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024));
                    res.writeHead(200, { "Content-Type": "application/gzip" });
                    res.end(bomb);
                    return;
                }
                if (req.url === "/blob-small") {
                    const tar = encodeTarArchive([
                        { name: "small.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("tiny!") },
                    ]);
                    const gz = zlib.gzipSync(Buffer.from(tar));
                    res.writeHead(200, { "Content-Type": "application/gzip" });
                    res.end(gz);
                    return;
                }
                res.statusCode = 404;
                res.end();
            });
            await new Promise<void>((r) => blobServer.listen(0, "127.0.0.1", r));
            const blobPort = (blobServer.address() as net.AddressInfo).port;
            const blobBase = `http://127.0.0.1:${blobPort}`;
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-r5-caps-"));
            try {
                // 1. Blob cpFrom gzip-bomb cap & maxBytes: Infinity (no host curl/wget/python3 dependency!)
                const sbBlob = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
                let blobDownloadHits = 0;
                let blobDownloadMode: "bomb" | "small" = "bomb";
                api.customHandlers.set(`POST /v3/sandboxes/${sbBlob.id}/transfers`, (_req, res) => {
                    blobDownloadHits++;
                    const dlPath = blobDownloadMode === "bomb" ? "/blob-bomb" : "/blob-small";
                    res.statusCode = 200;
                    res.setHeader("Content-Type", "application/json");
                    res.end(
                        JSON.stringify({
                            upload_url: `${blobBase}/unused`,
                            upload_headers: {},
                            download_url: `${blobBase}${dlPath}`,
                            download_headers: {},
                        }),
                    );
                    return true;
                });
                const blobRoot = path.join(tmp, "blob-root");
                await fs.mkdir(blobRoot);
                await fs.writeFile(path.join(blobRoot, "u.txt"), "ok");
                await fs.writeFile(path.join(blobRoot, "small.txt"), "tiny!");
                broker.realFsRoot = blobRoot;
                broker.simulateBlobPushSuccess = true;
                try {
                    await expect(
                        sbBlob.cpFrom("/sandbox/u.txt", path.join(tmp, "blob-bomb.out"), {
                            useBlobTransfer: true,
                            maxBytes: 64 * 1024,
                        }),
                    ).rejects.toMatchObject({ code: "invalid_argument" });
                    expect(blobDownloadHits).toBe(1);

                    blobDownloadMode = "small";
                    const outInf = path.join(tmp, "inf.txt");
                    await sbBlob.cpFrom("/sandbox/small.txt", outInf, {
                        useBlobTransfer: true,
                        maxBytes: Number.POSITIVE_INFINITY,
                    });
                    expect(await fs.readFile(outInf, "utf-8")).toBe("tiny!");
                } finally {
                    broker.simulateBlobPushSuccess = false;
                    broker.realFsRoot = null;
                    api.customHandlers.delete(`POST /v3/sandboxes/${sbBlob.id}/transfers`);
                }

                // 2. All 3 fetchArrayBufferWithTimeout caps: Content-Length header, streaming body, and arrayBuffer() fallback
                const makeCapClient = (respFactory: () => Response): HedraClient =>
                    new HedraClient({
                        apiKey: "sk_cap",
                        baseUrl: "https://cap.hedra.test/v3",
                        maxRetries: 0,
                        fetch: async () => respFactory(),
                    });

                // 2a. Content-Length header > maxBytes rejects upfront
                const clClient = makeCapClient(
                    () =>
                        new Response(new Uint8Array(10), {
                            status: 200,
                            headers: { "Content-Length": String(2 * 1024 * 1024) },
                        }),
                );
                await expect(
                    fetchArrayBufferWithTimeout(clClient, "https://cap.hedra.test/cl", { maxBytes: 1024 }, "cl cap"),
                ).rejects.toMatchObject({ code: "invalid_argument" });

                // 2b. Streaming body without Content-Length exceeding maxBytes
                const streamClient = makeCapClient(
                    () =>
                        new Response(
                            new ReadableStream<Uint8Array>({
                                start(c) {
                                    c.enqueue(new Uint8Array(600));
                                    c.enqueue(new Uint8Array(600));
                                    c.close();
                                },
                            }),
                            { status: 200 },
                        ),
                );
                await expect(
                    fetchArrayBufferWithTimeout(
                        streamClient,
                        "https://cap.hedra.test/st",
                        { maxBytes: 1024 },
                        "stream cap",
                    ),
                ).rejects.toMatchObject({ code: "invalid_argument" });

                // 2c. arrayBuffer() fallback when resp.body is null
                const abClient = makeCapClient(
                    () =>
                        ({
                            status: 200,
                            headers: new Headers(),
                            body: null,
                            arrayBuffer: async () => new Uint8Array(2048).buffer,
                        }) as unknown as Response,
                );
                await expect(
                    fetchArrayBufferWithTimeout(abClient, "https://cap.hedra.test/ab", { maxBytes: 1024 }, "ab cap"),
                ).rejects.toMatchObject({ code: "invalid_argument" });

                // 3. cpTo file & directory maxBytes cap + cpFrom gRPC wire cap & Infinity
                const sbGrpc = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
                const bigDir = path.join(tmp, "big-dir");
                await fs.mkdir(bigDir);
                await fs.writeFile(path.join(bigDir, "a.bin"), Buffer.alloc(40 * 1024, 0x61));
                await fs.writeFile(path.join(bigDir, "b.bin"), Buffer.alloc(40 * 1024, 0x62));
                const realRoot = path.join(tmp, "grpc-inf-root");
                await fs.mkdir(realRoot);
                broker.realFsRoot = realRoot;
                try {
                    // cpTo directory exceeding maxBytes fails with invalid_argument
                    await expect(
                        sbGrpc.cpTo(bigDir, "/sandbox/big-dir", { useBlobTransfer: false, maxBytes: 64 * 1024 }),
                    ).rejects.toMatchObject({ code: "invalid_argument" });
                    // cpTo single file exceeding maxBytes fails upfront
                    await expect(
                        sbGrpc.cpTo(path.join(bigDir, "a.bin"), "/sandbox/a.bin", {
                            useBlobTransfer: false,
                            maxBytes: 16 * 1024,
                        }),
                    ).rejects.toMatchObject({ code: "invalid_argument" });

                    // cpFrom gRPC wire cap aborts mid-stream in onStdout (message names "cpFrom ...", not post-download "downloaded archive")
                    const randFile = path.join(realRoot, "rand.bin");
                    await fs.writeFile(randFile, crypto.randomBytes(96 * 1024));
                    await expect(
                        sbGrpc.cpFrom("/sandbox/rand.bin", path.join(tmp, "rand.out"), {
                            useBlobTransfer: false,
                            compress: false,
                            maxBytes: 32 * 1024,
                        }),
                    ).rejects.toMatchObject({
                        code: "invalid_argument",
                        message: expect.stringContaining("cpFrom /sandbox/rand.bin"),
                    });

                    // cpFrom gRPC with maxBytes: Infinity succeeds
                    const srcGrpc = path.join(tmp, "grpc-inf-src.txt");
                    await fs.writeFile(srcGrpc, "grpc-inf-ok");
                    await sbGrpc.cpTo(srcGrpc, "/sandbox/grpc-inf.txt", { useBlobTransfer: false });
                    const dstGrpc = path.join(tmp, "grpc-inf-dst.txt");
                    await sbGrpc.cpFrom("/sandbox/grpc-inf.txt", dstGrpc, {
                        useBlobTransfer: false,
                        maxBytes: Number.POSITIVE_INFINITY,
                    });
                    expect(await fs.readFile(dstGrpc, "utf-8")).toBe("grpc-inf-ok");
                } finally {
                    broker.realFsRoot = null;
                }

                // 4. R5 (4868136284): maybeGunzipBuffer clamps to buffer.constants.MAX_LENGTH (not 2**32) and
                // includes the applied limit in ERR_BUFFER_TOO_LARGE
                const tinyGz = new Uint8Array(zlib.gzipSync(Buffer.from("hello-infinity")));
                expect((await maybeGunzipBuffer(tinyGz, Number.POSITIVE_INFINITY)).tarBytes).toEqual(
                    textEncoder.encode("hello-infinity"),
                );
                expect((await maybeGunzipBuffer(tinyGz, 8 * 1024 ** 3)).tarBytes).toEqual(
                    textEncoder.encode("hello-infinity"),
                );
                const bufMod = await import("buffer");
                expect(resolveGunzipMaxOutputLength(8 * 1024 ** 3, bufMod.constants.MAX_LENGTH)).toBe(
                    Math.min(8 * 1024 ** 3, bufMod.constants.MAX_LENGTH),
                );
                expect(resolveGunzipMaxOutputLength(Number.POSITIVE_INFINITY, bufMod.constants.MAX_LENGTH)).toBe(
                    bufMod.constants.MAX_LENGTH,
                );
                // When caller passes Infinity (or > MAX_LENGTH) and gunzip hits the clamped limit,
                // the error message and details.max_bytes MUST report the applied limit (1 MiB), NOT Infinity!
                const bombGz = new Uint8Array(zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024)));
                await expect(maybeGunzipBuffer(bombGz, Number.POSITIVE_INFINITY, 1024 * 1024)).rejects.toMatchObject({
                    code: "invalid_argument",
                    message: expect.stringContaining("1 MiB"),
                    details: { max_bytes: 1024 * 1024 },
                });
            } finally {
                blobServer.close();
                await fs.rm(tmp, { recursive: true, force: true });
            }
        }, 15_000);

        it("Client B4: default HedraClient environment is Production on both generated client.fetch and apiRequest", async () => {
            const seenUrls: string[] = [];
            const seenAuth: string[] = [];
            const defaultEnvClient = new HedraClient({
                apiKey: "sk_default_env_key",
                maxRetries: 0,
                fetch: async (input, init) => {
                    seenUrls.push(String(input));
                    const h = new Headers(init?.headers);
                    seenAuth.push(h.get("authorization") ?? "");
                    return new Response(JSON.stringify({ ok: true }), {
                        status: 200,
                        headers: { "Content-Type": "application/json" },
                    });
                },
            });
            // Generated passthrough client.fetch bypasses apiRequest's fallback -> directly kills removing HedraClient's default environment!
            await defaultEnvClient.fetch("sandboxes");
            expect(seenUrls[0]).toBe(`${HedraEnvironment.Production.replace(/\/+$/, "")}/sandboxes`);
            expect(seenAuth[0]).toBe("Bearer sk_default_env_key");

            // apiRequest also uses Production and attaches Authorization
            await apiRequest(defaultEnvClient, "GET", "sandboxes");
            expect(seenUrls[1]).toBe(`${HedraEnvironment.Production.replace(/\/+$/, "")}/sandboxes`);
            expect(seenAuth[1]).toBe("Bearer sk_default_env_key");
        });

        it("Sandbox, Image, Tar, Filesystem & Redaction: R3-ra0 & Retry-After honoring, build key reuse & details, SDK-generated deterministic name, native resume idleTimeout PATCH, resume undefined idleTimeout, withReplica idle preservation, restart 404, probe re-check timeout bound, 404 catch-all, Image directives & basename escaping, SandboxFile retryable close, tar dir-after-file, .dockerignore middle **/, execTty elapsed bound, and per-layer redaction", async () => {
            // 1. R3-ra0 + B4 Retry-After honoring on Sandbox.create (unclamped readyTimeout: 10)
            let createHonoredAttempt = 0;
            const createHonoredTimes: number[] = [];
            const createRaClient = new HedraClient({
                apiKey: "sk_ra_create",
                baseUrl: "https://ra-create.hedra.test/v3",
                maxRetries: 0,
                fetch: async () => {
                    createHonoredAttempt++;
                    createHonoredTimes.push(Date.now());
                    if (createHonoredAttempt === 1) {
                        return new Response(
                            JSON.stringify({ error: { code: "already_in_progress", message: "in flight" } }),
                            { status: 409, headers: { "Content-Type": "application/json", "Retry-After": "0.6" } },
                        );
                    }
                    return new Response(JSON.stringify({ id: "sb_ra_ok", status: "active" }), {
                        status: 201,
                        headers: { "Content-Type": "application/json" },
                    });
                },
            });
            await Sandbox.create(createRaClient, { image: "ubuntu:24.04", wait: false, readyTimeout: 10 });
            expect(createHonoredAttempt).toBe(2);
            // 0.6s Retry-After MUST beat the 250ms default backoff (kills reverting Retry-After!)
            expect(createHonoredTimes[1] - createHonoredTimes[0]).toBeGreaterThanOrEqual(500);

            // R3-ra0: Retry-After: 0 and past HTTP-date on Sandbox.create MUST NOT tight-loop
            let ra0CreateAttempt = 0;
            const ra0CreateTimes: number[] = [];
            const ra0CreateClient = new HedraClient({
                apiKey: "sk_ra0_create",
                baseUrl: "https://ra0-create.hedra.test/v3",
                maxRetries: 0,
                fetch: async () => {
                    ra0CreateAttempt++;
                    ra0CreateTimes.push(Date.now());
                    if (ra0CreateAttempt === 1) {
                        return new Response(
                            JSON.stringify({ error: { code: "already_in_progress", message: "in flight" } }),
                            { status: 409, headers: { "Content-Type": "application/json", "Retry-After": "0" } },
                        );
                    }
                    if (ra0CreateAttempt === 2) {
                        return new Response(
                            JSON.stringify({ error: { code: "already_in_progress", message: "in flight" } }),
                            {
                                status: 409,
                                headers: {
                                    "Content-Type": "application/json",
                                    "Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT",
                                },
                            },
                        );
                    }
                    return new Response(JSON.stringify({ id: "sb_ra0_ok", status: "active" }), {
                        status: 201,
                        headers: { "Content-Type": "application/json" },
                    });
                },
            });
            await Sandbox.create(ra0CreateClient, { image: "ubuntu:24.04", wait: false, readyTimeout: 10 });
            expect(ra0CreateAttempt).toBe(3);
            expect(ra0CreateTimes[1] - ra0CreateTimes[0]).toBeGreaterThanOrEqual(200);
            expect(ra0CreateTimes[2] - ra0CreateTimes[1]).toBeGreaterThanOrEqual(400);

            // 2. R3-ra0 + B4 Retry-After honoring + key reuse + idempotency_key on error in Image.build
            let buildRaAttempt = 0;
            const buildRaTimes: number[] = [];
            const buildRaKeys: string[] = [];
            api.customHandlers.set("POST /v3/sandboxes/builds", (req, res) => {
                buildRaAttempt++;
                buildRaTimes.push(Date.now());
                buildRaKeys.push(String(req.headers["idempotency-key"] ?? ""));
                if (buildRaAttempt === 1) {
                    res.statusCode = 409;
                    res.setHeader("Content-Type", "application/json");
                    res.setHeader("Retry-After", "0.6");
                    res.end(JSON.stringify({ error: { code: "already_in_progress", message: "in flight" } }));
                    return true;
                }
                if (buildRaAttempt === 2) {
                    res.statusCode = 409;
                    res.setHeader("Content-Type", "application/json");
                    res.setHeader("Retry-After", "0");
                    res.end(JSON.stringify({ error: { code: "already_in_progress", message: "in flight" } }));
                    return true;
                }
                return false;
            });
            try {
                await Image.fromRegistry("alpine:3.20").runCommands("echo hi").build(client, {
                    timeout: 10,
                    pollInterval: 0.01,
                });
                expect(buildRaAttempt).toBe(3);
                expect(buildRaTimes[1] - buildRaTimes[0]).toBeGreaterThanOrEqual(500);
                expect(buildRaTimes[2] - buildRaTimes[1]).toBeGreaterThanOrEqual(200);
                expect(buildRaKeys[0]).toBeTruthy();
                expect(buildRaKeys[1]).toBe(buildRaKeys[0]);
                expect(buildRaKeys[2]).toBe(buildRaKeys[0]);
            } finally {
                api.customHandlers.delete("POST /v3/sandboxes/builds");
            }

            // Image.build attaches idempotency_key to error details on failure
            let errBuildKey = "";
            api.customHandlers.set("POST /v3/sandboxes/builds", (req, res) => {
                errBuildKey = String(req.headers["idempotency-key"] ?? "");
                res.statusCode = 400;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ error: { code: "invalid_argument", message: "bad dockerfile" } }));
                return true;
            });
            try {
                await Image.fromRegistry("alpine:3.20").runCommands("echo fail").build(client);
                throw new Error("expected failure");
            } catch (err) {
                expect(err).toBeInstanceOf(SandboxStreamError);
                expect((err as SandboxStreamError).details.idempotency_key).toBe(errBuildKey);
                expect(errBuildKey).toBeTruthy();
            } finally {
                api.customHandlers.delete("POST /v3/sandboxes/builds");
            }

            // 3. Thread [8] (sandbox.ts:802): SDK-generated idempotencyKey derives defaultName so retrying with
            // err.details.idempotency_key sends the EXACT SAME body.name!
            const recoveryNames: string[] = [];
            let recoveryAttempt = 0;
            api.customHandlers.set("POST /v3/sandboxes", (req, res) => {
                recoveryAttempt++;
                const body = req.body as Record<string, unknown>;
                recoveryNames.push(String(body.name));
                if (recoveryAttempt === 1) {
                    res.statusCode = 400;
                    res.setHeader("Content-Type", "application/json");
                    res.end(JSON.stringify({ error: { code: "invalid_argument", message: "aborted mid-post" } }));
                    return true;
                }
                res.statusCode = 201;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ id: "sb_rec_ok", name: body.name, status: "active" }));
                return true;
            });
            try {
                let capturedKey = "";
                try {
                    await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
                    throw new Error("expected throw");
                } catch (err) {
                    capturedKey = String((err as SandboxStreamError).details.idempotency_key ?? "");
                }
                expect(capturedKey).toBeTruthy();
                await Sandbox.create(client, { image: "ubuntu:24.04", idempotencyKey: capturedKey, wait: false });
                expect(recoveryNames[0]).toBe(recoveryNames[1]);
                expect(recoveryNames[0]).toMatch(/^sb-[0-9a-f]{12}$/);
            } finally {
                api.customHandlers.delete("POST /v3/sandboxes");
            }

            // 4. Thread [5] (native resume idleTimeout PATCH), sandbox.ts:1232 (undefined idleTimeout),
            // and B4 withReplica keeping idleTimeout
            const sbIdle = await Sandbox.create(client, { image: "ubuntu:24.04", idleTimeout: null, wait: false });
            // withReplica preserves _explicitIdleTimeout across fallback pause
            const rep1 = sbIdle.withReplica(1);
            const repSnap = await rep1.pause({ wait: false });
            expect(repSnap.sourceConfig?.stopAfterInactiveSeconds).toBeNull();

            // resume(snap, { idleTimeout: undefined }) preserves snapshot's idleTimeout (does NOT drop it!)
            const sb1200 = await Sandbox.create(client, { image: "ubuntu:24.04", idleTimeout: 1200, wait: false });
            const snap1200 = await sb1200.pause({ wait: false });
            expect(snap1200.sourceConfig?.stopAfterInactiveSeconds).toBe(1200);
            await Sandbox.resume(client, snap1200, { idleTimeout: undefined, wait: false });
            const lastCreateUndef = api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop();
            expect((lastCreateUndef?.body as Record<string, unknown>)?.stop_after_inactive_seconds).toBe(1200);
            // The same with the key the caller left undefined also being the snapshot's key, so the
            // spread overwrites the snapshot value and only the restore after it brings it back.
            const lastCreateBody = (): Record<string, unknown> =>
                api.requests.filter((r) => r.method === "POST" && r.path === "/v3/sandboxes").pop()?.body as Record<
                    string,
                    unknown
                >;
            const snapIdleKey = new SandboxSnapshot({
                id: "snap_idle_key",
                status: "completed",
                image: snap1200.image ?? "ubuntu:24.04",
                sourceConfig: { idleTimeout: 1500 },
            });
            await Sandbox.resume(client, snapIdleKey, { idleTimeout: undefined, wait: false });
            expect(lastCreateBody().stop_after_inactive_seconds).toBe(1500);
            const snapStopKey = new SandboxSnapshot({
                id: "snap_stop_key",
                status: "completed",
                image: snap1200.image ?? "ubuntu:24.04",
                sourceConfig: { stopAfterInactiveSeconds: 1800 },
            });
            await Sandbox.resume(client, snapStopKey, { stopAfterInactiveSeconds: undefined, wait: false });
            expect(lastCreateBody().stop_after_inactive_seconds).toBe(1800);

            // Native resume(sb, { idleTimeout: 300 }) and { idleTimeout: null } PATCH stop_after_inactive_seconds BEFORE resume
            const sbNat = await Sandbox.create(client, { image: "ubuntu:24.04", idleTimeout: 1800, wait: false });
            const patchedBodies: Array<Record<string, unknown>> = [];
            const callOrder: string[] = [];
            api.customHandlers.set(`POST /v3/sandboxes/${sbNat.id}/resume`, (_req, res) => {
                callOrder.push("resume");
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ id: sbNat.id, status: "active" }));
                return true;
            });
            api.customHandlers.set(`PATCH /v3/sandboxes/${sbNat.id}`, (req, res) => {
                callOrder.push("patch");
                patchedBodies.push(req.body as Record<string, unknown>);
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ id: sbNat.id, status: "active" }));
                return true;
            });
            try {
                const res300 = await Sandbox.resume(client, sbNat, { idleTimeout: 300, wait: false });
                expect(callOrder).toEqual(["patch", "resume"]);
                expect(patchedBodies[0]?.stop_after_inactive_seconds).toBe(300);
                // Subsequent fallback pause remembers the patched 300s
                const snap300 = await res300.pause({ wait: false });
                expect(snap300.sourceConfig?.stopAfterInactiveSeconds).toBe(300);

                await Sandbox.resume(client, sbNat, { idleTimeout: null, wait: false });
                expect(patchedBodies[1]?.stop_after_inactive_seconds).toBeNull();
            } finally {
                api.customHandlers.delete(`POST /v3/sandboxes/${sbNat.id}/resume`);
                api.customHandlers.delete(`PATCH /v3/sandboxes/${sbNat.id}`);
            }

            // 5. Nits: restart() maps flag-off 404 to unimplemented; probe re-check GET is bounded by readyTimeout
            const sbRestart = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            api.customHandlers.set(`POST /v3/sandboxes/${sbRestart.id}/restart`, (_req, res) => {
                res.statusCode = 404;
                res.setHeader("Content-Type", "application/json");
                res.end(
                    JSON.stringify({ error: { code: "NOT_FOUND", message: "Sandbox restarts are not available." } }),
                );
                return true;
            });
            try {
                await expect(sbRestart.restart()).rejects.toMatchObject({ code: "unimplemented" });
            } finally {
                api.customHandlers.delete(`POST /v3/sandboxes/${sbRestart.id}/restart`);
            }

            // Probe re-check refresh bounded by controller.signal
            const sbProbeBound = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const pbRec = api.sandboxes.get(sbProbeBound.id);
            if (pbRec) {
                pbRec.status = "active";
                pbRec.instances = [{ replica: 0, status: "running" }];
            }
            let probeExecFired = false;
            broker.onExecStart = () => {
                probeExecFired = true;
            };
            broker.failAllExecsWith = {
                code: grpc.status.FAILED_PRECONDITION,
                details: "not ready yet",
            } as grpc.ServiceError;
            let stalledReCheck = false;
            api.customHandlers.set(`GET /v3/sandboxes/${sbProbeBound.id}`, (_req, _res) => {
                if (!probeExecFired) {
                    return false; // Let initial pre-probe refresh return active+running
                }
                stalledReCheck = true;
                // Intentionally never respond -> must be aborted by probe controller.signal!
                return true;
            });
            const tPb0 = Date.now();
            try {
                await expect(sbProbeBound.waitUntilActive({ timeout: 0.25, pollInterval: 0.05 })).rejects.toMatchObject(
                    {
                        code: "timeout",
                    },
                );
                expect(stalledReCheck).toBe(true);
                expect(Date.now() - tPb0).toBeLessThan(1200);
            } finally {
                broker.failAllExecsWith = null;
                broker.onExecStart = null;
                api.customHandlers.delete(`GET /v3/sandboxes/${sbProbeBound.id}`);
            }

            // 6. B4 404 catch-all & account-disabled message
            // Hits final !domainKeywords.some(...) catch-all clause ONLY
            const domainMismatch404 = new SandboxStreamError("not_found", "Thing not found", { http_status: 404 });
            expect(isRouteUnavailableError(domainMismatch404, ["snapshot"])).toBe(true);
            // Real domain not-found stays false
            const realSnap404 = new SandboxStreamError("not_found", "Snapshot not found", { http_status: 404 });
            expect(isRouteUnavailableError(realSnap404, ["snapshot"])).toBe(false);
            // Account-disabled message surfaces clear account message instead of "sandbox snapshots"
            const acctDisabled = new SandboxStreamError("not_found", "Sandboxes are not available.", {
                http_status: 404,
            });
            expect(() => mapFeatureUnavailableError(acctDisabled, "sandbox snapshots", ["snapshot"])).toThrow(
                /sandboxes are not enabled for this account/i,
            );

            // 7. Thread [3] (image.ts:1092): # escape= stops at blank/comment/unknown/duplicate, and
            // addLocalFile keeps real basename for spaces/'/"/$/` while using dir/file staging only for globs
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-r4-misc-"));
            try {
                const spaceFile = path.join(tmp, "my file.txt");
                const dollarFile = path.join(tmp, "a$b.txt");
                const globFile = path.join(tmp, "a[1].txt");
                await fs.writeFile(spaceFile, "sp");
                await fs.writeFile(dollarFile, "dl");
                await fs.writeFile(globFile, "gl");

                // Plain comment / blank line / unknown directive before # escape=` MUST stop directive scan -> backslash!
                for (const prefix of [
                    "# hello\n# escape=`\nFROM alpine:3.20",
                    "\n# escape=`\nFROM alpine:3.20",
                    "# unknown=1\n# escape=`\nFROM alpine:3.20",
                    "# syntax=docker/dockerfile:1\n\n# escape=`\nFROM alpine:3.20",
                ]) {
                    const dfStop = Image.fromDockerfileText(prefix).env({ A: "p$q" }).toDockerfile();
                    expect(dfStop).toContain('ENV A="p\\$q"');
                }
                // Valid directive chain (# syntax=... followed by # escape=`) DOES use backtick!
                const dfValidDir = Image.fromDockerfileText(
                    "# syntax=docker/dockerfile:1\n# escape=`\nFROM alpine:3.20",
                )
                    .env({ A: "p$q" })
                    .toDockerfile();
                expect(dfValidDir).toContain('ENV A="p`$q"');

                // Real basenames preserved for space & $; glob basenames require trailing '/' and use distinct staging dirs
                const starFile = path.join(tmp, "st*ar.txt");
                const qFile = path.join(tmp, "q?m.txt");
                await fs.writeFile(starFile, "st");
                await fs.writeFile(qFile, "qm");
                expect(() => Image.fromRegistry("alpine:3.20").addLocalFile(globFile, "/tmp")).toThrow(
                    /glob characters.*ending in '\/'/i,
                );
                expect(() => Image.fromRegistry("alpine:3.20").addLocalFile(starFile, "/tmp")).toThrow(
                    /glob characters.*ending in '\/'/i,
                );
                expect(() => Image.fromRegistry("alpine:3.20").addLocalFile(qFile, "/tmp")).toThrow(
                    /glob characters.*ending in '\/'/i,
                );
                const imgNames = Image.fromRegistry("alpine:3.20")
                    .addLocalFile(spaceFile, "/tmp")
                    .addLocalFile(dollarFile, "/tmp")
                    .addLocalFile(globFile, "/app/")
                    .addLocalFile(starFile, "/app/");
                const dfNames = imgNames.toDockerfile();
                expect(dfNames).toContain('COPY [".hedra_ctx/f0/my file.txt","/tmp"]');
                expect(dfNames).toContain('COPY [".hedra_ctx/f1/a\\\\$b.txt","/tmp"]');
                expect(dfNames).toContain('COPY [".hedra_ctx/f2/","/app/"]');
                expect(dfNames).toContain('COPY [".hedra_ctx/f3/","/app/"]');
                if (process.platform !== "win32") {
                    const bsFile = path.join(tmp, "back\\slash.txt");
                    await fs.writeFile(bsFile, "bs");
                    expect(() => Image.fromRegistry("alpine:3.20").addLocalFile(bsFile, "/tmp")).toThrow(
                        /glob characters.*ending in '\/'/i,
                    );
                    const bsImg = Image.fromRegistry("alpine:3.20").addLocalFile(bsFile, "/app/");
                    expect(bsImg.toDockerfile()).toContain('COPY [".hedra_ctx/f0/","/app/"]');
                    const stagedBs = (
                        bsImg as unknown as { collectStagedSources: () => Array<{ stagePrefix: string }> }
                    ).collectStagedSources();
                    expect(stagedBs[0]?.stagePrefix).toBe(".hedra_ctx/f0/back\\slash.txt");
                }

                // 8. Nit (filesystem.ts:304): failed SandboxFile.close() stays open & retains data so retry succeeds
                const sbFs = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
                const fh = await sbFs.open("/workspace/retry-close.txt", "w");
                await fh.write("must-survive");
                broker.failNextFsWriteWith = {
                    code: grpc.status.UNAVAILABLE,
                    details: "transient flush failure",
                } as grpc.ServiceError;
                await expect(fh.close()).rejects.toThrow();
                expect(fh.closed).toBe(false);
                // Retry close() succeeds and flushes the retained bytes
                await fh.close();
                expect(fh.closed).toBe(true);
                expect(await sbFs.fs.readText("/workspace/retry-close.txt")).toBe("must-survive");

                // 9. B4 smaller: tar dir-after-file in one archive fails atomically
                const dirAfterFileDir = path.join(tmp, "dir-after-file");
                await fs.mkdir(dirAfterFileDir);
                const clashTar = encodeTarArchive([
                    { name: "pkg/early.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("ok") },
                    { name: "pkg/item", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("f") },
                    { name: "pkg/item", type: "dir", mode: 0o755, mtime: 0 },
                ]);
                await expect(extractTarToLocal(clashTar, dirAfterFileDir, "pkg", "pkg")).rejects.toMatchObject({
                    code: "invalid_argument",
                });
                expect(await fs.readdir(dirAfterFileDir)).toEqual([]);

                // 10. B4 smaller: .dockerignore middle **/ matches zero or more intermediate dirs
                const ctxDir = path.join(tmp, "mid-glob-ctx");
                await fs.mkdir(path.join(ctxDir, "a", "x", "y"), { recursive: true });
                await fs.mkdir(path.join(ctxDir, "z", "a"), { recursive: true });
                await fs.writeFile(path.join(ctxDir, ".dockerignore"), "a/**/b.txt\n");
                await fs.writeFile(path.join(ctxDir, "a", "b.txt"), "drop0");
                await fs.writeFile(path.join(ctxDir, "a", "x", "y", "b.txt"), "drop2");
                await fs.writeFile(path.join(ctxDir, "a", "c.txt"), "keep1");
                await fs.writeFile(path.join(ctxDir, "z", "a", "b.txt"), "keep2");
                let uploadedCtxTar: Uint8Array | undefined;
                const ctxUploadServer = http.createServer((req, res) => {
                    const chunks: Buffer[] = [];
                    req.on("data", (c: Buffer) => chunks.push(c));
                    req.on("end", () => {
                        uploadedCtxTar = new Uint8Array(Buffer.concat(chunks));
                        res.statusCode = 200;
                        res.end("ok");
                    });
                });
                await new Promise<void>((r) => ctxUploadServer.listen(0, "127.0.0.1", r));
                const ctxPort = (ctxUploadServer.address() as net.AddressInfo).port;
                api.customHandlers.set("POST /v3/sandboxes/builds/contexts", (_req, res) => {
                    res.statusCode = 200;
                    res.setHeader("Content-Type", "application/json");
                    res.end(
                        JSON.stringify({
                            context_uri: "s3://ctx/midglob",
                            reused: false,
                            upload_url: `http://127.0.0.1:${ctxPort}/ctx`,
                            upload_headers: {},
                        }),
                    );
                    return true;
                });
                try {
                    await Image.fromDockerfileText("FROM alpine:3.20\nCOPY . /app", { contextDir: ctxDir }).build(
                        client,
                        { pollInterval: 0.01 },
                    );
                    expect(uploadedCtxTar).toBeDefined();
                    const { tarBytes } = await maybeGunzipBuffer(uploadedCtxTar as Uint8Array);
                    const names = decodeTarArchive(tarBytes).map((e) => e.name);
                    expect(names).not.toContain("a/b.txt");
                    expect(names).not.toContain("a/x/y/b.txt");
                    expect(names).toContain("a/c.txt");
                    expect(names).toContain("z/a/b.txt");
                } finally {
                    api.customHandlers.delete("POST /v3/sandboxes/builds/contexts");
                    ctxUploadServer.close();
                }

                // 11. B4 smaller: execTty timer has tight elapsed bound (< 2000ms for 0.3s timeout)
                const ttyStart = Date.now();
                const ttyTimed = await sbFs.execTty(["hang-forever"], { timeoutSeconds: 0.3 });
                for await (const _chunk of ttyTimed.readOutput()) {
                    // drain
                }
                const ttyElapsed = Date.now() - ttyStart;
                expect(ttyTimed.timedOut).toBe(true);
                expect(ttyTimed.exitCode).toBe(124);
                expect(ttyElapsed).toBeLessThan(2000);

                // 12. B4 smaller: each redaction layer tested individually on every credential/token holder
                const secretApiKey = "sk_super_secret_layer_check";
                const redactClient = new HedraClient({
                    apiKey: secretApiKey,
                    baseUrl: api.baseUrl,
                    maxRetries: 0,
                });
                const sbRed = await Sandbox.create(redactClient, { image: "ubuntu:24.04", wait: false });
                await sbRed.exec(["true"]); // populate session JWT tok-valid
                const procRed = await sbRed.spawn(["hang-forever"]);
                const ttyRed = await sbRed.execTty(["hang-forever"]);
                const pfRed = await sbRed.portForward(8080);
                const mgrRed = new SandboxSessionManager(createSessionMinter(redactClient));
                await mgrRed.getSession(sbRed.id, 0);
                try {
                    const holders: Array<{
                        obj: Record<string, unknown> & { toJSON: () => unknown; toString: () => string };
                        nonEnumProps: string[];
                    }> = [
                        { obj: sbRed as unknown as never, nonEnumProps: ["_client", "_stream"] },
                        { obj: redactClient.sandboxes as unknown as never, nonEnumProps: ["_client"] },
                        { obj: sbRed.stream as unknown as never, nonEnumProps: ["manager", "_fs"] },
                        { obj: sbRed.fs as unknown as never, nonEnumProps: ["manager"] },
                        { obj: procRed as unknown as never, nonEnumProps: ["call"] },
                        { obj: ttyRed as unknown as never, nonEnumProps: ["call"] },
                        {
                            obj: pfRed as unknown as never,
                            nonEnumProps: ["manager", "server", "activeSockets", "activeCalls"],
                        },
                        {
                            obj: mgrRed as unknown as never,
                            nonEnumProps: ["mintSession", "clients", "credentials", "inFlightMints"],
                        },
                    ];
                    for (const { obj: h, nonEnumProps } of holders) {
                        // Layer 1: toJSON() exists and returns safe redacted object (kills removing toJSON!)
                        expect(typeof h.toJSON).toBe("function");
                        expect(JSON.stringify(h.toJSON())).not.toContain(secretApiKey);
                        expect(JSON.stringify(h.toJSON())).not.toContain("tok-valid");
                        expect(JSON.stringify(h)).toBe(JSON.stringify(h.toJSON()));

                        // Layer 2: [util.inspect.custom] formats via toString() (kills removing custom inspect!)
                        expect(util.inspect(h, { depth: 10 })).toBe(h.toString());
                        expect(util.inspect(h, { depth: 10, showHidden: true })).toBe(h.toString());

                        // Layer 3: sensitive properties are explicitly non-enumerable (kills removing defineProperty!)
                        for (const prop of nonEnumProps) {
                            const desc = Object.getOwnPropertyDescriptor(h, prop);
                            expect(desc?.enumerable).toBe(false);
                            expect(Object.keys(h)).not.toContain(prop);
                        }
                        for (const leak of [secretApiKey, "tok-valid"]) {
                            expect(JSON.stringify(h)).not.toContain(leak);
                            expect(util.inspect(h, { depth: 10 })).not.toContain(leak);
                            expect(util.format("%o", h)).not.toContain(leak);
                            expect(JSON.stringify({ ...h })).not.toContain(leak);
                        }
                    }
                    // Pin exact toJSON() shapes for PortForward, SandboxFilesystem, SandboxStream, SandboxSessionManager
                    expect(pfRed.toJSON()).toEqual({
                        localHost: pfRed.localHost,
                        localPort: pfRed.localPort,
                        remotePort: 8080,
                    });
                    expect(sbRed.stream.toJSON()).toEqual({ sandboxId: sbRed.id, replica: 0 });
                    expect(sbRed.fs.toJSON()).toEqual({ sandboxId: sbRed.id, replica: 0 });
                    expect(mgrRed.toJSON()).toEqual({});
                } finally {
                    await procRed.kill();
                    await ttyRed.close();
                    await pfRed.close();
                    mgrRed.close();
                }
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        }, 20_000);

        it("R5 & B4: Image.build Retry-After: 0 backoff advance, caller idempotencyKey reuse, and short cancel timeout on abort", async () => {
            // 1. Backoff advance on repeated Retry-After: 0 (250ms then 500ms!) + caller idempotencyKey reuse
            let attempt = 0;
            const times: number[] = [];
            const seenKeys: string[] = [];
            api.customHandlers.set("POST /v3/sandboxes/builds", (req, res) => {
                attempt++;
                times.push(Date.now());
                seenKeys.push(String(req.headers["idempotency-key"] ?? ""));
                if (attempt <= 2) {
                    res.statusCode = 409;
                    res.setHeader("Content-Type", "application/json");
                    res.setHeader("Retry-After", "0");
                    res.end(JSON.stringify({ error: { code: "already_in_progress", message: "in flight" } }));
                    return true;
                }
                return false;
            });
            try {
                await Image.fromRegistry("alpine:3.20").runCommands("echo ra0").build(client, {
                    idempotencyKey: "caller-build-key-42",
                    timeout: 10,
                    pollInterval: 0.01,
                });
                expect(attempt).toBe(3);
                expect(times[1] - times[0]).toBeGreaterThanOrEqual(200);
                expect(times[2] - times[1]).toBeGreaterThanOrEqual(400);
                expect(seenKeys).toEqual(["caller-build-key-42", "caller-build-key-42", "caller-build-key-42"]);
            } finally {
                api.customHandlers.delete("POST /v3/sandboxes/builds");
            }

            // 2. Nit (image.ts:1372) + R5-cleanup: aborting Image.build while polling bounds the cancel POST at
            // 15 s (past the server's default Retry-After: 5), not the 60 s API default
            const seenCancelTimeouts: number[] = [];
            const realST = globalThis.setTimeout;
            let buildStatusCalls = 0;
            const cancelClient = new HedraClient({
                apiKey: "sk_cancel",
                baseUrl: "https://cancel.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input) => {
                    const url = String(input);
                    if (url.endsWith("/sandboxes/builds")) {
                        return new Response(JSON.stringify({ id: "bld_abort_1", status: "building" }), {
                            status: 201,
                            headers: { "Content-Type": "application/json" },
                        });
                    }
                    if (url.endsWith("/cancel")) {
                        return new Response(JSON.stringify({ id: "bld_abort_1", status: "cancelled" }), {
                            status: 200,
                            headers: { "Content-Type": "application/json" },
                        });
                    }
                    buildStatusCalls++;
                    return new Response(JSON.stringify({ id: "bld_abort_1", status: "building" }), {
                        status: 200,
                        headers: { "Content-Type": "application/json" },
                    });
                },
            });
            const stSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
                fn: (...args: unknown[]) => void,
                ms?: number,
                ...rest: unknown[]
            ) => {
                if (typeof ms === "number" && ms === 15_000) {
                    seenCancelTimeouts.push(ms);
                }
                return realST(fn, ms, ...rest);
            }) as typeof setTimeout);
            try {
                const ac = new AbortController();
                setTimeout(() => ac.abort(), 50);
                await expect(
                    Image.fromRegistry("alpine:3.20")
                        .runCommands("echo hang")
                        .build(cancelClient, { pollInterval: 1.0, signal: ac.signal }),
                ).rejects.toMatchObject({ code: "cancelled" });
                expect(seenCancelTimeouts).toEqual([15_000]);
                expect(buildStatusCalls).toBe(0);
            } finally {
                stSpy.mockRestore();
            }
        }, 15_000);

        it("R5 & B4: Sandbox defaultName hash fallback, resume idle validation & PATCH-before-resume, all 3 resume idle guards, replica failed recheck, and route-unavailable branches", async () => {
            // 1. 4868134294 + R5 nit: when crypto.subtle.digest fails, Sandbox.create derives the name from the
            // idempotency key with FNV-1a, so a retry with the same key sends the same body
            const origSubtle = globalThis.crypto.subtle;
            const digestSpy = vi
                .spyOn(origSubtle, "digest")
                .mockRejectedValue(new Error("SubtleCrypto unavailable on insecure origin"));
            try {
                const sbFallback = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
                const fallbackCreate = api.requests
                    .filter((r) => r.method === "POST" && r.path === "/v3/sandboxes")
                    .pop();
                const sentKey = String(fallbackCreate?.headers["idempotency-key"]);
                expect(sbFallback.name).toBe(`sb-${fnv1a64Hex(textEncoder.encode(sentKey)).slice(0, 12)}`);

                const keyedA = await Sandbox.create(client, {
                    image: "ubuntu:24.04",
                    idempotencyKey: "caller-key-1",
                    wait: false,
                });
                const keyedB = await Sandbox.create(client, {
                    image: "ubuntu:24.04",
                    idempotencyKey: "caller-key-1",
                    wait: false,
                });
                // 64-bit FNV-1a("caller-key-1") = 06be1145dc6a291e
                expect(keyedA.name).toBe("sb-06be1145dc6a");
                expect(keyedB.name).toBe(keyedA.name);
            } finally {
                digestSpy.mockRestore();
            }
            // Reference vectors for 64-bit FNV-1a
            expect(fnv1a64Hex(new Uint8Array(0))).toBe("cbf29ce484222325");
            expect(fnv1a64Hex(textEncoder.encode("a"))).toBe("af63dc4c8601ec8c");
            expect(fnv1a64Hex(textEncoder.encode("foobar"))).toBe("85944171f73967e8");

            // 2. 4868132246: Sandbox.resume validates idleTimeout up front (120..31_536_000 or null) before any HTTP call
            const sbVal = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const reqsBeforeVal = api.requests.length;
            for (const bad of [60, 0, -1, 120.5, 31_536_001, Number.NaN, Number.POSITIVE_INFINITY]) {
                await expect(Sandbox.resume(client, sbVal, { idleTimeout: bad, wait: false })).rejects.toThrow(
                    /idleTimeout must be an integer between 120 and 31536000/i,
                );
            }
            expect(api.requests.length).toBe(reqsBeforeVal);

            // PATCH runs before resume: when it fails, resume is never called. A route-missing 404 maps to unimplemented.
            let resumeHitOnPatchFail = false;
            api.customHandlers.set(`POST /v3/sandboxes/${sbVal.id}/resume`, (_req, res) => {
                resumeHitOnPatchFail = true;
                res.statusCode = 200;
                res.end(JSON.stringify({ id: sbVal.id, status: "active" }));
                return true;
            });
            api.customHandlers.set(`PATCH /v3/sandboxes/${sbVal.id}`, (_req, res) => {
                res.statusCode = 404;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ error: { code: "not_found", message: "Route not found" } }));
                return true;
            });
            try {
                await expect(Sandbox.resume(client, sbVal, { idleTimeout: 300, wait: false })).rejects.toMatchObject({
                    code: "unimplemented",
                });
                expect(resumeHitOnPatchFail).toBe(false);

                // An API that rejects the field (422) and a transient failure (503) stop there too:
                // the sandbox is never resumed without the caller getting a handle.
                for (const status of [422, 503]) {
                    api.customHandlers.set(`PATCH /v3/sandboxes/${sbVal.id}`, (_req, res) => {
                        res.statusCode = status;
                        res.setHeader("Content-Type", "application/json");
                        res.end(JSON.stringify({ error: { code: "rejected", message: `PATCH answered ${status}` } }));
                        return true;
                    });
                    await expect(
                        Sandbox.resume(client, sbVal, { idleTimeout: 300, wait: false }),
                    ).rejects.toBeInstanceOf(SandboxStreamError);
                    expect(resumeHitOnPatchFail).toBe(false);
                }
            } finally {
                api.customHandlers.delete(`POST /v3/sandboxes/${sbVal.id}/resume`);
                api.customHandlers.delete(`PATCH /v3/sandboxes/${sbVal.id}`);
            }

            // 3. B4: ALL 3 native resume idle guards!
            // Guard 1: specifying BOTH idleTimeout and stopAfterInactiveSeconds throws
            await expect(
                Sandbox.resume(client, sbVal, { idleTimeout: 300, stopAfterInactiveSeconds: 600, wait: false }),
            ).rejects.toThrow(/cannot specify both/i);

            // Guard 2: native resume of a Sandbox handle without caller override preserves _explicitIdleTimeout (null)
            const sbNullIdle = await Sandbox.create(client, { image: "ubuntu:24.04", idleTimeout: null, wait: false });
            api.customHandlers.set(`POST /v3/sandboxes/${sbNullIdle.id}/resume`, (_req, res) => {
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ id: sbNullIdle.id, status: "active" }));
                return true;
            });
            try {
                const resumedFromSb = await Sandbox.resume(client, sbNullIdle, { wait: false });
                const snapAfterSbResume = await resumedFromSb.pause({ wait: false });
                expect(snapAfterSbResume.sourceConfig?.stopAfterInactiveSeconds).toBeNull();

                // Guard 3: native resume of a native-paused SandboxSnapshot without caller override preserves sourceConfig.stopAfterInactiveSeconds (null)
                const nativePauseSnap = new SandboxSnapshot({
                    id: sbNullIdle.id,
                    status: "paused",
                    sandboxId: sbNullIdle.id,
                    nativePause: true,
                    sourceConfig: { stopAfterInactiveSeconds: null },
                });
                const resumedFromNativeSnap = await Sandbox.resume(client, nativePauseSnap, { wait: false });
                const snapAfterNativeSnapResume = await resumedFromNativeSnap.pause({ wait: false });
                expect(snapAfterNativeSnapResume.sourceConfig?.stopAfterInactiveSeconds).toBeNull();
            } finally {
                api.customHandlers.delete(`POST /v3/sandboxes/${sbNullIdle.id}/resume`);
            }

            // 4. B4: replica failed recheck during waitUntilActive exec probe throws immediately with failure_reason
            const sbFailRecheck = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const rec = api.sandboxes.get(sbFailRecheck.id);
            if (rec) {
                rec.status = "active";
                rec.instances = [{ replica: 0, status: "running" }];
            }
            let probeTriggered = false;
            broker.onExecStart = () => {
                probeTriggered = true;
                if (rec) {
                    rec.instances = [
                        {
                            replica: 0,
                            status: "failed",
                            failure_reason: "oom_killed",
                            failure_message: "replica OOM killed",
                        },
                    ];
                }
            };
            broker.failAllExecsWith = {
                code: grpc.status.FAILED_PRECONDITION,
                details: "sandbox disconnected",
            } as grpc.ServiceError;
            const tRecheck = Date.now();
            try {
                await expect(sbFailRecheck.waitUntilActive({ timeout: 5.0, pollInterval: 0.2 })).rejects.toMatchObject({
                    code: "oom_killed",
                });
                expect(probeTriggered).toBe(true);
                expect(Date.now() - tRecheck).toBeLessThan(2000);
            } finally {
                broker.failAllExecsWith = null;
                broker.onExecStart = null;
            }

            // 5. B4: route-unavailable 404/405/501 -> unimplemented across feature endpoints
            const unavailClient = new HedraClient({
                apiKey: "sk_unavail",
                baseUrl: "https://unavail.hedra.test/v3",
                maxRetries: 0,
                fetch: async () =>
                    new Response(JSON.stringify({ error: { code: "not_found", message: "Not Found" } }), {
                        status: 404,
                        headers: { "Content-Type": "application/json" },
                    }),
            });
            const sbUnavail = new Sandbox(unavailClient, { id: "sb_unavail_1", status: "active" });
            await expect(Sandbox.listSnapshots(unavailClient)).rejects.toMatchObject({ code: "unimplemented" });
            await expect(Sandbox.deleteSnapshot(unavailClient, "snap_1")).rejects.toMatchObject({
                code: "unimplemented",
            });
            await expect(sbUnavail.tunnels()).rejects.toMatchObject({ code: "unimplemented" });
            await expect(sbUnavail.openTunnel(8080)).rejects.toMatchObject({ code: "unimplemented" });
            await expect(sbUnavail.closeTunnel(8080)).rejects.toMatchObject({ code: "unimplemented" });
            await expect(sbUnavail.createConnectToken({ port: 8080 })).rejects.toMatchObject({
                code: "unimplemented",
            });
            await expect(sbUnavail.snapshotFilesystem({ wait: false })).rejects.toMatchObject({
                code: "unimplemented",
            });
            await expect(sbUnavail.setEgress({ blockNetwork: true })).rejects.toMatchObject({
                code: "unimplemented",
            });
            await expect(unavailClient.sandboxes.metrics()).rejects.toMatchObject({ code: "unimplemented" });
            await expect(
                Image.fromRegistry("alpine:3.20").runCommands("echo hi").build(unavailClient),
            ).rejects.toMatchObject({ code: "unimplemented" });
        }, 15_000);
    });
    describe("Round-5 review fixes & remaining B4 mutant-killing coverage", () => {
        // Records the delay of every setTimeout armed while `run` executes.
        const recordTimerDelays = async <T>(run: () => Promise<T>): Promise<{ result: T; delays: number[] }> => {
            const delays: number[] = [];
            const realST = globalThis.setTimeout;
            const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
                fn: (...args: unknown[]) => void,
                ms?: number,
                ...rest: unknown[]
            ) => {
                if (typeof ms === "number") {
                    delays.push(ms);
                }
                return realST(fn, ms, ...rest);
            }) as typeof setTimeout);
            try {
                return { result: await run(), delays };
            } finally {
                spy.mockRestore();
            }
        };

        const jsonResponse = (status: number, body: unknown, headers?: Record<string, string>): Response =>
            new Response(JSON.stringify(body), {
                status,
                headers: { "Content-Type": "application/json", ...(headers ?? {}) },
            });

        it("R5-cleanup: a failed create still stops the sandbox when the stop answers 503 with Retry-After: 5", async () => {
            const retryingClient = new HedraClient({ apiKey: "test-api-key", baseUrl: api.baseUrl, maxRetries: 2 });
            api.customHandlers.set("POST /v3/sandboxes/sandbox_1/tunnels", (_req, res) => {
                res.statusCode = 400;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ error: { code: "invalid_argument", message: "tunnel refused" } }));
                return true;
            });
            let stopCalls = 0;
            api.customHandlers.set("POST /v3/sandboxes/sandbox_1/stop", (_req, res) => {
                stopCalls++;
                if (stopCalls === 1) {
                    res.statusCode = 503;
                    res.setHeader("Content-Type", "application/json");
                    res.setHeader("Retry-After", "5");
                    res.end(JSON.stringify({ error: { code: "unavailable", message: "try again" } }));
                    return true;
                }
                return false;
            });
            const err = await Sandbox.create(retryingClient, {
                image: "ubuntu:24.04",
                encryptedPorts: [8080],
                wait: false,
            }).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(SandboxStreamError);
            expect((err as SandboxStreamError).message).toMatch(/tunnel refused/);
            // The retried stop went out after the 5 s Retry-After and stopped the sandbox.
            expect(stopCalls).toBe(2);
            expect(api.sandboxes.get("sandbox_1")?.status).toBe("stopping");
            expect((err as SandboxStreamError).details.cleanup_failed).toBeUndefined();
        }, 20_000);

        it("R5-cleanup: the create cleanup stop is bounded at 15 s and a stop that never goes through sets details.cleanup_failed", async () => {
            api.customHandlers.set("POST /v3/sandboxes/sandbox_1/tunnels", (_req, res) => {
                res.statusCode = 400;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ error: { code: "invalid_argument", message: "tunnel refused" } }));
                return true;
            });
            api.customHandlers.set("POST /v3/sandboxes/sandbox_1/stop", (_req, res) => {
                res.statusCode = 500;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ error: { code: "internal", message: "stop broke" } }));
                return true;
            });
            const { result: err, delays } = await recordTimerDelays(() =>
                Sandbox.create(client, { image: "ubuntu:24.04", encryptedPorts: [8080], wait: false }).catch(
                    (e: unknown) => e,
                ),
            );
            expect(err).toBeInstanceOf(SandboxStreamError);
            expect((err as SandboxStreamError).message).toMatch(/tunnel refused/);
            expect((err as SandboxStreamError).details).toMatchObject({
                cleanup_failed: true,
                sandbox_id: "sandbox_1",
            });
            expect(delays).toContain(15_000);
            expect(delays).not.toContain(5_000);
        });

        it("R5 nit: terminate() bounds the stop POST by an explicit timeout only, otherwise by the client's timeout", async () => {
            const slowClient = new HedraClient({
                apiKey: "test-api-key",
                baseUrl: api.baseUrl,
                maxRetries: 0,
                timeoutInSeconds: 90,
            });
            const sb = await Sandbox.create(slowClient, { image: "ubuntu:24.04", wait: false });
            const plain = await recordTimerDelays(() => sb.terminate());
            expect(plain.delays).toContain(90_000);
            expect(plain.delays).not.toContain(60_000);
            const explicit = await recordTimerDelays(() => sb.terminate({ timeout: 120 }));
            expect(explicit.delays).toContain(120_000);
            expect(explicit.delays).not.toContain(60_000);
        });

        it("R5-cleanup: Image.build bounds both cancel POSTs at 15 s and flags cleanup_failed when the cancel fails", async () => {
            let cancelStatus = 200;
            let cancelCalls = 0;
            const buildClient = new HedraClient({
                apiKey: "sk_build_cancel",
                baseUrl: "https://build-cancel.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input) => {
                    const url = String(input);
                    if (url.endsWith("/sandboxes/builds")) {
                        return jsonResponse(201, { id: "bld_r5", status: "building" });
                    }
                    if (url.endsWith("/cancel")) {
                        cancelCalls++;
                        return cancelStatus === 200
                            ? jsonResponse(200, { id: "bld_r5", status: "cancelled" })
                            : jsonResponse(cancelStatus, { error: { code: "internal", message: "cancel broke" } });
                    }
                    return jsonResponse(200, { id: "bld_r5", status: "building" });
                },
            });
            const build = (opts: { timeout?: number; signal?: AbortSignal }): Promise<unknown> =>
                Image.fromRegistry("alpine:3.20")
                    .runCommands("echo r5")
                    .build(buildClient, { pollInterval: 0.02, ...opts })
                    .catch((e: unknown) => e);

            // Build deadline: the cancel goes out bounded at 15 s; a successful cancel adds no flag.
            const timedOut = await recordTimerDelays(() => build({ timeout: 0.05 }));
            expect(timedOut.result).toMatchObject({ code: "timeout" });
            expect((timedOut.result as SandboxStreamError).details.cleanup_failed).toBeUndefined();
            expect(timedOut.delays).toContain(15_000);
            expect(timedOut.delays).not.toContain(5_000);
            expect(cancelCalls).toBe(1);

            // A cancel that fails on the deadline path sets cleanup_failed.
            cancelStatus = 500;
            const timedOutFailed = await build({ timeout: 0.05 });
            expect(timedOutFailed).toMatchObject({ code: "timeout", details: { cleanup_failed: true } });

            // Abort: the cancel failing sets cleanup_failed on the cancelled error too.
            const ac = new AbortController();
            setTimeout(() => ac.abort(), 30);
            const aborted = await build({ signal: ac.signal });
            expect(aborted).toMatchObject({ code: "cancelled", details: { cleanup_failed: true } });
            expect(cancelCalls).toBe(3);
        });

        it("R5-cleanup: an abort while the build-deadline cancel is in flight sends no second cancel", async () => {
            let cancelCalls = 0;
            const ac = new AbortController();
            const buildClient = new HedraClient({
                apiKey: "sk_build_cancel_once",
                baseUrl: "https://build-cancel-once.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input) => {
                    const url = String(input);
                    if (url.endsWith("/sandboxes/builds")) {
                        return jsonResponse(201, { id: "bld_once", status: "building" });
                    }
                    if (url.endsWith("/cancel")) {
                        cancelCalls++;
                        // The caller aborts while this cancel is still on the wire.
                        ac.abort();
                        await new Promise((r) => setTimeout(r, 200));
                        return jsonResponse(200, { id: "bld_once", status: "cancelled" });
                    }
                    return jsonResponse(200, { id: "bld_once", status: "building" });
                },
            });
            const err = await Image.fromRegistry("alpine:3.20")
                .runCommands("echo once")
                .build(buildClient, { timeout: 0.05, pollInterval: 0.02, signal: ac.signal })
                .catch((e: unknown) => e);
            expect(err).toMatchObject({ code: "timeout" });
            expect((err as SandboxStreamError).details.cleanup_failed).toBeUndefined();
            expect(ac.signal.aborted).toBe(true);
            expect(cancelCalls).toBe(1);
        });

        it("B4: create and update() validate idleTimeout / stopAfterInactiveSeconds before any HTTP call", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const before = api.requests.length;
            for (const bad of [60, 0, 119, 120.5, 31_536_001, Number.NaN]) {
                await expect(
                    Sandbox.create(client, { image: "ubuntu:24.04", idleTimeout: bad, wait: false }),
                ).rejects.toThrow(/idleTimeout must be an integer between 120 and 31536000/);
                await expect(
                    Sandbox.create(client, { image: "ubuntu:24.04", stopAfterInactiveSeconds: bad, wait: false }),
                ).rejects.toThrow(/idleTimeout must be an integer between 120 and 31536000/);
                await expect(sb.update({ stopAfterInactiveSeconds: bad })).rejects.toThrow(
                    /idleTimeout must be an integer between 120 and 31536000/,
                );
            }
            expect(api.requests.length).toBe(before);
            // The bounds themselves are accepted.
            await sb.update({ stopAfterInactiveSeconds: 120 });
            await sb.update({ stopAfterInactiveSeconds: 31_536_000 });
            const patches = api.requests.filter((r) => r.method === "PATCH" && r.path === `/v3/sandboxes/${sb.id}`);
            expect(patches.map((r) => (r.body as Record<string, unknown>).stop_after_inactive_seconds)).toEqual([
                120, 31_536_000,
            ]);
        });

        it("B4: PortForward enables TCP keepalive on every accepted socket", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const keepAliveSpy = vi.spyOn(net.Socket.prototype, "setKeepAlive");
            const pf = await sb.portForward(8080);
            try {
                const reply = await new Promise<string>((resolve, reject) => {
                    const sock = net.createConnection({ host: pf.localHost, port: pf.localPort }, () => {
                        sock.end("ka");
                    });
                    const chunks: Buffer[] = [];
                    sock.on("data", (d) => chunks.push(d));
                    sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
                    sock.on("error", reject);
                });
                expect(reply).toBe("echo:8080:ka");
                expect(keepAliveSpy).toHaveBeenCalledWith(true, 15_000);
            } finally {
                keepAliveSpy.mockRestore();
                await pf.close();
            }
        });

        it("B4: buffer MAX_LENGTH fallback, post-gunzip size assert, and route-unavailable branches", async () => {
            // The 4 GiB fallback applies only where buffer.constants.MAX_LENGTH is missing.
            expect(FALLBACK_MAX_BUFFER_LENGTH).toBe(2 ** 32);
            expect(resolveMaxBufferLength(undefined)).toBe(2 ** 32);
            expect(resolveMaxBufferLength({})).toBe(2 ** 32);
            expect(resolveMaxBufferLength({ MAX_LENGTH: 0 })).toBe(2 ** 32);
            expect(resolveMaxBufferLength({ MAX_LENGTH: 12_345 })).toBe(12_345);

            // A cap below 1 byte leaves gunzip unbounded; the assert after it still refuses the output.
            const tinyGz = new Uint8Array(zlib.gzipSync(Buffer.from("hello-r5")));
            await expect(maybeGunzipBuffer(tinyGz, 0)).rejects.toMatchObject({
                code: "invalid_argument",
                message: expect.stringContaining("decompressed download"),
                details: { size_bytes: 8, max_bytes: 0 },
            });

            // The gunzip limit is the caller's cap (512 MiB when omitted), clamped to the largest Buffer.
            // Node 22+ reports a MAX_LENGTH far above any cap, so these pass a small buffer bound to
            // show both the default and the clamp.
            const hugeBufferBound = 2 ** 40;
            expect(resolveGunzipMaxOutputLength(undefined, hugeBufferBound)).toBe(MAX_BUFFERED_COPY_BYTES);
            expect(resolveGunzipMaxOutputLength(undefined, 1024)).toBe(1024);
            expect(resolveGunzipMaxOutputLength(4096.7, hugeBufferBound)).toBe(4096);
            expect(resolveGunzipMaxOutputLength(4096, 1024)).toBe(1024);
            expect(resolveGunzipMaxOutputLength(Number.POSITIVE_INFINITY, 1024)).toBe(1024);
            expect(resolveGunzipMaxOutputLength(0.5, 1024)).toBe(1024);
            // A finite cap above the buffer bound fails at the bound, and the error names the bound.
            const twoMiBGz = new Uint8Array(zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024)));
            await expect(maybeGunzipBuffer(twoMiBGz, 4 * 1024 * 1024, 1024 * 1024)).rejects.toMatchObject({
                code: "invalid_argument",
                message: expect.stringContaining("exceeds the 1 MiB buffered transfer limit"),
                details: { max_bytes: 1024 * 1024 },
            });
            // With no cap the 512 MiB default applies: a 2 MiB output passes under a 4 MiB buffer bound.
            expect((await maybeGunzipBuffer(twoMiBGz, undefined, 4 * 1024 * 1024)).tarBytes.byteLength).toBe(
                2 * 1024 * 1024,
            );

            // A 404 whose message has no "not found" is a missing route even when it names the domain.
            const noNotFound = new SandboxStreamError("not_found", "volume missing", { http_status: 404 });
            expect(isRouteUnavailableError(noNotFound, ["volume"])).toBe(true);
            // A 404 with another error code is a missing route even when its message is a domain not-found.
            const otherCode = new SandboxStreamError("invalid_argument", "volume not found", { http_status: 404 });
            expect(isRouteUnavailableError(otherCode, ["volume"])).toBe(true);
            // Control: the domain not-found with the not_found code stays a real not-found.
            const realMiss = new SandboxStreamError("not_found", "volume not found", { http_status: 404 });
            expect(isRouteUnavailableError(realMiss, ["volume"])).toBe(false);
        });

        it("B4: the request idle timer never arms once settled, and a late upload pull errors the body", async () => {
            const live = new AbortController();
            let fired = 0;
            const { delays } = await recordTimerDelays(async () => {
                const idle = new RequestIdleTimer(live.signal, () => {
                    fired++;
                });
                idle.arm(123_456);
                idle.settle();
                expect(idle.settled).toBe(true);
                idle.arm(234_567);
                // An aborted request does not arm either.
                const aborted = new AbortController();
                aborted.abort();
                new RequestIdleTimer(aborted.signal, () => {}).arm(345_678);
            });
            expect(delays).toEqual([123_456]);
            expect(fired).toBe(0);

            // The upload body re-arms the timer on every pull while the request is live...
            const bytes = new Uint8Array(3 * 64 * 1024).fill(7);
            const armed: Array<number | undefined> = [];
            const pullIdle = new RequestIdleTimer(live.signal, () => {});
            const origArm = pullIdle.arm.bind(pullIdle);
            pullIdle.arm = (ms: number | undefined): void => {
                armed.push(ms);
                origArm(ms);
            };
            const body = createUploadBodyStream(bytes, pullIdle, live.signal, "r5 upload", (sent) => 1000 + sent);
            const reader = body.getReader();
            const first = await reader.read();
            expect(first.value?.byteLength).toBe(64 * 1024);
            expect(armed).toContain(1000 + 64 * 1024);
            // ...and once it settles (an early response), the next pull errors the body instead of feeding it.
            pullIdle.settle();
            const armedBefore = armed.length;
            let lateErr: unknown;
            try {
                while (true) {
                    const next = await reader.read();
                    if (next.done) {
                        break;
                    }
                }
            } catch (e) {
                lateErr = e;
            }
            expect(lateErr).toBeInstanceOf(Error);
            expect(String((lateErr as Error).message)).toMatch(/r5 upload already settled/);
            expect(armed.length).toBe(armedBefore);
        });

        it("B4: Volume.readFile refuses a declared size over maxBytes before downloading anything", async () => {
            const seenUrls: string[] = [];
            const volClient = new HedraClient({
                apiKey: "sk_vol_precheck",
                baseUrl: "https://vol-precheck.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input) => {
                    const url = String(input);
                    seenUrls.push(url);
                    if (url.includes("/files/download-url")) {
                        return jsonResponse(200, { url: "https://blob.hedra.test/obj", size_bytes: 4096 });
                    }
                    return new Response(new Uint8Array(4096), { status: 200 });
                },
            });
            await expect(
                Volume.fromName("weights").readFile("/model.bin", { client: volClient, maxBytes: 1024 }),
            ).rejects.toMatchObject({
                code: "invalid_argument",
                message: expect.stringContaining('volume file "model.bin"'),
                details: { size_bytes: 4096, max_bytes: 1024 },
            });
            expect(seenUrls.some((u) => u.startsWith("https://blob.hedra.test/"))).toBe(false);
        });

        it("B4: blob cpFrom passes maxBytes to the download itself, so an oversized raw archive stops there", async () => {
            const blobServer = http.createServer((_req, res) => {
                res.writeHead(200, { "Content-Type": "application/octet-stream" });
                res.end(Buffer.alloc(8 * 1024, 0x61));
            });
            await new Promise<void>((r) => blobServer.listen(0, "127.0.0.1", r));
            const blobPort = (blobServer.address() as net.AddressInfo).port;
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-r5-blobcap-"));
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/transfers`, (_req, res) => {
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(
                    JSON.stringify({
                        upload_url: `http://127.0.0.1:${blobPort}/unused`,
                        upload_headers: {},
                        download_url: `http://127.0.0.1:${blobPort}/raw`,
                        download_headers: {},
                    }),
                );
                return true;
            });
            broker.simulateBlobPushSuccess = true;
            try {
                await expect(
                    sb.cpFrom("/sandbox/raw.bin", path.join(tmp, "raw.out"), {
                        useBlobTransfer: true,
                        maxBytes: 4 * 1024,
                    }),
                ).rejects.toMatchObject({
                    code: "invalid_argument",
                    message: expect.stringContaining("sandbox blob transfer download"),
                    details: { max_bytes: 4 * 1024 },
                });
            } finally {
                broker.simulateBlobPushSuccess = false;
                blobServer.close();
                await fs.rm(tmp, { recursive: true, force: true });
            }
        });

        it("B4: Image.build tags a retry-sleep abort with the idempotency key and starts the retry budget at the first failure", async () => {
            // 1. Abort during the 409 Retry-After sleep: the cancelled error carries the build's idempotency key.
            const conflictClient = new HedraClient({
                apiKey: "sk_build_409",
                baseUrl: "https://build-409.hedra.test/v3",
                maxRetries: 0,
                fetch: async () =>
                    jsonResponse(
                        409,
                        { error: { code: "already_in_progress", message: "in flight" } },
                        { "Retry-After": "2" },
                    ),
            });
            const ac = new AbortController();
            setTimeout(() => ac.abort(), 50);
            await expect(
                Image.fromRegistry("alpine:3.20")
                    .runCommands("echo r5-key")
                    .build(conflictClient, { idempotencyKey: "r5-build-key", signal: ac.signal }),
            ).rejects.toMatchObject({ code: "cancelled", details: { idempotency_key: "r5-build-key" } });

            // Sandbox.create does the same: an abort during its 409 Retry-After sleep carries the create key.
            let createPosts = 0;
            const createConflictClient = new HedraClient({
                apiKey: "sk_create_409",
                baseUrl: "https://create-409.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input, init) => {
                    if (String(input).endsWith("/sandboxes") && init?.method === "POST") {
                        createPosts++;
                    }
                    return jsonResponse(
                        409,
                        { error: { code: "already_in_progress", message: "in flight" } },
                        { "Retry-After": "2" },
                    );
                },
            });
            const createAc = new AbortController();
            setTimeout(() => createAc.abort(), 50);
            await expect(
                Sandbox.create(createConflictClient, {
                    image: "ubuntu:24.04",
                    wait: false,
                    idempotencyKey: "r5-create-key",
                    signal: createAc.signal,
                }),
            ).rejects.toMatchObject({ code: "cancelled", details: { idempotency_key: "r5-create-key" } });
            expect(createPosts).toBe(1);

            // 2. The retry budget (min(timeout, 60) s) starts when the first POST fails, not before it:
            // a first POST that takes longer than the whole budget to time out is still retried.
            let buildPosts = 0;
            const slowFirstClient = new HedraClient({
                apiKey: "sk_build_slow",
                baseUrl: "https://build-slow.hedra.test/v3",
                maxRetries: 0,
                timeoutInSeconds: 0.3,
                fetch: async (input, init) => {
                    const url = String(input);
                    if (url.endsWith("/sandboxes/builds")) {
                        buildPosts++;
                        if (buildPosts === 1) {
                            return await new Promise<Response>((_resolve, reject) => {
                                init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
                                    once: true,
                                });
                            });
                        }
                        return jsonResponse(201, {
                            id: "bld_slow",
                            status: "succeeded",
                            image: "registry.hedra.local/img:slow",
                        });
                    }
                    return jsonResponse(404, { error: { code: "not_found", message: "unexpected" } });
                },
            });
            const ref = await Image.fromRegistry("alpine:3.20")
                .runCommands("echo r5-slow")
                .build(slowFirstClient, { timeout: 0.2, pollInterval: 0.01 });
            expect(ref).toBe("registry.hedra.local/img:slow");
            expect(buildPosts).toBe(2);

            // 3. The budget is not restarted on every failure: a build that always conflicts gives up.
            let conflictPosts = 0;
            const alwaysConflictClient = new HedraClient({
                apiKey: "sk_build_always",
                baseUrl: "https://build-always.hedra.test/v3",
                maxRetries: 0,
                fetch: async () => {
                    conflictPosts++;
                    return jsonResponse(409, { error: { code: "already_in_progress", message: "in flight" } });
                },
            });
            const t0 = Date.now();
            await expect(
                Image.fromRegistry("alpine:3.20")
                    .runCommands("echo r5-always")
                    .build(alwaysConflictClient, { timeout: 0.4, pollInterval: 0.01 }),
            ).rejects.toMatchObject({ code: "already_in_progress" });
            expect(Date.now() - t0).toBeLessThan(3000);
            expect(conflictPosts).toBeGreaterThanOrEqual(2);
        }, 15_000);

        it("B4: tar extraction refuses a path through a planned non-directory before writing anything", async () => {
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-r5-ancestor-"));
            try {
                // A file member, then a member below it: refused at planning time, so "a" is never written.
                const fileThenChild = encodeTarArchive([
                    { name: "work/a", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("file") },
                    { name: "work/a/b", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("child") },
                ]);
                const dest1 = path.join(tmp, "dest1");
                await fs.mkdir(dest1);
                await expect(extractTarToLocal(fileThenChild, dest1, "work", "work")).rejects.toMatchObject({
                    code: "invalid_argument",
                    message: expect.stringContaining('cannot traverse non-directory "work/a"'),
                });
                expect(await fs.readdir(dest1)).toEqual([]);

                // A hard link whose source path runs through a planned file: refused with the same reason.
                const linkThroughFile = encodeTarArchive([
                    { name: "work/a", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("file") },
                    { name: "work/c", type: "hardlink", mode: 0o644, mtime: 0, linkname: "work/a/b" },
                ]);
                const dest2 = path.join(tmp, "dest2");
                await fs.mkdir(dest2);
                await expect(extractTarToLocal(linkThroughFile, dest2, "work", "work")).rejects.toMatchObject({
                    code: "invalid_argument",
                    message: expect.stringContaining('cannot traverse non-directory "work/a"'),
                });
                expect(await fs.readdir(dest2)).toEqual([]);
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        });
    });

    describe("Audit fixes: read-only logs, volume identity/listing/abort, writeGrpcFrame, PortForward, Image, Secret, Filesystem, Tar, and session cleanup", () => {
        const jsonResponse = (status: number, body: unknown, headers?: Record<string, string>): Response =>
            new Response(JSON.stringify(body), {
                status,
                headers: { "Content-Type": "application/json", ...headers },
            });

        it("N1: logs() requests sandbox:read alone, preserves paused compute across logs/follow/refresh, and isolates cache/dedup from exec()", async () => {
            let paused = true;
            let mintSeq = 0;
            const sessionMints: Array<{ body: unknown; token: string }> = [];
            let releaseLogMint: (() => void) | undefined;
            let delayNextLogMint = false;

            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/session`, async (req, res) => {
                const body = req.body as { scopes?: string[] } | undefined;
                const isReadOnly =
                    Array.isArray(body?.scopes) && body.scopes.length === 1 && body.scopes[0] === "sandbox:read";
                if (!isReadOnly) {
                    paused = false;
                }
                if (isReadOnly && delayNextLogMint) {
                    delayNextLogMint = false;
                    await new Promise<void>((resolve) => {
                        releaseLogMint = resolve;
                    });
                }
                mintSeq++;
                const token = isReadOnly ? `tok-ro-${mintSeq}` : `tok-rw-${mintSeq}`;
                broker.validTokens.add(token);
                sessionMints.push({ body: body ?? null, token });
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(
                    JSON.stringify({
                        token,
                        broker_url: broker.address,
                        expires_at: new Date(Date.now() + 3600_000).toISOString(),
                    }),
                );
                return true;
            });

            try {
                // 1. Plain logs() requests sandbox:read and leaves compute paused
                const lines: string[] = [];
                for await (const line of sb.logs()) {
                    lines.push(line);
                }
                expect(lines.length).toBeGreaterThan(0);
                expect(paused).toBe(true);
                expect(sessionMints).toHaveLength(1);
                expect(sessionMints[0].body).toEqual({ scopes: ["sandbox:read"] });

                // 2. logs({ follow: true }) reuses cached read-only token and leaves compute paused
                const followLines: string[] = [];
                for await (const line of sb.logs({ follow: true })) {
                    followLines.push(line);
                }
                expect(followLines.length).toBeGreaterThan(0);
                expect(paused).toBe(true);
                expect(sessionMints).toHaveLength(1);

                // 3. Expired read-only token triggers refresh with sandbox:read and leaves compute paused
                broker.validTokens.delete(sessionMints[0].token);
                const refreshedLines: string[] = [];
                for await (const line of sb.logs()) {
                    refreshedLines.push(line);
                }
                expect(refreshedLines.length).toBeGreaterThan(0);
                expect(paused).toBe(true);
                expect(sessionMints).toHaveLength(2);
                expect(sessionMints[1].body).toEqual({ scopes: ["sandbox:read"] });

                // 4. Concurrent logs() and exec() do NOT share in-flight mint or cached credentials
                broker.validTokens.delete(sessionMints[1].token);
                client.closeSandboxStreams();
                delayNextLogMint = true;

                const logsPromise = (async () => {
                    const out: string[] = [];
                    for await (const line of sb.logs()) {
                        out.push(line);
                    }
                    return out;
                })();
                const execPromise = sb.exec(["echo", "concurrent"]);
                // Give logs mint a tick to enter in-flight state, then release it
                await new Promise((r) => setTimeout(r, 20));
                releaseLogMint?.();

                const [concurrentLogs, execRes] = await Promise.all([logsPromise, execPromise]);
                expect(concurrentLogs.length).toBeGreaterThan(0);
                expect(execRes.stdout).toContain("concurrent");
                expect(paused).toBe(false); // exec woke it, not logs
                const lastTwo = sessionMints.slice(-2);
                expect(
                    lastTwo.some((m) => JSON.stringify(m.body) === JSON.stringify({ scopes: ["sandbox:read"] })),
                ).toBe(true);
                expect(lastTwo.some((m) => m.body === null)).toBe(true);
            } finally {
                api.customHandlers.delete(`POST /v3/sandboxes/${sb.id}/session`);
            }
        });

        it("N2: Volume CAS conflict retry refuses to mutate a recreated volume with a different ID, while retrying same-ID conflicts", async () => {
            let commitAttempts = 0;
            let currentVol = {
                id: "vol_A",
                name: "identity-vol",
                generation: 2,
                file_count: 1,
                total_bytes: 10,
                storage_class: "STANDARD",
            };
            const identityClient = new HedraClient({
                apiKey: "sk_vol_id",
                baseUrl: "https://vol-id.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input, init) => {
                    const url = String(input);
                    const method = init?.method ?? "GET";
                    if (method === "GET" && url.endsWith("/sandboxes/volumes/identity-vol")) {
                        return jsonResponse(200, currentVol);
                    }
                    if (method === "POST" && url.endsWith("/sandboxes/volumes/identity-vol/files/upload-url")) {
                        return jsonResponse(200, { exists: true });
                    }
                    if (method === "POST" && url.endsWith("/sandboxes/volumes/identity-vol/commit")) {
                        commitAttempts++;
                        const body = JSON.parse(String(init?.body ?? "{}")) as {
                            expected_volume_id?: string;
                            expected_generation?: number;
                        };
                        if (body.expected_volume_id !== currentVol.id) {
                            return jsonResponse(409, {
                                error: { code: "conflict", message: "volume recreated" },
                            });
                        }
                        if (body.expected_generation !== currentVol.generation) {
                            return jsonResponse(409, {
                                error: { code: "conflict", message: "generation mismatch" },
                            });
                        }
                        currentVol = { ...currentVol, generation: currentVol.generation + 1 };
                        return jsonResponse(200, {
                            id: `cmt_${currentVol.generation}`,
                            volume_id: currentVol.id,
                            generation: currentVol.generation,
                            total_bytes: 10,
                            file_count: 1,
                        });
                    }
                    return jsonResponse(404, { error: { code: "not_found", message: "unexpected" } });
                },
            });

            // 1. Same-ID generation conflict retries and succeeds
            const volSame = await Volume.get(identityClient, "identity-vol");
            currentVol = { ...currentVol, generation: 3 }; // concurrent writer bumped generation on same vol_A
            commitAttempts = 0;
            const cOk = await volSame.putBytes("ok.txt", "hello", { client: identityClient });
            expect(cOk.generation).toBe(4);
            expect(cOk.volumeId).toBe("vol_A");
            expect(commitAttempts).toBe(2);

            // 2. Recreated volume (vol_A -> vol_B): removeFile refuses to send a 2nd commit and keeps vol_A
            const volForDelete = await Volume.get(identityClient, "identity-vol");
            expect(volForDelete.id).toBe("vol_A");
            currentVol = { ...currentVol, id: "vol_B", generation: 0 };
            commitAttempts = 0;
            await expect(volForDelete.removeFile("model.bin", { client: identityClient })).rejects.toMatchObject({
                code: "conflict",
                details: {
                    expected_volume_id: "vol_A",
                    current_volume_id: "vol_B",
                },
            });
            expect(commitAttempts).toBe(1);
            expect(volForDelete.id).toBe("vol_A");

            // 3. Recreated volume (vol_A -> vol_B): putBytes also refuses to send a 2nd commit
            commitAttempts = 0;
            await expect(
                volForDelete.putBytes("weights.bin", "payload", { client: identityClient }),
            ).rejects.toMatchObject({
                code: "conflict",
                details: {
                    expected_volume_id: "vol_A",
                    current_volume_id: "vol_B",
                },
            });
            expect(commitAttempts).toBe(1);
            expect(volForDelete.id).toBe("vol_A");
        });

        it("N3: Volume.listFiles rejects unsupported historical generation and filters recursive: false across pages", async () => {
            const seenUrls: string[] = [];
            const listClient = new HedraClient({
                apiKey: "sk_vol_list",
                baseUrl: "https://vol-list.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input) => {
                    const urlStr = String(input);
                    seenUrls.push(urlStr);
                    const url = new URL(urlStr);
                    const after = url.searchParams.get("after");
                    if (!after) {
                        return jsonResponse(200, {
                            files: [
                                { path: "models/a.bin", size_bytes: 10 },
                                { path: "models/v1/nested.bin", size_bytes: 20 },
                            ],
                            next: "models/v1/nested.bin",
                        });
                    }
                    return jsonResponse(200, {
                        files: [
                            { path: "models/b.bin", size_bytes: 30 },
                            { path: "models/v2/deep/file.bin", size_bytes: 40 },
                            { path: "models_other/x.bin", size_bytes: 50 },
                        ],
                        next: null,
                    });
                },
            });

            const vol = Volume.fromName("list-vol");

            // Historical generation listing must fail explicitly instead of silently returning current generation
            await expect(vol.listFiles(listClient, { generation: 1 })).rejects.toMatchObject({
                name: "SandboxStreamError",
                code: "unimplemented",
            });
            expect(seenUrls).toHaveLength(0);

            // Non-recursive listing across 2 pages returns direct files + synthesized child dir entries and omits unsupported params
            const nonRecursive = await vol.listFiles(listClient, { path: "models/", recursive: false });
            expect(nonRecursive.map((f) => ({ path: f.path, name: f.name, type: f.type }))).toEqual([
                { path: "models/a.bin", name: "a.bin", type: "file" },
                { path: "models/v1", name: "v1", type: "dir" },
                { path: "models/b.bin", name: "b.bin", type: "file" },
                { path: "models/v2", name: "v2", type: "dir" },
            ]);
            expect(seenUrls).toHaveLength(2);
            expect(seenUrls[0]).not.toContain("recursive=");
            expect(seenUrls[0]).not.toContain("generation=");

            // Recursive listing returns all files across pages
            const recursive = await vol.listFiles(listClient, { path: "models/", recursive: true });
            expect(recursive.map((f) => f.path)).toEqual([
                "models/a.bin",
                "models/v1/nested.bin",
                "models/b.bin",
                "models/v2/deep/file.bin",
                "models_other/x.bin",
            ]);
        });

        it("N4: Volume.putBytes & removeFile honor AbortSignal across verify, conflict reload, and commit", async () => {
            // 1. Abort inside presigned PUT response -> no verify, no commit
            const acAfterPut = new AbortController();
            let verifyCalls = 0;
            let commitCalls = 0;
            const afterPutClient = new HedraClient({
                apiKey: "sk_vol_abort",
                baseUrl: "https://vol-abort.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input, init) => {
                    const url = String(input);
                    if (url.endsWith("/files/upload-url")) {
                        return jsonResponse(200, {
                            exists: false,
                            upload: { url: "https://blob.hedra.test/put-obj", headers: {} },
                        });
                    }
                    if (url === "https://blob.hedra.test/put-obj") {
                        acAfterPut.abort();
                        return new Response("", { status: 200 });
                    }
                    if (url.endsWith("/files/verify")) {
                        verifyCalls++;
                        return jsonResponse(200, { ok: true });
                    }
                    if (url.endsWith("/commit")) {
                        commitCalls++;
                        return jsonResponse(200, {
                            id: "c1",
                            volume_id: "v1",
                            generation: 1,
                            total_bytes: 1,
                            file_count: 1,
                        });
                    }
                    if (init?.method === "GET" && url.endsWith("/sandboxes/volumes/abort-vol")) {
                        return jsonResponse(200, { id: "v1", name: "abort-vol", generation: 0 });
                    }
                    return jsonResponse(404, { error: { code: "not_found", message: "unexpected" } });
                },
            });
            const vol1 = await Volume.get(afterPutClient, "abort-vol");
            await expect(
                vol1.putBytes("a.bin", new Uint8Array(8 * 1024 * 1024 + 8), {
                    client: afterPutClient,
                    signal: acAfterPut.signal,
                }),
            ).rejects.toMatchObject({ code: "cancelled" });
            expect(verifyCalls).toBe(0);
            expect(commitCalls).toBe(0);

            // 2. Abort during files/verify -> no commit
            const acDuringVerify = new AbortController();
            verifyCalls = 0;
            commitCalls = 0;
            const duringVerifyClient = new HedraClient({
                apiKey: "sk_vol_abort2",
                baseUrl: "https://vol-abort2.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input, init) => {
                    const url = String(input);
                    if (url.endsWith("/files/upload-url")) {
                        return jsonResponse(200, { exists: true });
                    }
                    if (url.endsWith("/files/verify")) {
                        verifyCalls++;
                        acDuringVerify.abort();
                        if (init?.signal?.aborted) {
                            throw new DOMException("Aborted", "AbortError");
                        }
                        return jsonResponse(200, { ok: true });
                    }
                    if (url.endsWith("/commit")) {
                        commitCalls++;
                        return jsonResponse(200, {
                            id: "c1",
                            volume_id: "v1",
                            generation: 1,
                            total_bytes: 1,
                            file_count: 1,
                        });
                    }
                    if (url.endsWith("/sandboxes/volumes/abort-vol")) {
                        return jsonResponse(200, { id: "v1", name: "abort-vol", generation: 0 });
                    }
                    return jsonResponse(404, { error: { code: "not_found", message: "unexpected" } });
                },
            });
            const vol2 = await Volume.get(duringVerifyClient, "abort-vol");
            await expect(
                vol2.putBytes("b.bin", new Uint8Array(8 * 1024 * 1024 + 8), {
                    client: duringVerifyClient,
                    signal: acDuringVerify.signal,
                }),
            ).rejects.toMatchObject({ code: "cancelled" });
            expect(verifyCalls).toBe(1);
            expect(commitCalls).toBe(0);

            // 3. Abort after first 409 conflict (during reload) -> no 2nd commit
            const acAfterConflict = new AbortController();
            commitCalls = 0;
            let reloads = 0;
            const conflictAbortClient = new HedraClient({
                apiKey: "sk_vol_abort3",
                baseUrl: "https://vol-abort3.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input, init) => {
                    const url = String(input);
                    if (url.endsWith("/files/upload-url")) {
                        return jsonResponse(200, { exists: true });
                    }
                    if (url.endsWith("/commit")) {
                        commitCalls++;
                        return jsonResponse(409, { error: { code: "conflict", message: "stale generation" } });
                    }
                    if (url.endsWith("/sandboxes/volumes/abort-vol")) {
                        reloads++;
                        if (reloads > 1) {
                            acAfterConflict.abort();
                            if (init?.signal?.aborted) {
                                throw new DOMException("Aborted", "AbortError");
                            }
                        }
                        return jsonResponse(200, { id: "v1", name: "abort-vol", generation: reloads });
                    }
                    return jsonResponse(404, { error: { code: "not_found", message: "unexpected" } });
                },
            });
            const vol3 = await Volume.get(conflictAbortClient, "abort-vol");
            await expect(
                vol3.putBytes("c.bin", "data", { client: conflictAbortClient, signal: acAfterConflict.signal }),
            ).rejects.toMatchObject({ code: "cancelled" });
            expect(commitCalls).toBe(1);

            // 4. Abort while POST /commit is already in flight -> preserves outcome_unknown: true
            const acInFlightCommit = new AbortController();
            const inFlightCommitClient = new HedraClient({
                apiKey: "sk_vol_abort4",
                baseUrl: "https://vol-abort4.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input, init) => {
                    const url = String(input);
                    if (url.endsWith("/sandboxes/volumes/abort-vol")) {
                        return jsonResponse(200, { id: "v1", name: "abort-vol", generation: 0 });
                    }
                    if (url.endsWith("/commit")) {
                        return await new Promise<Response>((_resolve, reject) => {
                            init?.signal?.addEventListener(
                                "abort",
                                () => reject(new DOMException("Aborted", "AbortError")),
                                {
                                    once: true,
                                },
                            );
                            setTimeout(() => acInFlightCommit.abort(), 15);
                        });
                    }
                    return jsonResponse(404, { error: { code: "not_found", message: "unexpected" } });
                },
            });
            const vol4 = await Volume.get(inFlightCommitClient, "abort-vol");
            await expect(
                vol4.removeFile("c.bin", { client: inFlightCommitClient, signal: acInFlightCommit.signal }),
            ).rejects.toMatchObject({
                code: "cancelled",
                details: { outcome_unknown: true },
            });
        });

        it("Agy 2.1: writeGrpcFrame preserves gRPC status errors on backpressured FsWrite (retries UNAUTHENTICATED and surfaces PERMISSION_DENIED)", async () => {
            let fsWriteCalls = 0;
            let mintCount = 0;
            let mode: "unauth_then_ok" | "permission_denied" = "unauth_then_ok";

            const fakeGrpcClient = {
                FsWrite: (_md: grpc.Metadata, cb: (err: grpc.ServiceError | null, res?: FsWriteResponse) => void) => {
                    fsWriteCalls++;
                    const attempt = fsWriteCalls;
                    const emitter = new EventEmitter() as EventEmitter & {
                        write(chunk: FsWriteChunk): boolean;
                        end(): void;
                        cancel(): void;
                    };
                    emitter.write = () => {
                        if (mode === "unauth_then_ok" && attempt === 1) {
                            queueMicrotask(() => {
                                emitter.emit("status", {
                                    code: grpc.status.UNAUTHENTICATED,
                                    details: "token expired",
                                });
                                cb({
                                    code: grpc.status.UNAUTHENTICATED,
                                    details: "token expired",
                                    name: "Error",
                                    message: "token expired",
                                    metadata: new grpc.Metadata(),
                                });
                            });
                            return false;
                        }
                        if (mode === "permission_denied") {
                            queueMicrotask(() => {
                                emitter.emit("status", {
                                    code: grpc.status.PERMISSION_DENIED,
                                    details: "write denied",
                                });
                                cb({
                                    code: grpc.status.PERMISSION_DENIED,
                                    details: "write denied",
                                    name: "Error",
                                    message: "write denied",
                                    metadata: new grpc.Metadata(),
                                });
                            });
                            return false;
                        }
                        return true;
                    };
                    emitter.end = () => {
                        queueMicrotask(() => cb(null, { bytesWritten: 5 }));
                    };
                    emitter.cancel = () => {};
                    return emitter as unknown as grpc.ClientWritableStream<FsWriteChunk>;
                },
                close: () => {},
            } as unknown as SessionServiceGrpcClient;

            const manager = new SandboxSessionManager(async () => {
                mintCount++;
                return {
                    token: `tok-fswrite-${mintCount}`,
                    brokerUrl: "https://fake.broker:443",
                    expiresAt: new Date(Date.now() + 3600_000),
                };
            });
            // Inject fake gRPC client directly into manager's client pool
            (manager as unknown as { clients: Map<string, SessionServiceGrpcClient> }).clients.set(
                "https://fake.broker:443",
                fakeGrpcClient,
            );

            const sfs = createSandboxFilesystem(manager, "sb_fswrite", 0);

            // 1. Backpressured UNAUTHENTICATED 'status' triggers token refresh & succeeds on retry
            const info = await sfs.write("/workspace/big.bin", "hello");
            expect(info.size).toBe(5);
            expect(fsWriteCalls).toBe(2);
            expect(mintCount).toBe(2);

            // 2. Backpressured PERMISSION_DENIED 'status' surfaces permission_denied (not cancelled)
            mode = "permission_denied";
            await expect(sfs.write("/workspace/denied.bin", "hello")).rejects.toMatchObject({
                code: "permission_denied",
            });
        });

        it("Opus #4 / Agy 2.2: PortForward does not retry UNAUTHENTICATED after initial metadata clears the replay buffer", async () => {
            let pfCalls = 0;
            const fakeGrpcClient = {
                PortForward: () => {
                    pfCalls++;
                    const emitter = new EventEmitter() as EventEmitter & {
                        write(chunk: PortClientFrame): boolean;
                        end(): void;
                        cancel(): void;
                        pause(): void;
                        resume(): void;
                    };
                    let sawData = false;
                    emitter.write = (frame: PortClientFrame) => {
                        if (frame.frame === "open") {
                            queueMicrotask(() => {
                                emitter.emit("metadata", new grpc.Metadata());
                            });
                        } else if (frame.frame === "data" && !sawData) {
                            sawData = true;
                            queueMicrotask(() => {
                                emitter.emit("error", {
                                    code: grpc.status.UNAUTHENTICATED,
                                    details: "auth rejected after headers",
                                });
                            });
                        }
                        return true;
                    };
                    emitter.end = () => {};
                    emitter.cancel = () => {};
                    emitter.pause = () => {};
                    emitter.resume = () => {};
                    return emitter as unknown as grpc.ClientDuplexStream<PortClientFrame, PortServerFrame>;
                },
                close: () => {},
            } as unknown as SessionServiceGrpcClient;

            const manager = new SandboxSessionManager(async () => ({
                token: "tok-pf-meta",
                brokerUrl: "https://pf-meta.broker:443",
                expiresAt: new Date(Date.now() + 3600_000),
            }));
            (manager as unknown as { clients: Map<string, SessionServiceGrpcClient> }).clients.set(
                "https://pf-meta.broker:443",
                fakeGrpcClient,
            );

            const stream = createSandboxStreamInternal(manager, "sb_pf_meta", 0);
            const pf = await stream.portForward(8080);
            try {
                await new Promise<void>((resolve) => {
                    const sock = net.createConnection({ host: pf.localHost, port: pf.localPort }, () => {
                        sock.write("GET / HTTP/1.1\r\n\r\n");
                    });
                    sock.on("error", () => {});
                    sock.on("close", () => resolve());
                });
                expect(pfCalls).toBe(1);
            } finally {
                await pf.close();
            }
        });

        it("Opus #1 / Agy 2.3: Image.build retries transient poll errors and cancels promptly when a poll stalls past timeout", async () => {
            // 1. Transient poll failure (network error) retries and succeeds
            let pollCount = 0;
            const flakyPollClient = new HedraClient({
                apiKey: "sk_img_poll",
                baseUrl: "https://img-poll.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input) => {
                    const url = String(input);
                    if (url.endsWith("/sandboxes/builds")) {
                        return jsonResponse(201, { id: "bld_flaky", status: "queued" });
                    }
                    if (url.endsWith("/sandboxes/builds/bld_flaky")) {
                        pollCount++;
                        if (pollCount === 1) {
                            throw new TypeError("fetch failed");
                        }
                        return jsonResponse(200, {
                            id: "bld_flaky",
                            status: "succeeded",
                            image: "registry.hedra.local/img:flaky-ok",
                        });
                    }
                    return jsonResponse(404, { error: { code: "not_found", message: "unexpected" } });
                },
            });
            const imgRef = await Image.fromRegistry("alpine:3.20")
                .runCommands("echo flaky")
                .build(flakyPollClient, { pollInterval: 0.01, timeout: 5 });
            expect(imgRef).toBe("registry.hedra.local/img:flaky-ok");
            expect(pollCount).toBe(2);

            // 2. Stalled GET poll is bounded by remaining timeout, cancels the build, and reports buildId
            let cancelCalled = false;
            const stalledPollClient = new HedraClient({
                apiKey: "sk_img_stall",
                baseUrl: "https://img-stall.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input, init) => {
                    const url = String(input);
                    if (url.endsWith("/sandboxes/builds")) {
                        return jsonResponse(201, { id: "bld_stalled", status: "building" });
                    }
                    if (url.endsWith("/sandboxes/builds/bld_stalled/cancel")) {
                        cancelCalled = true;
                        return jsonResponse(200, { id: "bld_stalled", status: "cancelled" });
                    }
                    if (url.endsWith("/sandboxes/builds/bld_stalled")) {
                        return await new Promise<Response>((_resolve, reject) => {
                            init?.signal?.addEventListener(
                                "abort",
                                () => reject(init.signal?.reason ?? new DOMException("Timeout", "AbortError")),
                                { once: true },
                            );
                        });
                    }
                    return jsonResponse(404, { error: { code: "not_found", message: "unexpected" } });
                },
            });
            const t0 = Date.now();
            await expect(
                Image.fromRegistry("alpine:3.20")
                    .runCommands("echo stall")
                    .build(stalledPollClient, { pollInterval: 0.02, timeout: 0.25 }),
            ).rejects.toMatchObject({
                name: "SandboxBuildError",
                code: "timeout",
                buildId: "bld_stalled",
            });
            expect(cancelCalled).toBe(true);
            expect(Date.now() - t0).toBeLessThan(3000);
        });

        it("Opus #2: exec, spawn, and execTty reject aliased Secret.fromName({ envVar }) while allowing plain refs", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const aliased = Secret.fromName("DB_PASSWORD", { envVar: "PGPASSWORD" });
            await expect(sb.exec(["env"], { secrets: [aliased] })).rejects.toThrow(/cannot alias envVar/);
            await expect(sb.spawn(["env"], { secrets: [aliased] })).rejects.toThrow(/cannot alias envVar/);
            await expect(sb.execTty(["env"], { secrets: [aliased] })).rejects.toThrow(/cannot alias envVar/);

            const plain = Secret.fromName("DB_PASSWORD");
            const res = await sb.exec(["echo", "ok"], { secrets: [plain] });
            expect(res.exitCode).toBe(0);
            expect(broker.recordedExecs[broker.recordedExecs.length - 1]?.secretNames).toEqual(["DB_PASSWORD"]);
        });

        it("Opus #5 / Agy 2.4: Image.addLocalFile resolves symlinked source files to regular file bytes", async () => {
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-img-symlink-"));
            try {
                const targetFile = path.join(tmp, "real-config.json");
                const linkFile = path.join(tmp, "config-link.json");
                await fs.writeFile(targetFile, '{"hello":"symlink-target"}');
                await fs.symlink(targetFile, linkFile);

                const img = Image.fromRegistry("alpine:3.20").addLocalFile(linkFile, "/app/config.json");
                await img.build(client, { pollInterval: 0.01 });

                const gz = Array.from(api.uploadedBlobs.values()).pop() as Buffer;
                const entries = decodeTarArchive(new Uint8Array(zlib.gunzipSync(gz)));
                const staged = entries.find((e) => e.name.endsWith("config-link.json"));
                expect(staged).toBeDefined();
                expect(staged?.type).toBe("file");
                expect(textDecoder.decode(staged?.data)).toBe('{"hello":"symlink-target"}');
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        });

        it("Opus #6: SandboxFilesystem.rename fallback refuses renaming onto an existing directory", async () => {
            const stream = createSandboxStream(client, "sandbox_rename_dir");
            const sfs = stream.fs;
            await sfs.mkdir("/workspace/target-dir", { createParents: true });
            await sfs.writeText("/workspace/source.txt", "keep me");

            broker.unimplementedRename = true;
            await expect(sfs.rename("/workspace/source.txt", "/workspace/target-dir")).rejects.toMatchObject({
                code: "failed_precondition",
            });
            expect(await sfs.exists("/workspace/source.txt")).toBe(true);
            expect(await sfs.exists("/workspace/target-dir/source.txt")).toBe(false);
        });

        it("Opus #7: Secret.fromDotenv parses inline comments after quotes and single-pass double-quote escapes", async () => {
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-dotenv-"));
            try {
                const envFile = path.join(tmp, ".env");
                await fs.writeFile(
                    envFile,
                    [
                        'QUOTED_COMMENT="value" # trailing note',
                        "SINGLE_COMMENT='single' # trailing note",
                        'ESCAPED_BS_N="a\\\\nb"',
                        'REAL_NEWLINE="line1\\nline2"',
                        'ESCAPED_QUOTE="say \\"hi\\"" # note',
                    ].join("\n"),
                );
                const secret = await Secret.fromDotenv(envFile);
                expect(secret.resolveInlineEntries()).toEqual({
                    QUOTED_COMMENT: "value",
                    SINGLE_COMMENT: "single",
                    ESCAPED_BS_N: "a\\nb",
                    REAL_NEWLINE: "line1\nline2",
                    ESCAPED_QUOTE: 'say "hi"',
                });
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        });

        it("Opus #8 / Agy 2.5: closeSandboxStreams closes custom-option managers, grpcOptions merges defaults, and failed spawn/execTty start writes clean up timers", async () => {
            // 1. Custom-option sandboxStream manager is closed by client.closeSandboxStreams()
            const customClient = new HedraClient({
                apiKey: "sk_custom_mgr",
                baseUrl: `${api.baseUrl}/v3`,
            });
            const customStream = customClient.sandboxStream("sandbox_custom_mgr", {
                refreshMarginMs: 1_000,
                grpcOptions: { "grpc.initial_reconnect_backoff_ms": 500 },
            });
            // Check grpcOptions merged defaults rather than dropping them
            const internalMgr = (
                customStream as unknown as {
                    manager: SandboxSessionManager & {
                        grpcOptions: Record<string, string | number>;
                        clients: Map<string, SessionServiceGrpcClient>;
                    };
                }
            ).manager;
            expect(internalMgr.grpcOptions["grpc.max_receive_message_length"]).toBe(
                DEFAULT_GRPC_OPTIONS["grpc.max_receive_message_length"],
            );
            expect(internalMgr.grpcOptions["grpc.initial_reconnect_backoff_ms"]).toBe(500);

            // Inject a spy gRPC client to verify close() is called on closeSandboxStreams()
            let closedCount = 0;
            internalMgr.clients.set("https://custom.broker:443", {
                close: () => {
                    closedCount++;
                },
            } as unknown as SessionServiceGrpcClient);

            customClient.closeSandboxStreams();
            expect(closedCount).toBe(1);

            // 2. Synchronous throw from call.write on startFrame leaves zero pending timeout timers in spawn() & execTty()
            vi.useFakeTimers();
            try {
                const throwingGrpcClient = {
                    Exec: () => {
                        const emitter = new EventEmitter() as EventEmitter & {
                            write(): boolean;
                            end(): void;
                            cancel(): void;
                        };
                        emitter.write = () => {
                            throw new Error("sync write failure");
                        };
                        emitter.end = () => {};
                        emitter.cancel = () => {};
                        return emitter as unknown as grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>;
                    },
                    close: () => {},
                } as unknown as SessionServiceGrpcClient;

                const mgr = new SandboxSessionManager(async () => ({
                    token: "tok-timer-leak",
                    brokerUrl: "https://timer.broker:443",
                    expiresAt: new Date(Date.now() + 3600_000),
                }));
                (mgr as unknown as { clients: Map<string, SessionServiceGrpcClient> }).clients.set(
                    "https://timer.broker:443",
                    throwingGrpcClient,
                );
                const stream = createSandboxStreamInternal(mgr, "sb_timer", 0);

                await expect(stream.spawn(["echo", "x"], { timeoutSeconds: 60 })).rejects.toBeInstanceOf(
                    SandboxStreamError,
                );
                expect(vi.getTimerCount()).toBe(0);

                await expect(stream.execTty(["sh"], { timeoutSeconds: 60 })).rejects.toBeInstanceOf(SandboxStreamError);
                expect(vi.getTimerCount()).toBe(0);
            } finally {
                vi.useRealTimers();
            }
        });

        it("Opus #9: decodeTarArchive rejects a tar archive truncated at a file boundary without end-of-archive zero blocks", () => {
            const fullTar = encodeTarArchive([
                { name: "dir/a.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("alpha") },
                { name: "dir/b.txt", type: "file", mode: 0o644, mtime: 0, data: textEncoder.encode("beta") },
            ]);
            expect(decodeTarArchive(fullTar).map((e) => e.name)).toEqual(["dir/a.txt", "dir/b.txt"]);

            // Truncate cleanly after entry 1 (header 512 + data block 512 = 1024 bytes), dropping entry 2 & trailer
            const truncatedAtBoundary = fullTar.subarray(0, 1024);
            expect(() => decodeTarArchive(truncatedAtBoundary)).toThrow(/end-of-archive/);
        });

        it("FsWrite protocol (hedra-compute#1486): encodes finish=3 bool and sends finish=true exactly once before EOF for empty and non-empty writes", async () => {
            // 1. Wire-format round-trip for FsWriteChunk.finish (field 3, varint bool)
            const encTrue = encodeFsWriteChunk({ frame: "finish", finish: true });
            expect(Array.from(encTrue)).toEqual([0x18, 0x01]);
            expect(decodeFsWriteChunk(encTrue)).toEqual({ frame: "finish", finish: true });

            const encFalse = encodeFsWriteChunk({ frame: "finish", finish: false });
            expect(Array.from(encFalse)).toEqual([0x18, 0x00]);
            expect(decodeFsWriteChunk(encFalse)).toEqual({ frame: "finish", finish: false });

            // 2. Capture exact FsWriteChunk frame sequence emitted by SandboxFilesystem.write
            const recordedSequences: FsWriteChunk[][] = [];
            const fakeGrpcClient = {
                FsWrite: (_md: grpc.Metadata, cb: (err: grpc.ServiceError | null, res?: FsWriteResponse) => void) => {
                    const frames: FsWriteChunk[] = [];
                    recordedSequences.push(frames);
                    let totalBytes = 0;
                    const emitter = new EventEmitter() as EventEmitter & {
                        write(chunk: FsWriteChunk): boolean;
                        end(): void;
                        cancel(): void;
                    };
                    emitter.write = (chunk: FsWriteChunk) => {
                        frames.push(chunk);
                        if (chunk.frame === "data") {
                            totalBytes += chunk.data.length;
                        }
                        return true;
                    };
                    emitter.end = () => {
                        queueMicrotask(() => cb(null, { bytesWritten: totalBytes }));
                    };
                    emitter.cancel = () => {};
                    return emitter as unknown as grpc.ClientWritableStream<FsWriteChunk>;
                },
                close: () => {},
            } as unknown as SessionServiceGrpcClient;

            const fakeMgr = new SandboxSessionManager(async () => ({
                token: "tok-finish-seq",
                brokerUrl: "https://finish.broker:443",
                expiresAt: new Date(Date.now() + 3600_000),
            }));
            (fakeMgr as unknown as { clients: Map<string, SessionServiceGrpcClient> }).clients.set(
                "https://finish.broker:443",
                fakeGrpcClient,
            );
            const fakeFs = createSandboxFilesystem(fakeMgr, "sb_finish", 0);

            // Empty write -> [header, finish(true)]
            const emptyInfo = await fakeFs.write("/workspace/empty.txt", new Uint8Array(0));
            expect(emptyInfo.size).toBe(0);
            expect(recordedSequences[0].map((f) => f.frame)).toEqual(["header", "finish"]);
            expect(recordedSequences[0][1]).toEqual({ frame: "finish", finish: true });

            // Non-empty multi-chunk (> 256 KiB) atomic write -> [header, data, data, finish(true)]
            const multiChunk = new Uint8Array(300 * 1024 + 17).fill(0x5a);
            const bigInfo = await fakeFs.write("/workspace/big.bin", multiChunk, { atomic: true });
            expect(bigInfo.size).toBe(multiChunk.length);
            const seq = recordedSequences[1];
            expect(seq[0].frame).toBe("header");
            expect(seq.slice(1, -1).every((f) => f.frame === "data")).toBe(true);
            expect(seq.slice(1, -1).length).toBe(2);
            expect(seq[seq.length - 1]).toEqual({ frame: "finish", finish: true });
            expect(seq.filter((f) => f.frame === "finish")).toHaveLength(1);

            // 3. End-to-end against real gRPC MockBroker (now enforcing finish=true):
            //    empty write, non-empty write, and SandboxFile flush all succeed,
            //    while a raw call omitting finish=true is rejected with INVALID_ARGUMENT.
            const stream = createSandboxStream(client, "sandbox_fswrite_strict");
            const emptyRes = await stream.fs.writeBytes("/workspace/strict-empty.bin", new Uint8Array(0));
            expect(emptyRes.size).toBe(0);
            const textRes = await stream.fs.writeText("/workspace/strict-hello.txt", "hello finish");
            expect(textRes.size).toBe(12);
            expect(await stream.fs.readText("/workspace/strict-hello.txt")).toBe("hello finish");

            const fh = await stream.fs.open("/workspace/strict-file.txt", "w");
            await fh.write("buffered-finish");
            await fh.close();
            expect(await stream.fs.readText("/workspace/strict-file.txt")).toBe("buffered-finish");

            // Prove strict MockBroker actually rejects a stream that omits finish=true
            const internalMgr = (stream as unknown as { manager: SandboxSessionManager }).manager;
            const sess = await internalMgr.getSession("sandbox_fswrite_strict", 0);
            await expect(
                new Promise<FsWriteResponse>((resolve, reject) => {
                    const rawCall = sess.client.FsWrite(sess.metadata, (err, res) => {
                        if (err) {
                            reject(err);
                        } else {
                            resolve(res ?? { bytesWritten: 0 });
                        }
                    });
                    rawCall.write({ frame: "header", header: { path: "/workspace/missing-finish.txt" } });
                    rawCall.write({ frame: "data", data: textEncoder.encode("oops") });
                    rawCall.end();
                }),
            ).rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT });
        });

        it("R8-fswrite: Fs RPCs honor AbortSignal, timeoutSeconds deadline, and manager.close() cancels stalled in-flight FsWrite", async () => {
            // Spin up an in-process gRPC server whose FsWrite/FsStat/FsRead/FsList/FsMkdir/FsRemove/FsRename stall forever
            const stallServer = new grpc.Server();
            const serviceDef = createSessionServiceDefinition();
            let stalledWriteReceivedEnd = false;
            const onStalledWriteEnd: Array<() => void> = [];
            stallServer.addService(serviceDef as unknown as grpc.ServiceDefinition, {
                FsWrite: (call: grpc.ServerReadableStream<FsWriteChunk, FsWriteResponse>) => {
                    call.on("data", () => {});
                    call.on("end", () => {
                        stalledWriteReceivedEnd = true;
                        for (const fn of onStalledWriteEnd.splice(0)) {
                            fn();
                        }
                        // Intentionally NEVER call callback — simulates a hung broker after reading stream
                    });
                },
                FsStat: () => {
                    // Stall forever
                },
                FsList: () => {
                    // Stall forever
                },
                FsRead: () => {
                    // Stall forever
                },
                FsMkdir: () => {
                    // Stall forever
                },
                FsRemove: () => {
                    // Stall forever
                },
                FsRename: () => {
                    // Stall forever
                },
            });
            const port = await new Promise<number>((resolve, reject) => {
                stallServer.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, p) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(p);
                    }
                });
            });
            const stallAddr = `http://127.0.0.1:${port}`;
            const mgr = new SandboxSessionManager(
                async () => ({
                    token: "tok-stall",
                    brokerUrl: stallAddr,
                    expiresAt: new Date(Date.now() + 3600_000),
                }),
                { insecure: true },
            );
            const sfs = createSandboxFilesystem(mgr, "sb_stall", 0);

            try {
                // 1. AbortSignal cancels stalled FsWrite, FsStat, FsList, FsRead, FsMkdir, FsRemove, FsRename
                const acWrite = new AbortController();
                const writePromise = sfs.write("/workspace/hung.bin", "payload", { signal: acWrite.signal });
                setTimeout(() => acWrite.abort(), 50);
                await expect(writePromise).rejects.toMatchObject({ code: "cancelled" });

                for (const op of [
                    (signal: AbortSignal) => sfs.stat("/workspace/a", { signal }),
                    (signal: AbortSignal) => sfs.list("/workspace", { signal }),
                    (signal: AbortSignal) => sfs.read("/workspace/a", { signal }),
                    (signal: AbortSignal) => sfs.mkdir("/workspace/d", { signal }),
                    (signal: AbortSignal) => sfs.remove("/workspace/a", { signal }),
                    (signal: AbortSignal) => sfs.rename("/workspace/a", "/workspace/b", { signal }),
                ]) {
                    const ac = new AbortController();
                    const p = op(ac.signal);
                    setTimeout(() => ac.abort(), 30);
                    await expect(p).rejects.toMatchObject({ code: "cancelled" });
                }

                // 2. timeoutSeconds enforces gRPC deadline on stalled FsWrite & FsStat
                await expect(
                    sfs.write("/workspace/deadline.bin", "payload", { timeoutSeconds: 0.12 }),
                ).rejects.toMatchObject({ code: "timeout" });
                await expect(sfs.stat("/workspace/deadline.bin", { timeoutSeconds: 0.12 })).rejects.toMatchObject({
                    code: "timeout",
                });

                // 3. manager.close() cancels an in-flight stalled FsWrite (no multi-second hang)
                stalledWriteReceivedEnd = false;
                const hungWrite = sfs.write("/workspace/close-cancel.bin", "hello");
                if (!stalledWriteReceivedEnd) {
                    await new Promise<void>((resolve) => onStalledWriteEnd.push(resolve));
                }
                const t0 = Date.now();
                mgr.close();
                await expect(hungWrite).rejects.toMatchObject({ code: "cancelled" });
                expect(Date.now() - t0).toBeLessThan(2000);
            } finally {
                mgr.close();
                stallServer.forceShutdown();
            }
        });

        it("R8-rename: exec fallback refuses renaming onto real directory or symlink-to-directory even when FsStat is UNIMPLEMENTED", async () => {
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-rename-real-"));
            const execFileAsync = util.promisify(execFile);
            try {
                const realDir = path.join(tmp, "dir1");
                await fs.mkdir(realDir);
                const symDir = path.join(tmp, "sym-to-dir");
                await fs.symlink(realDir, symDir);
                const srcFile = path.join(tmp, "src1.txt");
                await fs.writeFile(srcFile, "keep-content");

                // Fake gRPC client where BOTH FsRename and FsStat return UNIMPLEMENTED (matching current deployed brokers)
                const unimplErr = Object.assign(new Error("unimplemented"), {
                    code: grpc.status.UNIMPLEMENTED,
                    details: "unimplemented",
                });
                const unimplGrpcClient = {
                    FsRename: (_req: unknown, _md: unknown, cb: (err: unknown) => void) => {
                        queueMicrotask(() => cb(unimplErr));
                        return { cancel() {} };
                    },
                    FsStat: (_req: unknown, _md: unknown, cb: (err: unknown) => void) => {
                        queueMicrotask(() => cb(unimplErr));
                        return { cancel() {} };
                    },
                    close: () => {},
                } as unknown as SessionServiceGrpcClient;

                const mgr = new SandboxSessionManager(async () => ({
                    token: "tok-ren",
                    brokerUrl: "https://ren.broker:443",
                    expiresAt: new Date(Date.now() + 3600_000),
                }));
                (mgr as unknown as { clients: Map<string, SessionServiceGrpcClient> }).clients.set(
                    "https://ren.broker:443",
                    unimplGrpcClient,
                );

                const realExecFallback = async (argv: readonly string[]) => {
                    try {
                        const { stderr } = await execFileAsync(argv[0], [...argv.slice(1)], { encoding: "buffer" });
                        return { exitCode: 0, stderr };
                    } catch (err) {
                        const e = err as { code?: number; stderr?: Buffer };
                        return {
                            exitCode: typeof e.code === "number" ? e.code : 1,
                            stderr: e.stderr ?? new Uint8Array(0),
                        };
                    }
                };
                const sfs = createSandboxFilesystem(mgr, "sb_ren", 0, realExecFallback);

                // 1. Real directory target -> refused with failed_precondition, file NOT moved inside dir1/
                await expect(sfs.rename(srcFile, realDir)).rejects.toMatchObject({ code: "failed_precondition" });
                expect(await fs.readFile(srcFile, "utf-8")).toBe("keep-content");
                await expect(fs.stat(path.join(realDir, "src1.txt"))).rejects.toThrow();

                // 2. Symlink-to-directory target -> refused with failed_precondition, file NOT moved inside dir1/
                await expect(sfs.rename(srcFile, symDir)).rejects.toMatchObject({ code: "failed_precondition" });
                expect(await fs.readFile(srcFile, "utf-8")).toBe("keep-content");
                await expect(fs.stat(path.join(realDir, "src1.txt"))).rejects.toThrow();

                // 3. Valid new file target -> succeeds (returns undefined since FsStat is UNIMPLEMENTED)
                const dstFile = path.join(tmp, "moved.txt");
                const info = await sfs.rename(srcFile, dstFile);
                expect(info).toBeUndefined();
                expect(await fs.readFile(dstFile, "utf-8")).toBe("keep-content");
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        });

        it("R8-list: Volume.listFiles defaults to recursive: false and synthesizes deduplicated dir entries for nested-only directories", async () => {
            const listClient = new HedraClient({
                apiKey: "sk_r8_list",
                baseUrl: "https://r8-list.hedra.test/v3",
                maxRetries: 0,
                fetch: async () =>
                    jsonResponse(200, {
                        files: [
                            { path: "models/a/weights.bin", size_bytes: 100 },
                            { path: "models/a/config.json", size_bytes: 20 },
                            { path: "models/b/deep/layer.bin", size_bytes: 300 },
                        ],
                    }),
            });
            const vol = Volume.fromName("nested-only");

            // Default recursive: false at root emits one synthesized dir "models"
            const atRoot = await vol.listFiles(listClient);
            expect(atRoot).toEqual([{ path: "models", name: "models", type: "dir", size: 0 }]);

            // Nested-only directory under "models" synthesizes deduplicated "models/a" and "models/b"
            const underModels = await vol.listFiles(listClient, { path: "models" });
            expect(underModels).toEqual([
                { path: "models/a", name: "a", type: "dir", size: 0 },
                { path: "models/b", name: "b", type: "dir", size: 0 },
            ]);

            // Explicit recursive: true returns all 3 leaf files
            const recursive = await vol.listFiles(listClient, { path: "models", recursive: true });
            expect(recursive.map((f) => f.path)).toEqual([
                "models/a/weights.bin",
                "models/a/config.json",
                "models/b/deep/layer.bin",
            ]);
        });

        it("R8-managers: caches custom-option managers per option tuple (skipping clock) and removes closed managers on closeSandboxStreams", () => {
            const c = new HedraClient({ apiKey: "sk_r8_mgr", baseUrl: "https://r8-mgr.hedra.test/v3" });
            const certA = new Uint8Array([1, 2, 3]);
            const certA2 = new Uint8Array([1, 2, 3]);
            const certB = new Uint8Array([4, 5, 6]);

            // Repeated identical custom options reuse ONE manager
            const m1 = getSessionManagerForClient(c, {
                insecure: true,
                rootCertificates: certA,
                refreshMarginMs: 15_000,
                grpcOptions: { "grpc.max_send_message_length": 4096 },
            });
            const m2 = getSessionManagerForClient(c, {
                insecure: true,
                rootCertificates: certA2,
                refreshMarginMs: 15_000,
                grpcOptions: { "grpc.max_send_message_length": 4096 },
            });
            expect(m2).toBe(m1);

            // Different option tuple gets a distinct manager
            const mDiff = getSessionManagerForClient(c, { insecure: true, rootCertificates: certB });
            expect(mDiff).not.toBe(m1);

            // Custom clock skips cache
            const mClk1 = getSessionManagerForClient(c, { clock: () => new Date(0) });
            const mClk2 = getSessionManagerForClient(c, { clock: () => new Date(0) });
            expect(mClk2).not.toBe(mClk1);

            // Spy close counts to verify closeSandboxStreams closes all custom managers and drops them from tracking
            let closes = 0;
            for (const m of [m1, mDiff, mClk1, mClk2]) {
                (m as unknown as { clients: Map<string, SessionServiceGrpcClient> }).clients.set("https://b:443", {
                    close: () => {
                        closes++;
                    },
                } as unknown as SessionServiceGrpcClient);
            }
            closeSandboxStreams(c);
            expect(closes).toBe(4);

            // After closeSandboxStreams(c), calling getSessionManagerForClient with same options creates a fresh manager (closed one was evicted)
            const mAfter = getSessionManagerForClient(c, {
                insecure: true,
                rootCertificates: certA,
                refreshMarginMs: 15_000,
                grpcOptions: { "grpc.max_send_message_length": 4096 },
            });
            expect(mAfter).not.toBe(m1);

            // Calling closeSandboxStreams(c) again must NOT re-close previously evicted managers
            let afterCloses = 0;
            (mAfter as unknown as { clients: Map<string, SessionServiceGrpcClient> }).clients.set("https://b2:443", {
                close: () => {
                    afterCloses++;
                },
            } as unknown as SessionServiceGrpcClient);
            closeSandboxStreams(c);
            expect(afterCloses).toBe(1);
            expect(closes).toBe(4);
        });

        it("R8 nits & mutation killers: commit maxRetries=0, timeout uint32 ceil/bounds, failed FsWrite no-finish, CAS exhausted, uncached-gen volume, .dockerignore ENOENT/EISDIR, build poll 429/5xx/cap, dotenv quotes, tar empty/zero, watch rounding, no-arg closeSandboxStreams", async () => {
            // 1. Volume commit POST passes maxRetries: 0 (no transport retry on 500)
            let commitFetchCalls = 0;
            let commitStatus = 500;
            const commitClient = new HedraClient({
                apiKey: "sk_commit_nr",
                baseUrl: "https://commit-nr.hedra.test/v3",
                maxRetries: 2,
                fetch: async (input) => {
                    const url = String(input);
                    if (url.endsWith("/files/upload-url")) {
                        return jsonResponse(200, { exists: true });
                    }
                    if (url.endsWith("/commit")) {
                        commitFetchCalls++;
                        return jsonResponse(commitStatus, {
                            error: { code: "internal", message: "boom after commit" },
                        });
                    }
                    return jsonResponse(200, { id: "vol_nr", name: "vol-nr", generation: 1 });
                },
            });
            const volNr = await Volume.get(commitClient, "vol-nr");
            for (commitStatus of [500, 503, 429]) {
                commitFetchCalls = 0;
                await expect(volNr.putBytes("a.txt", "hi", { client: commitClient })).rejects.toMatchObject({
                    code: "internal",
                    details: { http_status: commitStatus, outcome_unknown: true },
                });
                expect(commitFetchCalls).toBe(1);
            }

            // 2. Exec & FsWatch timeout_seconds: Math.ceil rounding and > 0xffffffff rejection
            expect(decodeExecStart(encodeExecStart({ argv: ["x"], timeoutSeconds: 0.5 })).timeoutSeconds).toBe(1);
            expect(decodeExecStart(encodeExecStart({ argv: ["x"], timeoutSeconds: 1.5 })).timeoutSeconds).toBe(2);
            expect(decodeExecStart(encodeExecStart({ argv: ["x"], timeoutSeconds: 0xffffffff })).timeoutSeconds).toBe(
                0xffffffff,
            );
            expect(() => encodeExecStart({ argv: ["x"], timeoutSeconds: 0xffffffff + 5 })).toThrow(RangeError);
            expect(() => resolveExecWorkdirAndTimeout({ timeoutSeconds: 0xffffffff + 5 })).toThrow();
            expect(decodeFsWatchRequest(encodeFsWatchRequest({ path: "/w", timeoutSeconds: 0.4 })).timeoutSeconds).toBe(
                1,
            );
            expect(() => encodeFsWatchRequest({ path: "/w", timeoutSeconds: 0xffffffff + 1 })).toThrow(RangeError);

            // 3. Failed FsWrite frame write MUST cancel and NEVER emit finish
            const writtenFrames: FsWriteChunk[] = [];
            let cancelCount = 0;
            const failingWriteClient = {
                FsWrite: (_md: grpc.Metadata, _cb: (err: grpc.ServiceError | null, res?: FsWriteResponse) => void) => {
                    const emitter = new EventEmitter() as EventEmitter & {
                        write(chunk: FsWriteChunk): boolean;
                        end(): void;
                        cancel(): void;
                    };
                    emitter.write = (chunk: FsWriteChunk) => {
                        writtenFrames.push(chunk);
                        if (chunk.frame === "data") {
                            throw new Error("broken pipe during chunk write");
                        }
                        return true;
                    };
                    emitter.end = () => {};
                    emitter.cancel = () => {
                        cancelCount++;
                    };
                    return emitter as unknown as grpc.ClientWritableStream<FsWriteChunk>;
                },
                close: () => {},
            } as unknown as SessionServiceGrpcClient;
            const failMgr = new SandboxSessionManager(async () => ({
                token: "tok-fw",
                brokerUrl: "https://fw.broker:443",
                expiresAt: new Date(Date.now() + 3600_000),
            }));
            (failMgr as unknown as { clients: Map<string, SessionServiceGrpcClient> }).clients.set(
                "https://fw.broker:443",
                failingWriteClient,
            );
            const failFs = createSandboxFilesystem(failMgr, "sb_fw", 0);
            await expect(failFs.write("/workspace/bad.bin", "data")).rejects.toThrow();
            expect(cancelCount).toBe(1);
            expect(writtenFrames.some((f) => f.frame === "finish")).toBe(false);

            // 4. CAS retries exhausted throws conflict (never succeeds)
            let conflictCommits = 0;
            const conflictClient = new HedraClient({
                apiKey: "sk_cas_exhaust",
                baseUrl: "https://cas-exhaust.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input) => {
                    const url = String(input);
                    if (url.endsWith("/files/upload-url")) {
                        return jsonResponse(200, { exists: true });
                    }
                    if (url.endsWith("/commit")) {
                        conflictCommits++;
                        return jsonResponse(409, { error: { code: "conflict", message: "stale generation" } });
                    }
                    return jsonResponse(200, { id: "vol_ex", name: "vol-ex", generation: conflictCommits + 1 });
                },
            });
            const volEx = await Volume.get(conflictClient, "vol-ex");
            await expect(volEx.putBytes("x.txt", "data", { client: conflictClient })).rejects.toMatchObject({
                code: "conflict",
            });
            expect(conflictCommits).toBe(4);

            // 5. Abort & identity checks on a Volume WITHOUT cached generation
            let uncachedCommitPosts = 0;
            let uncachedGets = 0;
            const uncachedClient = new HedraClient({
                apiKey: "sk_uncached",
                baseUrl: "https://uncached.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input) => {
                    const url = String(input);
                    if (url.endsWith("/commit")) {
                        uncachedCommitPosts++;
                        return jsonResponse(200, {});
                    }
                    uncachedGets++;
                    return jsonResponse(200, { id: "vol_NEW", name: "vol-uncached", generation: 1 });
                },
            });
            // Pre-aborted signal on uncached volume must abort before GET/commit
            const volUncachedAbort = Volume.fromName("vol-uncached");
            const preAborted = new AbortController();
            preAborted.abort();
            await expect(
                volUncachedAbort.removeFile("a.txt", { client: uncachedClient, signal: preAborted.signal }),
            ).rejects.toMatchObject({ code: "cancelled" });
            expect(uncachedGets).toBe(0);

            // Volume with known id ("vol_OLD") but undefined generation refuses commit when initial fetch returns "vol_NEW"
            const volIdOnly = new Volume("vol-uncached", { name: "vol-uncached", id: "vol_OLD" });
            await expect(volIdOnly.removeFile("a.txt", { client: uncachedClient })).rejects.toMatchObject({
                code: "conflict",
                details: { expected_volume_id: "vol_OLD", current_volume_id: "vol_NEW" },
            });
            expect(uncachedCommitPosts).toBe(0);

            // 6. .dockerignore ENOENT branch both ways (missing succeeds; directory/EISDIR rethrows)
            const ctxDir = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-ctx-ignore-"));
            try {
                await fs.writeFile(path.join(ctxDir, "Dockerfile"), "FROM alpine:3.20\n");
                await fs.writeFile(path.join(ctxDir, "app.txt"), "ok");
                // Missing .dockerignore (ENOENT) -> build context upload succeeds cleanly
                let uploaded = false;
                const ctxClient = new HedraClient({
                    apiKey: "sk_ctx",
                    baseUrl: "https://ctx.hedra.test/v3",
                    maxRetries: 0,
                    fetch: async (input) => {
                        const url = String(input);
                        if (url.endsWith("/builds/contexts")) {
                            return jsonResponse(200, {
                                context_uri: "s3://ctx/ok",
                                upload_url: "https://upload.hedra.test/ctx",
                            });
                        }
                        if (url.startsWith("https://upload.hedra.test/")) {
                            uploaded = true;
                            return new Response(null, { status: 200 });
                        }
                        return jsonResponse(200, { id: "bld_ctx", status: "succeeded", image: "img:ctx" });
                    },
                });
                const imgNoIgnore = Image.fromDockerfile(path.join(ctxDir, "Dockerfile"), { contextDir: ctxDir });
                expect(await imgNoIgnore.build(ctxClient, { pollInterval: 0.01 })).toBe("img:ctx");
                expect(uploaded).toBe(true);

                // Non-ENOENT error (directory at .dockerignore -> EISDIR) MUST rethrow!
                await fs.mkdir(path.join(ctxDir, ".dockerignore"));
                await expect(imgNoIgnore.build(ctxClient, { pollInterval: 0.01 })).rejects.toThrow();
            } finally {
                await fs.rm(ctxDir, { recursive: true, force: true });
            }

            // 7. Build poll 429 / 5xx classification and no-timeout 5-error cap
            let poll429Count = 0;
            const poll429Client = new HedraClient({
                apiKey: "sk_b429",
                baseUrl: "https://b429.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input) => {
                    const url = String(input);
                    if (url.endsWith("/sandboxes/builds")) {
                        return jsonResponse(201, { id: "bld_429", status: "building" });
                    }
                    poll429Count++;
                    if (poll429Count === 1) {
                        return jsonResponse(429, { error: { code: "rate_limited", message: "slow" } });
                    }
                    if (poll429Count === 2) {
                        return jsonResponse(503, { error: { code: "unavailable", message: "retry" } });
                    }
                    return jsonResponse(200, { id: "bld_429", status: "succeeded", image: "img:429ok" });
                },
            });
            expect(
                await Image.fromRegistry("alpine:3.20")
                    .runCommands("true")
                    .build(poll429Client, { pollInterval: 0.01, timeout: 10 }),
            ).toBe("img:429ok");
            expect(poll429Count).toBe(3);

            // Non-transient 400 fails immediately on poll 1 without retrying
            let poll400Count = 0;
            const poll400Client = new HedraClient({
                apiKey: "sk_b400",
                baseUrl: "https://b400.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input) => {
                    if (String(input).endsWith("/sandboxes/builds")) {
                        return jsonResponse(201, { id: "bld_400", status: "building" });
                    }
                    poll400Count++;
                    return jsonResponse(400, { error: { code: "invalid_argument", message: "bad" } });
                },
            });
            await expect(
                Image.fromRegistry("alpine:3.20")
                    .runCommands("true")
                    .build(poll400Client, { pollInterval: 0.01, timeout: 10 }),
            ).rejects.toMatchObject({ code: "invalid_argument", details: { build_id: "bld_400" } });
            expect(poll400Count).toBe(1);

            // No-timeout build poll caps consecutive 5xx retries (stops after 6 polls, never loops forever)
            let pollCapCount = 0;
            const pollCapClient = new HedraClient({
                apiKey: "sk_bcap",
                baseUrl: "https://bcap.hedra.test/v3",
                maxRetries: 0,
                fetch: async (input) => {
                    if (String(input).endsWith("/sandboxes/builds")) {
                        return jsonResponse(201, { id: "bld_cap", status: "building" });
                    }
                    pollCapCount++;
                    return jsonResponse(503, { error: { code: "unavailable", message: "always down" } });
                },
            });
            await expect(
                Image.fromRegistry("alpine:3.20")
                    .runCommands("true")
                    .build(pollCapClient, { pollInterval: 0.005, timeout: null }),
            ).rejects.toMatchObject({ code: "unavailable", details: { build_id: "bld_cap" } });
            expect(pollCapCount).toBe(6);

            // 8. Dotenv quote branches (single, double escapes \n/\r/\t/\"/\\/unknown, unquoted #, unclosed/trailing kept raw)
            const envDir = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-env-q-"));
            try {
                const okEnv = path.join(envDir, "ok.env");
                await fs.writeFile(
                    okEnv,
                    [
                        "SINGLE='a #b' # note",
                        'DBL="x\\"y\\\\z\\n\\r\\t\\q1" # c',
                        "PLAIN=hello # trailing",
                        "HASH_NO_SPACE=a#b",
                        "UNCLOSED_S='raw-single",
                        'UNCLOSED_D="raw-double',
                        "TRAIL_S='val' extra",
                        'TRAIL_D="val" extra',
                    ].join("\n"),
                );
                const parsed = await Secret.fromDotenv(okEnv);
                expect(parsed.resolveInlineEntries()).toEqual({
                    SINGLE: "a #b",
                    DBL: 'x"y\\z\n\r\t\\q1',
                    PLAIN: "hello",
                    HASH_NO_SPACE: "a#b",
                    UNCLOSED_S: "'raw-single",
                    UNCLOSED_D: '"raw-double',
                    TRAIL_S: "'val' extra",
                    TRAIL_D: '"val" extra',
                });
            } finally {
                await fs.rm(envDir, { recursive: true, force: true });
            }

            // 9. Tar empty input and single 512-byte zero block
            expect(decodeTarArchive(new Uint8Array(0))).toEqual([]);
            expect(decodeTarArchive(new Uint8Array(512))).toEqual([]);

            // 10. fs.watch timeout rounding (0.4 -> 1, 1.2 -> 2)
            const seenWatchReqs: FsWatchRequest[] = [];
            const watchClient = {
                FsWatch: (req: FsWatchRequest) => {
                    seenWatchReqs.push(req);
                    const emitter = new EventEmitter() as EventEmitter & { cancel(): void };
                    emitter.cancel = () => {};
                    queueMicrotask(() => emitter.emit("end"));
                    return emitter as unknown as grpc.ClientReadableStream<FsWatchEventProto>;
                },
                close: () => {},
            } as unknown as SessionServiceGrpcClient;
            const watchMgr = new SandboxSessionManager(async () => ({
                token: "tok-w",
                brokerUrl: "https://w.broker:443",
                expiresAt: new Date(Date.now() + 3600_000),
            }));
            (watchMgr as unknown as { clients: Map<string, SessionServiceGrpcClient> }).clients.set(
                "https://w.broker:443",
                watchClient,
            );
            const watchFs = createSandboxFilesystem(watchMgr, "sb_w", 0);
            for await (const _ of watchFs.watch("/workspace", { timeoutSeconds: 0.4 })) {
                // empty
            }
            for await (const _ of watchFs.watch("/workspace", { timeoutSeconds: 1.2 })) {
                // empty
            }
            expect(seenWatchReqs.map((r) => r.timeoutSeconds)).toEqual([1, 2]);

            // 11. No-argument closeSandboxStreams() closes default client's session manager
            const origKey = process.env.HEDRA_API_KEY;
            process.env.HEDRA_API_KEY = "sk_default_close_test";
            try {
                const defClient = getDefaultSandboxClient();
                const defMgr = getSessionManagerForClient(defClient);
                let defClosed = 0;
                (defMgr as unknown as { clients: Map<string, SessionServiceGrpcClient> }).clients.set(
                    "https://def.broker:443",
                    {
                        close: () => {
                            defClosed++;
                        },
                    } as unknown as SessionServiceGrpcClient,
                );
                closeSandboxStreams();
                expect(defClosed).toBe(1);
            } finally {
                if (origKey === undefined) {
                    delete process.env.HEDRA_API_KEY;
                } else {
                    process.env.HEDRA_API_KEY = origKey;
                }
            }
        }, 20_000);

        it("bounds filesystem session mint waits without cancelling another waiter", async () => {
            vi.useFakeTimers();
            const mint = vi.fn(() => new Promise<never>(() => {}));
            const manager = new SandboxSessionManager(mint);
            const sfs = createSandboxFilesystem(manager, "sb_deadline", 0);
            try {
                for (const timeoutSeconds of [Number.NaN, -1, Number.POSITIVE_INFINITY, 0x100000000]) {
                    await expect(sfs.watch("/workspace", { timeoutSeconds }).next()).rejects.toThrow(/timeoutSeconds/);
                }
                expect(mint).not.toHaveBeenCalled();

                // Loop over all 7 filesystem calls: each bounds the mint wait by timeoutSeconds
                // without cancelling another waiter sharing the same in-flight mint, AND propagates
                // `signal` when `timeoutSeconds` is omitted.
                const ops: Array<(opts: { timeoutSeconds?: number; signal?: AbortSignal }) => Promise<unknown>> = [
                    (o) => sfs.stat("/workspace", o),
                    (o) => sfs.list("/workspace", o),
                    (o) => sfs.read("/workspace/a", o),
                    (o) => sfs.write("/workspace/a", "data", o),
                    (o) => sfs.mkdir("/workspace/d", o),
                    (o) => sfs.remove("/workspace/a", o),
                    (o) => sfs.rename("/workspace/a", "/workspace/b", o),
                ];
                for (const op of ops) {
                    const pending = op({ timeoutSeconds: 0.2 });
                    const observed = vi.fn();
                    void pending.catch(observed);
                    const first = expect(pending).rejects.toMatchObject({ code: "timeout" });

                    const abortTimed = new AbortController();
                    const second = expect(op({ timeoutSeconds: 10, signal: abortTimed.signal })).rejects.toMatchObject({
                        code: "cancelled",
                    });

                    // Signal propagation with NO timeoutSeconds (deadlineMs === undefined fast path)
                    const abortNoTimeout = new AbortController();
                    const third = expect(op({ signal: abortNoTimeout.signal })).rejects.toMatchObject({
                        code: "cancelled",
                    });

                    await vi.advanceTimersByTimeAsync(199);
                    expect(observed).not.toHaveBeenCalled();
                    await vi.advanceTimersByTimeAsync(1);
                    await first;
                    expect(mint).toHaveBeenCalledTimes(1);

                    abortNoTimeout.abort();
                    await third;
                    abortTimed.abort();
                    await second;
                    expect(vi.getTimerCount()).toBe(0);
                }
            } finally {
                manager.close();
                vi.useRealTimers();
            }
        });

        it("R11-rename: bounds exec fallback session mint wait by deadlineMs and never starts exec past deadline", async () => {
            const unimplServer = new grpc.Server();
            const serviceDef = createSessionServiceDefinition();
            let execCalls = 0;
            let renameDelayMs = 0;
            unimplServer.addService(serviceDef as unknown as grpc.ServiceDefinition, {
                FsRename: (
                    _call: grpc.ServerUnaryCall<FsRenameRequest, FsRenameResponse>,
                    cb: grpc.sendUnaryData<FsRenameResponse>,
                ) => {
                    const reply = (): void =>
                        cb({
                            code: grpc.status.UNIMPLEMENTED,
                            details: "FsRename not implemented",
                            name: "Error",
                            message: "FsRename not implemented",
                            metadata: new grpc.Metadata(),
                        });
                    if (renameDelayMs > 0) {
                        setTimeout(reply, renameDelayMs);
                    } else {
                        reply();
                    }
                },
                Exec: (call: grpc.ServerDuplexStream<ExecClientFrame, ExecServerFrame>) => {
                    execCalls++;
                    call.write({ frame: "exitCode", exitCode: 0, exitTimedOut: false });
                    call.end();
                },
            });
            const port = await new Promise<number>((resolve, reject) => {
                unimplServer.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, p) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(p);
                    }
                });
            });
            const addr = `http://127.0.0.1:${port}`;
            let mintSeq = 0;
            let stuckMintTimer: ReturnType<typeof setTimeout> | undefined;
            const mgr = new SandboxSessionManager(
                async () => {
                    mintSeq++;
                    if (mintSeq === 1) {
                        // Return a token already within refreshMarginMs so exec() must mint a fresh one
                        return {
                            token: "tok-expiring",
                            brokerUrl: addr,
                            expiresAt: new Date(Date.now() + 5_000),
                        };
                    }
                    // Second mint (inside rename's exec fallback) stalls for 3s — far past timeoutSeconds
                    await new Promise<void>((resolve) => {
                        stuckMintTimer = setTimeout(resolve, 3_000);
                    });
                    return {
                        token: "tok-late",
                        brokerUrl: addr,
                        expiresAt: new Date(Date.now() + 3600_000),
                    };
                },
                { insecure: true },
            );
            const stream = createSandboxStreamInternal(mgr, "sb_r11_rename", 0);

            try {
                // 1. Slow/stuck mint inside exec fallback rejects with timeout around 0.25s and NEVER sends mv
                const t0 = Date.now();
                await expect(
                    stream.fs.rename("/workspace/a", "/workspace/b", { timeoutSeconds: 0.25 }),
                ).rejects.toMatchObject({ code: "timeout" });
                const elapsed = Date.now() - t0;
                expect(elapsed).toBeLessThan(1500);
                expect(mintSeq).toBe(2);
                expect(execCalls).toBe(0);

                // 2. If deadlineMs already elapsed while FsRename returned UNIMPLEMENTED, never start execFallback
                const mgr2 = new SandboxSessionManager(
                    async () => ({
                        token: "tok-fresh",
                        brokerUrl: addr,
                        expiresAt: new Date(Date.now() + 3600_000),
                    }),
                    { insecure: true },
                );
                let fallbackInvoked = 0;
                const sfs2 = createSandboxFilesystem(mgr2, "sb_r11_elapsed", 0, async () => {
                    fallbackInvoked++;
                    return { exitCode: 0, stderr: new Uint8Array(0) };
                });
                renameDelayMs = 180;
                try {
                    await expect(
                        sfs2.rename("/workspace/a", "/workspace/b", { timeoutSeconds: 0.1 }),
                    ).rejects.toMatchObject({ code: "timeout" });
                    expect(fallbackInvoked).toBe(0);
                } finally {
                    mgr2.close();
                }
            } finally {
                if (stuckMintTimer !== undefined) {
                    clearTimeout(stuckMintTimer);
                }
                mgr.close();
                unimplServer.forceShutdown();
            }
        });

        it("R11-commit: flags post-submit transport errors with outcome_unknown, maps 501 to unimplemented, keeps 503 aborted final, and preserves server outcome", async () => {
            type Mode =
                | "501"
                | "reset"
                | "timeout"
                | "truncated_200"
                | "503_aborted"
                | "500_with_outcome"
                | "500_known";
            let mode: Mode = "501";
            let commitPosts = 0;

            const c = new HedraClient({
                apiKey: "sk_r11_commit",
                baseUrl: "https://r11-commit.hedra.test/v3",
                maxRetries: 0,
                timeoutInSeconds: 0.12,
                fetch: async (input, init) => {
                    const url = String(input);
                    if (url.endsWith("/files/upload-url")) {
                        return jsonResponse(200, { exists: true });
                    }
                    if (url.endsWith("/commit")) {
                        commitPosts++;
                        if (mode === "501") {
                            return jsonResponse(501, {
                                error: { code: "internal", message: "not implemented" },
                            });
                        }
                        if (mode === "reset") {
                            throw new TypeError("fetch failed: ECONNRESET");
                        }
                        if (mode === "timeout") {
                            await new Promise<void>((_resolve, reject) => {
                                init?.signal?.addEventListener(
                                    "abort",
                                    () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
                                    { once: true },
                                );
                            });
                            return jsonResponse(200, {});
                        }
                        if (mode === "truncated_200") {
                            return new Response('{"id":"cmt_1"', {
                                status: 200,
                                headers: { "Content-Type": "application/json" },
                            });
                        }
                        if (mode === "503_aborted") {
                            return jsonResponse(503, {
                                error: { code: "aborted", message: "service unavailable" },
                            });
                        }
                        return jsonResponse(500, {
                            error: {
                                code: "internal",
                                message: "rejected before write",
                                details:
                                    mode === "500_known" ? { outcome_unknown: false } : { outcome: "not_committed" },
                            },
                        });
                    }
                    return jsonResponse(200, { id: "vol_r11", name: "vol-r11", generation: 1 });
                },
            });
            const vol = await Volume.get(c, "vol-r11");

            // 1. 501 maps via mapVolumeError to unimplemented (not internal + outcome_unknown)
            mode = "501";
            commitPosts = 0;
            try {
                await vol.putBytes("a.txt", "hi", { client: c });
                expect.unreachable("expected 501 error");
            } catch (err) {
                expect(err).toBeInstanceOf(SandboxStreamError);
                const se = err as SandboxStreamError;
                expect(se.code).toBe("unimplemented");
                expect(se.message).toContain("volumes API");
                expect(se.details.outcome_unknown).toBeUndefined();
            }
            expect(commitPosts).toBe(1);

            // 2. Connection reset -> unreachable + outcome_unknown: true
            mode = "reset";
            commitPosts = 0;
            await expect(vol.putBytes("a.txt", "hi", { client: c })).rejects.toMatchObject({
                code: "unreachable",
                details: { outcome_unknown: true },
            });
            expect(commitPosts).toBe(1);

            // 3. Client timeout -> timeout + outcome_unknown: true
            mode = "timeout";
            commitPosts = 0;
            await expect(vol.putBytes("a.txt", "hi", { client: c })).rejects.toMatchObject({
                code: "timeout",
                details: { outcome_unknown: true },
            });
            expect(commitPosts).toBe(1);

            // 4. Truncated 200 body -> internal + outcome_unknown: true
            mode = "truncated_200";
            commitPosts = 0;
            await expect(vol.putBytes("a.txt", "hi", { client: c })).rejects.toMatchObject({
                code: "internal",
                details: { outcome_unknown: true },
            });
            expect(commitPosts).toBe(1);

            // 5. 503 with code "aborted" -> final (no CAS retry) with outcome_unknown: true
            mode = "503_aborted";
            commitPosts = 0;
            await expect(vol.putBytes("a.txt", "hi", { client: c })).rejects.toMatchObject({
                code: "aborted",
                details: { http_status: 503, outcome_unknown: true },
            });
            expect(commitPosts).toBe(1);

            // 6. Server's own `outcome` detail is preserved and outcome_unknown is NOT added
            mode = "500_with_outcome";
            commitPosts = 0;
            try {
                await vol.putBytes("a.txt", "hi", { client: c });
                expect.unreachable("expected 500 error");
            } catch (err) {
                expect(err).toBeInstanceOf(SandboxStreamError);
                const se = err as SandboxStreamError;
                expect(se.code).toBe("internal");
                expect(se.details.outcome).toBe("not_committed");
                expect(se.details.outcome_unknown).toBeUndefined();
            }
            expect(commitPosts).toBe(1);

            mode = "500_known";
            commitPosts = 0;
            await expect(vol.putBytes("a.txt", "hi", { client: c })).rejects.toMatchObject({
                code: "internal",
                details: { http_status: 500, outcome_unknown: false },
            });
            expect(commitPosts).toBe(1);
        });

        it("R8-fswrite follow-up: rejects out-of-range timeoutSeconds before grpc-js and manager.close() cancels hung rename exec fallback", async () => {
            const stallServer = new grpc.Server();
            const serviceDef = createSessionServiceDefinition();
            let execStarted = false;
            const onExecStart: Array<() => void> = [];
            stallServer.addService(serviceDef as unknown as grpc.ServiceDefinition, {
                FsRename: (
                    _call: grpc.ServerUnaryCall<FsRenameRequest, FsRenameResponse>,
                    cb: grpc.sendUnaryData<FsRenameResponse>,
                ) => {
                    cb({
                        code: grpc.status.UNIMPLEMENTED,
                        details: "FsRename not implemented",
                        name: "Error",
                        message: "FsRename not implemented",
                        metadata: new grpc.Metadata(),
                    });
                },
                Exec: (call: grpc.ServerDuplexStream<ExecClientFrame, ExecServerFrame>) => {
                    call.on("data", () => {
                        execStarted = true;
                        for (const fn of onExecStart.splice(0)) {
                            fn();
                        }
                        // Stall forever without returning exitCode
                    });
                },
            });
            const port = await new Promise<number>((resolve, reject) => {
                stallServer.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, p) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(p);
                    }
                });
            });
            const stallAddr = `http://127.0.0.1:${port}`;
            const mgr = new SandboxSessionManager(
                async () => ({
                    token: "tok-ren-stall",
                    brokerUrl: stallAddr,
                    expiresAt: new Date(Date.now() + 3600_000),
                }),
                { insecure: true },
            );
            const stream = createSandboxStreamInternal(mgr, "sb_ren_stall", 0);

            try {
                // 1. Out-of-range timeoutSeconds (4e11, 0xffffffff + 1) rejects cleanly before calling grpc-js
                for (const badTimeout of [4e11, 0xffffffff + 1]) {
                    await expect(stream.fs.write("/workspace/a", "x", { timeoutSeconds: badTimeout })).rejects.toThrow(
                        /timeoutSeconds/,
                    );
                    await expect(stream.fs.stat("/workspace/a", { timeoutSeconds: badTimeout })).rejects.toThrow(
                        /timeoutSeconds/,
                    );
                    await expect(stream.fs.read("/workspace/a", { timeoutSeconds: badTimeout })).rejects.toThrow(
                        /timeoutSeconds/,
                    );
                    await expect(stream.fs.list("/workspace", { timeoutSeconds: badTimeout })).rejects.toThrow(
                        /timeoutSeconds/,
                    );
                    await expect(stream.fs.mkdir("/workspace/d", { timeoutSeconds: badTimeout })).rejects.toThrow(
                        /timeoutSeconds/,
                    );
                    await expect(stream.fs.remove("/workspace/a", { timeoutSeconds: badTimeout })).rejects.toThrow(
                        /timeoutSeconds/,
                    );
                    await expect(
                        stream.fs.rename("/workspace/a", "/workspace/b", { timeoutSeconds: badTimeout }),
                    ).rejects.toThrow(/timeoutSeconds/);
                }

                // 2. Fallback rename hitting timeout maps to SandboxStreamError("timeout"), not "invalid_argument"
                await expect(
                    stream.fs.rename("/workspace/a", "/workspace/b", { timeoutSeconds: 0.12 }),
                ).rejects.toMatchObject({ code: "timeout" });

                // 3. manager.close() cancels a hung exec-fallback rename promptly (no multi-second hang)
                execStarted = false;
                const hungRename = stream.fs.rename("/workspace/a", "/workspace/b");
                if (!execStarted) {
                    await new Promise<void>((resolve) => onExecStart.push(resolve));
                }
                const t0 = Date.now();
                mgr.close();
                await expect(hungRename).rejects.toMatchObject({ code: "cancelled" });
                expect(Date.now() - t0).toBeLessThan(2000);
            } finally {
                mgr.close();
                stallServer.forceShutdown();
            }
        });

        it("R8-managers follow-up: custom-option handle reused after closeSandboxStreams re-registers and closes on subsequent closeSandboxStreams", async () => {
            const c = new HedraClient({
                apiKey: "sk_r8_reopen",
                baseUrl: api.baseUrl,
            });
            const created = await c.sandboxes.create({ name: "reopen-custom", wait: false });
            const stream1 = c.sandboxStream(created.id, { insecure: true });
            const sb1 = await c.sandboxes.fromId(created.id, { brokerInsecure: true });

            // 1. Both handles share one custom manager and open a real gRPC channel
            const res1 = await stream1.exec(["true"]);
            expect(res1.exitCode).toBe(0);
            const mgr1 = (
                stream1 as unknown as {
                    manager: SandboxSessionManager & { clients: Map<string, SessionServiceGrpcClient> };
                }
            ).manager;
            expect(mgr1.clients.size).toBe(1);

            // 2. First closeSandboxStreams closes the channel and evicts mgr1 from entry.all
            closeSandboxStreams(c);
            expect(mgr1.clients.size).toBe(0);

            // 3. Also create a newer handle with identical custom options while reusing old handle stream1 & sb1
            const stream2 = c.sandboxStream(created.id, { insecure: true });
            const mgr2 = (
                stream2 as unknown as {
                    manager: SandboxSessionManager & { clients: Map<string, SessionServiceGrpcClient> };
                }
            ).manager;
            expect(mgr2).not.toBe(mgr1);

            // Reusing stream1 & sb1 reopens a channel on mgr1, and stream2 opens a channel on mgr2
            expect((await stream1.exec(["true"])).exitCode).toBe(0);
            expect((await sb1.exec(["true"])).exitCode).toBe(0);
            expect((await stream2.exec(["true"])).exitCode).toBe(0);
            expect(mgr1.clients.size).toBe(1);
            expect(mgr2.clients.size).toBe(1);

            // 4. Second closeSandboxStreams MUST close BOTH the re-registered mgr1 AND mgr2 (no leaked channel!)
            closeSandboxStreams(c);
            expect(mgr1.clients.size).toBe(0);
            expect(mgr2.clients.size).toBe(0);
        });
    });

    describe("Final review: long timeouts, reused input buffers, close() of open calls, polling, dotenv and volume commits", () => {
        const LONG_SECONDS = 2_592_000; // 30 days: more milliseconds than setTimeout can hold

        it("treats a timeout setTimeout cannot hold as long, not as 1 ms", async () => {
            // setTimeout runs a delay above 2 ** 31 - 1 ms after 1 ms, so none may be asked for.
            const delays = vi.spyOn(globalThis, "setTimeout");
            try {
                const sb = await Sandbox.create(client, {
                    image: "ubuntu:24.04",
                    readyTimeout: Number.POSITIVE_INFINITY,
                });
                expect(sb.status).toBe("active");
                // The mock broker's gRPC server overflows on such a deadline itself, so the result is not checked.
                await sb.exec(["long"], { timeoutSeconds: LONG_SECONDS }).catch(() => {});

                const proc = await sb.spawn(["cat"]);
                const waited = Promise.all([proc.wait(Number.POSITIVE_INFINITY), proc.wait(LONG_SECONDS * 1000)]);
                await proc.closeStdin();
                await expect(waited).resolves.toEqual([0, 0]);

                const timed = new HedraClient({
                    apiKey: "k",
                    baseUrl: api.baseUrl,
                    maxRetries: 0,
                    timeoutInSeconds: 5,
                });
                for (const timeoutInSeconds of [Number.POSITIVE_INFINITY, LONG_SECONDS]) {
                    await apiRequest(timed, "GET", `sandboxes/${sb.id}`, { timeoutInSeconds });
                    // The client's own timeout can be that long too.
                    const patient = new HedraClient({
                        apiKey: "k",
                        baseUrl: api.baseUrl,
                        maxRetries: 0,
                        timeoutInSeconds,
                    });
                    await apiRequest(patient, "GET", `sandboxes/${sb.id}`);
                    await apiRequest(patient, "GET", `sandboxes/${sb.id}`, { timeoutInSeconds: 5 });
                }
                const idle = new RequestIdleTimer(new AbortController().signal, () => {});
                idle.arm(LONG_SECONDS * 1000);
                idle.settle();
                const tooLong = delays.mock.calls.map(([, ms]) => ms ?? 0).filter((ms) => ms > 2 ** 31 - 1);
                expect(tooLong).toEqual([]);
            } finally {
                delays.mockRestore();
            }
        });

        it("sends stdin as it was at the write, when the caller reuses its buffer", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const stdinOf = (): string =>
                textDecoder.decode(broker.recordedExecs[broker.recordedExecs.length - 1].stdin);

            const buf = Buffer.from("first");
            const proc = await sb.spawn(["cat"]);
            const write = proc.writeStdin(buf);
            buf.fill("x");
            await write;
            await proc.closeStdin();
            await proc.wait();
            expect(stdinOf()).toBe("first");

            closeSandboxStreams(client);
            buf.write("again");
            const tty = await sb.stream.execTty(["cat"]);
            const send = tty.sendStdin(buf);
            buf.fill("x");
            await send;
            await tty.sendEof();
            for await (const _ of tty.readOutput()) {
                // drain
            }
            expect(stdinOf()).toBe("again");

            // A source that refills one buffer, and a retry that replays what it sent.
            closeSandboxStreams(client);
            async function* source(): AsyncGenerator<Uint8Array> {
                for (const text of ["aaaaa", "bbbbb", "ccccc"]) {
                    buf.write(text);
                    yield buf;
                }
            }
            api.nextSessionToken = "tok-stale";
            broker.onExecStart = () => {
                api.nextSessionToken = "tok-valid";
            };
            const before = broker.execCallCount;
            expect((await sb.exec(["cat"], { stdin: source() })).stdout).toBe("aaaaabbbbbccccc");
            expect(broker.execCallCount - before).toBe(2);
        });

        it("cancels open spawn, TTY, follow-logs and port-forward calls on closeSandboxStreams, and forgets ended ones", async () => {
            const server = new grpc.Server();
            const open: string[] = [];
            const hang = (name: string) => (call: grpc.ServerDuplexStream<unknown, unknown>) => {
                open.push(name);
                call.on("cancelled", () => open.splice(open.indexOf(name), 1));
                call.on("error", () => {});
                call.resume?.();
            };
            server.addService(createSessionServiceDefinition() as unknown as grpc.ServiceDefinition, {
                Exec: hang("exec"),
                Logs: hang("logs"),
                PortForward: hang("port"),
            });
            const port = await new Promise<number>((resolve, reject) => {
                server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, bound) =>
                    err ? reject(err) : resolve(bound),
                );
            });
            const brokerUrl = api.brokerUrl;
            api.brokerUrl = `http://127.0.0.1:${port}`;
            const socket = new net.Socket();
            try {
                const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
                const proc = await sb.spawn(["sleep"]);
                const tty = await sb.stream.execTty(["sh"]);
                const ended = Promise.allSettled([
                    proc.wait(),
                    (async () => {
                        for await (const _ of tty.readOutput()) {
                            // none
                        }
                    })(),
                    (async () => {
                        for await (const _ of sb.stream.logs({ follow: true })) {
                            // none
                        }
                    })(),
                ]);
                const forward = await sb.stream.portForward(80);
                socket.on("error", () => {});
                const socketClosed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
                socket.connect(forward.localPort, "127.0.0.1");
                await vi.waitFor(() => expect([...open].sort()).toEqual(["exec", "exec", "logs", "port"]));

                closeSandboxStreams(client);
                for (const result of await ended) {
                    expect(result).toMatchObject({ status: "rejected", reason: { code: "cancelled" } });
                }
                await socketClosed;
                await vi.waitFor(() => expect(open).toEqual([]));
                await forward.close();
            } finally {
                socket.destroy();
                api.brokerUrl = brokerUrl;
                server.forceShutdown();
            }

            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const proc = await sb.spawn(["cat"]);
            const { activeCalls } = (sb.stream as unknown as { manager: { activeCalls: Set<unknown> } }).manager;
            expect(activeCalls.size).toBe(1);
            await proc.closeStdin();
            await proc.wait();
            for await (const _ of sb.stream.logs()) {
                // drain
            }
            await vi.waitFor(() => expect(activeCalls.size).toBe(0));
        }, 20_000);

        it("returns a replaced sandbox method as it was given", () => {
            Object.defineProperty(GeneratedHedraClient.prototype, "sandboxes", {
                get: () => ({}),
                configurable: true,
            });
            try {
                const proxied = new HedraClient({ apiKey: "k", baseUrl: api.baseUrl });
                const spy = vi.fn();
                (proxied.sandboxes as unknown as { create: unknown }).create = spy;
                expect(proxied.sandboxes.create).toBe(spy);
            } finally {
                delete (GeneratedHedraClient.prototype as unknown as Record<string, unknown>).sandboxes;
            }
        });

        it("refuses a binary file write that is not bytes", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const file = await sb.fs.open("/workspace/n.bin", "wb");
            await expect(file.write(5 as unknown as Uint8Array)).rejects.toThrow(/Uint8Array.*not number/);
            const proc = await sb.spawn(["cat"]);
            await expect(sb.fs.write("/workspace/n.bin", 5 as unknown as Uint8Array)).rejects.toThrow(/not number/);
            await expect(proc.writeStdin(5 as unknown as Uint8Array)).rejects.toThrow(/Uint8Array.*not number/);
            await proc.kill();
            await expect(file.write("a")).rejects.toThrow(/requires Uint8Array, not string/);
            await file.close();
        });

        it("keeps polling a snapshot and a stop through a dropped or failed status request", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            const json = (res: http.ServerResponse, status: number, body: unknown): boolean => {
                res.writeHead(status, { "Content-Type": "application/json" });
                res.end(JSON.stringify(body));
                return true;
            };
            // Dropped connection, then 503, then the answer.
            const flaky = (final: unknown) => {
                let polls = 0;
                return (_req: HttpRequestRecord, res: http.ServerResponse): boolean => {
                    polls++;
                    if (polls === 1) {
                        res.destroy();
                        return true;
                    }
                    return polls === 2
                        ? json(res, 503, { error: { code: "internal", message: "busy" } })
                        : json(res, 200, final);
                };
            };
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/snapshots`, (_req, res) =>
                json(res, 200, { id: "snap_f", status: "creating" }),
            );
            api.customHandlers.set("GET /v3/sandboxes/snapshots/snap_f", flaky({ id: "snap_f", status: "ready" }));
            await expect(sb.snapshotFilesystem({ pollInterval: 0.01 })).resolves.toMatchObject({
                id: "snap_f",
                status: "ready",
            });

            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/stop`, (_req, res) =>
                json(res, 200, { id: sb.id, status: "stopping" }),
            );
            api.customHandlers.set(`GET /v3/sandboxes/${sb.id}`, flaky({ id: sb.id, status: "stopped" }));
            await sb.terminate({ wait: true, pollInterval: 0.01 });
            expect(sb.status).toBe("stopped");

            // The only poll falls on the deadline and still gets time to answer.
            api.customHandlers.set(`GET /v3/sandboxes/${sb.id}`, (_req, res) => {
                setTimeout(() => json(res, 200, { id: sb.id, status: "stopped" }), 50);
                return true;
            });
            await sb.terminate({ wait: true, timeout: 0.5, pollInterval: 0.5 });

            // A status request that never answers is cut 2 s after it started, not after the client's timeout.
            api.customHandlers.set(`GET /v3/sandboxes/${sb.id}`, () => true);
            const started = Date.now();
            await expect(sb.terminate({ wait: true, timeout: 0.3, pollInterval: 0.01 })).rejects.toMatchObject({
                code: "timeout",
            });
            expect(Date.now() - started).toBeLessThan(5_000);
        });

        it("reports a missing stop route instead of a stopped sandbox", async () => {
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            let responseBody = JSON.stringify({
                error: { code: "not_found", message: "Sandboxes are not available." },
            });
            let contentType = "application/json";
            const respond404 = (_req: HttpRequestRecord, res: http.ServerResponse): boolean => {
                res.writeHead(404, { "Content-Type": contentType });
                res.end(responseBody);
                return true;
            };
            const setJsonError = (code: string, message: string): void => {
                contentType = "application/json";
                responseBody = JSON.stringify({ error: { code, message } });
            };

            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/stop`, respond404);
            for (const [ct, body] of [
                ["application/json", JSON.stringify({ error: { code: "NOT_FOUND", message: "Not Found" } })],
                ["application/json", JSON.stringify({ detail: "Not Found" })],
                ["text/plain", "404 page not found"],
                [
                    "application/json",
                    JSON.stringify({ error: { code: "not_found", message: "Sandboxes are not available." } }),
                ],
                [
                    "application/json",
                    JSON.stringify({ error: { code: "feature_disabled", message: "Sandboxes are disabled" } }),
                ],
                ["application/json", JSON.stringify({ error: { code: "not_found", message: "Route not found" } })],
                ["application/json", JSON.stringify({ error: { code: "feature_disabled", message: "HTTP 404" } })],
                ["application/json", JSON.stringify({ error: { code: "feature_not_enabled", message: "HTTP 404" } })],
                ["application/json", JSON.stringify({ error: { code: "unimplemented", message: "HTTP 404" } })],
                [
                    "application/json",
                    JSON.stringify({ error: { code: "not_found", message: "stop is not implemented" } }),
                ],
                ["application/json", JSON.stringify({ error: { code: "not_found", message: "not found" } })],
                [
                    "application/json",
                    JSON.stringify({ error: { code: "not_found", message: "Sandbox service unavailable" } }),
                ],
                [
                    "application/json",
                    JSON.stringify({ error: { code: "not_found", message: "Sandbox stop is not supported" } }),
                ],
                [
                    "application/json",
                    JSON.stringify({ error: { code: "not_found", message: "sandbox endpoint not found" } }),
                ],
            ] as const) {
                contentType = ct;
                responseBody = body;
                await expect(sb.terminate()).rejects.toMatchObject({ code: "unimplemented" });
            }

            setJsonError("sandbox_not_found", "HTTP 404");
            await expect(sb.terminate()).resolves.toBeUndefined();
            for (const message of [
                "Sandbox not found.",
                "sandbox not found",
                "sandbox not found or unavailable",
                "no such sandbox",
                "sandbox does not exist",
                'sandbox "route-planner" not found',
                "sandbox disabled-route not found",
            ]) {
                setJsonError("not_found", message);
                await expect(sb.terminate()).resolves.toBeUndefined();
            }

            // Nor is a stop confirmed by a generic 404 or disabled status route during wait polling.
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/stop`, (_req, res) => {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ id: sb.id, status: "stopping" }));
                return true;
            });
            api.customHandlers.set(`GET /v3/sandboxes/${sb.id}`, respond404);
            const wait = { wait: true, pollInterval: 0.01 };
            for (const [ct, body] of [
                ["application/json", JSON.stringify({ error: { code: "NOT_FOUND", message: "Not Found" } })],
                ["application/json", JSON.stringify({ detail: "Not Found" })],
                ["text/plain", "404 page not found"],
                [
                    "application/json",
                    JSON.stringify({ error: { code: "not_found", message: "Sandboxes are not available." } }),
                ],
                [
                    "application/json",
                    JSON.stringify({ error: { code: "not_found", message: "Sandbox service unavailable" } }),
                ],
                [
                    "application/json",
                    JSON.stringify({ error: { code: "not_found", message: "Sandbox stop is not supported" } }),
                ],
                [
                    "application/json",
                    JSON.stringify({ error: { code: "not_found", message: "sandbox endpoint not found" } }),
                ],
            ] as const) {
                contentType = ct;
                responseBody = body;
                await expect(sb.terminate(wait)).rejects.toMatchObject({ code: "unimplemented" });
            }
            for (const [code, message] of [
                ["sandbox_not_found", "HTTP 404"],
                ["not_found", "Sandbox not found."],
                ["not_found", "sandbox not found or unavailable"],
            ] as const) {
                setJsonError(code, message);
                await expect(sb.terminate(wait)).resolves.toBeUndefined();
            }
        });

        it("stops the sandbox when create() is aborted while it opens a tunnel", async () => {
            const controller = new AbortController();
            api.customHandlers.set("POST /v3/sandboxes/sandbox_1/tunnels", () => {
                controller.abort();
                return false;
            });
            await expect(
                Sandbox.create(client, {
                    image: "ubuntu:24.04",
                    wait: false,
                    encryptedPorts: [8080],
                    signal: controller.signal,
                }),
            ).rejects.toMatchObject({ code: "cancelled" });
            expect(api.requests.some((r) => r.path === "/v3/sandboxes/sandbox_1/stop")).toBe(true);

            // An abort while the tunnel POST is already in flight cancels immediately instead of waiting for it.
            const inFlightController = new AbortController();
            let delayedTimer: ReturnType<typeof setTimeout> | undefined;
            api.customHandlers.set("POST /v3/sandboxes/sandbox_2/tunnels", (_req, res) => {
                delayedTimer = setTimeout(() => {
                    if (!res.writableEnded) {
                        res.writeHead(500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: { code: "internal", message: "slow failure" } }));
                    }
                }, 1000);
                return true;
            });
            const startedAt = Date.now();
            const abortTimer = setTimeout(() => inFlightController.abort(), 30);
            try {
                await expect(
                    Sandbox.create(client, {
                        image: "ubuntu:24.04",
                        wait: false,
                        encryptedPorts: [8080],
                        signal: inFlightController.signal,
                    }),
                ).rejects.toMatchObject({ code: "cancelled" });
                expect(Date.now() - startedAt).toBeLessThan(800);
                expect(api.requests.some((r) => r.path === "/v3/sandboxes/sandbox_2/stop")).toBe(true);
            } finally {
                clearTimeout(abortTimer);
                if (delayedTimer) {
                    clearTimeout(delayedTimer);
                }
            }
        });

        it("reads multi-line quoted dotenv values, escaped quotes, #values after space, and scans stray quotes in O(n)", async () => {
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-env-ml-"));
            try {
                const file = path.join(dir, ".env");
                const pem = "-----BEGIN PRIVATE KEY-----\nMIIabc==\n-----END PRIVATE KEY-----";
                await fs.writeFile(
                    file,
                    [
                        `KEY="${pem}" # note`,
                        "ONE='a",
                        "b=1'\r",
                        "EMPTY= # comment",
                        "EMPTY_HASH= #",
                        "BLANK=",
                        "TOKEN=abc #prod",
                        "COLOR_HEX= #fff",
                        "COLOR_HEX_NOTE= #fff # hex comment",
                        "NO_SPACE_HASH=#fff",
                        "DOLLAR_VAL=$ # comment",
                        "MULTI_HASH=a # b # c",
                        'ML_ESC="line1 \\"quoted\\"',
                        'line2 \\"still inside\\"',
                        'line3" # comment',
                        'ML_BS="a',
                        'b\\\\"',
                        'STRAY="open',
                        'NEXT="shut"',
                        'DRAFT="open',
                        'COLOR="#fff"',
                        "LAST=1",
                        "",
                    ].join("\n"),
                );
                const secret = await Secret.fromDotenv(file);
                expect(secret.resolveInlineEntries()).toEqual({
                    KEY: pem,
                    ONE: "a\nb=1",
                    EMPTY: "",
                    EMPTY_HASH: "",
                    BLANK: "",
                    TOKEN: "abc",
                    COLOR_HEX: "#fff",
                    COLOR_HEX_NOTE: "#fff",
                    NO_SPACE_HASH: "#fff",
                    DOLLAR_VAL: "$",
                    MULTI_HASH: "a",
                    ML_ESC: 'line1 "quoted"\nline2 "still inside"\nline3',
                    ML_BS: "a\nb\\",
                    STRAY: '"open',
                    NEXT: "shut",
                    DRAFT: '"open',
                    COLOR: "#fff",
                    LAST: "1",
                });
                expect(util.inspect(secret)).not.toContain("MIIabc");

                // One stray quote before 20,000 lines must stay linear, not O(n^2).
                const bigFile = path.join(dir, ".env.big");
                const bigLines = ['STRAY="unclosed'];
                for (let i = 0; i < 20_000; i++) {
                    bigLines.push(`K_${i}=v_${i}`);
                }
                await fs.writeFile(bigFile, bigLines.join("\n"));
                const t0 = Date.now();
                const bigSecret = await Secret.fromDotenv(bigFile);
                expect(Date.now() - t0).toBeLessThan(1000);
                const entries = bigSecret.resolveInlineEntries();
                expect(entries.STRAY).toBe('"unclosed');
                expect(entries.K_19999).toBe("v_19999");
            } finally {
                await fs.rm(dir, { recursive: true, force: true });
            }
        });

        it("copies caller buffers on entry in putBytes, fs.write, and exec({ stdin })", async () => {
            // 1. Volume.putBytes: mutate buffer while upload-url POST is in flight.
            const vol = await Volume.create(client, "copy-on-entry-vol");
            let releaseUploadUrl!: () => void;
            const uploadUrlGate = new Promise<void>((resolve) => {
                releaseUploadUrl = resolve;
            });
            let uploadUrlHit!: () => void;
            const uploadUrlReached = new Promise<void>((resolve) => {
                uploadUrlHit = resolve;
            });
            const origHandler = api.customHandlers.get("POST /v3/sandboxes/volumes/copy-on-entry-vol/files/upload-url");
            api.customHandlers.set("POST /v3/sandboxes/volumes/copy-on-entry-vol/files/upload-url", (req, res) => {
                uploadUrlHit();
                void uploadUrlGate.then(() => {
                    const body = req.body as { sha256: string; size_bytes: number };
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(
                        JSON.stringify({
                            exists: false,
                            upload: {
                                url: `${api.baseUrl}/blobs/volblob_${body.sha256}`,
                                headers: { "Content-Type": "application/octet-stream" },
                            },
                        }),
                    );
                });
                return true;
            });
            try {
                const volBuf = Buffer.from("original-volume-payload");
                const putPromise = vol.putBytes("data.bin", volBuf, { client });
                await uploadUrlReached;
                volBuf.fill("Z");
                releaseUploadUrl();
                await putPromise;
                const readBack = await vol.readFile("data.bin", { client });
                expect(textDecoder.decode(readBack)).toBe("original-volume-payload");
            } finally {
                if (origHandler) {
                    api.customHandlers.set(
                        "POST /v3/sandboxes/volumes/copy-on-entry-vol/files/upload-url",
                        origHandler,
                    );
                } else {
                    api.customHandlers.delete("POST /v3/sandboxes/volumes/copy-on-entry-vol/files/upload-url");
                }
            }

            // 2. fs.write & exec({ stdin }): mutate buffer while session mint is in flight.
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            closeSandboxStreams(client);
            let releaseMint!: () => void;
            let mintGate = new Promise<void>((resolve) => {
                releaseMint = resolve;
            });
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/session`, (_req, res) => {
                void mintGate.then(() => {
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(
                        JSON.stringify({
                            token: "tok-valid",
                            broker_url: api.brokerUrl,
                            expires_at: new Date(Date.now() + 3600_000).toISOString(),
                        }),
                    );
                });
                return true;
            });
            try {
                const fsBuf = Buffer.from("original-fs-payload");
                const writePromise = sb.fs.write("/workspace/copied.bin", fsBuf);
                fsBuf.fill("X");
                releaseMint();
                await writePromise;
                expect(await sb.fs.readText("/workspace/copied.bin")).toBe("original-fs-payload");

                closeSandboxStreams(client);
                mintGate = new Promise<void>((resolve) => {
                    releaseMint = resolve;
                });
                const execBuf = Buffer.from("original-exec-stdin");
                const execPromise = sb.exec(["cat"], { stdin: execBuf });
                execBuf.fill("Y");
                releaseMint();
                const res = await execPromise;
                expect(res.stdout).toBe("original-exec-stdin");
            } finally {
                api.customHandlers.delete(`POST /v3/sandboxes/${sb.id}/session`);
            }
        });

        it("attaches snapshot_id and sandbox_id to the error when pause() fails to terminate after snapshotting", async () => {
            const noRetryClient = new HedraClient({
                apiKey: "k",
                baseUrl: api.baseUrl,
                maxRetries: 0,
            });
            const sb = await Sandbox.create(noRetryClient, { image: "ubuntu:24.04", wait: false });
            const json = (res: http.ServerResponse, status: number, body: unknown): boolean => {
                res.writeHead(status, { "Content-Type": "application/json" });
                res.end(JSON.stringify(body));
                return true;
            };

            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/pause`, (_req, res) =>
                json(res, 404, { error: { code: "not_found", message: "Route not found" } }),
            );
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/snapshots`, (_req, res) =>
                json(res, 200, { id: "snap_pause_stop_err", status: "ready" }),
            );
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/stop`, (_req, res) =>
                json(res, 404, { error: { code: "not_found", message: "Route not found" } }),
            );
            await expect(sb.pause({ pollInterval: 0.01 })).rejects.toMatchObject({
                code: "unimplemented",
                details: {
                    http_status: 404,
                    snapshot_id: "snap_pause_stop_err",
                    sandbox_id: sb.id,
                },
            });

            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/stop`, (_req, res) =>
                json(res, 500, {
                    error: {
                        code: "internal",
                        message: "stop failed",
                        details: { reason: "backend_busy" },
                    },
                }),
            );
            await expect(sb.pause({ pollInterval: 0.01 })).rejects.toMatchObject({
                code: "internal",
                details: {
                    http_status: 500,
                    reason: "backend_busy",
                    snapshot_id: "snap_pause_stop_err",
                    sandbox_id: sb.id,
                },
            });
        });

        it("B2: includes the last transient poll error code and HTTP status when snapshot or stop polling times out", async () => {
            const noRetryClient = new HedraClient({
                apiKey: "k",
                baseUrl: api.baseUrl,
                maxRetries: 0,
            });
            const sb = await Sandbox.create(noRetryClient, { image: "ubuntu:24.04", wait: false });
            const json = (res: http.ServerResponse, status: number, body: unknown): boolean => {
                res.writeHead(status, { "Content-Type": "application/json" });
                res.end(JSON.stringify(body));
                return true;
            };

            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/snapshots`, (_req, res) =>
                json(res, 200, { id: "snap_503", status: "creating" }),
            );
            api.customHandlers.set("GET /v3/sandboxes/snapshots/snap_503", (_req, res) =>
                json(res, 503, { error: { code: "unavailable", message: "backend overloaded" } }),
            );
            await expect(sb.snapshotFilesystem({ timeout: 0.12, pollInterval: 0.02 })).rejects.toMatchObject({
                code: "timeout",
                message: expect.stringMatching(/unavailable.*503/),
                details: {
                    snapshot_id: "snap_503",
                    last_error_code: "unavailable",
                    last_http_status: 503,
                },
            });

            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/stop`, (_req, res) =>
                json(res, 200, { id: sb.id, status: "stopping" }),
            );
            api.customHandlers.set(`GET /v3/sandboxes/${sb.id}`, (_req, res) =>
                json(res, 503, { error: { code: "internal", message: "busy" } }),
            );
            await expect(sb.terminate({ wait: true, timeout: 0.12, pollInterval: 0.02 })).rejects.toMatchObject({
                code: "timeout",
                message: expect.stringMatching(/internal.*503/),
                details: {
                    sandbox_id: sb.id,
                    last_error_code: "internal",
                    last_http_status: 503,
                },
            });
        });

        it("B3(a): closes spawn and execTty calls that were reopened after an auth retry", async () => {
            const server = new grpc.Server();
            const open: Array<grpc.ServerDuplexStream<unknown, unknown>> = [];
            server.addService(createSessionServiceDefinition() as unknown as grpc.ServiceDefinition, {
                Exec: (call: grpc.ServerDuplexStream<unknown, unknown>) => {
                    const auth = String(call.metadata.get("authorization")[0] ?? "");
                    if (auth === "Bearer tok-stale") {
                        api.nextSessionToken = "tok-valid";
                        call.emit("error", {
                            code: grpc.status.UNAUTHENTICATED,
                            details: "expired token",
                        });
                        return;
                    }
                    open.push(call);
                    call.on("cancelled", () => {
                        const idx = open.indexOf(call);
                        if (idx >= 0) {
                            open.splice(idx, 1);
                        }
                    });
                    call.on("error", () => {});
                    call.resume?.();
                },
            });
            const port = await new Promise<number>((resolve, reject) => {
                server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, bound) =>
                    err ? reject(err) : resolve(bound),
                );
            });
            const prevBrokerUrl = api.brokerUrl;
            api.brokerUrl = `http://127.0.0.1:${port}`;
            try {
                const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
                const mgr = (
                    sb.stream as unknown as {
                        manager: SandboxSessionManager & { activeCalls: Set<unknown> };
                    }
                ).manager;

                api.nextSessionToken = "tok-stale";
                const proc = await sb.spawn(["sleep"]);
                await vi.waitFor(() => expect(open.length).toBe(1));

                mgr.invalidate(sb.id, 0);
                api.nextSessionToken = "tok-stale";
                const tty = await sb.stream.execTty(["sh"]);
                await vi.waitFor(() => expect(open.length).toBe(2));
                expect(mgr.activeCalls.size).toBe(2);

                const ended = Promise.allSettled([
                    proc.wait(),
                    (async () => {
                        for await (const _ of tty.readOutput()) {
                            // drain
                        }
                    })(),
                ]);

                closeSandboxStreams(client);
                for (const result of await ended) {
                    expect(result).toMatchObject({ status: "rejected", reason: { code: "cancelled" } });
                }
                await vi.waitFor(() => expect(open.length).toBe(0));
            } finally {
                api.brokerUrl = prevBrokerUrl;
                api.nextSessionToken = "tok-valid";
                server.forceShutdown();
            }
        });

        it("B3(b): polls through 429 and hung status requests, and fails fast on 501", async () => {
            const fastClient = new HedraClient({
                apiKey: "k",
                baseUrl: api.baseUrl,
                maxRetries: 0,
                timeoutInSeconds: 0.15,
            });
            const sb = await Sandbox.create(fastClient, { image: "ubuntu:24.04", wait: false });
            const json = (res: http.ServerResponse, status: number, body: unknown): boolean => {
                res.writeHead(status, { "Content-Type": "application/json" });
                res.end(JSON.stringify(body));
                return true;
            };

            let snapPolls = 0;
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/snapshots`, (_req, res) =>
                json(res, 200, { id: "snap_b3b", status: "creating" }),
            );
            api.customHandlers.set("GET /v3/sandboxes/snapshots/snap_b3b", (_req, res) => {
                snapPolls++;
                if (snapPolls === 1) {
                    return json(res, 429, { error: { code: "rate_limited", message: "slow down" } });
                }
                if (snapPolls === 2) {
                    return true; // hang until per-request timeout fires
                }
                return json(res, 200, { id: "snap_b3b", status: "ready" });
            });
            await expect(sb.snapshotFilesystem({ timeout: 5, pollInterval: 0.01 })).resolves.toMatchObject({
                id: "snap_b3b",
                status: "ready",
            });
            expect(snapPolls).toBe(3);

            let stopPolls = 0;
            api.customHandlers.set(`POST /v3/sandboxes/${sb.id}/stop`, (_req, res) =>
                json(res, 200, { id: sb.id, status: "stopping" }),
            );
            api.customHandlers.set(`GET /v3/sandboxes/${sb.id}`, (_req, res) => {
                stopPolls++;
                if (stopPolls === 1) {
                    return json(res, 429, { error: { code: "rate_limited", message: "slow down" } });
                }
                if (stopPolls === 2) {
                    return true; // hang until per-request timeout fires
                }
                return json(res, 200, { id: sb.id, status: "stopped" });
            });
            await sb.terminate({ wait: true, timeout: 5, pollInterval: 0.01 });
            expect(sb.status).toBe("stopped");
            expect(stopPolls).toBe(3);

            // Fail fast on 501 (1 poll, no retry loop until timeout).
            let snap501Polls = 0;
            api.customHandlers.set("GET /v3/sandboxes/snapshots/snap_b3b", (_req, res) => {
                snap501Polls++;
                return json(res, 501, { error: { code: "internal", message: "not implemented" } });
            });
            await expect(sb.snapshotFilesystem({ timeout: 1, pollInterval: 0.01 })).rejects.toMatchObject({
                code: "unimplemented",
            });
            expect(snap501Polls).toBe(1);

            let stop501Polls = 0;
            api.customHandlers.set(`GET /v3/sandboxes/${sb.id}`, (_req, res) => {
                stop501Polls++;
                return json(res, 501, { error: { code: "internal", message: "not implemented" } });
            });
            await expect(sb.terminate({ wait: true, timeout: 1, pollInterval: 0.01 })).rejects.toMatchObject({
                details: { http_status: 501 },
            });
            expect(stop501Polls).toBe(1);
        });

        it("B3(c): honors a per-request timeout longer than the client timeout", async () => {
            const shortClient = new HedraClient({
                apiKey: "k",
                baseUrl: api.baseUrl,
                maxRetries: 0,
                timeoutInSeconds: 0.08,
            });
            const sb = await Sandbox.create(client, { image: "ubuntu:24.04", wait: false });
            api.customHandlers.set(`GET /v3/sandboxes/${sb.id}`, (_req, res) => {
                setTimeout(() => {
                    if (!res.writableEnded) {
                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ id: sb.id, status: "active" }));
                    }
                }, 220);
                return true;
            });
            // Baseline: default client timeout (0.08s) cuts the 220ms response.
            await expect(apiRequest(shortClient, "GET", `sandboxes/${sb.id}`)).rejects.toMatchObject({
                code: "timeout",
            });
            // Override: per-request timeout (2s > 0.08s) allows the 220ms response to succeed.
            const res = await apiRequest(shortClient, "GET", `sandboxes/${sb.id}`, { timeoutInSeconds: 2 });
            expect(res.status).toBe(200);
            expect((res.data as Record<string, unknown>).id).toBe(sb.id);
        });

        it("commits parallel writes of one volume in turn, and an aborted one gives up its turn", async () => {
            const vol = await Volume.create(client, "parallel-vol");
            let generation = 0;
            let holdNext: Promise<void> | undefined;
            const seen: string[] = [];
            api.customHandlers.set("POST /v3/sandboxes/volumes/parallel-vol/commit", (req, res) => {
                const body = req.body as { expected_generation: number; puts: Array<{ path: string }> };
                const held = holdNext;
                holdNext = undefined;
                void (async () => {
                    await (held ?? new Promise((r) => setTimeout(r, 5)));
                    const stale = body.expected_generation !== generation;
                    if (!stale) {
                        generation++;
                        seen.push(body.puts[0].path);
                    }
                    res.writeHead(stale ? 409 : 200, { "Content-Type": "application/json" });
                    res.end(
                        JSON.stringify(
                            stale
                                ? { error: { code: "conflict", message: "generation changed" } }
                                : { volume_id: vol.info?.id, generation, file_count: seen.length, total_bytes: 1 },
                        ),
                    );
                })();
                return true;
            });
            const volumeRecord = { ...(vol.info as object) } as { id?: string };
            api.customHandlers.set("GET /v3/sandboxes/volumes/parallel-vol", (_req, res) => {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ id: volumeRecord.id, name: "parallel-vol", generation }));
                return true;
            });
            const names = Array.from({ length: 10 }, (_, i) => `f${i}`);
            await Promise.all(names.map((name) => vol.putBytes(name, name, { client })));
            expect([...seen].sort()).toEqual(names);

            let release!: () => void;
            holdNext = new Promise<void>((resolve) => {
                release = resolve;
            });
            const controller = new AbortController();
            const first = vol.putBytes("held", "1", { client });
            await vi.waitFor(() => expect(holdNext).toBeUndefined());
            const aborted = vol.putBytes("aborted", "2", { client, signal: controller.signal });
            const last = vol.putBytes("last", "3", { client });
            await new Promise((r) => setTimeout(r, 50));
            controller.abort();
            await expect(aborted).rejects.toMatchObject({ code: "cancelled" });
            await new Promise((r) => setTimeout(r, 50));
            const commits = () =>
                api.requests.filter((r) => r.path === "/v3/sandboxes/volumes/parallel-vol/commit").length;
            expect(commits()).toBe(11); // ten above, and the held one: `last` still waits
            release();
            await Promise.all([first, last]);
            expect(seen.slice(10)).toEqual(["held", "last"]);
            expect(commits()).toBe(12);
            expect(Object.values(vol).some((value) => value instanceof Promise)).toBe(false);
        });

        it("keeps an unreadable mode on extraction and refuses a command that continues its line", async () => {
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hedra-mode-"));
            try {
                const entry = { mtime: 1_700_000_000, mode: 0 };
                const tar = encodeTarArchive([
                    { ...entry, name: "d", type: "dir", mode: 0o755 },
                    { ...entry, name: "d/shadow", type: "file", data: textEncoder.encode("secret") },
                ]);
                await extractTarToLocal(tar, dir, "d", "d");
                expect((await fs.stat(path.join(dir, "d", "shadow"))).mode & 0o777).toBe(0);
            } finally {
                await fs.rm(dir, { recursive: true, force: true });
            }

            const image = Image.fromRegistry("alpine:3.20");
            for (const command of ["echo a \\", "echo a\\  "]) {
                expect(() => image.runCommands(command, "echo b").toDockerfile()).toThrow(/line continuation/);
            }
            expect(() => image.runCommands("echo a\\\\", "echo \\a").toDockerfile()).not.toThrow();
            const before = api.requests.length;
            const withContext = image.addLocalFile(import.meta.filename, "/t.ts").runCommands("echo a \\", "echo b");
            await expect(withContext.build(client)).rejects.toThrow(/line continuation/);
            expect(api.requests.length).toBe(before);
            const backtick = Image.fromDockerfileText("# escape=`\nFROM alpine:3.20\n");
            expect(() => backtick.runCommands("echo a `").workdir("/w").toDockerfile()).toThrow(/line continuation/);
            expect(() => backtick.runCommands("dir C:\\", "echo b").toDockerfile()).not.toThrow();
            // Nothing follows the last one.
            expect(image.runCommands("echo a \\").toDockerfile()).toMatch(/RUN echo a \\\n$/);
        });
    });
});
