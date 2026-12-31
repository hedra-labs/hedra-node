import type * as grpc from "@grpc/grpc-js";
import { fromGrpcError, isGrpcAuthError, SandboxStreamError } from "./errors.js";
import { MAX_SET_TIMEOUT_MS } from "./http.js";
import { type ExecClientFrame, type ExecServerFrame, type ExecStart, Stream } from "./proto.js";
import { Secret } from "./secret.js";
import { type SandboxSessionManager, trackUntilEnd } from "./session.js";
import { concatUint8Arrays } from "./tar.js";

const STDIN_CHUNK_SIZE = 32 << 10;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export function normalizeInputBytes(data: Uint8Array | string): Uint8Array {
    if (typeof data === "string") {
        return textEncoder.encode(data);
    }
    return data;
}

/**
 * `data` as bytes of its own. A write resolves once grpc-js has queued the frame, which can be
 * before it is serialized, so a queued frame must not share the caller's buffer.
 * (`Buffer.prototype.slice` returns a view, not a copy.)
 */
export function copyInputBytes(data: Uint8Array | string): Uint8Array {
    if (typeof data === "string") {
        return textEncoder.encode(data);
    }
    // Not `instanceof`, which refuses a Uint8Array of another realm.
    if (!ArrayBuffer.isView(data)) {
        throw new TypeError(`expected a Uint8Array or a string, not ${typeof data}`);
    }
    return new Uint8Array(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
}

export function writeGrpcFrame<T>(
    call: {
        write(chunk: T): boolean;
        once(event: string, listener: (...args: unknown[]) => void): unknown;
        off?(event: string, listener: (...args: unknown[]) => void): unknown;
        removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
        destroyed?: boolean;
        writableEnded?: boolean;
    },
    frame: T,
): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        if (call.destroyed || call.writableEnded) {
            reject(new SandboxStreamError("cancelled", "gRPC stream is already closed"));
            return;
        }
        let ok: boolean;
        try {
            ok = call.write(frame);
        } catch (err) {
            reject(fromGrpcError(err));
            return;
        }
        if (ok) {
            resolve();
            return;
        }
        const remove = (ev: string, fn: (...args: unknown[]) => void): void => {
            if (typeof call.off === "function") {
                call.off(ev, fn);
            } else if (typeof call.removeListener === "function") {
                call.removeListener(ev, fn);
            }
        };
        const onDrain = (): void => {
            cleanup();
            resolve();
        };
        const onError = (err: unknown): void => {
            cleanup();
            reject(fromGrpcError(err));
        };
        const onClosed = (): void => {
            cleanup();
            reject(new SandboxStreamError("cancelled", "gRPC stream closed before write drained"));
        };
        const onStatus = (status: unknown): void => {
            cleanup();
            if (
                typeof status === "object" &&
                status !== null &&
                typeof (status as { code?: unknown }).code === "number" &&
                (status as { code: number }).code !== 0
            ) {
                reject(fromGrpcError(status));
                return;
            }
            reject(new SandboxStreamError("cancelled", "gRPC stream closed before write drained"));
        };
        const cleanup = (): void => {
            remove("drain", onDrain);
            remove("error", onError);
            remove("close", onClosed);
            remove("end", onClosed);
            remove("status", onStatus);
        };
        call.once("drain", onDrain);
        call.once("error", onError);
        call.once("close", onClosed);
        call.once("end", onClosed);
        call.once("status", onStatus);
    });
}

/**
 * Async chunk stream for a spawned process's `stdout` or `stderr`.
 */
export class ProcessStream implements AsyncIterable<Uint8Array> {
    private readonly buffer: Uint8Array[] = [];
    private readonly waiters: Array<{
        resolve: (result: IteratorResult<Uint8Array>) => void;
        reject: (err: unknown) => void;
    }> = [];
    private ended = false;
    private errorGetter: () => SandboxStreamError | undefined;

