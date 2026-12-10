import type * as grpc from "@grpc/grpc-js";
import type * as net from "net";
import {
    fromGrpcError,
    isGrpcAuthError,
    SandboxDisconnectedError,
    SandboxStreamError,
    SandboxUnreachableError,
} from "./errors.js";
import { createSandboxFilesystem, type SandboxFilesystem } from "./filesystem.js";
import type { SandboxHttpClient } from "./http.js";
import {
    computeClientExecDeadlineMs,
    normalizeInputBytes,
    resolveExecSecretsAndEnv,
    resolveExecWorkdirAndTimeout,
    type SandboxProcess,
    type SpawnOptions,
    startSandboxProcess,
    writeGrpcFrame,
} from "./process.js";
import {
    type ExecClientFrame,
    type ExecServerFrame,
    type ExecStart,
    type LogChunk,
    type LogsRequest,
    type PortClientFrame,
    type PortServerFrame,
    type ProtoTimestamp,
    Stream,
} from "./proto.js";
import type { Secret } from "./secret.js";
import {
    getSessionManagerForClient,
    type SandboxSessionManager,
    type SandboxSessionManagerOptions,
} from "./session.js";
import {
    assertWithinBufferedCopyLimit,
    concatUint8Arrays,
    extractTarToLocal,
    gzipBuffer,
    MAX_BUFFERED_COPY_BYTES,
    maybeGunzipBuffer,
    normalizePosixPath,
    packLocalPathToTar,
    resolveLocalCopyTarget,
    validateRemotePath,
} from "./tar.js";

const STDIN_CHUNK_SIZE = 32 << 10;
const STDERR_MAX = 64 << 10;
const PROBE_MAX = 4 << 10;

const UPLOAD_SCRIPT = 'if [ -d "$1" ]; then cd -- "$1" && echo dir; else cd -- "$2" && echo new; fi && exec tar -xf -';
const UPLOAD_SCRIPT_GZ =
    'if [ -d "$1" ]; then cd -- "$1" && mode=dir; else cd -- "$2" && mode=new; fi && ' +
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
    'if command -v gzip >/dev/null 2>&1; then echo "${mode}:gz" && exec tar -xzf -; ' +
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
    'else echo "${mode}:raw" && exec tar -xf -; fi';
const TOTALS_ANNOUNCED = "[hedra-cp] totals";
const LOSS_MARKER = "dropped: the broker stopped reading this sandbox's stream";
const TOTALS_RE = /Total bytes written: (\d+)/;
const DOWNLOAD_SCRIPT =
    "export LC_ALL=C\n" +
    "h=\n" +
    'if [ -L "$1/$2" ]; then if [ -d "$1/$2" ]; then set -- "$1" "$2/."; else h=-h; fi; fi\n' +
    'case "$(tar --version 2>/dev/null)" in\n' +
    `*GNU*) echo "${TOTALS_ANNOUNCED}" >&2; ` +
    'exec tar -cf - -b 64 --totals $h -C "$1" -- "$2" ;;\n' +
    '*) exec tar -cf - $h -C "$1" -- "$2" ;;\n' +
    "esac";
const DOWNLOAD_SCRIPT_GZ =
    "export LC_ALL=C\n" +
    "h=\n" +
    'if [ -L "$1/$2" ]; then if [ -d "$1/$2" ]; then set -- "$1" "$2/."; else h=-h; fi; fi\n' +
    "gz=0\n" +
    "if command -v gzip >/dev/null 2>&1; then gz=1; fi\n" +
    'case "$(tar --version 2>/dev/null)" in\n' +
    `*GNU*) echo "${TOTALS_ANNOUNCED}" >&2; ` +
    'if [ "$gz" = 1 ]; then exec tar -cf - -b 64 --totals -I "gzip -1" $h -C "$1" -- "$2"; ' +
    'else exec tar -cf - -b 64 --totals $h -C "$1" -- "$2"; fi ;;\n' +
    '*) if [ "$gz" = 1 ]; then exec tar -czf - $h -C "$1" -- "$2"; ' +
    'else exec tar -cf - $h -C "$1" -- "$2"; fi ;;\n' +
    "esac";
const ERR_NO_TAR = "the image has no `tar`; `cp` needs GNU tar and `sh` in the image";

const textDecoder = new TextDecoder("utf-8", { fatal: false });

export type OutputCallback = (chunk: Uint8Array) => void | Promise<void>;

export interface ExecResultInit {
    readonly exitCode: number;
    readonly stdout: Uint8Array;
    readonly stderr: Uint8Array;
    readonly timedOut: boolean;
}

/**
 * Low-level byte-oriented result returned by `SandboxStream.exec(...)`.
 */
export class ExecResult {
    public readonly exitCode: number;
    public readonly stdout: Uint8Array;
    public readonly stderr: Uint8Array;
    public readonly timedOut: boolean;

    constructor(init: ExecResultInit) {
        this.exitCode = init.exitCode;
        this.stdout = init.stdout;
        this.stderr = init.stderr;
        this.timedOut = init.timedOut;
    }

    public get stdoutText(): string {
        return textDecoder.decode(this.stdout);
    }

    public get stderrText(): string {
        return textDecoder.decode(this.stderr);
    }

    public get ok(): boolean {
        return this.exitCode === 0 && !this.timedOut;
    }

    public raiseForStatus(): ExecResult {
        if (this.ok) {
            return this;
        }
        const detail = this.stderrText.trim();
        const suffix = detail ? `: ${detail}` : "";
        if (this.timedOut) {
            throw new SandboxStreamError("timeout", `command timed out (exit ${this.exitCode})${suffix}`, {
                exit_code: this.exitCode,
                timed_out: true,
                stderr: this.stderrText,
            });
        }
        throw new SandboxStreamError("exec_failed", `command exited with code ${this.exitCode}${suffix}`, {
            exit_code: this.exitCode,
            timed_out: false,
            stderr: this.stderrText,
        });
    }
}

/**
 * Text-first result returned by high-level `Sandbox.exec(...)`.
 */
export class CommandResult {
    public readonly exitCode: number;
    public readonly stdout: string;
    public readonly stderr: string;
    public readonly stdoutBytes: Uint8Array;
    public readonly stderrBytes: Uint8Array;
    public readonly timedOut: boolean;

    constructor(init: ExecResultInit) {
        this.exitCode = init.exitCode;
        this.stdoutBytes = init.stdout;
        this.stderrBytes = init.stderr;
        this.stdout = textDecoder.decode(init.stdout);
        this.stderr = textDecoder.decode(init.stderr);
        this.timedOut = init.timedOut;
    }

    public static fromExecResult(result: ExecResult): CommandResult {
        return new CommandResult({
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            timedOut: result.timedOut,
        });
    }

    public get ok(): boolean {
        return this.exitCode === 0 && !this.timedOut;
    }

    public raiseForStatus(): CommandResult {
        if (this.ok) {
            return this;
        }
        const detail = this.stderr.trim();
        const suffix = detail ? `: ${detail}` : "";
        if (this.timedOut) {
            throw new SandboxStreamError("timeout", `command timed out (exit ${this.exitCode})${suffix}`, {
                exit_code: this.exitCode,
                timed_out: true,
                stderr: this.stderr,
            });
        }
        throw new SandboxStreamError("exec_failed", `command exited with code ${this.exitCode}${suffix}`, {
            exit_code: this.exitCode,
            timed_out: false,
            stderr: this.stderr,
        });
    }
}

export interface ExecOptions {
    env?: Record<string, string>;
    /**
     * Optional stdin payload or async byte stream.
     *
     * For async-iterable streams, up to 1 MiB of initial bytes are buffered for transparent
     * retry if a cached session token is rejected before the server accepts the stream; if more
     * than 1 MiB is streamed on an unauthenticated call, the call fails with `unauthenticated`
     * without running the command and the cached token is invalidated.
     */
    stdin?: Uint8Array | string | AsyncIterable<Uint8Array>;
    onStdout?: OutputCallback;
    onStderr?: OutputCallback;
    /** Working directory for the command. Requires server/broker support; older brokers ignore this field. */
    workdir?: string;
    /** Alias for `workdir`. Requires server/broker support; older brokers ignore this field. */
    cwd?: string;
    timeoutSeconds?: number;
    timeout?: number;
    /** Workspace secret names to inject into the command environment. Requires server/broker support; older brokers ignore this field. */
    secretNames?: readonly string[];
    /** Secrets to inject into the command environment. Named workspace secrets require server/broker support; older brokers ignore `secretNames`. */
    secrets?: readonly (Secret | string)[];
    signal?: AbortSignal;
}

export interface ExecTtyOptions {
    env?: Record<string, string>;
    rows?: number;
    cols?: number;
    /** Working directory for the TTY session. Requires server/broker support; older brokers ignore this field. */
    workdir?: string;
    /** Alias for `workdir`. Requires server/broker support; older brokers ignore this field. */
    cwd?: string;
    timeoutSeconds?: number;
    timeout?: number;
    /** Workspace secret names to inject into the TTY environment. Requires server/broker support; older brokers ignore this field. */
    secretNames?: readonly string[];
    /** Secrets to inject into the TTY environment. Named workspace secrets require server/broker support; older brokers ignore `secretNames`. */
    secrets?: readonly (Secret | string)[];
}

