import type * as grpc from "@grpc/grpc-js";
import type * as net from "net";
import {
    fromGrpcError,
    isGrpcAuthError,
    SandboxDisconnectedError,
    SandboxStreamError,
    SandboxUnreachableError,
} from "./errors.js";
import { SandboxFilesystem } from "./filesystem.js";
import type { SandboxHttpClient } from "./http.js";
import {
    computeClientExecDeadlineMs,
    normalizeInputBytes,
    resolveExecSecretsAndEnv,
    resolveExecWorkdirAndTimeout,
    SandboxProcess,
    type SpawnOptions,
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
    concatUint8Arrays,
    extractTarToLocal,
    gzipBuffer,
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
    stdin?: Uint8Array | string | AsyncIterable<Uint8Array>;
    onStdout?: OutputCallback;
    onStderr?: OutputCallback;
    workdir?: string;
    cwd?: string;
    timeoutSeconds?: number;
    timeout?: number;
    secretNames?: readonly string[];
    secrets?: readonly (Secret | string)[];
    signal?: AbortSignal;
}

export interface ExecTtyOptions {
    env?: Record<string, string>;
    rows?: number;
    cols?: number;
    workdir?: string;
    cwd?: string;
    timeoutSeconds?: number;
    timeout?: number;
    secretNames?: readonly string[];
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

/**
 * Interactive PTY session opened by `SandboxStream.execTty`.
 */
export class TTYSession {
    private readonly call: grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>;
    private _exitCode: number | null = null;
    private _timedOut = false;
    private _closed = false;
    private writeTail: Promise<void> = Promise.resolve();

    private readonly outputQueue: Uint8Array[] = [];
    private outputEnded = false;
    private outputErr: SandboxStreamError | undefined;
    private outputWaiter: (() => void) | undefined;
    private timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(
        call: grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>,
        internalOptions?: { timeoutSeconds?: number; onAuthError?: () => void },
    ) {
        this.call = call;
        const clearTimer = (): void => {
            if (this.timeoutTimer !== undefined) {
                clearTimeout(this.timeoutTimer);
                this.timeoutTimer = undefined;
            }
        };
        const notify = (): void => {
            const w = this.outputWaiter;
            this.outputWaiter = undefined;
            if (w) {
                w();
            }
        };

        if (internalOptions?.timeoutSeconds !== undefined && internalOptions.timeoutSeconds > 0) {
            const deadlineMs = computeClientExecDeadlineMs(internalOptions.timeoutSeconds);
            this.timeoutTimer = setTimeout(() => {
                this.timeoutTimer = undefined;
                if (this.outputEnded) {
                    return;
                }
                this._timedOut = true;
                this._closed = true;
                if (this._exitCode === null) {
                    this._exitCode = 124;
                }
                this.outputEnded = true;
                try {
                    this.call.cancel();
                } catch {
                    // ignore
                }
                notify();
            }, deadlineMs);
        }

        this.call.on("data", (frame: ExecServerFrame) => {
            if (frame.frame === "data") {
                if (frame.data.chunk.length > 0) {
                    this.outputQueue.push(frame.data.chunk);
                    notify();
                }
            } else if (frame.frame === "exitCode") {
                this._exitCode = frame.exitCode;
                this._timedOut = Boolean(frame.exitTimedOut);
            }
        });

        this.call.on("error", (err: unknown) => {
            clearTimer();
            if (isGrpcAuthError(err)) {
                internalOptions?.onAuthError?.();
            }
            const isDeadlineExceeded =
                internalOptions?.timeoutSeconds !== undefined &&
                internalOptions.timeoutSeconds > 0 &&
                typeof err === "object" &&
                err !== null &&
                (err as { code?: number }).code === 4;
            if (isDeadlineExceeded) {
                this._timedOut = true;
                this._closed = true;
                if (this._exitCode === null) {
                    this._exitCode = 124;
                }
            } else if (!this._closed) {
                this.outputErr = fromGrpcError(err);
            }
            this.outputEnded = true;
            notify();
        });

        this.call.on("end", () => {
            clearTimer();
            this.outputEnded = true;
            notify();
        });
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
            for (let offset = 0; offset < raw.length; offset += STDIN_CHUNK_SIZE) {
                const slice = raw.subarray(offset, Math.min(offset + STDIN_CHUNK_SIZE, raw.length));
                await writeGrpcFrame(this.call, { frame: "stdin", stdin: slice });
            }
        };
        const next = this.writeTail.then(run, run);
        this.writeTail = next.catch(() => {});
        return next;
    }