    constructor(errorGetter: () => SandboxStreamError | undefined) {
        this.errorGetter = errorGetter;
    }

    /** @internal */
    public push(chunk: Uint8Array): void {
        if (this.ended || chunk.length === 0) {
            return;
        }
        const waiter = this.waiters.shift();
        if (waiter) {
            waiter.resolve({ value: chunk, done: false });
        } else {
            this.buffer.push(chunk);
        }
    }

    /** @internal */
    public finish(): void {
        if (this.ended) {
            return;
        }
        this.ended = true;
        const err = this.errorGetter();
        while (this.waiters.length > 0) {
            const waiter = this.waiters.shift();
            if (!waiter) {
                break;
            }
            if (err) {
                waiter.reject(err);
            } else {
                waiter.resolve({ value: undefined as unknown as Uint8Array, done: true });
            }
        }
    }

    public [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
        return {
            next: (): Promise<IteratorResult<Uint8Array>> => {
                if (this.buffer.length > 0) {
                    const value = this.buffer.shift() as Uint8Array;
                    return Promise.resolve({ value, done: false });
                }
                if (this.ended) {
                    const err = this.errorGetter();
                    if (err) {
                        return Promise.reject(err);
                    }
                    return Promise.resolve({ value: undefined as unknown as Uint8Array, done: true });
                }
                return new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
                    this.waiters.push({ resolve, reject });
                });
            },
        };
    }

    public async read(): Promise<Uint8Array> {
        const chunks: Uint8Array[] = [];
        for await (const chunk of this) {
            chunks.push(chunk);
        }
        return concatUint8Arrays(chunks);
    }

    public async text(): Promise<string> {
        const raw = await this.read();
        return textDecoder.decode(raw);
    }

    public async readText(encoding?: string): Promise<string> {
        const raw = await this.read();
        if (!encoding || encoding.toLowerCase() === "utf-8" || encoding.toLowerCase() === "utf8") {
            return textDecoder.decode(raw);
        }
        return new TextDecoder(encoding, { fatal: false }).decode(raw);
    }

    public async *lines(options?: { keepEnds?: boolean }): AsyncGenerator<string> {
        const keepEnds = options?.keepEnds ?? false;
        const decoder = new TextDecoder("utf-8", { fatal: false });
        let carry = "";

        for await (const chunk of this) {
            carry += decoder.decode(chunk, { stream: true });
            while (true) {
                const nl = carry.indexOf("\n");
                if (nl < 0) {
                    break;
                }
                const rawLine = carry.slice(0, nl + 1);
                carry = carry.slice(nl + 1);
                if (keepEnds) {
                    yield rawLine;
                } else {
                    const stripped = rawLine.endsWith("\r\n") ? rawLine.slice(0, -2) : rawLine.slice(0, -1);
                    yield stripped;
                }
            }
        }

        carry += decoder.decode();
        while (true) {
            const nl = carry.indexOf("\n");
            if (nl < 0) {
                break;
            }
            const rawLine = carry.slice(0, nl + 1);
            carry = carry.slice(nl + 1);
            if (keepEnds) {
                yield rawLine;
            } else {
                const stripped = rawLine.endsWith("\r\n") ? rawLine.slice(0, -2) : rawLine.slice(0, -1);
                yield stripped;
            }
        }
        if (carry.length > 0) {
            yield carry;
        }
    }
}

export interface SpawnOptions {
    env?: Record<string, string>;
    /** Working directory for the spawned process. Until the broker supports this field, the process runs in the default directory with no error. */
    workdir?: string;
    /** Alias for `workdir`. Until the broker supports this field, the process runs in the default directory with no error. */
    cwd?: string;
    timeoutSeconds?: number;
    timeout?: number;
    /** Workspace secret names to inject into the process environment. Until the broker supports this field, the process runs without these secrets with no error. */
    secretNames?: readonly string[];
    /** Secrets to inject into the process environment. Until the broker supports `secretNames`, named workspace secrets are omitted with no error. */
    secrets?: readonly (Secret | string)[];
}

