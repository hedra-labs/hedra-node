import type * as grpc from "@grpc/grpc-js";
import { fromGrpcError, isGrpcAuthError, SandboxStreamError } from "./errors.js";
import { type ExecClientFrame, type ExecServerFrame, type ExecStart, Stream } from "./proto.js";
import { Secret } from "./secret.js";
import type { SandboxSessionManager } from "./session.js";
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
        const cleanup = (): void => {
            remove("drain", onDrain);
            remove("error", onError);
            remove("close", onClosed);
            remove("end", onClosed);
            remove("status", onClosed);
        };
        call.once("drain", onDrain);
        call.once("error", onError);
        call.once("close", onClosed);
        call.once("end", onClosed);
        call.once("status", onClosed);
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
    workdir?: string;
    cwd?: string;
    timeoutSeconds?: number;
    timeout?: number;
    secretNames?: readonly string[];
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
    if (timeoutSeconds !== undefined && (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)) {
        throw new Error("timeoutSeconds must be a positive number");
    }
    return {
        workdir: options?.workdir ?? options?.cwd,
        timeoutSeconds,
    };
}

/**
 * Live detached process handle backed by a `SessionService.Exec` gRPC stream.
 */
export class SandboxProcess {
    private readonly call: grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>;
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

    constructor(
        call: grpc.ClientDuplexStream<ExecClientFrame, ExecServerFrame>,
        internalOptions?: { timeoutSeconds?: number; onAuthError?: () => void },
    ) {
        this.call = call;
        this._stdout = new ProcessStream(() => (this.killed ? undefined : this._error));
        this._stderr = new ProcessStream(() => (this.killed ? undefined : this._error));
        this.donePromise = new Promise<void>((resolve) => {
            this.resolveDone = resolve;
        });

        let finalized = false;
        const finalize = (): void => {
            if (finalized) {
                return;
            }
            finalized = true;
            this.streamClosed = true;
            this.stdinClosed = true;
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
        };

        if (internalOptions?.timeoutSeconds !== undefined && internalOptions.timeoutSeconds > 0) {
            const deadlineMs = computeClientExecDeadlineMs(internalOptions.timeoutSeconds);
            this.timeoutTimer = setTimeout(() => {
                this.timeoutTimer = undefined;
                if (finalized) {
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
                finalize();
            }, deadlineMs);
        }

        this.call.on("data", (frame: ExecServerFrame) => {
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
            }
        });

        this.call.on("error", (err: unknown) => {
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
                this.killed = true;
                if (this._returncode === null) {
                    this._returncode = 124;
                }
            } else if (!this.killed) {
                this._error = fromGrpcError(err);
            }
            finalize();
        });

        this.call.on("end", () => {
            finalize();
        });
    }

    public static async start(
        manager: SandboxSessionManager,
        sandboxId: string,
        argv: readonly string[],
        replica = 0,
        options?: SpawnOptions,
    ): Promise<SandboxProcess> {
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

        let staleToken: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
            const session = await manager.getSession(sandboxId, replica, {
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
                return new SandboxProcess(call, {
                    timeoutSeconds,
                    onAuthError: () => {
                        manager.invalidate(sandboxId, replica, tokenForInvalidation);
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
                    manager.invalidate(sandboxId, replica, session.credentials.token);
                    staleToken = session.credentials.token;
                    continue;
                }
                throw fromGrpcError(err);
            }
        }
        throw new SandboxStreamError("unauthenticated", "authentication failed after session refresh");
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
        const raw = normalizeInputBytes(data);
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
                await writeGrpcFrame(this.call, { frame: "stdin", stdin: slice });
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
            try {
                await writeGrpcFrame(this.call, { frame: "stdinEof", stdinEof: true });
                this.call.end();
            } catch {
                // Stream may already be closed.
            }
        };
        const next = this.writeTail.then(run, run);
        this.writeTail = next.catch(() => {});
        return next;
    }

    public async wait(timeoutMs?: number): Promise<number> {
        if (timeoutMs !== undefined) {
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
        this._stdout.finish();
        this._stderr.finish();
        this.resolveDone();
    }

    public async [Symbol.asyncDispose](): Promise<void> {
        if (this._returncode === null) {
            await this.kill();
        }
    }
}
