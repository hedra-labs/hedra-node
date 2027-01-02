import { HedraError } from "../errors/HedraError.js";
import { decodeRpcErrorInfo, decodeRpcStatus } from "./proto.js";

const ERROR_DOMAIN = "sandbox.hedra.dev";
const ERROR_INFO_TYPE_NAME = "google.rpc.ErrorInfo";

// Standard gRPC numeric status codes (matches @grpc/grpc-js status enum without importing it).
const GRPC_STATUS_CANCELLED = 1;
const GRPC_STATUS_INVALID_ARGUMENT = 3;
const GRPC_STATUS_DEADLINE_EXCEEDED = 4;
const GRPC_STATUS_NOT_FOUND = 5;
const GRPC_STATUS_ALREADY_EXISTS = 6;
const GRPC_STATUS_PERMISSION_DENIED = 7;
const GRPC_STATUS_RESOURCE_EXHAUSTED = 8;
const GRPC_STATUS_FAILED_PRECONDITION = 9;
const GRPC_STATUS_UNIMPLEMENTED = 12;
const GRPC_STATUS_UNAVAILABLE = 14;
const GRPC_STATUS_UNAUTHENTICATED = 16;

export class SandboxStreamError extends HedraError {
    public readonly code: string;
    public readonly details: Record<string, unknown>;