export type LogStreamName = "stdout" | "stderr" | "unspecified";

export interface LogChunkEvent {
    readonly data: Uint8Array;
    readonly text: string;
    readonly stream: LogStreamName;
    readonly at?: Date;
    readonly sessionId?: string;
    readonly eof: boolean;
}

export interface LogsOptions {
    since?: Date;
    follow?: boolean;
    signal?: AbortSignal;
}

export interface PortForwardOptions {
    localHost?: string;
    localPort?: number;
}

export interface CpOptions {
    compress?: boolean;
    signal?: AbortSignal;
    /** Maximum buffered transfer size in bytes (defaults to 512 MiB). */
    maxBytes?: number;
}

export function normalizeArgv(argv: string | readonly string[]): readonly string[] {
    if (typeof argv === "string") {
        return ["bash", "-c", argv];
    }
    return argv;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array> {
    return (
        typeof value === "object" &&
        value !== null &&
        Symbol.asyncIterator in value &&
        typeof (value as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function"
    );
}

const MAX_AUTH_REPLAY_BYTES = 1 << 20;

interface TtyRetryContext {
    readonly manager: SandboxSessionManager;
    readonly sandboxId: string;
    readonly replica: number;
    readonly startFrame: ExecClientFrame;
    readonly timeoutSeconds?: number;
    readonly initialToken: string;
}

let createTtySessionImpl!: (
    call: grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>,
    internalOptions?: {
        timeoutSeconds?: number;
        onAuthError?: (token: string) => void;
        retryCtx?: TtyRetryContext;
    },
) => TTYSession;

/**
 * Interactive PTY session opened by `SandboxStream.execTty`.
 */
export class TTYSession {
    private call: grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>;
    private _exitCode: number | null = null;
    private _timedOut = false;
    private _closed = false;
    private streamClosed = false;
    private writeTail: Promise<void> = Promise.resolve();

    private readonly outputQueue: Uint8Array[] = [];
    private outputEnded = false;
    private outputErr: SandboxStreamError | undefined;
    private outputWaiter: (() => void) | undefined;
    private timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    private receivedAnyFrame = false;
    private headersConfirmed = false;
    private replayOverflow = false;
    private pendingReplayWrites: ExecClientFrame[] = [];
    private pendingReplayBytes = 0;
    private pendingReplayEnd = false;
    private retryingAuth = false;
    private authRetryPromise: Promise<void> | undefined;
    private readonly retryCtx: TtyRetryContext | undefined;
    private readonly timeoutSeconds: number | undefined;
    private readonly onAuthError: ((token: string) => void) | undefined;

    private constructor(
        call: grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>,
        internalOptions?: {
            timeoutSeconds?: number;
            onAuthError?: (token: string) => void;
            retryCtx?: TtyRetryContext;
        },
    ) {
        this.call = call;
        this.timeoutSeconds = internalOptions?.timeoutSeconds;
        this.onAuthError = internalOptions?.onAuthError;
        this.retryCtx = internalOptions?.retryCtx;

        for (const prop of ["call", "retryCtx", "onAuthError", "authRetryPromise"] as const) {
            Object.defineProperty(this, prop, {
                value: this[prop],
                enumerable: false,
                writable: prop === "call" || prop === "authRetryPromise",
                configurable: true,
            });
        }

        if (this.timeoutSeconds !== undefined && this.timeoutSeconds > 0) {
            const deadlineMs = computeClientExecDeadlineMs(this.timeoutSeconds);
            this.timeoutTimer = setTimeout(() => {
                this.timeoutTimer = undefined;
                if (this.outputEnded || this._exitCode !== null) {
                    return;
                }
                this._timedOut = true;
                this._closed = true;
                this.streamClosed = true;
                this._exitCode = 124;
                this.outputEnded = true;
                try {
                    this.call.cancel();
                } catch {
                    // ignore
                }
                this.notify();
            }, deadlineMs);
        }

        this.attachCall(call, internalOptions?.retryCtx?.initialToken ?? "", 0);
    }

    public toJSON(): { exitCode: number | null; timedOut: boolean; closed: boolean } {
        return {
            exitCode: this._exitCode,
            timedOut: this._timedOut,
            closed: this._closed,
        };
    }

    public toString(): string {
        return `TTYSession(exitCode=${this._exitCode}, timedOut=${this._timedOut})`;
    }

    static {
        createTtySessionImpl = (
            call: grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>,
            internalOptions?: {
                timeoutSeconds?: number;
                onAuthError?: (token: string) => void;
                retryCtx?: TtyRetryContext;
            },
        ): TTYSession => new TTYSession(call, internalOptions);
    }

    private clearTimer(): void {
        if (this.timeoutTimer !== undefined) {
            clearTimeout(this.timeoutTimer);
            this.timeoutTimer = undefined;
        }
    }

    private notify(): void {
        const w = this.outputWaiter;
        this.outputWaiter = undefined;
        if (w) {
            w();
        }
    }

    private recordReplayFrame(frame: ExecClientFrame): void {
        if (!this.retryCtx || this.headersConfirmed || this.replayOverflow) {
            return;
        }
        const sz = frame.frame === "stdin" ? frame.stdin.byteLength : 16;
        if (this.pendingReplayBytes + sz > MAX_AUTH_REPLAY_BYTES) {
            this.replayOverflow = true;
            this.pendingReplayWrites = [];
            return;
        }
        this.pendingReplayBytes += sz;
        this.pendingReplayWrites.push(frame);
    }

    private attachCall(
        call: grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>,
        token: string,
        attempt: number,
    ): void {
        this.call = call;
        const onMetadata = (): void => {
            this.headersConfirmed = true;
            this.pendingReplayWrites = [];
        };
        const onData = (frame: ExecServerFrame): void => {
            this.receivedAnyFrame = true;
            this.headersConfirmed = true;
            this.pendingReplayWrites = [];
            if (frame.frame === "data") {
                if (frame.data.chunk.length > 0) {
                    this.outputQueue.push(frame.data.chunk);
                    this.notify();
                }
            } else if (frame.frame === "exitCode") {
                this._exitCode = frame.exitCode;
                this._timedOut = Boolean(frame.exitTimedOut);
                this.clearTimer();
            }
        };
        const detach = (): void => {
            call.removeListener("metadata", onMetadata);
            call.removeListener("data", onData);
            call.removeListener("error", onError);
            call.on("error", () => {});
            call.removeListener("end", onEnd);
            call.removeListener("status", onStatus);
            call.removeListener("close", onClose);
        };
        const onError = (err: unknown): void => {
            if (
                attempt === 0 &&
                !this.headersConfirmed &&
                !this.receivedAnyFrame &&
                !this.replayOverflow &&
                !this._closed &&
                !this.outputEnded &&
                this.retryCtx &&
                isGrpcAuthError(err)
            ) {
                detach();
                try {
                    call.cancel();
                } catch {
                    // ignore
                }
                void this.retryAfterAuthFailure(token);
                return;
            }
            this.clearTimer();
            this.streamClosed = true;
            if (isGrpcAuthError(err)) {
                this.onAuthError?.(token);
            }
            const isDeadlineExceeded =
                this.timeoutSeconds !== undefined &&
                this.timeoutSeconds > 0 &&
                typeof err === "object" &&
                err !== null &&
                (err as { code?: number }).code === 4;
            if (isDeadlineExceeded && this._exitCode === null) {
                this._timedOut = true;
                this._closed = true;
                this._exitCode = 124;
            } else if (!this._closed && this._exitCode === null) {
                this.outputErr = fromGrpcError(err);
            }
            this.outputEnded = true;
            this.notify();
        };
        const onEnd = (): void => {
            this.clearTimer();
            this.streamClosed = true;
            this.outputEnded = true;
            this.notify();
        };
        const onStatus = (): void => {
            this.streamClosed = true;
        };
        const onClose = (): void => {
            this.streamClosed = true;
        };

        call.once("metadata", onMetadata);
        call.on("data", onData);
        call.on("error", onError);
        call.on("end", onEnd);
        call.once("status", onStatus);
        call.once("close", onClose);
    }

    private async retryAfterAuthFailure(staleToken: string): Promise<void> {
        const ctx = this.retryCtx;
        if (!ctx || this._closed || this.outputEnded) {
            return;
        }
        this.retryingAuth = true;
        const swapPromise = (async (): Promise<void> => {
            try {
                ctx.manager.invalidate(ctx.sandboxId, ctx.replica, staleToken);
                const session = await ctx.manager.getSession(ctx.sandboxId, ctx.replica, {
                    forceRefresh: true,
                    staleToken,
                });
                if (this._closed || this.outputEnded) {
                    return;
                }
                const callOptions: grpc.CallOptions | undefined =
                    ctx.timeoutSeconds !== undefined && ctx.timeoutSeconds > 0
                        ? { deadline: new Date(Date.now() + computeClientExecDeadlineMs(ctx.timeoutSeconds) + 3000) }
                        : undefined;
                const newCall = session.client.Exec(session.metadata, callOptions);
                const framesToReplay = [ctx.startFrame, ...this.pendingReplayWrites];
                const shouldEnd = this.pendingReplayEnd;
                this.pendingReplayWrites = [];
                this.headersConfirmed = true;
                this.attachCall(newCall, session.credentials.token, 1);
                for (const frame of framesToReplay) {
                    if (this._closed || this.outputEnded) {
                        return;
                    }
                    await writeGrpcFrame(newCall, frame);
                }
                if (shouldEnd && !this._closed && !this.outputEnded) {
                    newCall.end();
                }
            } catch (err) {
                if (!this._closed && !this.outputEnded) {
                    this.streamClosed = true;
                    this.outputErr = fromGrpcError(err);
                    this.outputEnded = true;
                    this.notify();
                }
            } finally {
                this.retryingAuth = false;
            }
        })();
        this.authRetryPromise = swapPromise;
        this.writeTail = this.writeTail.then(
            () => swapPromise,
            () => swapPromise,
        );
        await swapPromise;
    }

    public get exitCode(): number | null {
        return this._exitCode;
    }

    public get timedOut(): boolean {
        return this._timedOut;
    }

    public async sendStdin(data: Uint8Array | string): Promise<void> {
        const raw = normalizeInputBytes(data);
        if (raw.length === 0) {
            return;
        }
        const run = async (): Promise<void> => {
            if (this.streamClosed || this._closed) {
                throw new SandboxStreamError("cancelled", "TTY stream has already ended");
            }
            for (let offset = 0; offset < raw.length; offset += STDIN_CHUNK_SIZE) {
                if (this.streamClosed || this._closed) {
                    throw new SandboxStreamError("cancelled", "TTY stream has already ended");
                }
                const slice = raw.subarray(offset, Math.min(offset + STDIN_CHUNK_SIZE, raw.length));
                const frame: ExecClientFrame = { frame: "stdin", stdin: slice };
                this.recordReplayFrame(frame);
                const callBeforeWrite = this.call;
                try {
                    await writeGrpcFrame(callBeforeWrite, frame);
                } catch (err) {
                    const retryPromise = this.authRetryPromise;
                    if (this.retryingAuth || (retryPromise !== undefined && this.call !== callBeforeWrite)) {
                        if (retryPromise) {
                            await retryPromise;
                        }
                        if (this.streamClosed || this._closed || this.outputEnded) {
                            throw this.outputErr ?? new SandboxStreamError("cancelled", "TTY stream has already ended");
                        }
                        continue;
                    }
                    throw err;
                }
            }
        };
        const next = this.writeTail.then(run, run);
        this.writeTail = next.catch(() => {});
        return next;
    }

    public async sendEof(): Promise<void> {
        const run = async (): Promise<void> => {
            if (this.streamClosed || this._closed) {
                throw new SandboxStreamError("cancelled", "TTY stream has already ended");
            }
            const eofFrame: ExecClientFrame = { frame: "stdinEof", stdinEof: true };
            this.recordReplayFrame(eofFrame);
            this.pendingReplayEnd = true;
            try {
                await writeGrpcFrame(this.call, eofFrame);
                this.call.end();
            } catch (err) {
                if (this.retryingAuth) {
                    return;
                }
                throw err;
            }
        };
        const next = this.writeTail.then(run, run);
        this.writeTail = next.catch(() => {});
        return next;
    }

    public async resize(rows: number, cols: number): Promise<void> {
        if (rows <= 0 || cols <= 0) {
            throw new Error("rows and cols must be positive integers");
        }
        const run = async (): Promise<void> => {
            if (this.streamClosed || this._closed) {
                throw new SandboxStreamError("cancelled", "TTY stream has already ended");
            }
            const frame: ExecClientFrame = { frame: "resize", resize: { rows, cols } };
            this.recordReplayFrame(frame);
            try {
                await writeGrpcFrame(this.call, frame);
            } catch (err) {
                if (this.retryingAuth) {
                    return;
                }
                throw err;
            }
        };
        const next = this.writeTail.then(run, run);
        this.writeTail = next.catch(() => {});
        return next;
    }

    public async *readOutput(): AsyncGenerator<Uint8Array> {
        while (true) {
            while (this.outputQueue.length > 0) {
                yield this.outputQueue.shift() as Uint8Array;
            }
            if (this.outputEnded) {
                if (this.outputErr) {
                    throw this.outputErr;
                }
                return;
            }
            await new Promise<void>((resolve) => {
                this.outputWaiter = resolve;
            });
        }
    }

    public async close(): Promise<void> {
        if (this._closed) {
            return;
        }
        this._closed = true;
        this.streamClosed = true;
        this.pendingReplayWrites = [];
        this.clearTimer();
        try {
            this.call.cancel();
        } catch {
            // ignore
        }
        // A close during the auth retry's re-mint cancels a detached call, so end the output here.
        this.outputEnded = true;
        this.notify();
    }

    /** @internal */
    public get isRetryingAuth(): boolean {
        return this.retryingAuth;
    }
}

Object.defineProperty(TTYSession.prototype, Symbol.for("nodejs.util.inspect.custom"), {
    value(this: TTYSession): string {
        return this.toString();
    },
    enumerable: false,
    configurable: true,
});

let createPortForwardImpl!: (
    manager: SandboxSessionManager,
    sandboxId: string,
    remotePort: number,
    replica?: number,
    options?: PortForwardOptions,
) => PortForward;

/**
 * Local loopback TCP server forwarding connections to a sandbox port via `SessionService.PortForward`.
 */
export class PortForward {
    private readonly manager: SandboxSessionManager;
    private readonly sandboxId: string;
    private readonly replica: number;
    private readonly _remotePort: number;
    private _localHost: string;
    private readonly requestedLocalPort: number;
    private _boundLocalPort: number;
    private server: net.Server | undefined;
    private readonly activeSockets: Set<net.Socket> = new Set();
    private readonly activeCalls: Set<grpc.ClientDuplexStream<PortClientFrame, PortServerFrame>> = new Set();
    private closed = false;

    private constructor(
        manager: SandboxSessionManager,
        sandboxId: string,
        remotePort: number,
        replica = 0,
        options?: PortForwardOptions,
    ) {
        if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
            throw new Error(`remotePort must be between 1 and 65535, got ${remotePort}`);
        }
        const localPort = options?.localPort ?? 0;
        if (!Number.isInteger(localPort) || localPort < 0 || localPort > 65535) {
            throw new Error(`localPort must be between 0 and 65535, got ${localPort}`);
        }
        this.manager = manager;
        this.sandboxId = sandboxId;
        this.replica = replica;
        this._remotePort = remotePort;
        this._localHost = options?.localHost ?? "127.0.0.1";
        this.requestedLocalPort = localPort;
        this._boundLocalPort = localPort;
        for (const prop of ["manager", "server", "activeSockets", "activeCalls"] as const) {
            Object.defineProperty(this, prop, {
                value: this[prop],
                enumerable: false,
                writable: prop === "server",
                configurable: true,
            });
        }
    }

    public toJSON(): { localHost: string; localPort: number; remotePort: number } {
        return {
            localHost: this._localHost,
            localPort: this._boundLocalPort,
            remotePort: this._remotePort,
        };
    }

    public toString(): string {
        return `PortForward(${this._localHost}:${this._boundLocalPort} -> ${this._remotePort})`;
    }

    static {
        createPortForwardImpl = (
            manager: SandboxSessionManager,
            sandboxId: string,
            remotePort: number,
            replica = 0,
            options?: PortForwardOptions,
        ): PortForward => new PortForward(manager, sandboxId, remotePort, replica, options);
    }

    public get remotePort(): number {
        return this._remotePort;
    }

    public get localHost(): string {
        return this._localHost;
    }

    public get localPort(): number {
        return this._boundLocalPort;
    }

    public get address(): [string, number] {
        return [this._localHost, this._boundLocalPort];
    }

    public async start(): Promise<PortForward> {
        if (this.server) {
            return this;
        }
        this.closed = false;
        const netMod = await import("net");
        const server = netMod.createServer({ allowHalfOpen: true }, (socket) => {
            if (this.closed) {
                socket.destroy();
                return;
            }
            this.activeSockets.add(socket);
            socket.on("error", () => {
                // Reported through 'close'. Without a listener a reset during mint crashes Node.
            });
            socket.once("close", () => {
                this.activeSockets.delete(socket);
            });
            void this.bridgeSocket(socket);
        });

        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(this.requestedLocalPort, this._localHost, () => {
                server.removeListener("error", reject);
                resolve();
            });
        });

        this.server = server;
        const addr = server.address();
        if (addr && typeof addr !== "string") {
            this._localHost = addr.address;
            this._boundLocalPort = addr.port;
        }
        return this;
    }

    private async bridgeSocket(socket: net.Socket): Promise<void> {
        socket.pause();
        let staleToken: string | undefined;
        let attempt0Chunks: Uint8Array[] = [];
        let attempt0BufferedBytes = 0;
        let attempt0ReplayOverflow = false;
        let attempt0LocalEnded = false;
        const resetSocket = (err?: unknown): void => {
            if (!socket.destroyed) {
                if (typeof socket.resetAndDestroy === "function") {
                    socket.resetAndDestroy();
                } else {
                    socket.destroy(err instanceof Error ? err : undefined);
                }
            }
        };

        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                const session = await this.manager.getSession(this.sandboxId, this.replica, {
                    forceRefresh: attempt > 0,
                    staleToken,
                });
                if (this.closed || socket.destroyed) {
                    return;
                }
                const call = session.client.PortForward(session.metadata);
                this.activeCalls.add(call);
                let remoteTransferred = false;
                let headersConfirmed = attempt > 0;
                if (socket.readableEnded) {
                    // The client's FIN arrived while minting (attempt 0) or between attempts, while no 'end' listener was attached.
                    attempt0LocalEnded = true;
                }
                let localEnded: boolean = attempt0LocalEnded;
                let remoteEnded = false;

                try {
                    await writeGrpcFrame(call, { frame: "open", open: this._remotePort });
                    if (attempt > 0 && attempt0Chunks.length > 0) {
                        for (const chunk of attempt0Chunks) {
                            await writeGrpcFrame(call, { frame: "data", data: chunk });
                        }
                        attempt0Chunks = [];
                    }
                    if (localEnded) {
                        await writeGrpcFrame(call, { frame: "eof", eof: true });
                        call.end();
                    }

                    await new Promise<void>((resolve, reject) => {
                        let settled = false;
                        let callPaused = false;
                        let callStatusReceived = false;
                        let socketPausedForCall = false;
                        let socketPausedForPendingCap = false;
                        let pendingClientChunks: Uint8Array[] = [];
                        let pendingClientBytes = 0;
                        let pendingLocalEof = false;

                        const finish = (err?: unknown): void => {
                            if (settled) {
                                return;
                            }
                            settled = true;
                            pendingClientChunks = [];
                            pendingClientBytes = 0;
                            pendingLocalEof = false;
                            socket.pause();
                            socket.removeListener("data", onSocketData);
                            socket.removeListener("end", onSocketEnd);
                            socket.removeListener("error", onSocketErr);
                            socket.removeListener("close", onSocketClose);
                            call.removeListener("metadata", onCallMetadata);
                            call.removeListener("status", onCallStatus);
                            call.removeListener("data", onCallData);
                            call.removeListener("error", onCallErr);
                            // The call can still end in an error after this (our cancel, a late status):
                            // keep a listener so grpc-js never emits it unhandled.
                            call.on("error", () => {});
                            call.removeListener("end", onCallEnd);
                            if (err !== undefined) {
                                reject(err);
                            } else {
                                resolve();
                            }
                        };

                        const onCallMetadata = (): void => {
                            headersConfirmed = true;
                            attempt0Chunks = [];
                        };
                        const onCallStatus = (): void => {
                            callStatusReceived = true;
                        };

                        const flushPendingClient = (): void => {
                            if (settled || callPaused || callStatusReceived || socketPausedForCall) {
                                return;
                            }
                            while (pendingClientChunks.length > 0) {
                                if (settled || callPaused || callStatusReceived) {
                                    return;
                                }
                                const next = pendingClientChunks.shift() as Uint8Array;
                                pendingClientBytes -= next.byteLength;
                                let ok = true;
                                try {
                                    ok = call.write({
                                        frame: "data",
                                        data: next,
                                    });
                                } catch {
                                    return;
                                }
                                if (!ok) {
                                    socketPausedForCall = true;
                                    socket.pause();
                                    call.once("drain", () => {
                                        socketPausedForCall = false;
                                        if (!settled && !socket.destroyed) {
                                            flushPendingClient();
                                            if (
                                                !settled &&
                                                !socket.destroyed &&
                                                !socketPausedForCall &&
                                                !socketPausedForPendingCap &&
                                                !localEnded
                                            ) {
                                                socket.resume();
                                            }
                                        }
                                    });
                                    return;
                                }
                            }
                            if (socketPausedForPendingCap) {
                                socketPausedForPendingCap = false;
                                if (!settled && !socket.destroyed && !socketPausedForCall && !localEnded) {
                                    socket.resume();
                                }
                            }
                            if (pendingLocalEof) {
                                pendingLocalEof = false;
                                try {
                                    call.write({ frame: "eof", eof: true });
                                    call.end();
                                } catch {
                                    // ignore
                                }
                            }
                        };

                        const onSocketData = (chunk: Buffer): void => {
                            const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                            if (attempt === 0 && !headersConfirmed && !attempt0ReplayOverflow) {
                                if (attempt0BufferedBytes + bytes.byteLength <= MAX_AUTH_REPLAY_BYTES) {
                                    attempt0Chunks.push(bytes.slice());
                                    attempt0BufferedBytes += bytes.byteLength;
                                } else {
                                    attempt0ReplayOverflow = true;
                                    attempt0Chunks = [];
                                }
                            }
                            if (callStatusReceived) {
                                return;
                            }
                            if (callPaused || pendingClientChunks.length > 0 || socketPausedForCall) {
                                // Hold client bytes while the gRPC call is paused for socket backpressure:
                                // unpushed server trailers may have already half-closed the HTTP/2 stream,
                                // and calling call.write() now would turn a clean OK into INTERNAL and drop
                                // the unpushed download tail.
                                pendingClientChunks.push(bytes.slice());
                                pendingClientBytes += bytes.byteLength;
                                if (pendingClientBytes >= 64 * 1024 && !socketPausedForPendingCap) {
                                    socketPausedForPendingCap = true;
                                    socket.pause();
                                }
                                return;
                            }
                            let ok = true;
                            try {
                                ok = call.write({
                                    frame: "data",
                                    data: bytes,
                                });
                            } catch {
                                return;
                            }
                            if (!ok) {
                                socketPausedForCall = true;
                                socket.pause();
                                call.once("drain", () => {
                                    socketPausedForCall = false;
                                    if (!settled && !socket.destroyed) {
                                        flushPendingClient();
                                        if (
                                            !settled &&
                                            !socket.destroyed &&
                                            !socketPausedForCall &&
                                            !socketPausedForPendingCap &&
                                            !localEnded
                                        ) {
                                            socket.resume();
                                        }
                                    }
                                });
                            }
                        };
                        const onSocketEnd = (): void => {
                            localEnded = true;
                            if (attempt === 0 && !headersConfirmed) {
                                attempt0LocalEnded = true;
                            }
                            if (!callStatusReceived) {
                                if (callPaused || pendingClientChunks.length > 0 || socketPausedForCall) {
                                    pendingLocalEof = true;
                                } else {
                                    try {
                                        call.write({ frame: "eof", eof: true });
                                        call.end();
                                    } catch {
                                        // ignore
                                    }
                                }
                            }
                            if (remoteEnded) {
                                finish();
                            }
                        };
                        const onSocketErr = (): void => {
                            try {
                                call.cancel();
                            } catch {
                                // ignore
                            }
                            finish();
                        };
                        const onSocketClose = (): void => {
                            try {
                                call.cancel();
                            } catch {
                                // ignore
                            }
                            finish();
                        };

                        const onCallData = (frame: PortServerFrame): void => {
                            headersConfirmed = true;
                            attempt0Chunks = [];
                            if (frame.frame === "data" && frame.data.length > 0) {
                                remoteTransferred = true;
                                if (!socket.destroyed) {
                                    const ok = socket.write(frame.data);
                                    if (!ok && !callPaused) {
                                        callPaused = true;
                                        call.pause();
                                        socket.once("drain", () => {
                                            callPaused = false;
                                            if (!settled) {
                                                call.resume();
                                                setImmediate(flushPendingClient);
                                            }
                                        });
                                    }
                                }
                            } else if (frame.frame === "eof") {
                                remoteEnded = true;
                                if (!socket.destroyed && !socket.writableEnded) {
                                    socket.end();
                                }
                                if (localEnded) {
                                    finish();
                                }
                            }
                        };
                        const onCallErr = (err: unknown): void => {
                            if (
                                attempt === 0 &&
                                !remoteTransferred &&
                                !attempt0ReplayOverflow &&
                                isGrpcAuthError(err)
                            ) {
                                finish(err);
                                return;
                            }
                            if (isGrpcAuthError(err)) {
                                this.manager.invalidate(this.sandboxId, this.replica, session.credentials.token);
                            }
                            resetSocket(err);
                            finish();
                        };
                        const onCallEnd = (): void => {
                            remoteEnded = true;
                            if (!socket.destroyed && !socket.writableEnded) {
                                socket.end();
                            }
                            finish();
                        };

                        call.once("metadata", onCallMetadata);
                        call.once("status", onCallStatus);
                        call.on("data", onCallData);
                        call.on("error", onCallErr);
                        call.on("end", onCallEnd);

                        socket.on("data", onSocketData);
                        socket.on("end", onSocketEnd);
                        socket.on("error", onSocketErr);
                        socket.on("close", onSocketClose);
                        if (!localEnded) {
                            socket.resume();
                        }
                    });
                    return;
                } catch (err) {
                    this.activeCalls.delete(call);
                    call.on("error", () => {});
                    try {
                        call.cancel();
                    } catch {
                        // ignore
                    }
                    if (isGrpcAuthError(err)) {
                        this.manager.invalidate(this.sandboxId, this.replica, session.credentials.token);
                    }
                    if (attempt === 0 && !remoteTransferred && !attempt0ReplayOverflow && isGrpcAuthError(err)) {
                        staleToken = session.credentials.token;
                        continue;
                    }
                    resetSocket(err);
                    return;
                } finally {
                    this.activeCalls.delete(call);
                }
            }
        } catch (err) {
            // Reset socket on connection/mint failure so callers don't mistake a failed upload for a clean FIN.
            resetSocket(err);
        } finally {
            if (!socket.destroyed) {
                if (!socket.writableEnded) {
                    socket.destroy();
                } else if (socket.readableEnded) {
                    if (socket.writableFinished) {
                        socket.destroy();
                    } else {
                        socket.once("finish", () => {
                            if (!socket.destroyed) {
                                socket.destroy();
                            }
                        });
                    }
                } else {
                    // Drain and discard until the client closes: closing with unread input makes
                    // Linux reset the connection and drop the tail we just wrote.
                    socket.on("data", () => {});
                    socket.resume();
                    let fallback: ReturnType<typeof setTimeout> | undefined;
                    const clearFallback = (): void => {
                        if (fallback !== undefined) {
                            clearTimeout(fallback);
                            fallback = undefined;
                        }
                    };
                    const armFallback = (): void => {
                        if (socket.destroyed || socket.readableEnded || fallback !== undefined) {
                            return;
                        }
                        fallback = setTimeout(() => {
                            fallback = undefined;
                            if (!socket.destroyed) {
                                socket.destroy();
                            }
                        }, 30_000);
                        fallback.unref?.();
                    };
                    const destroyWhenFlushed = (): void => {
                        clearFallback();
                        if (socket.destroyed) {
                            return;
                        }
                        if (socket.writableFinished) {
                            socket.destroy();
                        } else {
                            socket.once("finish", () => {
                                if (!socket.destroyed) {
                                    socket.destroy();
                                }
                            });
                        }
                    };
                    if (socket.writableFinished) {
                        armFallback();
                    } else {
                        socket.once("finish", armFallback);
                    }
                    socket.once("end", destroyWhenFlushed);
                    socket.once("close", clearFallback);
                }
            }
        }
    }

    public async close(): Promise<void> {
        this.closed = true;
        const server = this.server;
        this.server = undefined;
        for (const call of this.activeCalls) {
            try {
                call.cancel();
            } catch {
                // ignore
            }
        }
        this.activeCalls.clear();
        for (const sock of this.activeSockets) {
            try {
                if (!sock.destroyed) {
                    if ((!sock.writableEnded || !sock.writableFinished) && typeof sock.resetAndDestroy === "function") {
                        sock.resetAndDestroy();
                    } else {
                        sock.destroy();
                    }
                }
            } catch {
                // ignore
            }
        }
        this.activeSockets.clear();
        if (server) {
            await new Promise<void>((resolve) => {
                server.close(() => resolve());
            });
        }
    }

    public async [Symbol.asyncDispose](): Promise<void> {
        await this.close();
    }
}

