/**
 * Self-contained wire-compatible protobuf3 codec and gRPC service definition
 * for `hedra.sandbox.v1.SessionService` and `google.rpc.{Status,ErrorInfo}`.
 *
 * Matches `hedra/sandbox/v1/{session,agent,blob,errors}.proto` including:
 * - Exec protocol-level-3 fields (`workdir=6`, `timeout_seconds=7`,
 *   `secret_names=8` on `ExecStart`; `exit_timed_out=10` on `ExecServerFrame`).
 * - Native filesystem RPCs (`FsStat`, `FsList`, `FsRead`, `FsWrite`,
 *   `FsMkdir`, `FsRemove`, `FsWatch`, plus `FsRename`).
 *
 * Works in both CJS and ESM with zero `.proto` files and zero top-level Node
 * or `@grpc/grpc-js` imports.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

// ------------------------------------------------------------------ Enums

export const Stream = {
    UNSPECIFIED: 0,
    STDOUT: 1,
    STDERR: 2,
} as const;
export type Stream = (typeof Stream)[keyof typeof Stream];

export const ErrorCode = {
    UNSPECIFIED: 0,
    INVALID_MANIFEST: 1,
    INVALID_ARGUMENT: 2,
    UNAUTHENTICATED: 3,
    PERMISSION_DENIED: 4,
    NOT_FOUND: 5,
    CONFLICT: 6,
    SANDBOX_NOT_READY: 7,
    RUNNER_NOT_ATTACHED: 8,
    QUOTA_EXCEEDED: 9,
    RATE_LIMITED: 10,
    PAYLOAD_TOO_LARGE: 11,
    SANDBOX_DISCONNECTED: 12,
    POOL_UNAVAILABLE: 13,
    TIMEOUT: 14,
    CANCELLED: 15,
    INTERNAL: 16,
    BROKER_UNAVAILABLE: 17,
    FILE_TOO_LARGE: 21,
    UNSUPPORTED: 22,
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export const FsFileType = {
    UNSPECIFIED: 0,
    FILE: 1,
    DIRECTORY: 2,
    SYMLINK: 3,
    OTHER: 4,
} as const;
export type FsFileType = (typeof FsFileType)[keyof typeof FsFileType];

export const FsWatchEventType = {
    UNSPECIFIED: 0,
    CREATE: 1,
    MODIFY: 2,
    DELETE: 3,
    RENAME: 4,
    OVERFLOW: 5,
} as const;
export type FsWatchEventType = (typeof FsWatchEventType)[keyof typeof FsWatchEventType];

export const WaitReason = {
    UNSPECIFIED: 0,
    JOB_SLOT: 1,
    SHIP: 2,
} as const;
export type WaitReason = (typeof WaitReason)[keyof typeof WaitReason];

// ------------------------------------------------------------------ Message Interfaces

export interface ProtoTimestamp {
    seconds: number;
    nanos: number;
}

export interface ProtoAny {
    typeUrl: string;
    value: Uint8Array;
}

export interface RpcStatus {
    code: number;
    message: string;
    details: ProtoAny[];
}

export interface RpcErrorInfo {
    reason: string;
    domain: string;
    metadata: Record<string, string>;
}

export interface ExecStart {
    argv: string[];
    tty?: boolean;
    env?: Record<string, string>;
    rows?: number;
    cols?: number;
    workdir?: string;
    timeoutSeconds?: number;
    secretNames?: string[];
}

export interface ExecResize {
    rows: number;
    cols: number;
}

export type ExecClientFrame =
    | { frame: "start"; start: ExecStart }
    | { frame: "stdin"; stdin: Uint8Array }
    | { frame: "resize"; resize: ExecResize }
    | { frame: "stdinEof"; stdinEof: boolean }
    | { frame: "none" };

export interface ExecData {
    stream: number;
    chunk: Uint8Array;
}

export type ExecServerFrame =
    | { frame: "data"; data: ExecData; exitTimedOut?: boolean }
    | { frame: "exitCode"; exitCode: number; exitTimedOut: boolean }
    | { frame: "none"; exitTimedOut: boolean };

export interface LogsRequest {
    since?: ProtoTimestamp;
    follow?: boolean;
}

export interface LogChunk {
    data: Uint8Array;
    at?: ProtoTimestamp;
    sessionId: string;
    eof: boolean;
    stream: number;
}

export type PortClientFrame =
    | { frame: "open"; open: number }
    | { frame: "data"; data: Uint8Array }
    | { frame: "eof"; eof: boolean }
    | { frame: "none" };

export type PortServerFrame = { frame: "data"; data: Uint8Array } | { frame: "eof"; eof: boolean } | { frame: "none" };

export interface FsFileInfoProto {
    path: string;
    name: string;
    type: number;
    size: number;
    mode: number;
    modifiedTime?: ProtoTimestamp;
    symlinkTarget: string;
}

export interface FsStatRequest {
    path: string;
}

export interface FsStatResponse {
    info?: FsFileInfoProto;
}

export interface FsListRequest {
    path: string;
    recursive?: boolean;
    maxEntries?: number;
}

export interface FsListChunk {
    entries: FsFileInfoProto[];
}

export interface FsReadRequest {
    path: string;
    offset?: number;
    length?: number;
}

export interface FsReadChunk {
    data: Uint8Array;
    offset: number;
    totalSize: number;
}

export interface FsWriteHeader {
    path: string;
    createParents?: boolean;
    mode?: number;
    append?: boolean;
    atomic?: boolean;
}

export type FsWriteChunk =
    | { frame: "header"; header: FsWriteHeader }
    | { frame: "data"; data: Uint8Array }
    | { frame: "finish"; finish: boolean }
    | { frame: "none" };

export interface FsWriteResponse {
    bytesWritten: number;
    info?: FsFileInfoProto;
}

export interface FsMkdirRequest {
    path: string;
    createParents?: boolean;
    mode?: number;
}

export interface FsMkdirResponse {
    info?: FsFileInfoProto;
}

export interface FsRemoveRequest {
    path: string;
    recursive?: boolean;
}

export interface FsRemoveResponse {
    readonly _empty?: true;
}

export interface FsRenameRequest {
    oldPath: string;
    newPath: string;
}

export interface FsRenameResponse {
    info?: FsFileInfoProto;
}

export interface FsWatchRequest {
    path: string;
    recursive?: boolean;
    filter?: number[];
    timeoutSeconds?: number;
}

export interface FsWatchEventProto {
    type: number;
    paths: string[];
    at?: ProtoTimestamp;
}

// ------------------------------------------------------------------ Wire Writer / Reader

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_LENGTH_DELIMITED = 2;
const WIRE_FIXED32 = 5;

class ProtoWriter {
    private buf: Uint8Array;
    private pos: number;

    constructor(initialCapacity = 128) {
        this.buf = new Uint8Array(initialCapacity);
        this.pos = 0;
    }

    private ensure(extra: number): void {
        const needed = this.pos + extra;
        if (needed <= this.buf.length) {
            return;
        }
        let nextSize = this.buf.length * 2;
        while (nextSize < needed) {
            nextSize *= 2;
        }
        const next = new Uint8Array(nextSize);
        next.set(this.buf.subarray(0, this.pos), 0);
        this.buf = next;
    }

    writeTag(fieldNumber: number, wireType: number): void {
        this.writeVarint32(((fieldNumber << 3) | wireType) >>> 0);
    }

    writeVarint32(value: number): void {
        let v = value >>> 0;
        this.ensure(5);
        while (v >= 0x80) {
            this.buf[this.pos++] = (v & 0x7f) | 0x80;
            v >>>= 7;
        }
        this.buf[this.pos++] = v & 0x7f;
    }

    writeVarint64Parts(loIn: number, hiIn: number): void {
        let lo = loIn >>> 0;
        let hi = hiIn >>> 0;
        this.ensure(10);
        while (hi !== 0 || lo >= 0x80) {
            this.buf[this.pos++] = (lo & 0x7f) | 0x80;
            lo = ((lo >>> 7) | (hi << 25)) >>> 0;
            hi = hi >>> 7;
        }
        this.buf[this.pos++] = lo & 0x7f;
    }

    writeInt32(value: number): void {
        const v = value | 0;
        if (v >= 0) {
            this.writeVarint32(v);
        } else {
            // Proto3 int32 negative values sign-extend to 64-bit two's complement.
            this.writeVarint64Parts(v >>> 0, 0xffffffff);
        }
    }

    writeInt64(value: number): void {
        const truncated = Math.trunc(value);
        if (truncated >= 0) {
            const lo = truncated >>> 0;
            const hi = Math.floor(truncated / 0x100000000) >>> 0;
            this.writeVarint64Parts(lo, hi);
        } else {
            // Two's complement for negative 64-bit safe integers.
            const abs = -truncated;
            const absLo = abs >>> 0;
            const absHi = Math.floor(abs / 0x100000000) >>> 0;
            const lo = (~absLo + 1) >>> 0;
            const carry = lo === 0 ? 1 : 0;
            const hi = (~absHi + carry) >>> 0;
            this.writeVarint64Parts(lo, hi);
        }
    }

    writeUint64(value: number): void {
        const v = Math.max(0, Math.trunc(value));
        const lo = v >>> 0;
        const hi = Math.floor(v / 0x100000000) >>> 0;
        this.writeVarint64Parts(lo, hi);
    }

    writeBool(value: boolean): void {
        this.ensure(1);
        this.buf[this.pos++] = value ? 1 : 0;
    }

    writeBytes(data: Uint8Array): void {
        this.writeVarint32(data.length);
        this.ensure(data.length);
        this.buf.set(data, this.pos);
        this.pos += data.length;
    }

    writeString(value: string): void {
        const encoded = textEncoder.encode(value);
        this.writeBytes(encoded);
    }

    writeMapStringString(fieldNumber: number, map: Record<string, string>): void {
        for (const key of Object.keys(map)) {
            const val = map[key];
            if (val === undefined) {
                continue;
            }
            const entry = new ProtoWriter(32);
            if (key.length > 0) {
                entry.writeTag(1, WIRE_LENGTH_DELIMITED);
                entry.writeString(key);
            }
            if (val.length > 0) {
                entry.writeTag(2, WIRE_LENGTH_DELIMITED);
                entry.writeString(val);
            }
            this.writeTag(fieldNumber, WIRE_LENGTH_DELIMITED);
            this.writeBytes(entry.finish());
        }
    }

    finish(): Uint8Array {
        return this.buf.slice(0, this.pos);
    }
}

class ProtoReader {
    private readonly buf: Uint8Array;
    public pos: number;
    public readonly end: number;

    constructor(buf: Uint8Array, start = 0, end = buf.length) {
        this.buf = buf;
        this.pos = start;
        this.end = end;
    }

    eof(): boolean {
        return this.pos >= this.end;
    }

    readVarint64Parts(): [number, number] {
        let lo = 0;
        let hi = 0;
        let shift = 0;
        while (this.pos < this.end) {
            const b = this.buf[this.pos++];
            if (shift < 28) {
                lo = (lo | ((b & 0x7f) << shift)) >>> 0;
            } else if (shift === 28) {
                lo = (lo | ((b & 0x0f) << 28)) >>> 0;
                hi = (b & 0x7f) >>> 4;
            } else if (shift < 64) {
                hi = (hi | ((b & 0x7f) << (shift - 32))) >>> 0;
            }
            if ((b & 0x80) === 0) {
                return [lo, hi];
            }
            shift += 7;
            if (shift > 70) {
                throw new Error("protobuf varint overflow");
            }
        }
        throw new Error("protobuf truncated varint");
    }

    readTag(): { fieldNumber: number; wireType: number } {
        const [lo] = this.readVarint64Parts();
        return {
            fieldNumber: lo >>> 3,
            wireType: lo & 0x7,
        };
    }

    readUint32(): number {
        const [lo] = this.readVarint64Parts();
        return lo >>> 0;
    }

    readInt32(): number {
        const [lo] = this.readVarint64Parts();
        return lo | 0;
    }

    readUint64(): number {
        const [lo, hi] = this.readVarint64Parts();
        return hi * 0x100000000 + lo;
    }

    readInt64(): number {
        const [lo, hi] = this.readVarint64Parts();
        if ((hi & 0x80000000) !== 0) {
            return (hi | 0) * 0x100000000 + lo;
        }
        return hi * 0x100000000 + lo;
    }

    readBool(): boolean {
        const [lo, hi] = this.readVarint64Parts();
        return lo !== 0 || hi !== 0;
    }

    readBytes(): Uint8Array {
        const len = this.readUint32();
        if (this.pos + len > this.end) {
            throw new Error("protobuf truncated length-delimited field");
        }
        const slice = this.buf.slice(this.pos, this.pos + len);
        this.pos += len;
        return slice;
    }

    readString(): string {
        const len = this.readUint32();
        if (this.pos + len > this.end) {
            throw new Error("protobuf truncated string field");
        }
        const text = textDecoder.decode(this.buf.subarray(this.pos, this.pos + len));
        this.pos += len;
        return text;
    }

    readSubReader(): ProtoReader {
        const len = this.readUint32();
        if (this.pos + len > this.end) {
            throw new Error("protobuf truncated embedded message");
        }
        const sub = new ProtoReader(this.buf, this.pos, this.pos + len);
        this.pos += len;
        return sub;
    }

    readMapStringStringEntry(): [string, string] {
        const sub = this.readSubReader();
        let key = "";
        let value = "";
        while (!sub.eof()) {
            const { fieldNumber, wireType } = sub.readTag();
            if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
                key = sub.readString();
            } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
                value = sub.readString();
            } else {
                sub.skip(wireType);
            }
        }
        return [key, value];
    }

    skip(wireType: number): void {
        switch (wireType) {
            case WIRE_VARINT:
                this.readVarint64Parts();
                return;
            case WIRE_FIXED64:
                if (this.pos + 8 > this.end) {
                    throw new Error("protobuf truncated fixed64");
                }
                this.pos += 8;
                return;
            case WIRE_LENGTH_DELIMITED: {
                const len = this.readUint32();
                if (this.pos + len > this.end) {
                    throw new Error("protobuf truncated bytes");
                }
                this.pos += len;
                return;
            }
            case WIRE_FIXED32:
                if (this.pos + 4 > this.end) {
                    throw new Error("protobuf truncated fixed32");
                }
                this.pos += 4;
                return;
            default:
                throw new Error(`protobuf unsupported wire type ${wireType}`);
        }
    }
}

// ------------------------------------------------------------------ Well-Known & Status Codecs

export function encodeTimestamp(ts: ProtoTimestamp): Uint8Array {
    const w = new ProtoWriter(16);
    if (ts.seconds !== 0) {
        w.writeTag(1, WIRE_VARINT);
        w.writeInt64(ts.seconds);
    }
    if (ts.nanos !== 0) {
        w.writeTag(2, WIRE_VARINT);
        w.writeInt32(ts.nanos);
    }
    return w.finish();
}

export function decodeTimestamp(buf: Uint8Array): ProtoTimestamp {
    const r = new ProtoReader(buf);
    let seconds = 0;
    let nanos = 0;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_VARINT) {
            seconds = r.readInt64();
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            nanos = r.readInt32();
        } else {
            r.skip(wireType);
        }
    }
    return { seconds, nanos };
}

export function encodeProtoAny(msg: ProtoAny): Uint8Array {
    const w = new ProtoWriter(32 + msg.value.length);
    if (msg.typeUrl) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.typeUrl);
    }
    if (msg.value.length > 0) {
        w.writeTag(2, WIRE_LENGTH_DELIMITED);
        w.writeBytes(msg.value);
    }
    return w.finish();
}

export function decodeProtoAny(buf: Uint8Array): ProtoAny {
    const r = new ProtoReader(buf);
    let typeUrl = "";
    let value: Uint8Array = new Uint8Array(0);
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            typeUrl = r.readString();
        } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
            value = r.readBytes();
        } else {
            r.skip(wireType);
        }
    }
    return { typeUrl, value };
}

export function encodeRpcErrorInfo(info: RpcErrorInfo): Uint8Array {
    const w = new ProtoWriter(64);
    if (info.reason) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeString(info.reason);
    }
    if (info.domain) {
        w.writeTag(2, WIRE_LENGTH_DELIMITED);
        w.writeString(info.domain);
    }
    if (info.metadata) {
        w.writeMapStringString(3, info.metadata);
    }
    return w.finish();
}

export function decodeRpcErrorInfo(buf: Uint8Array): RpcErrorInfo {
    const r = new ProtoReader(buf);
    let reason = "";
    let domain = "";
    const metadata: Record<string, string> = {};
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            reason = r.readString();
        } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
            domain = r.readString();
        } else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) {
            const [k, v] = r.readMapStringStringEntry();
            metadata[k] = v;
        } else {
            r.skip(wireType);
        }
    }
    return { reason, domain, metadata };
}

export function encodeRpcStatus(status: RpcStatus): Uint8Array {
    const w = new ProtoWriter(64);
    if (status.code !== 0) {
        w.writeTag(1, WIRE_VARINT);
        w.writeInt32(status.code);
    }
    if (status.message) {
        w.writeTag(2, WIRE_LENGTH_DELIMITED);
        w.writeString(status.message);
    }
    for (const detail of status.details) {
        w.writeTag(3, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeProtoAny(detail));
    }
    return w.finish();
}

export function decodeRpcStatus(buf: Uint8Array): RpcStatus {
    const r = new ProtoReader(buf);
    let code = 0;
    let message = "";
    const details: ProtoAny[] = [];
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_VARINT) {
            code = r.readInt32();
        } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
            message = r.readString();
        } else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) {
            details.push(decodeProtoAny(r.readBytes()));
        } else {
            r.skip(wireType);
        }
    }
    return { code, message, details };
}

// ------------------------------------------------------------------ Exec Codecs

export function encodeExecStart(msg: ExecStart): Uint8Array {
    const w = new ProtoWriter(128);
    for (const arg of msg.argv) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeString(arg);
    }
    if (msg.tty) {
        w.writeTag(2, WIRE_VARINT);
        w.writeBool(true);
    }
    if (msg.env) {
        w.writeMapStringString(3, msg.env);
    }
    if (msg.rows && msg.rows > 0) {
        w.writeTag(4, WIRE_VARINT);
        w.writeVarint32(msg.rows);
    }
    if (msg.cols && msg.cols > 0) {
        w.writeTag(5, WIRE_VARINT);
        w.writeVarint32(msg.cols);
    }
    if (msg.workdir) {
        w.writeTag(6, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.workdir);
    }
    if (msg.timeoutSeconds !== undefined && msg.timeoutSeconds > 0) {
        if (!Number.isFinite(msg.timeoutSeconds) || Math.ceil(msg.timeoutSeconds) > 0xffffffff) {
            throw new RangeError(`timeoutSeconds must be <= ${0xffffffff}, got ${msg.timeoutSeconds}`);
        }
        w.writeTag(7, WIRE_VARINT);
        w.writeVarint32(Math.min(0xffffffff, Math.ceil(msg.timeoutSeconds)));
    }
    if (msg.secretNames) {
        for (const secret of msg.secretNames) {
            w.writeTag(8, WIRE_LENGTH_DELIMITED);
            w.writeString(secret);
        }
    }
    return w.finish();
}

export function decodeExecStart(buf: Uint8Array): ExecStart {
    const r = new ProtoReader(buf);
    const argv: string[] = [];
    let tty = false;
    const env: Record<string, string> = {};
    let rows = 0;
    let cols = 0;
    let workdir = "";
    let timeoutSeconds = 0;
    const secretNames: string[] = [];
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            argv.push(r.readString());
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            tty = r.readBool();
        } else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) {
            const [k, v] = r.readMapStringStringEntry();
            env[k] = v;
        } else if (fieldNumber === 4 && wireType === WIRE_VARINT) {
            rows = r.readUint32();
        } else if (fieldNumber === 5 && wireType === WIRE_VARINT) {
            cols = r.readUint32();
        } else if (fieldNumber === 6 && wireType === WIRE_LENGTH_DELIMITED) {
            workdir = r.readString();
        } else if (fieldNumber === 7 && wireType === WIRE_VARINT) {
            timeoutSeconds = r.readUint32();
        } else if (fieldNumber === 8 && wireType === WIRE_LENGTH_DELIMITED) {
            secretNames.push(r.readString());
        } else {
            r.skip(wireType);
        }
    }
    const result: ExecStart = { argv, tty, env, rows, cols };
    if (workdir) {
        result.workdir = workdir;
    }
    if (timeoutSeconds > 0) {
        result.timeoutSeconds = timeoutSeconds;
    }
    if (secretNames.length > 0) {
        result.secretNames = secretNames;
    }
    return result;
}

export function encodeExecResize(msg: ExecResize): Uint8Array {
    const w = new ProtoWriter(16);
    if (msg.rows > 0) {
        w.writeTag(1, WIRE_VARINT);
        w.writeVarint32(msg.rows);
    }
    if (msg.cols > 0) {
        w.writeTag(2, WIRE_VARINT);
        w.writeVarint32(msg.cols);
    }
    return w.finish();
}

export function decodeExecResize(buf: Uint8Array): ExecResize {
    const r = new ProtoReader(buf);
    let rows = 0;
    let cols = 0;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_VARINT) {
            rows = r.readUint32();
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            cols = r.readUint32();
        } else {
            r.skip(wireType);
        }
    }
    return { rows, cols };
}

export function encodeExecClientFrame(msg: ExecClientFrame): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.frame === "start") {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeExecStart(msg.start));
    } else if (msg.frame === "stdin") {
        w.writeTag(2, WIRE_LENGTH_DELIMITED);
        w.writeBytes(msg.stdin);
    } else if (msg.frame === "resize") {
        w.writeTag(3, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeExecResize(msg.resize));
    } else if (msg.frame === "stdinEof") {
        w.writeTag(4, WIRE_VARINT);
        w.writeBool(msg.stdinEof);
    }
    return w.finish();
}

export function decodeExecClientFrame(buf: Uint8Array): ExecClientFrame {
    const r = new ProtoReader(buf);
    let out: ExecClientFrame = { frame: "none" };
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            out = { frame: "start", start: decodeExecStart(r.readBytes()) };
        } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
            out = { frame: "stdin", stdin: r.readBytes() };
        } else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) {
            out = { frame: "resize", resize: decodeExecResize(r.readBytes()) };
        } else if (fieldNumber === 4 && wireType === WIRE_VARINT) {
            out = { frame: "stdinEof", stdinEof: r.readBool() };
        } else {
            r.skip(wireType);
        }
    }
    return out;
}

export function encodeExecData(msg: ExecData): Uint8Array {
    const w = new ProtoWriter(16 + msg.chunk.length);
    if (msg.stream !== 0) {
        w.writeTag(1, WIRE_VARINT);
        w.writeInt32(msg.stream);
    }
    if (msg.chunk.length > 0) {
        w.writeTag(2, WIRE_LENGTH_DELIMITED);
        w.writeBytes(msg.chunk);
    }
    return w.finish();
}

export function decodeExecData(buf: Uint8Array): ExecData {
    const r = new ProtoReader(buf);
    let stream = 0;
    let chunk: Uint8Array = new Uint8Array(0);
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_VARINT) {
            stream = r.readInt32();
        } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
            chunk = r.readBytes();
        } else {
            r.skip(wireType);
        }
    }
    return { stream, chunk };
}

export function encodeExecServerFrame(msg: ExecServerFrame): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.frame === "data") {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeExecData(msg.data));
    } else if (msg.frame === "exitCode") {
        // Oneof field: ALWAYS write even when exitCode === 0.
        w.writeTag(2, WIRE_VARINT);
        w.writeInt32(msg.exitCode);
    }
    if (msg.exitTimedOut) {
        w.writeTag(10, WIRE_VARINT);
        w.writeBool(true);
    }
    return w.finish();
}

export function decodeExecServerFrame(buf: Uint8Array): ExecServerFrame {
    const r = new ProtoReader(buf);
    let data: ExecData | undefined;
    let exitCode: number | undefined;
    let exitTimedOut = false;
    let lastOneof: "none" | "data" | "exitCode" = "none";
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            data = decodeExecData(r.readBytes());
            lastOneof = "data";
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            exitCode = r.readInt32();
            lastOneof = "exitCode";
        } else if (fieldNumber === 10 && wireType === WIRE_VARINT) {
            exitTimedOut = r.readBool();
        } else {
            r.skip(wireType);
        }
    }
    if (lastOneof === "data" && data !== undefined) {
        return { frame: "data", data, exitTimedOut };
    }
    if (lastOneof === "exitCode" && exitCode !== undefined) {
        return { frame: "exitCode", exitCode, exitTimedOut };
    }
    return { frame: "none", exitTimedOut };
}

// ------------------------------------------------------------------ Logs Codecs

export function encodeLogsRequest(msg: LogsRequest): Uint8Array {
    const w = new ProtoWriter(32);
    if (msg.since) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeTimestamp(msg.since));
    }
    if (msg.follow) {
        w.writeTag(2, WIRE_VARINT);
        w.writeBool(true);
    }
    return w.finish();
}

export function decodeLogsRequest(buf: Uint8Array): LogsRequest {
    const r = new ProtoReader(buf);
    let since: ProtoTimestamp | undefined;
    let follow = false;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            since = decodeTimestamp(r.readBytes());
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            follow = r.readBool();
        } else {
            r.skip(wireType);
        }
    }
    return { since, follow };
}

export function encodeLogChunk(msg: LogChunk): Uint8Array {
    const w = new ProtoWriter(32 + msg.data.length);
    if (msg.data.length > 0) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeBytes(msg.data);
    }
    if (msg.at) {
        w.writeTag(2, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeTimestamp(msg.at));
    }
    if (msg.sessionId) {
        w.writeTag(3, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.sessionId);
    }
    if (msg.eof) {
        w.writeTag(4, WIRE_VARINT);
        w.writeBool(true);
    }
    if (msg.stream !== 0) {
        w.writeTag(5, WIRE_VARINT);
        w.writeInt32(msg.stream);
    }
    return w.finish();
}

export function decodeLogChunk(buf: Uint8Array): LogChunk {
    const r = new ProtoReader(buf);
    let data: Uint8Array = new Uint8Array(0);
    let at: ProtoTimestamp | undefined;
    let sessionId = "";
    let eof = false;
    let stream = 0;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            data = r.readBytes();
        } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
            at = decodeTimestamp(r.readBytes());
        } else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) {
            sessionId = r.readString();
        } else if (fieldNumber === 4 && wireType === WIRE_VARINT) {
            eof = r.readBool();
        } else if (fieldNumber === 5 && wireType === WIRE_VARINT) {
            stream = r.readInt32();
        } else {
            r.skip(wireType);
        }
    }
    return { data, at, sessionId, eof, stream };
}

// ------------------------------------------------------------------ PortForward Codecs

export function encodePortClientFrame(msg: PortClientFrame): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.frame === "open") {
        w.writeTag(1, WIRE_VARINT);
        w.writeVarint32(msg.open);
    } else if (msg.frame === "data") {
        w.writeTag(2, WIRE_LENGTH_DELIMITED);
        w.writeBytes(msg.data);
    } else if (msg.frame === "eof") {
        w.writeTag(3, WIRE_VARINT);
        w.writeBool(msg.eof);
    }
    return w.finish();
}

export function decodePortClientFrame(buf: Uint8Array): PortClientFrame {
    const r = new ProtoReader(buf);
    let out: PortClientFrame = { frame: "none" };
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_VARINT) {
            out = { frame: "open", open: r.readUint32() };
        } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
            out = { frame: "data", data: r.readBytes() };
        } else if (fieldNumber === 3 && wireType === WIRE_VARINT) {
            out = { frame: "eof", eof: r.readBool() };
        } else {
            r.skip(wireType);
        }
    }
    return out;
}

export function encodePortServerFrame(msg: PortServerFrame): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.frame === "data") {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeBytes(msg.data);
    } else if (msg.frame === "eof") {
        w.writeTag(2, WIRE_VARINT);
        w.writeBool(msg.eof);
    }
    return w.finish();
}

export function decodePortServerFrame(buf: Uint8Array): PortServerFrame {
    const r = new ProtoReader(buf);
    let out: PortServerFrame = { frame: "none" };
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            out = { frame: "data", data: r.readBytes() };
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            out = { frame: "eof", eof: r.readBool() };
        } else {
            r.skip(wireType);
        }
    }
    return out;
}

// ------------------------------------------------------------------ Fs* Codecs

export function encodeFsFileInfo(msg: FsFileInfoProto): Uint8Array {
    const w = new ProtoWriter(128);
    if (msg.path) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.path);
    }
    if (msg.name) {
        w.writeTag(2, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.name);
    }
    if (msg.type !== 0) {
        w.writeTag(3, WIRE_VARINT);
        w.writeInt32(msg.type);
    }
    if (msg.size !== 0) {
        w.writeTag(4, WIRE_VARINT);
        w.writeUint64(msg.size);
    }
    if (msg.mode !== 0) {
        w.writeTag(5, WIRE_VARINT);
        w.writeVarint32(msg.mode);
    }
    if (msg.modifiedTime) {
        w.writeTag(6, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeTimestamp(msg.modifiedTime));
    }
    if (msg.symlinkTarget) {
        w.writeTag(7, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.symlinkTarget);
    }
    return w.finish();
}

export function decodeFsFileInfo(buf: Uint8Array): FsFileInfoProto {
    const r = new ProtoReader(buf);
    let path = "";
    let name = "";
    let type = 0;
    let size = 0;
    let mode = 0;
    let modifiedTime: ProtoTimestamp | undefined;
    let symlinkTarget = "";
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            path = r.readString();
        } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
            name = r.readString();
        } else if (fieldNumber === 3 && wireType === WIRE_VARINT) {
            type = r.readInt32();
        } else if (fieldNumber === 4 && wireType === WIRE_VARINT) {
            size = r.readUint64();
        } else if (fieldNumber === 5 && wireType === WIRE_VARINT) {
            mode = r.readUint32();
        } else if (fieldNumber === 6 && wireType === WIRE_LENGTH_DELIMITED) {
            modifiedTime = decodeTimestamp(r.readBytes());
        } else if (fieldNumber === 7 && wireType === WIRE_LENGTH_DELIMITED) {
            symlinkTarget = r.readString();
        } else {
            r.skip(wireType);
        }
    }
    return { path, name, type, size, mode, modifiedTime, symlinkTarget };
}

export function encodeFsStatRequest(msg: FsStatRequest): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.path) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.path);
    }
    return w.finish();
}

export function decodeFsStatRequest(buf: Uint8Array): FsStatRequest {
    const r = new ProtoReader(buf);
    let path = "";
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            path = r.readString();
        } else {
            r.skip(wireType);
        }
    }
    return { path };
}

export function encodeFsStatResponse(msg: FsStatResponse): Uint8Array {
    const w = new ProtoWriter(128);
    if (msg.info) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeFsFileInfo(msg.info));
    }
    return w.finish();
}

export function decodeFsStatResponse(buf: Uint8Array): FsStatResponse {
    const r = new ProtoReader(buf);
    let info: FsFileInfoProto | undefined;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            info = decodeFsFileInfo(r.readBytes());
        } else {
            r.skip(wireType);
        }
    }
    return { info };
}

export function encodeFsListRequest(msg: FsListRequest): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.path) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.path);
    }
    if (msg.recursive) {
        w.writeTag(2, WIRE_VARINT);
        w.writeBool(true);
    }
    if (msg.maxEntries && msg.maxEntries > 0) {
        w.writeTag(3, WIRE_VARINT);
        w.writeVarint32(msg.maxEntries);
    }
    return w.finish();
}

export function decodeFsListRequest(buf: Uint8Array): FsListRequest {
    const r = new ProtoReader(buf);
    let path = "";
    let recursive = false;
    let maxEntries = 0;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            path = r.readString();
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            recursive = r.readBool();
        } else if (fieldNumber === 3 && wireType === WIRE_VARINT) {
            maxEntries = r.readUint32();
        } else {
            r.skip(wireType);
        }
    }
    return { path, recursive, maxEntries };
}

export function encodeFsListChunk(msg: FsListChunk): Uint8Array {
    const w = new ProtoWriter(128);
    for (const entry of msg.entries) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeFsFileInfo(entry));
    }
    return w.finish();
}

export function decodeFsListChunk(buf: Uint8Array): FsListChunk {
    const r = new ProtoReader(buf);
    const entries: FsFileInfoProto[] = [];
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            entries.push(decodeFsFileInfo(r.readBytes()));
        } else {
            r.skip(wireType);
        }
    }
    return { entries };
}

export function encodeFsReadRequest(msg: FsReadRequest): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.path) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.path);
    }
    if (msg.offset && msg.offset > 0) {
        w.writeTag(2, WIRE_VARINT);
        w.writeUint64(msg.offset);
    }
    if (msg.length && msg.length > 0) {
        w.writeTag(3, WIRE_VARINT);
        w.writeUint64(msg.length);
    }
    return w.finish();
}

export function decodeFsReadRequest(buf: Uint8Array): FsReadRequest {
    const r = new ProtoReader(buf);
    let path = "";
    let offset = 0;
    let length = 0;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            path = r.readString();
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            offset = r.readUint64();
        } else if (fieldNumber === 3 && wireType === WIRE_VARINT) {
            length = r.readUint64();
        } else {
            r.skip(wireType);
        }
    }
    return { path, offset, length };
}

export function encodeFsReadChunk(msg: FsReadChunk): Uint8Array {
    const w = new ProtoWriter(32 + msg.data.length);
    if (msg.data.length > 0) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeBytes(msg.data);
    }
    if (msg.offset !== 0) {
        w.writeTag(2, WIRE_VARINT);
        w.writeUint64(msg.offset);
    }
    if (msg.totalSize !== 0) {
        w.writeTag(3, WIRE_VARINT);
        w.writeUint64(msg.totalSize);
    }
    return w.finish();
}

export function decodeFsReadChunk(buf: Uint8Array): FsReadChunk {
    const r = new ProtoReader(buf);
    let data: Uint8Array = new Uint8Array(0);
    let offset = 0;
    let totalSize = 0;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            data = r.readBytes();
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            offset = r.readUint64();
        } else if (fieldNumber === 3 && wireType === WIRE_VARINT) {
            totalSize = r.readUint64();
        } else {
            r.skip(wireType);
        }
    }
    return { data, offset, totalSize };
}

export function encodeFsWriteHeader(msg: FsWriteHeader): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.path) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.path);
    }
    if (msg.createParents) {
        w.writeTag(2, WIRE_VARINT);
        w.writeBool(true);
    }
    if (msg.mode && msg.mode > 0) {
        w.writeTag(3, WIRE_VARINT);
        w.writeVarint32(msg.mode);
    }
    if (msg.append) {
        w.writeTag(4, WIRE_VARINT);
        w.writeBool(true);
    }
    if (msg.atomic) {
        w.writeTag(5, WIRE_VARINT);
        w.writeBool(true);
    }
    return w.finish();
}

export function decodeFsWriteHeader(buf: Uint8Array): FsWriteHeader {
    const r = new ProtoReader(buf);
    let path = "";
    let createParents = false;
    let mode = 0;
    let append = false;
    let atomic = false;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            path = r.readString();
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            createParents = r.readBool();
        } else if (fieldNumber === 3 && wireType === WIRE_VARINT) {
            mode = r.readUint32();
        } else if (fieldNumber === 4 && wireType === WIRE_VARINT) {
            append = r.readBool();
        } else if (fieldNumber === 5 && wireType === WIRE_VARINT) {
            atomic = r.readBool();
        } else {
            r.skip(wireType);
        }
    }
    return { path, createParents, mode, append, atomic };
}

export function encodeFsWriteChunk(msg: FsWriteChunk): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.frame === "header") {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeFsWriteHeader(msg.header));
    } else if (msg.frame === "data") {
        w.writeTag(2, WIRE_LENGTH_DELIMITED);
        w.writeBytes(msg.data);
    } else if (msg.frame === "finish") {
        w.writeTag(3, WIRE_VARINT);
        w.writeBool(msg.finish);
    }
    return w.finish();
}

export function decodeFsWriteChunk(buf: Uint8Array): FsWriteChunk {
    const r = new ProtoReader(buf);
    let out: FsWriteChunk = { frame: "none" };
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            out = { frame: "header", header: decodeFsWriteHeader(r.readBytes()) };
        } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
            out = { frame: "data", data: r.readBytes() };
        } else if (fieldNumber === 3 && wireType === WIRE_VARINT) {
            out = { frame: "finish", finish: r.readBool() };
        } else {
            r.skip(wireType);
        }
    }
    return out;
}

export function encodeFsWriteResponse(msg: FsWriteResponse): Uint8Array {
    const w = new ProtoWriter(128);
    if (msg.bytesWritten !== 0) {
        w.writeTag(1, WIRE_VARINT);
        w.writeUint64(msg.bytesWritten);
    }
    if (msg.info) {
        w.writeTag(2, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeFsFileInfo(msg.info));
    }
    return w.finish();
}

export function decodeFsWriteResponse(buf: Uint8Array): FsWriteResponse {
    const r = new ProtoReader(buf);
    let bytesWritten = 0;
    let info: FsFileInfoProto | undefined;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_VARINT) {
            bytesWritten = r.readUint64();
        } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
            info = decodeFsFileInfo(r.readBytes());
        } else {
            r.skip(wireType);
        }
    }
    return { bytesWritten, info };
}

export function encodeFsMkdirRequest(msg: FsMkdirRequest): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.path) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.path);
    }
    if (msg.createParents) {
        w.writeTag(2, WIRE_VARINT);
        w.writeBool(true);
    }
    if (msg.mode && msg.mode > 0) {
        w.writeTag(3, WIRE_VARINT);
        w.writeVarint32(msg.mode);
    }
    return w.finish();
}

export function decodeFsMkdirRequest(buf: Uint8Array): FsMkdirRequest {
    const r = new ProtoReader(buf);
    let path = "";
    let createParents = false;
    let mode = 0;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            path = r.readString();
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            createParents = r.readBool();
        } else if (fieldNumber === 3 && wireType === WIRE_VARINT) {
            mode = r.readUint32();
        } else {
            r.skip(wireType);
        }
    }
    return { path, createParents, mode };
}

export function encodeFsMkdirResponse(msg: FsMkdirResponse): Uint8Array {
    const w = new ProtoWriter(128);
    if (msg.info) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeFsFileInfo(msg.info));
    }
    return w.finish();
}

export function decodeFsMkdirResponse(buf: Uint8Array): FsMkdirResponse {
    const r = new ProtoReader(buf);
    let info: FsFileInfoProto | undefined;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            info = decodeFsFileInfo(r.readBytes());
        } else {
            r.skip(wireType);
        }
    }
    return { info };
}

export function encodeFsRemoveRequest(msg: FsRemoveRequest): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.path) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.path);
    }
    if (msg.recursive) {
        w.writeTag(2, WIRE_VARINT);
        w.writeBool(true);
    }
    return w.finish();
}

export function decodeFsRemoveRequest(buf: Uint8Array): FsRemoveRequest {
    const r = new ProtoReader(buf);
    let path = "";
    let recursive = false;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            path = r.readString();
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            recursive = r.readBool();
        } else {
            r.skip(wireType);
        }
    }
    return { path, recursive };
}

export function encodeFsRemoveResponse(_msg: FsRemoveResponse): Uint8Array {
    return new Uint8Array(0);
}

export function decodeFsRemoveResponse(buf: Uint8Array): FsRemoveResponse {
    const r = new ProtoReader(buf);
    while (!r.eof()) {
        const { wireType } = r.readTag();
        r.skip(wireType);
    }
    return {};
}

export function encodeFsRenameRequest(msg: FsRenameRequest): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.oldPath) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.oldPath);
    }
    if (msg.newPath) {
        w.writeTag(2, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.newPath);
    }
    return w.finish();
}

export function decodeFsRenameRequest(buf: Uint8Array): FsRenameRequest {
    const r = new ProtoReader(buf);
    let oldPath = "";
    let newPath = "";
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            oldPath = r.readString();
        } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
            newPath = r.readString();
        } else {
            r.skip(wireType);
        }
    }
    return { oldPath, newPath };
}

export function encodeFsRenameResponse(msg: FsRenameResponse): Uint8Array {
    const w = new ProtoWriter(128);
    if (msg.info) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeFsFileInfo(msg.info));
    }
    return w.finish();
}

export function decodeFsRenameResponse(buf: Uint8Array): FsRenameResponse {
    const r = new ProtoReader(buf);
    let info: FsFileInfoProto | undefined;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            info = decodeFsFileInfo(r.readBytes());
        } else {
            r.skip(wireType);
        }
    }
    return { info };
}

export function encodeFsWatchRequest(msg: FsWatchRequest): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.path) {
        w.writeTag(1, WIRE_LENGTH_DELIMITED);
        w.writeString(msg.path);
    }
    if (msg.recursive) {
        w.writeTag(2, WIRE_VARINT);
        w.writeBool(true);
    }
    if (msg.filter && msg.filter.length > 0) {
        const packed = new ProtoWriter(msg.filter.length * 2);
        for (const item of msg.filter) {
            packed.writeInt32(item);
        }
        w.writeTag(3, WIRE_LENGTH_DELIMITED);
        w.writeBytes(packed.finish());
    }
    if (msg.timeoutSeconds !== undefined && msg.timeoutSeconds > 0) {
        if (!Number.isFinite(msg.timeoutSeconds) || Math.ceil(msg.timeoutSeconds) > 0xffffffff) {
            throw new RangeError(`timeoutSeconds must be <= ${0xffffffff}, got ${msg.timeoutSeconds}`);
        }
        w.writeTag(4, WIRE_VARINT);
        w.writeVarint32(Math.min(0xffffffff, Math.ceil(msg.timeoutSeconds)));
    }
    return w.finish();
}

export function decodeFsWatchRequest(buf: Uint8Array): FsWatchRequest {
    const r = new ProtoReader(buf);
    let path = "";
    let recursive = false;
    const filter: number[] = [];
    let timeoutSeconds = 0;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
            path = r.readString();
        } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
            recursive = r.readBool();
        } else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) {
            const sub = r.readSubReader();
            while (!sub.eof()) {
                filter.push(sub.readInt32());
            }
        } else if (fieldNumber === 3 && wireType === WIRE_VARINT) {
            filter.push(r.readInt32());
        } else if (fieldNumber === 4 && wireType === WIRE_VARINT) {
            timeoutSeconds = r.readUint32();
        } else {
            r.skip(wireType);
        }
    }
    return { path, recursive, filter, timeoutSeconds };
}

export function encodeFsWatchEvent(msg: FsWatchEventProto): Uint8Array {
    const w = new ProtoWriter(64);
    if (msg.type !== 0) {
        w.writeTag(1, WIRE_VARINT);
        w.writeInt32(msg.type);
    }
    for (const p of msg.paths) {
        w.writeTag(2, WIRE_LENGTH_DELIMITED);
        w.writeString(p);
    }
    if (msg.at) {
        w.writeTag(3, WIRE_LENGTH_DELIMITED);
        w.writeBytes(encodeTimestamp(msg.at));
    }
    return w.finish();
}

export function decodeFsWatchEvent(buf: Uint8Array): FsWatchEventProto {
    const r = new ProtoReader(buf);
    let type = 0;
    const paths: string[] = [];
    let at: ProtoTimestamp | undefined;
    while (!r.eof()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1 && wireType === WIRE_VARINT) {
            type = r.readInt32();
        } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
            paths.push(r.readString());
        } else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) {
            at = decodeTimestamp(r.readBytes());
        } else {
            r.skip(wireType);
        }
    }
    return { type, paths, at };
}

// ------------------------------------------------------------------ gRPC Service Definition

export const SESSION_SERVICE_NAME = "hedra.sandbox.v1.SessionService";

export interface GrpcMethodDef<Req, Res> {
    path: string;
    requestStream: boolean;
    responseStream: boolean;
    requestSerialize: (value: Req) => Buffer;
    requestDeserialize: (value: Buffer) => Req;
    responseSerialize: (value: Res) => Buffer;
    responseDeserialize: (value: Buffer) => Res;
}

export interface SessionServiceDefinition {
    // biome-ignore lint/suspicious/noExplicitAny: heterogeneous gRPC service method map
    [methodName: string]: GrpcMethodDef<any, any>;
    Exec: GrpcMethodDef<ExecClientFrame, ExecServerFrame>;
    Logs: GrpcMethodDef<LogsRequest, LogChunk>;
    PortForward: GrpcMethodDef<PortClientFrame, PortServerFrame>;
    FsStat: GrpcMethodDef<FsStatRequest, FsStatResponse>;
    FsList: GrpcMethodDef<FsListRequest, FsListChunk>;
    FsRead: GrpcMethodDef<FsReadRequest, FsReadChunk>;
    FsWrite: GrpcMethodDef<FsWriteChunk, FsWriteResponse>;
    FsMkdir: GrpcMethodDef<FsMkdirRequest, FsMkdirResponse>;
    FsRemove: GrpcMethodDef<FsRemoveRequest, FsRemoveResponse>;
    FsRename: GrpcMethodDef<FsRenameRequest, FsRenameResponse>;
    FsWatch: GrpcMethodDef<FsWatchRequest, FsWatchEventProto>;
}

function toBuffer(bytes: Uint8Array): Buffer {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function makeMethod<Req, Res>(
    name: string,
    requestStream: boolean,
    responseStream: boolean,
    encReq: (v: Req) => Uint8Array,
    decReq: (b: Uint8Array) => Req,
    encRes: (v: Res) => Uint8Array,
    decRes: (b: Uint8Array) => Res,
): GrpcMethodDef<Req, Res> {
    return {
        path: `/${SESSION_SERVICE_NAME}/${name}`,
        requestStream,
        responseStream,
        requestSerialize: (value: Req) => toBuffer(encReq(value)),
        requestDeserialize: (value: Buffer) => decReq(value),
        responseSerialize: (value: Res) => toBuffer(encRes(value)),
        responseDeserialize: (value: Buffer) => decRes(value),
    };
}

export function createSessionServiceDefinition(): SessionServiceDefinition {
    return {
        Exec: makeMethod(
            "Exec",
            true,
            true,
            encodeExecClientFrame,
            decodeExecClientFrame,
            encodeExecServerFrame,
            decodeExecServerFrame,
        ),
        Logs: makeMethod("Logs", false, true, encodeLogsRequest, decodeLogsRequest, encodeLogChunk, decodeLogChunk),
        PortForward: makeMethod(
            "PortForward",
            true,
            true,
            encodePortClientFrame,
            decodePortClientFrame,
            encodePortServerFrame,
            decodePortServerFrame,
        ),
        FsStat: makeMethod(
            "FsStat",
            false,
            false,
            encodeFsStatRequest,
            decodeFsStatRequest,
            encodeFsStatResponse,
            decodeFsStatResponse,
        ),
        FsList: makeMethod(
            "FsList",
            false,
            true,
            encodeFsListRequest,
            decodeFsListRequest,
            encodeFsListChunk,
            decodeFsListChunk,
        ),
        FsRead: makeMethod(
            "FsRead",
            false,
            true,
            encodeFsReadRequest,
            decodeFsReadRequest,
            encodeFsReadChunk,
            decodeFsReadChunk,
        ),
        FsWrite: makeMethod(
            "FsWrite",
            true,
            false,
            encodeFsWriteChunk,
            decodeFsWriteChunk,
            encodeFsWriteResponse,
            decodeFsWriteResponse,
        ),
        FsMkdir: makeMethod(
            "FsMkdir",
            false,
            false,
            encodeFsMkdirRequest,
            decodeFsMkdirRequest,
            encodeFsMkdirResponse,
            decodeFsMkdirResponse,
        ),
        FsRemove: makeMethod(
            "FsRemove",
            false,
            false,
            encodeFsRemoveRequest,
            decodeFsRemoveRequest,
            encodeFsRemoveResponse,
            decodeFsRemoveResponse,
        ),
        FsRename: makeMethod(
            "FsRename",
            false,
            false,
            encodeFsRenameRequest,
            decodeFsRenameRequest,
            encodeFsRenameResponse,
            decodeFsRenameResponse,
        ),
        FsWatch: makeMethod(
            "FsWatch",
            false,
            true,
            encodeFsWatchRequest,
            decodeFsWatchRequest,
            encodeFsWatchEvent,
            decodeFsWatchEvent,
        ),
    };
}