    constructor(code: string, message: string, details?: Record<string, unknown>) {
        const formatted = message ? `${code}: ${message}` : code;
        const copiedDetails = details ? { ...details } : {};
        const httpStatus = typeof copiedDetails.http_status === "number" ? copiedDetails.http_status : undefined;
        super({
            message: formatted,
            statusCode: httpStatus,
            body: Object.keys(copiedDetails).length > 0 ? copiedDetails : undefined,
        });
        this.message = formatted;
        this.name = "SandboxStreamError";
        this.code = code;
        this.details = copiedDetails;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

export class SandboxDisconnectedError extends SandboxStreamError {
    constructor(message = "the sandbox disconnected during the call", details?: Record<string, unknown>) {
        super("sandbox_disconnected", message, details);
        this.name = "SandboxDisconnectedError";
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

export class SandboxUnreachableError extends SandboxStreamError {
    constructor(message = "the broker is unreachable", details?: Record<string, unknown>) {
        super("unreachable", message, details);
        this.name = "SandboxUnreachableError";
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

export interface SandboxBuildErrorOptions {
    buildId?: string;
    logTail?: string;
    details?: Record<string, unknown>;
}

export class SandboxBuildError extends SandboxStreamError {
    public readonly buildId?: string;
    public readonly logTail?: string;

    constructor(code: string, message: string, options?: SandboxBuildErrorOptions) {
        const merged: Record<string, unknown> = options?.details ? { ...options.details } : {};
        if (options?.buildId !== undefined && merged.build_id === undefined) {
            merged.build_id = options.buildId;
        }
        if (options?.logTail !== undefined && merged.log_tail === undefined) {
            merged.log_tail = options.logTail;
        }
        super(code, message, Object.keys(merged).length > 0 ? merged : undefined);
        this.name = "SandboxBuildError";
        this.buildId = options?.buildId;
        this.logTail = options?.logTail;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

interface GrpcLikeError {
    code?: number;
    details?: string;
    message?: string;
    metadata?: {
        get?: (key: string) => unknown[];
    };
}

function extractStatusDetailsBin(err: GrpcLikeError): Uint8Array[] {
    const get = err.metadata?.get;
    if (typeof get !== "function") {
        return [];
    }
    const values = get.call(err.metadata, "grpc-status-details-bin");
    if (!Array.isArray(values)) {
        return [];
    }
    const out: Uint8Array[] = [];
    for (const val of values) {
        if (val instanceof Uint8Array) {
            out.push(val);
        }
    }
    return out;
}

export function isGrpcAuthError(err: unknown): boolean {
    if (err instanceof SandboxStreamError) {
        return err.code === "unauthenticated";
    }
    if (typeof err === "object" && err !== null) {
        return (err as GrpcLikeError).code === GRPC_STATUS_UNAUTHENTICATED;
    }
    return false;
}

export function isGrpcUnimplementedError(err: unknown): boolean {
    if (err instanceof SandboxStreamError) {
        return err.code === "unimplemented";
    }
    if (typeof err === "object" && err !== null) {
        return (err as GrpcLikeError).code === GRPC_STATUS_UNIMPLEMENTED;
    }
    return false;
}

export function fromGrpcError(err: unknown): SandboxStreamError {
    if (err instanceof SandboxStreamError) {
        return err;
    }
    const grpcErr = (typeof err === "object" && err !== null ? err : {}) as GrpcLikeError;
    const message =
        typeof grpcErr.details === "string" && grpcErr.details.length > 0
            ? grpcErr.details
            : typeof grpcErr.message === "string"
              ? grpcErr.message
              : "";

    let reason = "";
    let metadata: Record<string, unknown> | undefined;

    for (const rawBin of extractStatusDetailsBin(grpcErr)) {
        try {
            const status = decodeRpcStatus(rawBin);
            for (const detail of status.details) {
                const slash = detail.typeUrl.lastIndexOf("/");
                const typeName = slash >= 0 ? detail.typeUrl.slice(slash + 1) : detail.typeUrl;
                if (typeName !== ERROR_INFO_TYPE_NAME) {
                    continue;
                }
                const info = decodeRpcErrorInfo(detail.value);
                if (info.domain === ERROR_DOMAIN) {
                    reason = info.reason;
                    if (Object.keys(info.metadata).length > 0) {
                        metadata = { ...info.metadata };
                    }
                }
            }
        } catch {
            // Ignore malformed status detail payloads and fall back to status code.
        }
    }

    if (reason === "sandbox_disconnected") {
        return new SandboxDisconnectedError(message || "the sandbox disconnected during the call", metadata);
    }
    if (reason) {
        return new SandboxStreamError(reason, message, metadata);
    }

    switch (grpcErr.code) {
        case GRPC_STATUS_UNAVAILABLE:
            return new SandboxUnreachableError(
                message ? `the broker is unreachable: ${message}` : "the broker is unreachable",
            );
        case GRPC_STATUS_DEADLINE_EXCEEDED:
            return new SandboxStreamError("timeout", message || "the sandbox did not answer within the deadline");
        case GRPC_STATUS_CANCELLED:
            return new SandboxStreamError("cancelled", message || "the operation was cancelled");
        case GRPC_STATUS_UNAUTHENTICATED:
            return new SandboxStreamError("unauthenticated", message || "unauthenticated");
        case GRPC_STATUS_PERMISSION_DENIED:
            return new SandboxStreamError("permission_denied", message || "permission denied");
        case GRPC_STATUS_NOT_FOUND:
            return new SandboxStreamError("not_found", message || "not found");
        case GRPC_STATUS_INVALID_ARGUMENT:
            return new SandboxStreamError("invalid_argument", message || "invalid argument");
        case GRPC_STATUS_ALREADY_EXISTS:
            return new SandboxStreamError("conflict", message || "already exists");
        case GRPC_STATUS_RESOURCE_EXHAUSTED:
            return new SandboxStreamError("rate_limited", message || "resource exhausted");
        case GRPC_STATUS_FAILED_PRECONDITION:
            return new SandboxStreamError("failed_precondition", message || "failed precondition");
        case GRPC_STATUS_UNIMPLEMENTED:
            return new SandboxStreamError("unimplemented", message || "method not implemented");
        default: {
            const label = grpcErr.code !== undefined ? `gRPC status ${grpcErr.code}` : "unknown error";
            return new SandboxStreamError("internal", message ? `${label}: ${message}` : label);
        }
    }
}