Object.defineProperty(PortForward.prototype, Symbol.for("nodejs.util.inspect.custom"), {
    value(this: PortForward): string {
        return this.toString();
    },
    enumerable: false,
    configurable: true,
});

// ------------------------------------------------------------------ Copy helpers

class CopyAbortedError extends Error {}

function isNoTar(code: number, hadOutput: boolean): boolean {
    return code === 127 || (code === 2 && !hadOutput);
}

function incompleteError(err: SandboxStreamError, message: string): SandboxStreamError {
    if (err instanceof SandboxDisconnectedError) {
        return new SandboxDisconnectedError(message, err.details);
    }
    if (err instanceof SandboxUnreachableError) {
        return new SandboxUnreachableError(message, err.details);
    }
    return new SandboxStreamError(err.code, message, err.details);
}

class CopyStderrParser {
    private partial = "";
    private kept = "";
    public any = false;
    public gnu = false;
    public dropped = false;
    public totals: number | undefined;

    public write(data: Uint8Array): void {
        if (data.length > 0) {
            this.any = true;
        }
        this.partial += textDecoder.decode(data);
        while (true) {
            const idx = this.partial.indexOf("\n");
            if (idx < 0) {
                break;
            }
            const line = this.partial.slice(0, idx + 1);
            this.partial = this.partial.slice(idx + 1);
            this.handleLine(line);
        }
        if (this.partial.length > STDERR_MAX) {
            this.flush();
        }
    }