export function resolveExecSecretsAndEnv(options?: {
    env?: Record<string, string>;
    secretNames?: readonly string[];
    secrets?: readonly (Secret | string)[];
}): { env: Record<string, string>; secretNames: string[] } {
    const mergedEnv: Record<string, string> = {};
    const secretSet = new Set<string>();
    const secretList: string[] = [];

    const addSecretName = (name: string): void => {
        if (!secretSet.has(name)) {
            secretSet.add(name);
            secretList.push(name);
        }
    };

    if (options?.secretNames) {
        for (const name of options.secretNames) {
            addSecretName(name);
        }
    }
    if (options?.secrets) {
        for (const item of options.secrets) {
            if (typeof item === "string") {
                addSecretName(item);
            } else if (item instanceof Secret) {
                if (item.kind === "ref" && item.name) {
                    if (item.envVar !== undefined && item.envVar !== item.name) {
                        throw new Error(
                            `Secret.fromName(${JSON.stringify(item.name)}, { envVar: ${JSON.stringify(item.envVar)} }) cannot alias envVar in exec/spawn/execTty; pass it to Sandbox.create({ secrets: [...] }) instead`,
                        );
                    }
                    addSecretName(item.name);
                } else if (item.kind === "dict") {
                    Object.assign(mergedEnv, item.resolveInlineEntries());
                }
            } else {
                throw new Error("each entry in secrets must be a Secret or string");
            }
        }
    }
    if (options?.env) {
        Object.assign(mergedEnv, options.env);
    }

    return { env: mergedEnv, secretNames: secretList };
}

export function computeClientExecDeadlineMs(timeoutSeconds: number): number {
    const timeoutMs = timeoutSeconds * 1000;
    const graceMs = Math.min(2000, Math.max(200, Math.round(timeoutMs * 0.1)));
    return timeoutMs + graceMs;
}

export function resolveExecWorkdirAndTimeout(options?: {
    workdir?: string;
    cwd?: string;
    timeoutSeconds?: number;
    timeout?: number;
}): { workdir: string | undefined; timeoutSeconds: number | undefined } {
    if (options?.workdir !== undefined && options?.cwd !== undefined) {
        throw new Error("cannot specify both 'workdir' and 'cwd'");
    }
    if (options?.timeoutSeconds !== undefined && options?.timeout !== undefined) {
        throw new Error("cannot specify both 'timeoutSeconds' and 'timeout'");
    }
    const timeoutSeconds = options?.timeoutSeconds ?? options?.timeout;
    if (
        timeoutSeconds !== undefined &&
        (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || Math.ceil(timeoutSeconds) > 0xffffffff)
    ) {
        throw new Error(`timeoutSeconds must be a positive number <= ${0xffffffff}`);
    }
    return {
        workdir: options?.workdir ?? options?.cwd,
        timeoutSeconds,
    };
}

const MAX_AUTH_REPLAY_BYTES = 1 << 20;

interface ProcessRetryContext {
    readonly manager: SandboxSessionManager;
    readonly sandboxId: string;
    readonly replica: number;
    readonly startFrame: ExecClientFrame;
    readonly timeoutSeconds?: number;
    readonly initialToken: string;
}

let startSandboxProcessImpl!: (
    manager: SandboxSessionManager,
    sandboxId: string,
    argv: readonly string[],
    replica?: number,
    options?: SpawnOptions,
) => Promise<SandboxProcess>;

/**
 * Live detached process handle backed by a `SessionService.Exec` gRPC stream.
 */