    public async sendEof(): Promise<void> {
        const run = async (): Promise<void> => {
            await writeGrpcFrame(this.call, { frame: "stdinEof", stdinEof: true });
            this.call.end();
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
            await writeGrpcFrame(this.call, { frame: "resize", resize: { rows, cols } });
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
        if (this.timeoutTimer !== undefined) {
            clearTimeout(this.timeoutTimer);
            this.timeoutTimer = undefined;
        }
        try {
            this.call.cancel();
        } catch {
            // ignore
        }
    }
}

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

    constructor(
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
                let localEnded = false;
                let remoteEnded = false;

                try {
                    await writeGrpcFrame(call, { frame: "open", open: this._remotePort });
                    await new Promise<void>((resolve, reject) => {
                        let settled = false;
                        const finish = (err?: unknown): void => {
                            if (settled) {
                                return;
                            }
                            settled = true;
                            socket.pause();
                            socket.removeListener("data", onSocketData);
                            socket.removeListener("end", onSocketEnd);
                            socket.removeListener("error", onSocketErr);
                            socket.removeListener("close", onSocketClose);
                            call.removeListener("data", onCallData);
                            call.removeListener("error", onCallErr);
                            call.removeListener("end", onCallEnd);
                            if (err !== undefined) {
                                reject(err);
                            } else {
                                resolve();
                            }
                        };

                        const onSocketData = (chunk: Buffer): void => {
                            const ok = call.write({
                                frame: "data",
                                data: new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
                            });
                            if (!ok) {
                                socket.pause();
                                call.once("drain", () => {
                                    if (!settled && !socket.destroyed) {
                                        socket.resume();
                                    }
                                });
                            }
                        };
                        const onSocketEnd = (): void => {
                            localEnded = true;
                            try {
                                call.write({ frame: "eof", eof: true });
                                call.end();
                            } catch {
                                // ignore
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
                            if (frame.frame === "data" && frame.data.length > 0) {
                                remoteTransferred = true;
                                if (!socket.destroyed) {
                                    const ok = socket.write(frame.data);
                                    if (!ok) {
                                        call.pause();
                                        socket.once("drain", () => {
                                            if (!settled) {
                                                call.resume();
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
                            if (!remoteTransferred) {
                                finish(err);
                            } else {
                                if (!socket.destroyed) {
                                    if (typeof socket.resetAndDestroy === "function") {
                                        socket.resetAndDestroy();
                                    } else {
                                        socket.destroy(err instanceof Error ? err : undefined);
                                    }
                                }
                                finish();
                            }
                        };
                        const onCallEnd = (): void => {
                            remoteEnded = true;
                            if (!socket.destroyed && !socket.writableEnded) {
                                socket.end();
                            }
                            finish();
                        };

                        call.on("data", onCallData);
                        call.on("error", onCallErr);
                        call.on("end", onCallEnd);

                        socket.on("data", onSocketData);
                        socket.on("end", onSocketEnd);
                        socket.on("error", onSocketErr);
                        socket.on("close", onSocketClose);
                        socket.resume();
                    });
                    return;
                } catch (err) {
                    this.activeCalls.delete(call);
                    try {
                        call.cancel();
                    } catch {
                        // ignore
                    }
                    if (attempt === 0 && !remoteTransferred && isGrpcAuthError(err)) {
                        this.manager.invalidate(this.sandboxId, this.replica, session.credentials.token);
                        staleToken = session.credentials.token;
                        continue;
                    }
                    return;
                } finally {
                    this.activeCalls.delete(call);
                }
            }
        } catch {
            // swallow connection-level errors to keep listener alive
        } finally {
            if (!socket.destroyed && !socket.writableEnded) {
                socket.destroy();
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
                sock.destroy();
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

/**
 * Async streaming handle bound to one sandbox replica.
 */
export class SandboxStream {
    private readonly manager: SandboxSessionManager;
    private readonly _sandboxId: string;
    private readonly _replica: number;
    private _fs: SandboxFilesystem | undefined;

    constructor(manager: SandboxSessionManager, sandboxId: string, replica = 0) {
        this.manager = manager;
        this._sandboxId = sandboxId;
        this._replica = replica;
    }

    public get sandboxId(): string {
        return this._sandboxId;
    }

    public get replica(): number {
        return this._replica;
    }

    public get fs(): SandboxFilesystem {
        if (!this._fs) {
            this._fs = new SandboxFilesystem(this.manager, this._sandboxId, this._replica, async (argv) => {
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
        for (let attempt = 0; attempt < 2; attempt++) {
            const session = await this.manager.getSession(this._sandboxId, this._replica, {
                forceRefresh: attempt > 0,
                staleToken,
            });
            const clientDeadlineMs =
                timeoutSeconds !== undefined && timeoutSeconds > 0
                    ? computeClientExecDeadlineMs(timeoutSeconds)
                    : undefined;
            const callOptions: grpc.CallOptions | undefined =
                clientDeadlineMs !== undefined
                    ? { deadline: new Date(Date.now() + clientDeadlineMs + 1000) }
                    : undefined;
            const call = session.client.Exec(session.metadata, callOptions);

            const outChunks: Uint8Array[] = [];
            const errChunks: Uint8Array[] = [];
            let exitCode = -1;
            let timedOut = false;
            let clientTimedOut = false;
            let receivedAnyFrame = false;
            let stdinConsumed = false;
            let stdinError: unknown;
            let callbackError: unknown;
            let activeStdinIterator: AsyncIterator<Uint8Array> | undefined;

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

            let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
            if (clientDeadlineMs !== undefined) {
                timeoutTimer = setTimeout(() => {
                    timeoutTimer = undefined;
                    if (!streamEnded) {
                        clientTimedOut = true;
                        try {
                            call.cancel();
                        } catch {
                            // ignore
                        }
                    }
                }, clientDeadlineMs);
            }

            const incomingFrames: ExecServerFrame[] = [];
            let streamEnded = false;
            let streamError: unknown;
            let readWaiter: (() => void) | undefined;
            const wakeReader = (): void => {
                const w = readWaiter;
                readWaiter = undefined;
                if (w) {
                    w();
                }
            };

            call.on("data", (frame: ExecServerFrame) => {
                incomingFrames.push(frame);
                wakeReader();
            });
            call.on("error", (err: unknown) => {
                streamError = err;
                streamEnded = true;
                wakeReader();
            });
            call.on("end", () => {
                streamEnded = true;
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
                        const iter = stdinStream[Symbol.asyncIterator]();
                        activeStdinIterator = iter;
                        while (!streamEnded) {
                            const next = await iter.next();
                            if (next.done || streamEnded) {
                                break;
                            }
                            const rawChunk = next.value;
                            stdinConsumed = true;
                            if (rawChunk.length === 0) {
                                continue;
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
                if (activeStdinIterator && typeof activeStdinIterator.return === "function") {
                    void Promise.resolve(activeStdinIterator.return()).catch(() => {});
                }
                if (!streamEnded) {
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
            if (clientTimedOut || isGrpcDeadlineExceeded) {
                return new ExecResult({
                    exitCode: exitCode >= 0 ? exitCode : 124,
                    stdout: concatUint8Arrays(outChunks),
                    stderr: concatUint8Arrays(errChunks),
                    timedOut: true,
                });
            }
            if (streamError !== undefined) {
                const canRetry =
                    attempt === 0 &&
                    isGrpcAuthError(streamError) &&
                    !receivedAnyFrame &&
                    (stdinStream === undefined || !stdinConsumed);
                if (canRetry) {
                    this.manager.invalidate(this._sandboxId, this._replica, session.credentials.token);
                    staleToken = session.credentials.token;
                    shouldRetry = true;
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

        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            const session = await this.manager.getSession(this._sandboxId, this._replica, {
                forceRefresh: attempt > 0,
                staleToken,
            });
            const callOptions: grpc.CallOptions | undefined =
                timeoutSeconds !== undefined && timeoutSeconds > 0
                    ? { deadline: new Date(Date.now() + computeClientExecDeadlineMs(timeoutSeconds) + 1000) }
                    : undefined;
            const call = session.client.Exec(session.metadata, callOptions);
            let earlyError: unknown;
            const onEarlyErr = (err: unknown): void => {
                earlyError = err;
            };
            call.on("error", onEarlyErr);
            try {
                await writeGrpcFrame(call, startFrame);
                if (earlyError !== undefined) {
                    throw earlyError;
                }
                call.removeListener("error", onEarlyErr);
                const tokenForInvalidation = session.credentials.token;
                return new TTYSession(call, {
                    timeoutSeconds,
                    onAuthError: () => {
                        this.manager.invalidate(this._sandboxId, this._replica, tokenForInvalidation);
                    },
                });
            } catch (err) {
                call.removeListener("error", onEarlyErr);
                try {
                    call.cancel();
                } catch {
                    // ignore
                }
                if (attempt === 0 && isGrpcAuthError(err)) {
                    this.manager.invalidate(this._sandboxId, this._replica, session.credentials.token);
                    staleToken = session.credentials.token;
                    continue;
                }
                throw fromGrpcError(err);
            }
        }
        throw new SandboxStreamError("unauthenticated", "authentication failed after session refresh");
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
            });
            const call = session.client.Logs(req, session.metadata);
            const streamDecoder = new TextDecoder("utf-8", { fatal: false });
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
                buffer.push({
                    data: chunk.data,
                    text: streamDecoder.decode(chunk.data, { stream: !chunk.eof }),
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
                            if (attempt === 0 && !yieldedAny && isGrpcAuthError(streamErr)) {
                                this.manager.invalidate(this._sandboxId, this._replica, session.credentials.token);
                                staleToken = session.credentials.token;
                                shouldRetry = true;
                                break;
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
        return SandboxProcess.start(this.manager, this._sandboxId, normalizeArgv(argv), this._replica, options);
    }

    public async portForward(remotePort: number, options?: PortForwardOptions): Promise<PortForward> {
        const pf = new PortForward(this.manager, this._sandboxId, remotePort, this._replica, options);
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
            const tarBytes = await packLocalPathToTar(src, decision.arcname, { deterministic: false });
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

        const { destDir, targetName } = await resolveLocalCopyTarget(localPath, base);
        const stderr = new CopyStderrParser();
        const wireChunks: Uint8Array[] = [];
        let wireBytes = 0;

        let result: ExecResult | undefined;
        let execErr: SandboxStreamError | undefined;
        const downloadScript = compress ? DOWNLOAD_SCRIPT_GZ : DOWNLOAD_SCRIPT;

        try {
            result = await this.exec(["sh", "-c", downloadScript, "cp", parent, base], {
                onStdout: (chunk) => {
                    if (chunk.length > 0) {
                        wireChunks.push(chunk);
                        wireBytes += chunk.length;
                    }
                },
                onStderr: (chunk) => stderr.write(chunk),
            });
        } catch (err) {
            if (err instanceof SandboxStreamError) {
                execErr = err;
            } else {
                throw err;
            }
        }

        stderr.flush();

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
            const decoded = await maybeGunzipBuffer(rawWire);
            tarBytes = decoded.tarBytes;
        } catch (err) {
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

export function createSandboxStream(
    client: SandboxHttpClient,
    sandboxId: string,
    options?: { replica?: number; sessionManager?: SandboxSessionManager } & SandboxSessionManagerOptions,
): SandboxStream {
    const manager = options?.sessionManager ?? getSessionManagerForClient(client, options);
    return new SandboxStream(manager, sandboxId, options?.replica ?? 0);
}