    public flush(): void {
        if (this.partial.length > 0) {
            const line = this.partial;
            this.partial = "";
            this.handleLine(line);
        }
    }

    private handleLine(line: string): void {
        if (line.includes(TOTALS_ANNOUNCED)) {
            this.gnu = true;
            return;
        }
        const m = TOTALS_RE.exec(line);
        if (m) {
            this.totals = Number.parseInt(m[1], 10);
            return;
        }
        if (line.includes(LOSS_MARKER)) {
            this.dropped = true;
        }
        const room = STDERR_MAX - this.kept.length;
        if (room > 0) {
            this.kept += line.slice(0, room);
        }
    }

    public text(): string {
        this.flush();
        return this.kept.trim();
    }
}

let createSandboxStreamInternalImpl!: (
    manager: SandboxSessionManager,
    sandboxId: string,
    replica?: number,
) => SandboxStream;

/**
 * Async streaming handle bound to one sandbox replica.
 */
export class SandboxStream {
    private readonly manager: SandboxSessionManager;
    private readonly _sandboxId: string;
    private readonly _replica: number;
    private _fs: SandboxFilesystem | undefined;

    private constructor(manager: SandboxSessionManager, sandboxId: string, replica = 0) {
        this.manager = manager;
        this._sandboxId = sandboxId;
        this._replica = replica;
        for (const prop of ["manager", "_fs"] as const) {
            Object.defineProperty(this, prop, {
                value: this[prop],
                enumerable: false,
                writable: prop === "_fs",
                configurable: true,
            });
        }
    }