export class SandboxProcess {
    private call: grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>;
    private readonly _stdout: ProcessStream;
    private readonly _stderr: ProcessStream;
    private stdinClosed = false;
    private killed = false;
    private _returncode: number | null = null;
    private _timedOut = false;
    private _error: SandboxStreamError | undefined;
    private readonly donePromise: Promise<void>;
    private resolveDone!: () => void;
    private writeTail: Promise<void> = Promise.resolve();
    private timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    private streamClosed = false;
    private finalized = false;
    private receivedAnyFrame = false;
    private headersConfirmed = false;
    private replayOverflow = false;
    private pendingReplayWrites: ExecClientFrame[] = [];
    private pendingReplayBytes = 0;
    private pendingReplayEnd = false;
    private retryingAuth = false;
    private authRetryPromise: Promise<void> | undefined;
    private readonly retryCtx: ProcessRetryContext | undefined;
    private readonly timeoutSeconds: number | undefined;
    private readonly onAuthError: ((token: string) => void) | undefined;

    private constructor(
        call: grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>,
        internalOptions?: {
            timeoutSeconds?: number;
            onAuthError?: (token: string) => void;
            retryCtx?: ProcessRetryContext;
        },
    ) {
        this.call = call;
        this.timeoutSeconds = internalOptions?.timeoutSeconds;
        this.onAuthError = internalOptions?.onAuthError;
        this.retryCtx = internalOptions?.retryCtx;
        this._stdout = new ProcessStream(() => (this.killed ? undefined : this._error));
        this._stderr = new ProcessStream(() => (this.killed ? undefined : this._error));
        this.donePromise = new Promise<void>((resolve) => {
            this.resolveDone = resolve;
        });

        // Keep gRPC call and retryCtx (which holds the initial session JWT) non-enumerable
        // so inspection never exposes credentials.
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
            if (deadlineMs <= MAX_SET_TIMEOUT_MS) {
                this.timeoutTimer = setTimeout(() => {
                    this.timeoutTimer = undefined;
                    if (this.finalized || this._returncode !== null) {
                        return;
                    }
                    this._timedOut = true;
                    this.killed = true;
                    this._returncode = 124;
                    try {
                        this.call.cancel();
                    } catch {
                        // ignore
                    }
                    this.finalize();
                }, deadlineMs);
            }
        }