    public toJSON(): { sandboxId: string; replica: number } {
        return { sandboxId: this._sandboxId, replica: this._replica };
    }

    public toString(): string {
        return `SandboxStream(sandboxId=${JSON.stringify(this._sandboxId)}, replica=${this._replica})`;
    }

    static {
        createSandboxStreamInternalImpl = (
            manager: SandboxSessionManager,
            sandboxId: string,
            replica = 0,
        ): SandboxStream => new SandboxStream(manager, sandboxId, replica);
    }

    public get sandboxId(): string {
        return this._sandboxId;
    }

    public get replica(): number {
        return this._replica;
    }

    public get fs(): SandboxFilesystem {
        if (!this._fs) {
            this._fs = createSandboxFilesystem(this.manager, this._sandboxId, this._replica, async (argv) => {
                const res = await this.exec(argv);
                return { exitCode: res.exitCode, stderr: res.stderr };
            });
        }
        return this._fs;
    }

    public async exec(argv: string | readonly string[], options?: ExecOptions): Promise<ExecResult> {
        const argvList = normalizeArgv(argv);
        let stdinBytes: Uint8Array | undefined;
        let stdinStream: AsyncIterable<Uint8Array> | undefined;
        if (options?.stdin !== undefined) {
            if (typeof options.stdin === "string" || options.stdin instanceof Uint8Array) {
                stdinBytes = normalizeInputBytes(options.stdin);
            } else if (isAsyncIterable(options.stdin)) {
                stdinStream = options.stdin;
            } else {
                throw new TypeError("stdin must be Uint8Array, string, or AsyncIterable<Uint8Array>");
            }
        }

        const { workdir, timeoutSeconds } = resolveExecWorkdirAndTimeout(options);
        const { env, secretNames } = resolveExecSecretsAndEnv(options);
        const start: ExecStart = {
            argv: [...argvList],
            tty: false,
            env,
        };
        if (workdir) {
            start.workdir = workdir;
        }
        if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
            start.timeoutSeconds = Math.ceil(timeoutSeconds);
        }
        if (secretNames.length > 0) {
            start.secretNames = secretNames;
        }
        const startFrame: ExecClientFrame = { frame: "start", start };

        let staleToken: string | undefined;
        let sharedStdinIterator: AsyncIterator<Uint8Array> | undefined;
        let pendingStdinNext: Promise<IteratorResult<Uint8Array>> | undefined;
        let stdinReplayChunks: Uint8Array[] = [];
        let stdinReplayBytes = 0;
        let stdinReplayOverflow = false;
        let stdinReplayEnded = false;
        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                const session = await this.manager.getSession(this._sandboxId, this._replica, {
                    forceRefresh: attempt > 0,
                    staleToken,
                    signal: options?.signal,
                });
                const clientDeadlineMs =
                    timeoutSeconds !== undefined && timeoutSeconds > 0
                        ? computeClientExecDeadlineMs(timeoutSeconds)
                        : undefined;
                const callOptions: grpc.CallOptions | undefined =
                    clientDeadlineMs !== undefined
                        ? { deadline: new Date(Date.now() + clientDeadlineMs + 3000) }
                        : undefined;
                const call = session.client.Exec(session.metadata, callOptions);

                const outChunks: Uint8Array[] = [];
                const errChunks: Uint8Array[] = [];
                let exitCode = -1;
                let hasExitCode = false;
                let timedOut = false;
                let clientTimedOut = false;
                let receivedAnyFrame = false;
                let headersConfirmed = attempt > 0;
                let stdinError: unknown;
                let callbackError: unknown;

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

                const incomingFrames: ExecServerFrame[] = [];
                let streamEnded = false;
                let streamError: unknown;
                let readWaiter: (() => void) | undefined;
                let resolveStreamEnded!: () => void;
                const streamEndedPromise = new Promise<void>((resolve) => {
                    resolveStreamEnded = resolve;
                });
                const markStreamEnded = (): void => {
                    if (!streamEnded) {
                        streamEnded = true;
                        resolveStreamEnded();
                    }
                };
                const wakeReader = (): void => {
                    const w = readWaiter;
                    readWaiter = undefined;
                    if (w) {
                        w();
                    }
                };

                let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
                if (clientDeadlineMs !== undefined) {
                    timeoutTimer = setTimeout(() => {
                        timeoutTimer = undefined;
                        if (!streamEnded && !hasExitCode) {
                            clientTimedOut = true;
                            try {
                                call.cancel();
                            } catch {
                                // ignore
                            }
                        }
                    }, clientDeadlineMs);
                }

                call.once("metadata", () => {
                    headersConfirmed = true;
                    stdinReplayChunks = [];
                });
                call.on("data", (frame: ExecServerFrame) => {
                    headersConfirmed = true;
                    stdinReplayChunks = [];
                    if (frame.frame === "exitCode") {
                        hasExitCode = true;
                        if (timeoutTimer !== undefined) {
                            clearTimeout(timeoutTimer);
                            timeoutTimer = undefined;
                        }
                    }
                    incomingFrames.push(frame);
                    wakeReader();
                });
                call.on("error", (err: unknown) => {
                    streamError = err;
                    markStreamEnded();
                    wakeReader();
                });
                call.on("end", () => {
                    markStreamEnded();
                    wakeReader();
                });

                const writerDone = (async (): Promise<void> => {
                    try {
                        await writeGrpcFrame(call, startFrame);
                        if (stdinBytes !== undefined) {
                            for (let offset = 0; offset < stdinBytes.length; offset += STDIN_CHUNK_SIZE) {
                                if (streamEnded) {
                                    return;
                                }
                                const slice = stdinBytes.subarray(
                                    offset,
                                    Math.min(offset + STDIN_CHUNK_SIZE, stdinBytes.length),
                                );
                                await writeGrpcFrame(call, { frame: "stdin", stdin: slice });
                            }
                        } else if (stdinStream !== undefined) {
                            if (attempt > 0 && stdinReplayChunks.length > 0) {
                                for (const replayChunk of stdinReplayChunks) {
                                    if (streamEnded) {
                                        return;
                                    }
                                    for (let offset = 0; offset < replayChunk.length; offset += STDIN_CHUNK_SIZE) {
                                        if (streamEnded) {
                                            return;
                                        }
                                        const slice = replayChunk.subarray(
                                            offset,
                                            Math.min(offset + STDIN_CHUNK_SIZE, replayChunk.length),
                                        );
                                        await writeGrpcFrame(call, { frame: "stdin", stdin: slice });
                                    }
                                }
                                stdinReplayChunks = [];
                            }
                            if (attempt === 0 || !stdinReplayEnded) {
                                if (!sharedStdinIterator) {
                                    sharedStdinIterator = stdinStream[Symbol.asyncIterator]();
                                }
                                while (!streamEnded) {
                                    const nextPromise = pendingStdinNext ?? sharedStdinIterator.next();
                                    pendingStdinNext = nextPromise;
                                    const raced = await Promise.race([
                                        nextPromise.then((res) => ({ kind: "next" as const, res })),
                                        streamEndedPromise.then(() => ({ kind: "ended" as const })),
                                    ]);
                                    if (raced.kind === "ended") {
                                        // Stream ended while next() was pending; keep pendingStdinNext intact
                                        // so an auth retry can consume its resolved value without dropping bytes.
                                        return;
                                    }
                                    pendingStdinNext = undefined;
                                    if (raced.res.done) {
                                        if (attempt === 0) {
                                            stdinReplayEnded = true;
                                        }
                                        break;
                                    }
                                    if (streamEnded) {
                                        pendingStdinNext = Promise.resolve(raced.res);
                                        return;
                                    }
                                    const rawChunk = raced.res.value;
                                    if (rawChunk.length === 0) {
                                        continue;
                                    }
                                    if (attempt === 0 && !headersConfirmed && !stdinReplayOverflow) {
                                        if (stdinReplayBytes + rawChunk.length <= MAX_AUTH_REPLAY_BYTES) {
                                            stdinReplayChunks.push(rawChunk.slice());
                                            stdinReplayBytes += rawChunk.length;
                                        } else {
                                            stdinReplayOverflow = true;
                                            stdinReplayChunks = [];
                                        }
                                    }
                                    for (let offset = 0; offset < rawChunk.length; offset += STDIN_CHUNK_SIZE) {
                                        if (streamEnded) {
                                            return;
                                        }
                                        const slice = rawChunk.subarray(
                                            offset,
                                            Math.min(offset + STDIN_CHUNK_SIZE, rawChunk.length),
                                        );
                                        await writeGrpcFrame(call, { frame: "stdin", stdin: slice });
                                    }
                                }
                            }
                        }
                        if (!streamEnded) {
                            await writeGrpcFrame(call, { frame: "stdinEof", stdinEof: true });
                            call.end();
                        }
                    } catch (err) {
                        // Ignore write errors caused by server closing/rejecting the stream.
                        if (!streamEnded && !(err instanceof SandboxStreamError)) {
                            stdinError = err;
                            try {
                                call.cancel();
                            } catch {
                                // ignore
                            }
                        }
                    }
                })();
                // Always attach a rejection handler so detaching on stream end never leaks an unhandled rejection.
                void writerDone.catch(() => {});

                let shouldRetry = false;
                try {
                    while (true) {
                        while (incomingFrames.length > 0) {
                            const frame = incomingFrames.shift() as ExecServerFrame;
                            receivedAnyFrame = true;
                            if (frame.frame === "data") {
                                const chunk = frame.data.chunk;
                                if (frame.data.stream === Stream.STDERR) {
                                    if (options?.onStderr) {
                                        await options.onStderr(chunk);
                                    } else {
                                        errChunks.push(chunk);
                                    }
                                } else if (options?.onStdout) {
                                    await options.onStdout(chunk);
                                } else {
                                    outChunks.push(chunk);
                                }
                            } else if (frame.frame === "exitCode") {
                                exitCode = frame.exitCode;
                                hasExitCode = true;
                                timedOut = Boolean(frame.exitTimedOut);
                            }
                        }
                        if (streamEnded) {
                            break;
                        }
                        await new Promise<void>((resolve) => {
                            readWaiter = resolve;
                        });
                    }
                } catch (err) {
                    callbackError = err;
                    markStreamEnded();
                    try {
                        call.cancel();
                    } catch {
                        // ignore
                    }
                } finally {
                    if (timeoutTimer !== undefined) {
                        clearTimeout(timeoutTimer);
                        timeoutTimer = undefined;
                    }
                    if (options?.signal) {
                        options.signal.removeEventListener("abort", onAbort);
                    }
                    if (!streamEnded && callbackError === undefined) {
                        await writerDone.catch(() => {});
                    }
                }