        this.attachCall(call, internalOptions?.retryCtx?.initialToken ?? "", 0);
    }

    public toJSON(): { returncode: number | null; timedOut: boolean } {
        return {
            returncode: this._returncode,
            timedOut: this._timedOut,
        };
    }

    public toString(): string {
        return `SandboxProcess(returncode=${this._returncode}, timedOut=${this._timedOut})`;
    }

    private finalize(): void {
        if (this.finalized) {
            return;
        }
        this.finalized = true;
        this.streamClosed = true;
        this.stdinClosed = true;
        this.pendingReplayWrites = [];
        if (this.timeoutTimer !== undefined) {
            clearTimeout(this.timeoutTimer);
            this.timeoutTimer = undefined;
        }
        if (this._returncode === null) {
            this._returncode = this._timedOut ? 124 : this.killed ? -9 : -1;
        }
        this._stdout.finish();
        this._stderr.finish();
        this.resolveDone();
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
                if (frame.data.chunk.length === 0) {
                    return;
                }
                if (frame.data.stream === Stream.STDERR) {
                    this._stderr.push(frame.data.chunk);
                } else {
                    this._stdout.push(frame.data.chunk);
                }
            } else if (frame.frame === "exitCode") {
                this._returncode = frame.exitCode;
                this._timedOut = Boolean(frame.exitTimedOut);
                if (this.timeoutTimer !== undefined) {
                    clearTimeout(this.timeoutTimer);
                    this.timeoutTimer = undefined;
                }
            }
        };
        const detach = (): void => {
            call.removeListener("metadata", onMetadata);
            call.removeListener("data", onData);
            call.removeListener("error", onError);
            call.on("error", () => {});
            call.removeListener("end", onEnd);
        };
        const onError = (err: unknown): void => {
            if (
                attempt === 0 &&
                !this.headersConfirmed &&
                !this.receivedAnyFrame &&
                !this.replayOverflow &&
                !this.killed &&
                !this.finalized &&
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
            if (isGrpcAuthError(err)) {
                this.onAuthError?.(token);
            }
            const isDeadlineExceeded =
                this.timeoutSeconds !== undefined &&
                this.timeoutSeconds > 0 &&
                typeof err === "object" &&
                err !== null &&
                (err as { code?: number }).code === 4;
            if (isDeadlineExceeded && this._returncode === null) {
                this._timedOut = true;
                this.killed = true;
                this._returncode = 124;
            } else if (!this.killed && this._returncode === null) {
                this._error = fromGrpcError(err);
            }
            this.finalize();
        };
        const onEnd = (): void => {
            this.finalize();
        };

        call.once("metadata", onMetadata);
        call.on("data", onData);
        call.on("error", onError);
        call.on("end", onEnd);
    }

    private async retryAfterAuthFailure(staleToken: string): Promise<void> {
        const ctx = this.retryCtx;
        if (!ctx || this.killed || this.finalized) {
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
                if (this.killed || this.finalized) {
                    return;
                }
                const callOptions: grpc.CallOptions | undefined =
                    ctx.timeoutSeconds !== undefined && ctx.timeoutSeconds > 0
                        ? { deadline: new Date(Date.now() + computeClientExecDeadlineMs(ctx.timeoutSeconds) + 3000) }
                        : undefined;
                const newCall = session.client.Exec(session.metadata, callOptions);
                trackUntilEnd(ctx.manager, newCall, session.generation);
                const framesToReplay = [ctx.startFrame, ...this.pendingReplayWrites];
                const shouldEnd = this.pendingReplayEnd;
                this.pendingReplayWrites = [];
                this.headersConfirmed = true;
                this.attachCall(newCall, session.credentials.token, 1);
                for (const frame of framesToReplay) {
                    if (this.killed || this.finalized) {
                        return;
                    }
                    await writeGrpcFrame(newCall, frame);
                }
                if (shouldEnd && !this.killed && !this.finalized) {
                    newCall.end();
                }
            } catch (err) {
                if (!this.killed && !this.finalized) {
                    this._error = fromGrpcError(err);
                    this.finalize();
                }
            } finally {
                this.retryingAuth = false;
            }
        })();
        this.authRetryPromise = swapPromise;
        // Chain onto writeTail so subsequent writeStdin/closeStdin wait for the swapped call.
        this.writeTail = this.writeTail.then(
            () => swapPromise,
            () => swapPromise,
        );
        await swapPromise;
    }

    static {
        startSandboxProcessImpl = async (
            manager: SandboxSessionManager,
            sandboxId: string,
            argv: readonly string[],
            replica = 0,
            options?: SpawnOptions,
        ): Promise<SandboxProcess> => {
            const { workdir, timeoutSeconds } = resolveExecWorkdirAndTimeout(options);
            const { env, secretNames } = resolveExecSecretsAndEnv(options);
            const start: ExecStart = {
                argv: [...argv],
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

            const session = await manager.getSession(sandboxId, replica);
            const callOptions: grpc.CallOptions | undefined =
                timeoutSeconds !== undefined && timeoutSeconds > 0
                    ? { deadline: new Date(Date.now() + computeClientExecDeadlineMs(timeoutSeconds) + 3000) }
                    : undefined;
            const call = session.client.Exec(session.metadata, callOptions);
            trackUntilEnd(manager, call, session.generation);
            const proc = new SandboxProcess(call, {
                timeoutSeconds,
                onAuthError: (token) => {
                    manager.invalidate(sandboxId, replica, token);
                },
                retryCtx: {
                    manager,
                    sandboxId,
                    replica,
                    startFrame,
                    timeoutSeconds,
                    initialToken: session.credentials.token,
                },
            });
            try {
                await writeGrpcFrame(call, startFrame);
            } catch (err) {
                if (!proc.retryingAuth && !isGrpcAuthError(err)) {
                    await proc.kill();
                    throw fromGrpcError(err);
                }
            }
            return proc;
        };
    }

    public get stdout(): ProcessStream {
        return this._stdout;
    }

    public get stderr(): ProcessStream {
        return this._stderr;
    }

    public get returncode(): number | null {
        return this._returncode;
    }

    public get exitCode(): number | null {
        return this._returncode;
    }

    public get timedOut(): boolean {
        return this._timedOut;
    }

    public poll(): number | null {
        return this._returncode;
    }

    public async writeStdin(data: Uint8Array | string): Promise<void> {
        const raw = copyInputBytes(data);
        if (raw.length === 0) {
            return;
        }
        const run = async (): Promise<void> => {
            if (this.stdinClosed || this.streamClosed) {
                throw new SandboxStreamError("failed_precondition", "process stdin is already closed");
            }
            for (let offset = 0; offset < raw.length; offset += STDIN_CHUNK_SIZE) {
                if (this.streamClosed) {
                    throw new SandboxStreamError("cancelled", "process stream has already ended");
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
                        if (this.streamClosed || this.killed || this.finalized) {
                            throw (
                                this._error ?? new SandboxStreamError("cancelled", "process stream has already ended")
                            );
                        }
                        // Current slice was recorded in pendingReplayWrites and replayed onto the refreshed call;
                        // continue writing any remaining slices to the refreshed call.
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

    public async closeStdin(): Promise<void> {
        const run = async (): Promise<void> => {
            if (this.stdinClosed || this.streamClosed) {
                this.stdinClosed = true;
                return;
            }
            this.stdinClosed = true;
            const eofFrame: ExecClientFrame = { frame: "stdinEof", stdinEof: true };
            this.recordReplayFrame(eofFrame);
            this.pendingReplayEnd = true;
            try {
                await writeGrpcFrame(this.call, eofFrame);
                this.call.end();
            } catch {
                // Stream may already be closed or retrying auth.
            }
        };
        const next = this.writeTail.then(run, run);
        this.writeTail = next.catch(() => {});
        return next;
    }

    public async wait(timeoutMs?: number): Promise<number> {
        if (timeoutMs !== undefined && !(timeoutMs > MAX_SET_TIMEOUT_MS)) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    this.donePromise,
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(() => {
                            reject(new SandboxStreamError("timeout", `process wait timed out after ${timeoutMs}ms`));
                        }, timeoutMs);
                    }),
                ]);
            } finally {
                if (timer !== undefined) {
                    clearTimeout(timer);
                }
            }
        } else {
            await this.donePromise;
        }

        if (this._error && !this.killed) {
            throw this._error;
        }
        return this._returncode !== null ? this._returncode : -1;
    }

    public async kill(): Promise<void> {
        this.killed = true;
        this.stdinClosed = true;
        this.streamClosed = true;
        this.pendingReplayWrites = [];
        if (this.timeoutTimer !== undefined) {
            clearTimeout(this.timeoutTimer);
            this.timeoutTimer = undefined;
        }
        try {
            this.call.cancel();
        } catch {
            // ignore
        }
        if (this._returncode === null) {
            this._returncode = -9;
        }
        this.finalize();
    }

    public async [Symbol.asyncDispose](): Promise<void> {
        if (this._returncode === null) {
            await this.kill();
        }
    }
}

export function startSandboxProcess(
    manager: SandboxSessionManager,
    sandboxId: string,
    argv: readonly string[],
    replica = 0,
    options?: SpawnOptions,
): Promise<SandboxProcess> {
    return startSandboxProcessImpl(manager, sandboxId, argv, replica, options);
}

Object.defineProperty(SandboxProcess.prototype, Symbol.for("nodejs.util.inspect.custom"), {
    value(this: SandboxProcess): string {
        return this.toString();
    },
    enumerable: false,
    configurable: true,
});