                if (callbackError !== undefined) {
                    throw callbackError;
                }
                if (stdinError !== undefined) {
                    throw stdinError;
                }
                const isGrpcDeadlineExceeded =
                    clientDeadlineMs !== undefined &&
                    streamError !== undefined &&
                    typeof streamError === "object" &&
                    streamError !== null &&
                    (streamError as { code?: number }).code === 4;
                if (!hasExitCode && (clientTimedOut || isGrpcDeadlineExceeded)) {
                    return new ExecResult({
                        exitCode: exitCode >= 0 ? exitCode : 124,
                        stdout: concatUint8Arrays(outChunks),
                        stderr: concatUint8Arrays(errChunks),
                        timedOut: true,
                    });
                }
                if (streamError !== undefined) {
                    if (isGrpcAuthError(streamError)) {
                        this.manager.invalidate(this._sandboxId, this._replica, session.credentials.token);
                    }
                    const canRetry =
                        attempt === 0 &&
                        isGrpcAuthError(streamError) &&
                        !headersConfirmed &&
                        !receivedAnyFrame &&
                        !stdinReplayOverflow;
                    if (canRetry) {
                        await writerDone.catch(() => {});
                        staleToken = session.credentials.token;
                        shouldRetry = true;
                    } else if (hasExitCode && isGrpcDeadlineExceeded) {
                        // Exit frame arrived before the client deadline; return normal exit result.
                    } else {
                        throw fromGrpcError(streamError);
                    }
                }
                if (shouldRetry) {
                    continue;
                }

                return new ExecResult({
                    exitCode,
                    stdout: concatUint8Arrays(outChunks),
                    stderr: concatUint8Arrays(errChunks),
                    timedOut,
                });
            }
        } finally {
            if (pendingStdinNext !== undefined) {
                void pendingStdinNext.catch(() => {});
            }
            if (sharedStdinIterator && typeof sharedStdinIterator.return === "function") {
                try {
                    void Promise.resolve(sharedStdinIterator.return()).catch(() => {});
                } catch {
                    // Ignore synchronous throw from iterator.return().
                }
            }
        }

        throw new SandboxStreamError("unauthenticated", "authentication failed after session refresh");
    }

    public async execTty(argv: string | readonly string[], options?: ExecTtyOptions): Promise<TTYSession> {
        const rows = options?.rows ?? 24;
        const cols = options?.cols ?? 80;
        if (rows <= 0 || cols <= 0) {
            throw new Error("rows and cols must be positive integers");
        }
        const { workdir, timeoutSeconds } = resolveExecWorkdirAndTimeout(options);
        const { env, secretNames } = resolveExecSecretsAndEnv(options);
        const argvList = normalizeArgv(argv);
        const start: ExecStart = {
            argv: [...argvList],
            tty: true,
            env,
            rows,
            cols,
        };
        if (workdir) {
            start.workdir = workdir;
        }
        if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
            start.timeoutSeconds = Math.ceil(timeoutSeconds);
        }
        if (secretNames.length > 0) {
            start.secretNames = secretNames;
        }
        const startFrame: ExecClientFrame = { frame: "start", start };

        const session = await this.manager.getSession(this._sandboxId, this._replica);
        const callOptions: grpc.CallOptions | undefined =
            timeoutSeconds !== undefined && timeoutSeconds > 0
                ? { deadline: new Date(Date.now() + computeClientExecDeadlineMs(timeoutSeconds) + 3000) }
                : undefined;
        const call = session.client.Exec(session.metadata, callOptions);
        const tty = createTtySessionImpl(call, {
            timeoutSeconds,
            onAuthError: (token) => {
                this.manager.invalidate(this._sandboxId, this._replica, token);
            },
            retryCtx: {
                manager: this.manager,
                sandboxId: this._sandboxId,
                replica: this._replica,
                startFrame,
                timeoutSeconds,
                initialToken: session.credentials.token,
            },
        });
        try {
            await writeGrpcFrame(call, startFrame);
        } catch (err) {
            if (!tty.isRetryingAuth && !isGrpcAuthError(err)) {
                throw fromGrpcError(err);
            }
        }
        return tty;
    }

    public async *logs(options?: LogsOptions): AsyncGenerator<LogChunkEvent> {
        const req: LogsRequest = {
            follow: options?.follow ?? false,
        };
        if (options?.since !== undefined) {
            const ms = options.since.getTime();
            const seconds = Math.floor(ms / 1000);
            const nanos = Math.round((ms - seconds * 1000) * 1_000_000);
            req.since = { seconds, nanos };
        }

        const tsToDate = (ts?: ProtoTimestamp): Date | undefined => {
            if (!ts || (ts.seconds === 0 && ts.nanos === 0)) {
                return undefined;
            }
            return new Date(ts.seconds * 1000 + ts.nanos / 1_000_000);
        };

        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            const session = await this.manager.getSession(this._sandboxId, this._replica, {
                forceRefresh: attempt > 0,
                staleToken,
                signal: options?.signal,
            });
            const call = session.client.Logs(req, session.metadata);
            const decoders = new Map<string, TextDecoder>();
            const buffer: LogChunkEvent[] = [];
            let ended = false;
            let streamErr: unknown;
            let waiter: (() => void) | undefined;
            const wake = (): void => {
                const w = waiter;
                waiter = undefined;
                if (w) {
                    w();
                }
            };

            call.on("data", (chunk: LogChunk) => {
                const streamName: LogStreamName =
                    chunk.stream === Stream.STDOUT
                        ? "stdout"
                        : chunk.stream === Stream.STDERR
                          ? "stderr"
                          : "unspecified";
                const decoderKey = `${chunk.sessionId ?? ""}\u0000${streamName}`;
                let decoder = decoders.get(decoderKey);
                if (!decoder) {
                    decoder = new TextDecoder("utf-8", { fatal: false });
                    decoders.set(decoderKey, decoder);
                }
                const decodedText = decoder.decode(chunk.data, { stream: !chunk.eof });
                if (chunk.eof) {
                    decoders.delete(decoderKey);
                }
                buffer.push({
                    data: chunk.data,
                    text: decodedText,
                    stream: streamName,
                    at: tsToDate(chunk.at),
                    sessionId: chunk.sessionId || undefined,
                    eof: chunk.eof,
                });
                wake();
            });
            call.on("error", (err: unknown) => {
                streamErr = err;
                ended = true;
                wake();
            });
            call.on("end", () => {
                ended = true;
                wake();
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
                        yield buffer.shift() as LogChunkEvent;
                    }
                    if (ended) {
                        if (streamErr !== undefined) {
                            if (isGrpcAuthError(streamErr)) {
                                this.manager.invalidate(this._sandboxId, this._replica, session.credentials.token);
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

    public async spawn(argv: string | readonly string[], options?: SpawnOptions): Promise<SandboxProcess> {
        return startSandboxProcess(this.manager, this._sandboxId, normalizeArgv(argv), this._replica, options);
    }

    public async portForward(remotePort: number, options?: PortForwardOptions): Promise<PortForward> {
        const pf = createPortForwardImpl(this.manager, this._sandboxId, remotePort, this._replica, options);
        return pf.start();
    }

    public async cpTo(localPath: string, remotePath: string, options?: CpOptions): Promise<void> {
        const compress = options?.compress ?? true;
        const fs = await import("fs/promises");
        const path = await import("path");

        const absLocal = path.resolve(localPath);
        if (path.dirname(absLocal) === absLocal) {
            throw new Error("copy what is under the root, not the root itself");
        }
        const src = await fs.realpath(absLocal);
        const st = await fs.stat(src);
        if (!st.isFile() && !st.isDirectory()) {
            throw new Error(`${localPath} is not a file or a directory`);
        }
        const maxBytes = options?.maxBytes ?? MAX_BUFFERED_COPY_BYTES;
        if (st.isFile()) {
            assertWithinBufferedCopyLimit(st.size, `local file ${JSON.stringify(localPath)}`, maxBytes);
        }

        const cleanRemote = validateRemotePath(remotePath);
        const lastSlash = cleanRemote.lastIndexOf("/");
        const parentRemote = lastSlash > 0 ? cleanRemote.slice(0, lastSlash) : "/";

        const strippedLocal = localPath.replace(/[\\/]+$/, "") || localPath;
        const mergeContents =
            strippedLocal === "." || strippedLocal.endsWith("/.") || strippedLocal.endsWith(`${path.sep}.`);
        const topName = mergeContents ? "." : path.basename(absLocal);

        const stderr = new CopyStderrParser();
        let probeBuf = "";
        let probed = false;
        let probeErr: SandboxStreamError | undefined;
        let writerStarted = false;
        let bytesSent = 0;

        let resolveProbe!: (info: { arcname: string; useGzip: boolean } | null) => void;
        const probePromise = new Promise<{ arcname: string; useGzip: boolean } | null>((resolve) => {
            resolveProbe = resolve;
        });

        async function* stdinChunks(): AsyncGenerator<Uint8Array> {
            const decision = await probePromise;
            if (!decision) {
                return;
            }
            writerStarted = true;
            const tarBytes = await packLocalPathToTar(src, decision.arcname, { deterministic: false, maxBytes });
            const wireBytes = decision.useGzip ? await gzipBuffer(tarBytes, 1) : tarBytes;
            for (let offset = 0; offset < wireBytes.length; offset += STDIN_CHUNK_SIZE) {
                const slice = wireBytes.subarray(offset, Math.min(offset + STDIN_CHUNK_SIZE, wireBytes.length));
                bytesSent += slice.length;
                yield slice;
            }
        }

        const onStdout = (chunk: Uint8Array): void => {
            if (probed) {
                return;
            }
            const text = textDecoder.decode(chunk);
            const nl = text.indexOf("\n");
            if (nl >= 0) {
                probeBuf += text.slice(0, nl);
                probed = true;
            } else {
                probeBuf += text;
            }
            if (probeBuf.length > PROBE_MAX) {
                probeErr = new SandboxStreamError(
                    "invalid_argument",
                    "nothing was copied: the sandbox's sh printed more than the one line it was asked for",
                );
                resolveProbe(null);
                throw new CopyAbortedError();
            }
            if (!probed) {
                return;
            }
            const rawMode = probeBuf.trim();
            const colon = rawMode.indexOf(":");
            const mode = colon >= 0 ? rawMode.slice(0, colon) : rawMode;
            const enc = colon >= 0 ? rawMode.slice(colon + 1) : "raw";
            const useGzip = compress && enc === "gz";
            if (mode === "new") {
                if (remotePath.endsWith("/")) {
                    probeErr = new SandboxStreamError(
                        "invalid_argument",
                        `nothing was copied: ${remotePath} is not a directory in the sandbox`,
                    );
                    resolveProbe(null);
                    throw new CopyAbortedError();
                }
                const targetBase = cleanRemote.slice(cleanRemote.lastIndexOf("/") + 1);
                resolveProbe({ arcname: targetBase, useGzip });
            } else {
                resolveProbe({ arcname: topName, useGzip });
            }
        };

        let aborted = false;
        let result: ExecResult | undefined;
        let execErr: SandboxStreamError | undefined;
        const uploadScript = compress ? UPLOAD_SCRIPT_GZ : UPLOAD_SCRIPT;

        try {
            result = await this.exec(["sh", "-c", uploadScript, "cp", remotePath, parentRemote], {
                stdin: stdinChunks(),
                onStdout,
                onStderr: (chunk) => stderr.write(chunk),
                signal: options?.signal,
            });
        } catch (err) {
            if (err instanceof CopyAbortedError) {
                aborted = true;
            } else if (err instanceof SandboxStreamError) {
                execErr = err;
            } else {
                resolveProbe(null);
                throw err;
            }
        } finally {
            resolveProbe(null);
        }

        if (probeErr) {
            throw probeErr;
        }
        if (execErr) {
            if (writerStarted) {
                const prefix = bytesSent > 0 ? "the copy is incomplete" : "nothing was copied";
                throw incompleteError(execErr, `${prefix}: ${execErr.message || execErr.code}`);
            }
            throw execErr;
        }
        if (!aborted && result && result.exitCode !== 0) {
            const code = result.exitCode;
            if (code < 0) {
                throw new SandboxStreamError("internal", "the exec stream ended without an exit code");
            }
            const detail = stderr.text();
            const suffix = detail ? `: ${detail}` : "";
            if (!probed) {
                if (isNoTar(code, probeBuf.length > 0 || stderr.any)) {
                    throw new SandboxStreamError("invalid_argument", ERR_NO_TAR);
                }
                throw new SandboxStreamError(
                    "not_found",
                    `nothing was copied: neither ${remotePath} nor its parent is a directory in the sandbox (exit ${code})${suffix}`,
                );
            }
            if (code === 127) {
                throw new SandboxStreamError("invalid_argument", ERR_NO_TAR);
            }
            const prefix = bytesSent > 0 ? "the copy is incomplete" : "nothing was copied";
            throw new SandboxStreamError("invalid_argument", `${prefix}: tar in the sandbox exited ${code}${suffix}`);
        }
    }

    public async cpFrom(remotePath: string, localPath: string, options?: CpOptions): Promise<void> {
        const compress = options?.compress ?? true;
        const cleanRemote = validateRemotePath(remotePath);
        if (cleanRemote === "/") {
            throw new Error("cannot cpFrom '/' directly");
        }
        const strippedRemote = remotePath.replace(/\/+$/, "") || "/";
        let parent: string;
        let base: string;
        if (strippedRemote.endsWith("/.")) {
            parent = cleanRemote;
            base = ".";
        } else {
            const norm = normalizePosixPath(cleanRemote);
            const slash = norm.lastIndexOf("/");
            parent = slash > 0 ? norm.slice(0, slash) : "/";
            base = norm.slice(slash + 1);
        }

        const maxBytes = options?.maxBytes ?? MAX_BUFFERED_COPY_BYTES;
        const { destDir, targetName } = await resolveLocalCopyTarget(localPath, base);
        const stderr = new CopyStderrParser();
        const wireChunks: Uint8Array[] = [];
        let wireBytes = 0;
        let sizeErr: SandboxStreamError | undefined;

        let result: ExecResult | undefined;
        let execErr: SandboxStreamError | undefined;
        const downloadScript = compress ? DOWNLOAD_SCRIPT_GZ : DOWNLOAD_SCRIPT;

        try {
            result = await this.exec(["sh", "-c", downloadScript, "cp", parent, base], {
                onStdout: (chunk) => {
                    if (chunk.length > 0) {
                        wireBytes += chunk.length;
                        if (wireBytes > maxBytes) {
                            const limitMiB = Math.round(maxBytes / (1024 * 1024));
                            const actualMiB = (wireBytes / (1024 * 1024)).toFixed(1);
                            sizeErr = new SandboxStreamError(
                                "invalid_argument",
                                `cpFrom ${remotePath} (${actualMiB} MiB) exceeds the ${limitMiB} MiB buffered transfer limit`,
                                { size_bytes: wireBytes, max_bytes: maxBytes },
                            );
                            throw new CopyAbortedError();
                        }
                        wireChunks.push(chunk);
                    }
                },
                onStderr: (chunk) => stderr.write(chunk),
                signal: options?.signal,
            });
        } catch (err) {
            if (err instanceof CopyAbortedError) {
                // Handled below via sizeErr
            } else if (err instanceof SandboxStreamError) {
                execErr = err;
            } else {
                throw err;
            }
        }

        stderr.flush();

        if (sizeErr) {
            throw sizeErr;
        }
        if (execErr) {
            if (wireBytes === 0 && !stderr.any) {
                throw execErr;
            }
            throw incompleteError(execErr, `nothing was copied: ${execErr.message || execErr.code}`);
        }
        if (result && result.exitCode !== 0) {
            const code = result.exitCode;
            if (code < 0) {
                throw new SandboxStreamError("internal", "the exec stream ended without an exit code");
            }
            const detail = stderr.text();
            const suffix = detail ? `: ${detail}` : "";
            if (isNoTar(code, wireBytes > 0 || stderr.any)) {
                throw new SandboxStreamError("invalid_argument", ERR_NO_TAR);
            }
            if (detail.toLowerCase().includes("no such file")) {
                throw new SandboxStreamError(
                    "not_found",
                    `nothing was copied: tar in the sandbox exited ${code}${suffix}`,
                );
            }
            throw new SandboxStreamError(
                "invalid_argument",
                `nothing was copied: tar in the sandbox exited ${code}${suffix}`,
            );
        }
        if (stderr.dropped) {
            throw new SandboxStreamError(
                "internal",
                `cpFrom ${remotePath} incomplete: the platform dropped part of the stream`,
            );
        }

        const rawWire = concatUint8Arrays(wireChunks);
        let tarBytes: Uint8Array;
        try {
            const decoded = await maybeGunzipBuffer(rawWire, maxBytes);
            tarBytes = decoded.tarBytes;
        } catch (err) {
            if (err instanceof SandboxStreamError) {
                throw err;
            }
            const msg = err instanceof Error ? err.message : String(err);
            throw new SandboxStreamError("internal", `cpFrom ${remotePath} incomplete: corrupt gzip stream: ${msg}`);
        }

        if (stderr.gnu) {
            if (stderr.totals === undefined) {
                throw new SandboxStreamError(
                    "internal",
                    `cpFrom ${remotePath} incomplete: tar in the sandbox did not report bytes written`,
                );
            }
            if (stderr.totals !== tarBytes.length) {
                throw new SandboxStreamError(
                    "internal",
                    `cpFrom ${remotePath} incomplete: tar in the sandbox wrote ${stderr.totals} bytes and ${tarBytes.length} arrived`,
                );
            }
        }

        await extractTarToLocal(tarBytes, destDir, base, targetName);
    }
}

export function createSandboxStreamInternal(
    manager: SandboxSessionManager,
    sandboxId: string,
    replica = 0,
): SandboxStream {
    return createSandboxStreamInternalImpl(manager, sandboxId, replica);
}

Object.defineProperty(SandboxStream.prototype, Symbol.for("nodejs.util.inspect.custom"), {
    value(this: SandboxStream): string {
        return this.toString();
    },
    enumerable: false,
    configurable: true,
});

export function createSandboxStream(
    client: SandboxHttpClient,
    sandboxId: string,
    options?: { replica?: number; sessionManager?: SandboxSessionManager } & SandboxSessionManagerOptions,
): SandboxStream {
    const manager = options?.sessionManager ?? getSessionManagerForClient(client, options);
    return createSandboxStreamInternalImpl(manager, sandboxId, options?.replica ?? 0);
}
