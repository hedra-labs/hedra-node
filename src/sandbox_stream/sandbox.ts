/**
 * Modal-style `Sandbox` lifecycle handle built on `HedraClient` and `SandboxStream`.
 */

import { generateIdempotencyKey } from "../core/idempotency.js";
import { SandboxDisconnectedError, SandboxStreamError, SandboxUnreachableError } from "./errors.js";
import type { FileOpenMode, FileOpenOptions, SandboxFile, SandboxFilesystem } from "./filesystem.js";
import {
    apiRequest,
    asRecord,
    CLEANUP_REQUEST_TIMEOUT_SECONDS,
    DEFAULT_API_TIMEOUT_SECONDS,
    fetchArrayBufferWithTimeout,
    fetchWithTimeout,
    getClientTimeoutSeconds,
    getDefaultSandboxClient,
    isRouteUnavailableError,
    isSandboxHttpClient,
    MAX_SET_TIMEOUT_MS,
    mapFeatureUnavailableError,
    parseOptionalDate,
    type SandboxHttpClient,
} from "./http.js";
import { Image } from "./image.js";
import type { SandboxProcess, SpawnOptions } from "./process.js";
import { Secret } from "./secret.js";
import { getSessionManagerForClient, type SandboxSessionManagerOptions } from "./session.js";
import {
    CommandResult,
    type CpOptions,
    createSandboxStreamInternal,
    type ExecOptions,
    type ExecTtyOptions,
    type LogsOptions,
    type PortForward,
    type PortForwardOptions,
    type SandboxStream,
    type TTYSession,
} from "./stream.js";
import {
    assertWithinBufferedCopyLimit,
    extractTarToLocal,
    fnv1a64Hex,
    gzipBufferDeterministic,
    MAX_BUFFERED_COPY_BYTES,
    maybeGunzipBuffer,
    normalizePosixPath,
    packLocalPathToTar,
    resolveLocalCopyTarget,
    sha256Hex,
    validateRemotePath,
} from "./tar.js";
import { type SandboxVolumeMount, Volume } from "./volume.js";

export type { SandboxVolumeMount };

const TERMINAL_SANDBOX_STATUSES = new Set<string>([
    "ended",
    "failed",
    "stopping",
    "stopped",
    "terminated",
    "error",
    "deleted",
]);

const FINAL_STOPPED_STATUSES = new Set<string>(["ended", "failed", "stopped", "terminated", "error", "deleted"]);

const TRANSIENT_PROBE_ERROR_CODES = new Set<string>([
    "sandbox_disconnected",
    "sandbox_not_ready",
    "failed_precondition",
    "broker_unavailable",
    "pool_unavailable",
    "unavailable",
    "unreachable",
]);

const MAX_WAIT_SECONDS = 30;
const MIN_IDLE_TIMEOUT_SECONDS = 120;
const MAX_IDLE_TIMEOUT_SECONDS = 31_536_000;

function validateIdleTimeoutSeconds(value: number | null): void {
    if (value === null) {
        return;
    }
    if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < MIN_IDLE_TIMEOUT_SECONDS ||
        value > MAX_IDLE_TIMEOUT_SECONDS
    ) {
        throw new Error(
            `idleTimeout must be an integer between ${MIN_IDLE_TIMEOUT_SECONDS} and ${MAX_IDLE_TIMEOUT_SECONDS}, or null (got ${String(value)})`,
        );
    }
}

const BLOB_PULL_SCRIPT =
    'if [ -d "$1" ]; then target_dir="$1"; mode=dir\n' +
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
    'elif [ "${1%/}" != "$1" ]; then exit 2\n' +
    'else target_dir="$2"; mode=new; fi\n' +
    'cd -- "$target_dir" || exit $?\n' +
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
    'errf=$(mktemp "${TMPDIR:-/tmp}/.hedra-xfer-err.XXXXXX") || exit 1\n' +
    "tmp=\n" +
    'trap \'rm -f "$errf"; [ -n "$tmp" ] && rm -rf "$tmp"\' EXIT\n' +
    "fetch_blob() {\n" +
    "  if command -v python3 >/dev/null 2>&1; then\n" +
    "    python3 -c 'import json, os, shutil, sys, urllib.request\n" +
    'hdrs = json.loads(os.environ.get("_HEDRA_TRANSFER_HEADERS") or "{}")\n' +
    'req = urllib.request.Request(os.environ["_HEDRA_TRANSFER_URL"], headers=hdrs, method="GET")\n' +
    "with urllib.request.urlopen(req) as resp:\n" +
    "    shutil.copyfileobj(resp, sys.stdout.buffer, 65536)'\n" +
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
    '  elif command -v curl >/dev/null 2>&1 && [ -z "${_HEDRA_TRANSFER_HEADERS:-}" ]; then\n' +
    '    printf \'url = "%s"\\n\' "$_HEDRA_TRANSFER_URL" | curl -fsSL -K -\n' +
    "  else\n" +
    "    return 127\n" +
    "  fi\n" +
    "}\n" +
    'if [ "$mode" = "dir" ] || [ "$3" = "$4" ]; then\n' +
    '  (fetch_blob || echo $? > "$errf") | tar -xzf -\n' +
    "  tar_rc=$?\n" +
    '  if [ -s "$errf" ]; then exit "$(cat "$errf")"; fi\n' +
    '  exit "$tar_rc"\n' +
    'elif [ "$3" = "." ]; then\n' +
    '  mkdir -p -- "$1" && cd -- "$1" || exit $?\n' +
    '  (fetch_blob || echo $? > "$errf") | tar -xzf -\n' +
    "  tar_rc=$?\n" +
    '  if [ -s "$errf" ]; then exit "$(cat "$errf")"; fi\n' +
    '  exit "$tar_rc"\n' +
    "else\n" +
    '  tmp=$(mktemp -d "$target_dir/.hedra-cp.XXXXXX") || exit 1\n' +
    '  (fetch_blob || echo $? > "$errf") | tar -xzf - -C "$tmp"\n' +
    "  tar_rc=$?\n" +
    '  if [ -s "$errf" ]; then exit "$(cat "$errf")"; fi\n' +
    '  if [ "$tar_rc" -ne 0 ]; then exit "$tar_rc"; fi\n' +
    '  rm -rf -- "$1" && mv -- "$tmp/$3" "$1"\n' +
    "fi";

const BLOB_PUSH_SCRIPT =
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
    'tmp=$(mktemp "${TMPDIR:-/tmp}/.hedra-xfer.XXXXXX") || exit 1\n' +
    "trap 'rm -f \"$tmp\"' EXIT\n" +
    "h=\n" +
    'if [ -L "$1/$2" ]; then if [ -d "$1/$2" ]; then set -- "$1" "$2/."; else h=-h; fi; fi\n' +
    'tar -czf "$tmp" $h -C "$1" -- "$2" || exit $?\n' +
    'export _HEDRA_TRANSFER_TMP="$tmp"\n' +
    "if command -v python3 >/dev/null 2>&1; then\n" +
    "  python3 -c 'import json, os, urllib.request\n" +
    'hdrs = json.loads(os.environ.get("_HEDRA_TRANSFER_HEADERS") or "{}")\n' +
    'path = os.environ["_HEDRA_TRANSFER_TMP"]\n' +
    'hdrs.setdefault("Content-Length", str(os.path.getsize(path)))\n' +
    'with open(path, "rb") as f:\n' +
    '    req = urllib.request.Request(os.environ["_HEDRA_TRANSFER_URL"], data=f, headers=hdrs, method="PUT")\n' +
    "    with urllib.request.urlopen(req) as resp:\n" +
    "        if resp.status >= 400:\n" +
    "            raise SystemExit(resp.status)'\n" +
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
    'elif command -v curl >/dev/null 2>&1 && [ -z "${_HEDRA_TRANSFER_HEADERS:-}" ]; then\n' +
    '  printf \'url = "%s"\\n\' "$_HEDRA_TRANSFER_URL" | curl -fsSL -X PUT -T "$tmp" -K -\n' +
    "else\n" +
    "  exit 127\n" +
    "fi";

// ------------------------------------------------------------------ Data Models

export interface SandboxTunnel {
    readonly id: string;
    readonly port: number;
    readonly protocol: string;
    readonly authMode: string;
    readonly url?: string;
    readonly customDomain?: string;
    readonly tlsSocket?: string;
    readonly tcpSocket?: string;
    readonly unencryptedHost?: string;
    readonly unencryptedPort?: number;
    readonly inboundCidrAllowlist: readonly string[];
    readonly createdAt?: Date;
}

export interface SandboxConnectToken {
    readonly url: string;
    readonly token: string;
    readonly expiresAt?: Date;
    readonly port?: number;
}

export class SandboxSnapshot {
    public readonly id: string;
    public readonly status: string;
    public readonly image?: string;
    public readonly sizeBytes?: number;
    public readonly createdAt?: Date;
    public readonly completedAt?: Date;
    public readonly failure?: Record<string, unknown>;
    public readonly sourceConfig?: Partial<SandboxCreateOptions>;
    public readonly sandboxId?: string;
    public readonly nativePause?: boolean;

    constructor(init: {
        id: string;
        status: string;
        image?: string;
        sizeBytes?: number;
        createdAt?: Date;
        completedAt?: Date;
        failure?: Record<string, unknown>;
        sourceConfig?: Partial<SandboxCreateOptions>;
        sandboxId?: string;
        nativePause?: boolean;
    }) {
        this.id = init.id;
        this.status = init.status;
        this.image = init.image;
        this.sizeBytes = init.sizeBytes;
        this.createdAt = init.createdAt;
        this.completedAt = init.completedAt;
        this.failure = init.failure;
        this.sourceConfig = init.sourceConfig;
        this.sandboxId = init.sandboxId;
        this.nativePause = init.nativePause;
    }

    public toImage(): Image {
        if (!this.image) {
            throw new SandboxStreamError(
                "sandbox_not_ready",
                `snapshot ${this.id} has no image reference (status=${JSON.stringify(this.status)})`,
                { snapshot_id: this.id, status: this.status },
            );
        }
        return Image.fromRegistry(this.image);
    }
}

export interface EgressOptions {
    egress?: Record<string, unknown>;
    blockNetwork?: boolean;
    cidrAllowlist?: readonly string[];
    hostAllowlist?: readonly string[];
}

export interface SandboxHandleOptions {
    replica?: number;
    brokerInsecure?: boolean;
    brokerRootCertificates?: Uint8Array;
}

export const DEFAULT_SANDBOX_IMAGE: string = "python:3.12-slim";
export const DEFAULT_STOP_AFTER_INACTIVE_SECONDS: number = 3600;

export interface SandboxCreateOptions extends EgressOptions, SandboxHandleOptions {
    image?: string | Image;
    name?: string;
    gpu?: string | readonly string[];
    cpu?: number;
    memoryGb?: number;
    scratchGb?: number;
    shmGb?: number;
    command?: readonly string[];
    idle?: boolean;
    env?: Record<string, string | Record<string, string> | Secret>;
    secrets?: readonly (Secret | string)[];
    labels?: Record<string, string>;
    volumes?: Record<string, string | Volume> | readonly SandboxVolumeMount[];
    timeout?: number;
    /**
     * Inactivity timeout in seconds (`stop_after_inactive_seconds`).
     * Defaults to `3600` (1 hour) for idle sandboxes (when `command` is omitted).
     * Pass `null` to explicitly disable idle auto-stop.
     */
    idleTimeout?: number | null;
    /**
     * Alias for `idleTimeout` (`stop_after_inactive_seconds`).
     * Defaults to `3600` (1 hour) for idle sandboxes (when `command` is omitted).
     * Pass `null` to explicitly disable idle auto-stop.
     */
    stopAfterInactiveSeconds?: number | null;
    spot?: boolean;
    dind?: boolean;
    ports?: readonly Record<string, unknown>[];
    encryptedPorts?: readonly number[];
    h2Ports?: readonly number[];
    unencryptedPorts?: readonly number[];
    inboundCidrAllowlist?: readonly string[];
    replicas?: number;
    /**
     * Wait for the sandbox to become active (default `true`). If that wait or a create-time tunnel
     * fails, the sandbox is stopped before the error is rethrown; when the stop does not go through,
     * the error's `details.cleanup_failed` is `true` and `details.sandbox_id` names the sandbox.
     */
    wait?: boolean;
    readyTimeout?: number;
    pollInterval?: number;
    waitSeconds?: number;
    probeExec?: boolean;
    forceBuild?: boolean;
    idempotencyKey?: string;
    signal?: AbortSignal;
}

export interface SandboxListOptions extends SandboxHandleOptions {
    labels?: Record<string, string>;
    name?: string;
    all?: boolean;
    members?: boolean;
}

export interface WaitUntilActiveOptions {
    timeout?: number;
    pollInterval?: number;
    waitSeconds?: number;
    probeExec?: boolean;
    signal?: AbortSignal;
}

export interface SandboxUpdatePatch {
    ttlEndsAt?: Date | string | null;
    stopAfterInactiveSeconds?: number | null;
    labels?: Record<string, string>;
}

export interface OpenTunnelOptions {
    protocol?: string;
    authMode?: string;
    inboundCidrAllowlist?: readonly string[];
    customDomain?: string;
    signal?: AbortSignal;
}

export interface ListTunnelsOptions {
    timeout?: number;
}

export interface CreateConnectTokenOptions {
    port: number;
    userMetadata?: Record<string, string>;
    ttlSeconds?: number;
}

export interface SnapshotFilesystemOptions {
    excludePaths?: readonly string[];
    wait?: boolean;
    /** Seconds to wait for the snapshot, 600 by default. The last status request gets 2 s to answer. */
    timeout?: number;
    pollInterval?: number;
}

export interface SandboxEvent {
    readonly kind: string;
    readonly at?: Date;
    readonly message?: string;
    readonly replica?: number;
    readonly data: Record<string, unknown>;
}

export interface RestartOptions {
    replica?: number;
    wait?: boolean;
    timeout?: number;
    pollInterval?: number;
    probeExec?: boolean;
    signal?: AbortSignal;
}

export interface PauseOptions {
    keepMemory?: boolean;
    excludePaths?: readonly string[];
    wait?: boolean;
    timeout?: number;
    pollInterval?: number;
}

export interface SandboxLogsOptions extends LogsOptions {
    raw?: boolean;
    lines?: boolean;
    keepEnds?: boolean;
}

export interface TerminateOptions {
    wait?: boolean;
    /**
     * Seconds. Bounds the stop request and, with `wait`, the wait for the sandbox to stop.
     * When omitted, the stop request uses the client's request timeout and the wait defaults to 60 s.
     * The last status request gets 2 s to answer, so the wait can end that much later.
     */
    timeout?: number;
    pollInterval?: number;
}

export interface SandboxCpOptions extends CpOptions {
    useBlobTransfer?: boolean;
    blobThresholdBytes?: number;
    /**
     * Idle transfer timeout in seconds for presigned blob upload/download. An upload fails when
     * no chunk moves for this long, plus the time the bytes already handed to the OS (at most 4 MiB) need at
     * 64 KiB/s. Through a custom `fetch`, or on Bun and Deno, upload progress is not visible, so
     * the limit covers the whole upload instead: this value plus the payload size at 64 KiB/s.
     */
    timeoutSeconds?: number;
}

// ------------------------------------------------------------------ Helpers

export function normalizeGpuShape(value: string): string {
    const cleaned = value.trim().toLowerCase();
    if (!cleaned) {
        throw new Error("gpu shape must be a non-empty string");
    }
    return cleaned.includes(":") ? cleaned : `${cleaned}:1`;
}

export function normalizeVolumes(
    volumes: Record<string, string | Volume> | readonly SandboxVolumeMount[],
): SandboxVolumeMount[] {
    const out: SandboxVolumeMount[] = [];
    if (Array.isArray(volumes)) {
        for (const item of volumes) {
            if (!item || typeof item.name !== "string" || typeof item.path !== "string") {
                throw new Error("each volume mount must have string 'name' and 'path'");
            }
            out.push({ name: item.name.trim(), path: item.path.trim() });
        }
    } else {
        for (const [mountPath, volOrName] of Object.entries(volumes)) {
            if (volOrName instanceof Volume) {
                out.push(volOrName.mount(mountPath.trim()));
            } else if (typeof volOrName === "string") {
                out.push({ name: volOrName.trim(), path: mountPath.trim() });
            } else {
                throw new Error(`volume entry for ${JSON.stringify(mountPath)} must be a string or Volume`);
            }
        }
    }

    const seenNames = new Set<string>();
    const seenPaths = new Set<string>();
    for (const vol of out) {
        if (!vol.name) {
            throw new Error("volume name must be a non-empty string");
        }
        if (!vol.path.startsWith("/") || vol.path === "/") {
            throw new Error(`volume path must be an absolute non-root path, got ${JSON.stringify(vol.path)}`);
        }
        if (seenNames.has(vol.name)) {
            throw new Error(`duplicate volume name ${JSON.stringify(vol.name)}`);
        }
        if (seenPaths.has(vol.path)) {
            throw new Error(`duplicate volume mount path ${JSON.stringify(vol.path)}`);
        }
        seenNames.add(vol.name);
        seenPaths.add(vol.path);
    }
    return out;
}

function buildEgressPayload(options: EgressOptions): Record<string, unknown> | undefined {
    const blockNetwork = options.blockNetwork ?? false;
    const hasShorthand = blockNetwork || options.cidrAllowlist !== undefined || options.hostAllowlist !== undefined;
    if (options.egress !== undefined && hasShorthand) {
        throw new Error("cannot combine egress with blockNetwork, cidrAllowlist, or hostAllowlist");
    }
    if (blockNetwork && (options.cidrAllowlist !== undefined || options.hostAllowlist !== undefined)) {
        throw new Error("cannot combine blockNetwork=true with cidrAllowlist or hostAllowlist");
    }
    if (options.egress !== undefined) {
        return { ...options.egress };
    }
    if (blockNetwork) {
        return { mode: "none" };
    }
    if (options.cidrAllowlist !== undefined || options.hostAllowlist !== undefined) {
        const rules: Record<string, unknown> = {};
        if (options.cidrAllowlist !== undefined) {
            rules.cidrs = [...options.cidrAllowlist];
        }
        if (options.hostAllowlist !== undefined) {
            rules.hosts = [...options.hostAllowlist];
        }
        const cidrs = rules.cidrs as string[] | undefined;
        const hosts = rules.hosts as string[] | undefined;
        if ((!cidrs || cidrs.length === 0) && (!hosts || hosts.length === 0)) {
            throw new Error(
                "cidrAllowlist/hostAllowlist must contain at least one entry; use blockNetwork=true to block all egress",
            );
        }
        return rules;
    }
    return undefined;
}

function collectTunnelSpecs(options: {
    encryptedPorts?: readonly number[];
    h2Ports?: readonly number[];
    unencryptedPorts?: readonly number[];
    inboundCidrAllowlist?: readonly string[];
}): Array<{ port: number; protocol: string }> {
    const specs: Array<{ port: number; protocol: string }> = [];
    const seen = new Set<number>();
    const groups: Array<[string, readonly number[] | undefined]> = [
        ["encrypted", options.encryptedPorts],
        ["h2", options.h2Ports],
        ["unencrypted", options.unencryptedPorts],
    ];
    for (const [protocol, portList] of groups) {
        if (portList === undefined) {
            continue;
        }
        for (const port of portList) {
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
                throw new Error(`${protocol} port must be an integer between 1 and 65535, got ${String(port)}`);
            }
            if (seen.has(port)) {
                throw new Error(`duplicate tunnel port ${port}`);
            }
            seen.add(port);
            specs.push({ port, protocol });
        }
    }
    if (options.inboundCidrAllowlist !== undefined && specs.length === 0) {
        throw new Error("inboundCidrAllowlist requires at least one of encryptedPorts, h2Ports, or unencryptedPorts");
    }
    return specs;
}

function tunnelFromRecord(raw: Record<string, unknown>, defaultPort?: number): SandboxTunnel {
    const portVal = raw.port ?? defaultPort;
    if (portVal === undefined || portVal === null) {
        throw new SandboxStreamError("internal", `tunnel response missing port: ${JSON.stringify(raw)}`);
    }
    const cidrsRaw = Array.isArray(raw.inbound_cidr_allowlist) ? raw.inbound_cidr_allowlist : [];
    return {
        id: String(raw.id ?? ""),
        port: Number(portVal),
        protocol: String(raw.protocol ?? "http"),
        authMode: String(raw.auth_mode ?? "none"),
        url: raw.url != null ? String(raw.url) : undefined,
        customDomain: raw.custom_domain != null ? String(raw.custom_domain) : undefined,
        tlsSocket: raw.tls_socket != null ? String(raw.tls_socket) : undefined,
        tcpSocket: raw.tcp_socket != null ? String(raw.tcp_socket) : undefined,
        unencryptedHost: raw.unencrypted_host != null ? String(raw.unencrypted_host) : undefined,
        unencryptedPort: raw.unencrypted_port != null ? Number(raw.unencrypted_port) : undefined,
        inboundCidrAllowlist: cidrsRaw.map((c) => String(c)),
        createdAt: parseOptionalDate(raw.created_at),
    };
}

function connectTokenFromRecord(raw: Record<string, unknown>): SandboxConnectToken {
    return {
        url: String(raw.url ?? ""),
        token: String(raw.token ?? ""),
        expiresAt: parseOptionalDate(raw.expires_at),
        port: raw.port != null ? Number(raw.port) : undefined,
    };
}

function snapshotFromRecord(
    raw: Record<string, unknown>,
    sourceConfig?: Partial<SandboxCreateOptions>,
): SandboxSnapshot {
    const imageRaw = raw.image ?? raw.image_ref;
    const failureRaw = raw.failure;
    const failure =
        typeof failureRaw === "object" && failureRaw !== null && !Array.isArray(failureRaw)
            ? (failureRaw as Record<string, unknown>)
            : typeof failureRaw === "string" && failureRaw.trim()
              ? { message: failureRaw }
              : undefined;
    return new SandboxSnapshot({
        id: String(raw.id),
        status: String(raw.status ?? ""),
        image: imageRaw != null ? String(imageRaw) : undefined,
        sizeBytes: raw.size_bytes != null ? Number(raw.size_bytes) : undefined,
        createdAt: parseOptionalDate(raw.created_at),
        completedAt: parseOptionalDate(raw.completed_at ?? raw.finished_at),
        failure,
        sourceConfig,
    });
}

function eventFromRecord(raw: Record<string, unknown>): SandboxEvent {
    return {
        kind: String(raw.kind ?? raw.type ?? raw.event ?? ""),
        at: parseOptionalDate(raw.at ?? raw.created_at ?? raw.timestamp),
        message: raw.message != null ? String(raw.message) : undefined,
        replica: raw.replica != null ? Number(raw.replica) : undefined,
        data: { ...raw },
    };
}

function extractSourceConfig(data: Record<string, unknown>): Partial<SandboxCreateOptions> {
    const cfg: Partial<SandboxCreateOptions> = {};
    if (typeof data.gpu === "string" && data.gpu) {
        cfg.gpu = data.gpu;
    }
    const resources = data.resources;
    if (typeof resources === "object" && resources !== null && !Array.isArray(resources)) {
        const r = resources as Record<string, unknown>;
        if (typeof r.cpu === "number") {
            cfg.cpu = r.cpu;
        }
        if (typeof r.memory_gb === "number") {
            cfg.memoryGb = r.memory_gb;
        }
        if (typeof r.scratch_gb === "number") {
            cfg.scratchGb = r.scratch_gb;
        }
        if (typeof r.shm_gb === "number") {
            cfg.shmGb = r.shm_gb;
        }
    }
    if (typeof data.labels === "object" && data.labels !== null && !Array.isArray(data.labels)) {
        const labels: Record<string, string> = {};
        for (const [k, v] of Object.entries(data.labels as Record<string, unknown>)) {
            labels[k] = String(v);
        }
        if (Object.keys(labels).length > 0) {
            cfg.labels = labels;
        }
    }
    if (data.dind === true) {
        cfg.dind = true;
    }
    if (Array.isArray(data.volumes) && data.volumes.length > 0) {
        const vols: SandboxVolumeMount[] = [];
        for (const item of data.volumes) {
            if (typeof item === "object" && item !== null && !Array.isArray(item)) {
                const rec = item as Record<string, unknown>;
                if ("name" in rec && "path" in rec) {
                    vols.push({ name: String(rec.name), path: String(rec.path) });
                }
            }
        }
        if (vols.length > 0) {
            cfg.volumes = vols;
        }
    }
    if (typeof data.idle === "boolean") {
        cfg.idle = data.idle;
    }
    if (Array.isArray(data.command) && data.command.length > 0) {
        cfg.command = data.command.map((c) => String(c));
    }
    if (typeof data.egress === "object" && data.egress !== null && !Array.isArray(data.egress)) {
        cfg.egress = { ...(data.egress as Record<string, unknown>) };
    }
    if (Array.isArray(data.ports) && data.ports.length > 0) {
        const ports: Record<string, unknown>[] = [];
        for (const p of data.ports) {
            if (typeof p === "object" && p !== null && !Array.isArray(p)) {
                ports.push({ ...(p as Record<string, unknown>) });
            }
        }
        if (ports.length > 0) {
            cfg.ports = ports;
        }
    }
    if ("stop_after_inactive_seconds" in data) {
        if (typeof data.stop_after_inactive_seconds === "number") {
            cfg.stopAfterInactiveSeconds = data.stop_after_inactive_seconds;
        } else if (data.stop_after_inactive_seconds === null) {
            cfg.stopAfterInactiveSeconds = null;
        }
    }
    return cfg;
}

const CPU_SECRET_HINT =
    "Hint: CPU MicroVM sandboxes do not support workspace Secret refs at create time; " +
    "use Secret.fromConfig(...) for non-sensitive configs, or pass secrets: [Secret.fromName(...)] " +
    "to sb.exec()/sb.spawn() instead.";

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

function isTransferUnavailable(err: SandboxStreamError): boolean {
    const httpStatus = err.details.http_status;
    if (httpStatus === 404 || httpStatus === 405 || httpStatus === 409 || httpStatus === 501) {
        return true;
    }
    return (
        err.code === "not_found" ||
        err.code === "conflict" ||
        err.code === "unimplemented" ||
        err.code === "failed_precondition"
    );
}

async function localPathSize(src: string, stopAt: number): Promise<number> {
    const fs = await import("fs/promises");
    const path = await import("path");
    const st = await fs.stat(src);
    if (st.isFile()) {
        return st.size;
    }
    let total = 0;
    async function walk(dir: string): Promise<void> {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(full);
            } else if (entry.isFile()) {
                try {
                    const fst = await fs.lstat(full);
                    total += fst.size;
                } catch {
                    // ignore transient files
                }
            }
            if (stopAt > 0 && total >= stopAt) {
                return;
            }
        }
    }
    await walk(src);
    return total;
}

const MIN_POLL_REQUEST_SECONDS = 2;

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) {
        return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new SandboxStreamError("cancelled", "sandbox operation aborted"));
            return;
        }
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(new SandboxStreamError("cancelled", "sandbox operation aborted"));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * Seconds one status request may take: the client's timeout, but not far past `deadlineMs`. The
 * request made at the deadline still gets time to answer.
 */
function pollRequestTimeout(client: SandboxHttpClient, deadlineMs: number): number {
    const remaining = Math.max(MIN_POLL_REQUEST_SECONDS, (deadlineMs - Date.now()) / 1000);
    return Math.min(getClientTimeoutSeconds(client, DEFAULT_API_TIMEOUT_SECONDS), remaining);
}

/** A 404 that specifically says this sandbox is gone, not a missing route or disabled feature. */
function isSandboxGoneError(err: SandboxStreamError): boolean {
    if (err.code === "sandbox_not_found") {
        return true;
    }
    if (err.code !== "not_found") {
        return false;
    }
    const msgLower = err.message.toLowerCase().trim();
    const rawMsg = msgLower.startsWith("not_found:") ? msgLower.slice("not_found:".length).trim() : msgLower;
    if (!/\bsandbox\b/.test(rawMsg) || !/\b(?:not found|no such|does not exist)\b/.test(rawMsg)) {
        return false;
    }
    // Whole words only, so a sandbox called "route-planner" or "disabled-route" does not match.
    return !/(^|[^\w"'-])(route|endpoint|unhandled|not (available|enabled|implemented)|disabled)(?![\w"'-])/.test(
        rawMsg,
    );
}

/** A failure of one status request that says nothing about what it asked for. */
function isTransientPollError(err: unknown): err is SandboxStreamError {
    if (!(err instanceof SandboxStreamError) || err.code === "unimplemented") {
        return false;
    }
    const status = err.details.http_status;
    return (
        err instanceof SandboxUnreachableError ||
        err.code === "unreachable" ||
        err.code === "unavailable" ||
        err.code === "timeout" ||
        status === 429 ||
        (typeof status === "number" && status >= 500 && status !== 501)
    );
}

function pollTimeoutError(
    message: string,
    baseDetails: Record<string, unknown>,
    lastError?: SandboxStreamError,
): SandboxStreamError {
    if (!lastError) {
        return new SandboxStreamError("timeout", message, baseDetails);
    }
    const details: Record<string, unknown> = {
        ...baseDetails,
        last_error_code: lastError.code,
    };
    const status = lastError.details.http_status;
    if (typeof status === "number") {
        details.last_http_status = status;
    }
    const suffix =
        typeof status === "number"
            ? `; last poll error: ${lastError.code} (HTTP ${status})`
            : `; last poll error: ${lastError.code}`;
    return new SandboxStreamError("timeout", `${message}${suffix}`, details);
}

// ------------------------------------------------------------------ Sandbox Class

/**
 * High-level Modal-style handle for a Hedra sandbox lifecycle and gRPC streams.
 */
export class Sandbox {
    private readonly _client: SandboxHttpClient;
    private _data: Record<string, unknown>;
    private readonly _replica: number;
    private readonly _sessionManagerOpts: SandboxSessionManagerOptions | undefined;
    private _stream: SandboxStream | undefined;
    private _explicitIdleTimeout: number | null | undefined;

    constructor(client: SandboxHttpClient, data: Record<string, unknown>, options?: SandboxHandleOptions) {
        this._client = client;
        this._data = { ...data };
        this._replica = options?.replica ?? 0;
        if (options?.brokerInsecure !== undefined || options?.brokerRootCertificates !== undefined) {
            this._sessionManagerOpts = {
                insecure: options.brokerInsecure,
                rootCertificates: options.brokerRootCertificates,
            };
        }
        // Keep client/session references non-enumerable so JSON.stringify / console.log
        // never leaks API keys or session JWTs.
        for (const prop of ["_client", "_sessionManagerOpts", "_stream", "_explicitIdleTimeout"] as const) {
            Object.defineProperty(this, prop, {
                value: this[prop],
                enumerable: false,
                writable: prop === "_stream" || prop === "_explicitIdleTimeout",
                configurable: true,
            });
        }
    }

    public toJSON(): Record<string, unknown> {
        return { ...this._data };
    }

    public toString(): string {
        return `Sandbox(id=${JSON.stringify(this.id)}, status=${JSON.stringify(this.status)}, replica=${this._replica})`;
    }

    // ------------------------------------------------------------ Static Constructors

    public static create(options?: SandboxCreateOptions): Promise<Sandbox>;
    public static create(client: SandboxHttpClient, options?: SandboxCreateOptions): Promise<Sandbox>;
    public static async create(
        clientOrOptions?: SandboxHttpClient | SandboxCreateOptions,
        maybeOptions?: SandboxCreateOptions,
    ): Promise<Sandbox> {
        const client: SandboxHttpClient = isSandboxHttpClient(clientOrOptions)
            ? clientOrOptions
            : getDefaultSandboxClient();
        const options: SandboxCreateOptions = isSandboxHttpClient(clientOrOptions)
            ? (maybeOptions ?? {})
            : (clientOrOptions ?? {});
        if (options.dind && options.gpu !== undefined) {
            throw new Error("dind=true is only supported on CPU MicroVM sandboxes (omit gpu)");
        }

        const tunnelSpecs = collectTunnelSpecs({
            encryptedPorts: options.encryptedPorts,
            h2Ports: options.h2Ports,
            unencryptedPorts: options.unencryptedPorts,
            inboundCidrAllowlist: options.inboundCidrAllowlist,
        });

        const normalizedVolumes = options.volumes !== undefined ? normalizeVolumes(options.volumes) : undefined;

        const egressPayload = buildEgressPayload(options);

        const effectiveIdle = options.idle !== undefined ? options.idle : options.command === undefined;
        if (options.command !== undefined && effectiveIdle) {
            throw new Error("cannot specify both command and idle=true");
        }

        const idempotencyKey = options.idempotencyKey ?? generateIdempotencyKey();
        let resolvedName = options.name;
        if (resolvedName === undefined) {
            // The name is derived from the idempotency key, so a retry with the same key sends the
            // same body. Where SHA-256 is unavailable (insecure browser origins), FNV-1a keeps that.
            const keyBytes = new TextEncoder().encode(idempotencyKey);
            try {
                resolvedName = `sb-${(await sha256Hex(keyBytes)).slice(0, 12)}`;
            } catch {
                resolvedName = `sb-${fnv1a64Hex(keyBytes).slice(0, 12)}`;
            }
        }
        const payload: Record<string, unknown> = {
            name: resolvedName,
        };

        if (options.gpu !== undefined) {
            if (typeof options.gpu === "string") {
                payload.gpu = normalizeGpuShape(options.gpu);
            } else {
                const gpuList = options.gpu.map(normalizeGpuShape);
                if (gpuList.length === 0) {
                    throw new Error("gpu array must not be empty");
                }
                payload.gpu = gpuList[0];
                if (gpuList.length > 1) {
                    payload.gpu_fallbacks = gpuList.slice(1);
                }
            }
        }

        const resources: Record<string, number> = {};
        if (options.cpu !== undefined) {
            resources.cpu = options.cpu;
        }
        if (options.memoryGb !== undefined) {
            resources.memory_gb = options.memoryGb;
        }
        if (options.scratchGb !== undefined) {
            resources.scratch_gb = options.scratchGb;
        }
        if (options.shmGb !== undefined) {
            resources.shm_gb = options.shmGb;
        }
        if (Object.keys(resources).length > 0) {
            payload.resources = resources;
        }

        if (options.command !== undefined) {
            payload.command = [...options.command];
        }
        payload.idle = effectiveIdle;

        let hasNamedWorkspaceSecret = false;
        if (options.env !== undefined || options.secrets !== undefined) {
            const envObj: Record<string, unknown> = {};
            if (options.secrets !== undefined) {
                for (const item of options.secrets) {
                    if (typeof item === "string") {
                        const trimmed = item.trim();
                        if (!trimmed) {
                            throw new Error("secret name must be a non-empty string");
                        }
                        hasNamedWorkspaceSecret = true;
                        envObj[trimmed] = { ref: trimmed };
                    } else if (item instanceof Secret) {
                        if (item.kind === "ref" && item.name) {
                            if (item.refType !== "config") {
                                hasNamedWorkspaceSecret = true;
                            }
                            envObj[item.envVar ?? item.name] = item.toEnvRef();
                        } else if (item.kind === "dict") {
                            for (const [k, v] of Object.entries(item.resolveInlineEntries())) {
                                envObj[k] = v;
                            }
                        }
                    } else {
                        throw new Error("each entry in secrets must be a Secret or string");
                    }
                }
            }
            if (options.env !== undefined) {
                for (const [k, v] of Object.entries(options.env)) {
                    if (v instanceof Secret) {
                        if (v.kind === "ref" && v.refType !== "config") {
                            hasNamedWorkspaceSecret = true;
                        }
                        envObj[k] = v.toEnvRef();
                    } else if (typeof v === "string") {
                        envObj[k] = v;
                    } else {
                        envObj[k] = { ...v };
                    }
                }
            }
            if (Object.keys(envObj).length > 0) {
                payload.env = envObj;
            }
        }
        if (options.labels !== undefined) {
            payload.labels = { ...options.labels };
        }
        if (normalizedVolumes && normalizedVolumes.length > 0) {
            payload.volumes = normalizedVolumes.map((v) => ({ name: v.name, path: v.path }));
        }
        if (options.timeout !== undefined) {
            payload.ttl_seconds = options.timeout;
        }
        if (options.idleTimeout !== undefined && options.stopAfterInactiveSeconds !== undefined) {
            throw new Error("cannot specify both 'idleTimeout' and 'stopAfterInactiveSeconds'");
        }
        const effectiveIdleTimeout =
            options.stopAfterInactiveSeconds !== undefined ? options.stopAfterInactiveSeconds : options.idleTimeout;
        if (effectiveIdleTimeout === undefined) {
            if (effectiveIdle) {
                payload.stop_after_inactive_seconds = DEFAULT_STOP_AFTER_INACTIVE_SECONDS;
            }
        } else {
            validateIdleTimeoutSeconds(effectiveIdleTimeout);
            if (effectiveIdleTimeout !== null) {
                payload.stop_after_inactive_seconds = effectiveIdleTimeout;
            }
        }
        if (egressPayload !== undefined) {
            payload.egress = egressPayload;
        }
        if (options.spot) {
            payload.spot = {};
        }
        if (options.dind) {
            payload.dind = true;
        }
        if (options.ports !== undefined) {
            payload.ports = options.ports.map((p) => ({ ...p }));
        }
        if (options.replicas !== undefined && options.replicas !== 1) {
            payload.replicas = options.replicas;
        }

        // Resolve image (building if needed) after all client-side validations pass.
        const rawImage = options.image === undefined ? DEFAULT_SANDBOX_IMAGE : options.image;
        let imageRef: string;
        if (rawImage instanceof Image) {
            imageRef = await rawImage.build(client, {
                force: options.forceBuild,
                pollInterval: options.pollInterval,
                signal: options.signal,
            });
        } else if (typeof rawImage === "string" && rawImage.trim()) {
            imageRef = rawImage;
        } else {
            throw new Error("image must be a non-empty image reference or an Image instance");
        }
        payload.image = imageRef;

        const headers: Record<string, string> = { "Idempotency-Key": idempotencyKey };
        const createRetryBudgetMs = Math.min(options.readyTimeout ?? 600, 60) * 1000;
        let createRetryDeadlineMs: number | undefined;
        let createBackoffMs = 250;

        let createdRaw: unknown;
        while (true) {
            try {
                const res = await apiRequest(client, "POST", "sandboxes", {
                    json: payload,
                    headers,
                    abortSignal: options.signal,
                });
                createdRaw = res.data;
                break;
            } catch (err) {
                const isRetryableCreateErr =
                    !options.signal?.aborted &&
                    err instanceof SandboxStreamError &&
                    ((err.details.http_status === 409 && err.code === "already_in_progress") ||
                        err.code === "timeout" ||
                        err.code === "unreachable" ||
                        err instanceof SandboxUnreachableError);
                if (isRetryableCreateErr) {
                    if (createRetryDeadlineMs === undefined) {
                        // Start the recovery budget from the end of the first failed attempt
                        // so a 60s request timeout does not exhaust a 60s budget before retrying.
                        createRetryDeadlineMs = Date.now() + createRetryBudgetMs;
                    }
                    const remainingMs = createRetryDeadlineMs - Date.now();
                    if (remainingMs > 0) {
                        const retryAfterMs =
                            err.details.http_status === 409 &&
                            typeof err.details.retry_after_ms === "number" &&
                            Number.isFinite(err.details.retry_after_ms)
                                ? Math.max(0, err.details.retry_after_ms)
                                : undefined;
                        const delayMs = Math.min(Math.max(retryAfterMs ?? 0, createBackoffMs), remainingMs);
                        try {
                            await sleepMs(delayMs, options.signal);
                        } catch (sleepErr) {
                            if (sleepErr instanceof SandboxStreamError) {
                                Object.assign(sleepErr.details, { idempotency_key: idempotencyKey });
                                throw sleepErr;
                            }
                            throw sleepErr;
                        }
                        if (retryAfterMs === undefined || retryAfterMs < createBackoffMs) {
                            createBackoffMs = Math.min(createBackoffMs * 2, 2000);
                        }
                        continue;
                    }
                }
                if (err instanceof SandboxStreamError) {
                    Object.assign(err.details, { idempotency_key: idempotencyKey });
                    if (
                        !options.gpu &&
                        hasNamedWorkspaceSecret &&
                        (err.details.http_status === 400 || err.details.http_status === 422)
                    ) {
                        err.message = `${err.message}\n${CPU_SECRET_HINT}`;
                    }
                    throw err;
                }
                throw err;
            }
        }

        const sandbox = new Sandbox(client, asRecord(createdRaw), {
            replica: options.replica,
            brokerInsecure: options.brokerInsecure,
            brokerRootCertificates: options.brokerRootCertificates,
        });
        if (effectiveIdleTimeout !== undefined) {
            sandbox._explicitIdleTimeout = effectiveIdleTimeout;
        }

        const wait = options.wait ?? true;
        if (wait || tunnelSpecs.length > 0) {
            try {
                if (wait) {
                    await sandbox.waitUntilActive({
                        timeout: options.readyTimeout ?? 600.0,
                        pollInterval: options.pollInterval ?? 1.0,
                        waitSeconds: options.waitSeconds,
                        probeExec: options.probeExec ?? true,
                        signal: options.signal,
                    });
                }
                for (const spec of tunnelSpecs) {
                    if (options.signal?.aborted) {
                        throw new SandboxStreamError("cancelled", "sandbox create aborted", { sandbox_id: sandbox.id });
                    }
                    await sandbox.openTunnel(spec.port, {
                        protocol: spec.protocol,
                        inboundCidrAllowlist: options.inboundCidrAllowlist,
                        signal: options.signal,
                    });
                    if (options.signal?.aborted) {
                        throw new SandboxStreamError("cancelled", "sandbox create aborted", { sandbox_id: sandbox.id });
                    }
                }
            } catch (err) {
                // Stop the sandbox so a failed create does not keep running and billing. The bound
                // leaves room for the server's Retry-After (5 s by default) and one retried stop.
                const stopped = await sandbox.terminate({ timeout: CLEANUP_REQUEST_TIMEOUT_SECONDS }).then(
                    () => true,
                    () => false,
                );
                if (!stopped && err instanceof SandboxStreamError) {
                    err.details.cleanup_failed = true;
                    if (err.details.sandbox_id === undefined) {
                        err.details.sandbox_id = sandbox.id;
                    }
                }
                throw err;
            }
        }

        return sandbox;
    }

    public static createIfNotExists(name: string, options?: Omit<SandboxCreateOptions, "name">): Promise<Sandbox>;
    public static createIfNotExists(
        client: SandboxHttpClient,
        name: string,
        options?: Omit<SandboxCreateOptions, "name">,
    ): Promise<Sandbox>;
    public static async createIfNotExists(
        clientOrName: SandboxHttpClient | string,
        nameOrOptions?: string | Omit<SandboxCreateOptions, "name">,
        maybeOptions?: Omit<SandboxCreateOptions, "name">,
    ): Promise<Sandbox> {
        const hasClient = isSandboxHttpClient(clientOrName);
        const client: SandboxHttpClient = hasClient ? clientOrName : getDefaultSandboxClient();
        const name = hasClient ? (nameOrOptions as string) : clientOrName;
        const options = hasClient ? maybeOptions : (nameOrOptions as Omit<SandboxCreateOptions, "name"> | undefined);

        if (!name?.trim()) {
            throw new Error("name must be a non-empty string");
        }

        const handleOpts: SandboxHandleOptions = {
            replica: options?.replica,
            brokerInsecure: options?.brokerInsecure,
            brokerRootCertificates: options?.brokerRootCertificates,
        };
        const shouldWait = options?.wait ?? true;

        try {
            const existing = await Sandbox.fromName(client, name, handleOpts);
            if (!TERMINAL_SANDBOX_STATUSES.has(existing.status)) {
                if (shouldWait) {
                    await existing.waitUntilActive({
                        timeout: options?.readyTimeout ?? 600.0,
                        pollInterval: options?.pollInterval ?? 1.0,
                        waitSeconds: options?.waitSeconds,
                        probeExec: options?.probeExec ?? true,
                        signal: options?.signal,
                    });
                }
                return existing;
            }
        } catch (err) {
            if (!(err instanceof SandboxStreamError && (err.code === "not_found" || err.details.http_status === 404))) {
                throw err;
            }
        }

        try {
            return await Sandbox.create(client, { ...options, name });
        } catch (err) {
            if (
                err instanceof SandboxStreamError &&
                (err.details.http_status === 409 || err.code === "already_exists" || err.code === "conflict")
            ) {
                const raced = await Sandbox.fromName(client, name, handleOpts);
                if (shouldWait) {
                    await raced.waitUntilActive({
                        timeout: options?.readyTimeout ?? 600.0,
                        pollInterval: options?.pollInterval ?? 1.0,
                        waitSeconds: options?.waitSeconds,
                        probeExec: options?.probeExec ?? true,
                        signal: options?.signal,
                    });
                }
                return raced;
            }
            throw err;
        }
    }

    public static resume(
        snapshot: Sandbox | SandboxSnapshot | string,
        options?: Omit<SandboxCreateOptions, "image">,
    ): Promise<Sandbox>;
    public static resume(
        client: SandboxHttpClient,
        snapshot: Sandbox | SandboxSnapshot | string,
        options?: Omit<SandboxCreateOptions, "image">,
    ): Promise<Sandbox>;
    public static async resume(
        clientOrSnap: SandboxHttpClient | Sandbox | SandboxSnapshot | string,
        snapOrOptions?: Sandbox | SandboxSnapshot | string | Omit<SandboxCreateOptions, "image">,
        maybeOptions?: Omit<SandboxCreateOptions, "image">,
    ): Promise<Sandbox> {
        const hasClient = isSandboxHttpClient(clientOrSnap);
        const target = hasClient
            ? (snapOrOptions as Sandbox | SandboxSnapshot | string)
            : (clientOrSnap as Sandbox | SandboxSnapshot | string);
        const client: SandboxHttpClient = hasClient
            ? clientOrSnap
            : target instanceof Sandbox
              ? target._client
              : getDefaultSandboxClient();
        const options = hasClient ? maybeOptions : (snapOrOptions as Omit<SandboxCreateOptions, "image"> | undefined);

        let nativeSandboxId: string | undefined;
        if (target instanceof Sandbox) {
            nativeSandboxId = target.id;
        } else if (target instanceof SandboxSnapshot && target.nativePause) {
            nativeSandboxId = target.sandboxId ?? target.id;
        } else if (typeof target === "string") {
            const trimmed = target.trim();
            if (!trimmed) {
                throw new Error("snapshot or sandbox id must be a non-empty string");
            }
            if (!trimmed.startsWith("snap_")) {
                nativeSandboxId = trimmed;
            }
        }

        if (nativeSandboxId !== undefined) {
            if (options?.idleTimeout !== undefined && options?.stopAfterInactiveSeconds !== undefined) {
                throw new Error("cannot specify both 'idleTimeout' and 'stopAfterInactiveSeconds'");
            }
            const callerIdleTimeout =
                options?.stopAfterInactiveSeconds !== undefined
                    ? options.stopAfterInactiveSeconds
                    : options?.idleTimeout;
            if (callerIdleTimeout !== undefined) {
                validateIdleTimeoutSeconds(callerIdleTimeout);
            }
            let patchedData: Record<string, unknown> | undefined;
            if (callerIdleTimeout !== undefined) {
                // PATCH before resume so invalid values, unsupported servers, or transient
                // failures never leave the sandbox running and billing without a handle.
                try {
                    const { data: rawPatch } = await apiRequest(
                        client,
                        "PATCH",
                        `sandboxes/${encodeURIComponent(nativeSandboxId)}`,
                        {
                            json: { stop_after_inactive_seconds: callerIdleTimeout },
                            abortSignal: options?.signal,
                        },
                    );
                    if (typeof rawPatch === "object" && rawPatch !== null && !Array.isArray(rawPatch)) {
                        patchedData = rawPatch as Record<string, unknown>;
                    }
                } catch (err) {
                    mapFeatureUnavailableError(err, "sandbox idle timeout updates", ["sandbox"]);
                }
            }
            let data: unknown;
            try {
                const res = await apiRequest(
                    client,
                    "POST",
                    `sandboxes/${encodeURIComponent(nativeSandboxId)}/resume`,
                    { abortSignal: options?.signal },
                );
                data = res.data;
            } catch (err) {
                mapFeatureUnavailableError(err, "sandbox native resume", ["sandbox"]);
            }
            const resumedData: Record<string, unknown> =
                typeof data === "object" && data !== null && !Array.isArray(data)
                    ? {
                          ...(target instanceof Sandbox ? target._data : {}),
                          ...(patchedData ?? {}),
                          ...(data as Record<string, unknown>),
                      }
                    : target instanceof Sandbox
                      ? { ...target._data, ...(patchedData ?? {}), id: nativeSandboxId }
                      : { ...(patchedData ?? {}), id: nativeSandboxId };
            if (typeof resumedData.id !== "string" || !resumedData.id) {
                resumedData.id = nativeSandboxId;
            }
            const sandbox = new Sandbox(client, resumedData, {
                replica: options?.replica ?? (target instanceof Sandbox ? target._replica : undefined),
                brokerInsecure:
                    options?.brokerInsecure ??
                    (target instanceof Sandbox ? target._sessionManagerOpts?.insecure : undefined),
                brokerRootCertificates:
                    options?.brokerRootCertificates ??
                    (target instanceof Sandbox ? target._sessionManagerOpts?.rootCertificates : undefined),
            });
            if (callerIdleTimeout !== undefined) {
                sandbox._explicitIdleTimeout = callerIdleTimeout;
            } else if (target instanceof Sandbox && target._explicitIdleTimeout !== undefined) {
                sandbox._explicitIdleTimeout = target._explicitIdleTimeout;
            } else if (
                target instanceof SandboxSnapshot &&
                target.sourceConfig &&
                target.sourceConfig.stopAfterInactiveSeconds !== undefined
            ) {
                sandbox._explicitIdleTimeout = target.sourceConfig.stopAfterInactiveSeconds;
            }
            if (options?.wait ?? true) {
                await sandbox.waitUntilActive({
                    timeout: options?.readyTimeout ?? 600.0,
                    pollInterval: options?.pollInterval ?? 1.0,
                    waitSeconds: options?.waitSeconds,
                    probeExec: options?.probeExec ?? true,
                    signal: options?.signal,
                });
            }
            return sandbox;
        }

        let snap: SandboxSnapshot;
        if (typeof target === "string") {
            const trimmed = target.trim();
            try {
                const { data } = await apiRequest(client, "GET", `sandboxes/snapshots/${encodeURIComponent(trimmed)}`);
                snap = snapshotFromRecord(asRecord(data));
            } catch (err) {
                mapFeatureUnavailableError(err, "sandbox snapshots", ["snapshot"]);
            }
        } else {
            snap = target as SandboxSnapshot;
        }

        const fromSnapshot: SandboxCreateOptions = { ...(snap.sourceConfig ?? {}) };
        const hasCallerIdle = options?.idleTimeout !== undefined || options?.stopAfterInactiveSeconds !== undefined;
        if (hasCallerIdle) {
            // The caller's idle setting replaces the snapshot's, whichever key either side used.
            delete fromSnapshot.idleTimeout;
            delete fromSnapshot.stopAfterInactiveSeconds;
        }
        const mergedOptions: SandboxCreateOptions = {
            ...fromSnapshot,
            ...(options ?? {}),
            image: snap.toImage(),
        };
        if (!hasCallerIdle) {
            if (fromSnapshot.stopAfterInactiveSeconds !== undefined) {
                mergedOptions.stopAfterInactiveSeconds = fromSnapshot.stopAfterInactiveSeconds;
                delete mergedOptions.idleTimeout;
            } else if (fromSnapshot.idleTimeout !== undefined) {
                mergedOptions.idleTimeout = fromSnapshot.idleTimeout;
                delete mergedOptions.stopAfterInactiveSeconds;
            }
        }
        // Avoid passing conflicting command + idle=true if caller overrides one without the other.
        if (options && "command" in options && options.command !== undefined && !("idle" in options)) {
            delete mergedOptions.idle;
        }
        if (options && "idle" in options && options.idle === true && !("command" in options)) {
            delete mergedOptions.command;
        }
        if (
            options &&
            (options.blockNetwork || options.cidrAllowlist !== undefined || options.hostAllowlist !== undefined) &&
            !("egress" in options)
        ) {
            delete mergedOptions.egress;
        }

        return Sandbox.create(client, mergedOptions);
    }

    public static fromId(sandboxId: string, options?: SandboxHandleOptions): Promise<Sandbox>;
    public static fromId(
        client: SandboxHttpClient,
        sandboxId: string,
        options?: SandboxHandleOptions,
    ): Promise<Sandbox>;
    public static async fromId(
        clientOrId: SandboxHttpClient | string,
        idOrOptions?: string | SandboxHandleOptions,
        maybeOptions?: SandboxHandleOptions,
    ): Promise<Sandbox> {
        const hasClient = isSandboxHttpClient(clientOrId);
        const client: SandboxHttpClient = hasClient ? clientOrId : getDefaultSandboxClient();
        const sandboxId = hasClient ? (idOrOptions as string) : clientOrId;
        const options = hasClient ? maybeOptions : (idOrOptions as SandboxHandleOptions | undefined);

        if (!sandboxId?.trim()) {
            throw new Error("sandboxId must be a non-empty string");
        }
        const { data } = await apiRequest(client, "GET", `sandboxes/${encodeURIComponent(sandboxId)}`);
        return new Sandbox(client, asRecord(data), options);
    }

    public static fromName(name: string, options?: SandboxHandleOptions): Promise<Sandbox>;
    public static fromName(client: SandboxHttpClient, name: string, options?: SandboxHandleOptions): Promise<Sandbox>;
    public static async fromName(
        clientOrName: SandboxHttpClient | string,
        nameOrOptions?: string | SandboxHandleOptions,
        maybeOptions?: SandboxHandleOptions,
    ): Promise<Sandbox> {
        const hasClient = isSandboxHttpClient(clientOrName);
        const client: SandboxHttpClient = hasClient ? clientOrName : getDefaultSandboxClient();
        const name = hasClient ? (nameOrOptions as string) : clientOrName;
        const options = hasClient ? maybeOptions : (nameOrOptions as SandboxHandleOptions | undefined);

        if (!name?.trim()) {
            throw new Error("name must be a non-empty string");
        }
        const { data } = await apiRequest(client, "GET", `sandboxes/${encodeURIComponent(name)}`);
        return new Sandbox(client, asRecord(data), options);
    }

    public static list(options?: SandboxListOptions): Promise<Sandbox[]>;
    public static list(client: SandboxHttpClient, options?: SandboxListOptions): Promise<Sandbox[]>;
    public static async list(
        clientOrOptions?: SandboxHttpClient | SandboxListOptions,
        maybeOptions?: SandboxListOptions,
    ): Promise<Sandbox[]> {
        const hasClient = isSandboxHttpClient(clientOrOptions);
        const client: SandboxHttpClient = hasClient ? clientOrOptions : getDefaultSandboxClient();
        const options = hasClient ? maybeOptions : (clientOrOptions as SandboxListOptions | undefined);

        const labelParams = options?.labels ? Object.entries(options.labels).map(([k, v]) => `${k}=${v}`) : undefined;
        const results: Sandbox[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;

        const filterByLabels = (sandboxes: Sandbox[]): Sandbox[] => {
            if (!options?.labels) {
                return sandboxes;
            }
            const required = Object.entries(options.labels);
            if (required.length === 0) {
                return sandboxes;
            }
            return sandboxes.filter((sb) => {
                const sbLabels = sb.labels;
                return required.every(([k, v]) => sbLabels[k] === v);
            });
        };

        while (true) {
            const params: Record<string, string | number | boolean | readonly string[] | undefined> = {};
            if (cursor !== undefined) {
                params.cursor = cursor;
            }
            if (labelParams && labelParams.length > 0) {
                params.label = labelParams;
            }
            if (options?.name !== undefined) {
                params.name = options.name;
            }
            if (options?.all !== undefined) {
                params.all = options.all;
            }
            if (options?.members !== undefined) {
                params.members = options.members;
            }

            const { data } = await apiRequest(client, "GET", "sandboxes", { params });
            if (Array.isArray(data)) {
                for (const item of data) {
                    results.push(new Sandbox(client, asRecord(item), options));
                }
                return filterByLabels(results);
            }
            const page = asRecord(data);
            const items = Array.isArray(page.data) ? page.data : [];
            for (const item of items) {
                results.push(new Sandbox(client, asRecord(item), options));
            }
            const nextCursor = page.next_cursor;
            if (typeof nextCursor !== "string" || !nextCursor || seenCursors.has(nextCursor)) {
                return filterByLabels(results);
            }
            seenCursors.add(nextCursor);
            cursor = nextCursor;
        }
    }

    public static async listSnapshots(client?: SandboxHttpClient): Promise<SandboxSnapshot[]> {
        const resolvedClient = client ?? getDefaultSandboxClient();
        const results: SandboxSnapshot[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;

        try {
            while (true) {
                const params = cursor !== undefined ? { cursor } : undefined;
                const { data } = await apiRequest(resolvedClient, "GET", "sandboxes/snapshots", { params });
                if (Array.isArray(data)) {
                    for (const item of data) {
                        results.push(snapshotFromRecord(asRecord(item)));
                    }
                    return results;
                }
                const page = asRecord(data);
                const items = Array.isArray(page.data) ? page.data : [];
                for (const item of items) {
                    results.push(snapshotFromRecord(asRecord(item)));
                }
                const nextCursor = page.next_cursor;
                if (typeof nextCursor !== "string" || !nextCursor || seenCursors.has(nextCursor)) {
                    return results;
                }
                seenCursors.add(nextCursor);
                cursor = nextCursor;
            }
        } catch (err) {
            mapFeatureUnavailableError(err, "sandbox snapshots");
        }
    }

    public static deleteSnapshot(snapshotId: string): Promise<void>;
    public static deleteSnapshot(client: SandboxHttpClient, snapshotId: string): Promise<void>;
    public static async deleteSnapshot(clientOrId: SandboxHttpClient | string, maybeId?: string): Promise<void> {
        const hasClient = isSandboxHttpClient(clientOrId);
        const client: SandboxHttpClient = hasClient ? clientOrId : getDefaultSandboxClient();
        const snapshotId = hasClient ? (maybeId as string) : clientOrId;
        try {
            await apiRequest(client, "DELETE", `sandboxes/snapshots/${encodeURIComponent(snapshotId)}`);
        } catch (err) {
            if (err instanceof SandboxStreamError && err.details.http_status === 404) {
                if (!isRouteUnavailableError(err, ["snapshot"])) {
                    return;
                }
            }
            mapFeatureUnavailableError(err, "sandbox snapshots", ["snapshot"]);
        }
    }

    // ------------------------------------------------------------ Properties

    public get client(): SandboxHttpClient {
        return this._client;
    }

    public get data(): Record<string, unknown> {
        return this._data;
    }

    public get id(): string {
        return String(this._data.id);
    }

    public get name(): string {
        return String(this._data.name ?? "");
    }

    public get status(): string {
        return String(this._data.status ?? "");
    }

    public get url(): string | undefined {
        return this._data.url != null ? String(this._data.url) : undefined;
    }

    public get internetUrl(): string | undefined {
        return this._data.internet_url != null ? String(this._data.internet_url) : undefined;
    }

    public get gpu(): string | undefined {
        return this._data.gpu != null ? String(this._data.gpu) : undefined;
    }

    public get replica(): number {
        return this._replica;
    }

    public get labels(): Record<string, string> {
        const raw = this._data.labels;
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
            const out: Record<string, string> = {};
            for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
                out[k] = String(v);
            }
            return out;
        }
        return {};
    }

    public get volumes(): SandboxVolumeMount[] {
        const raw = this._data.volumes;
        if (Array.isArray(raw)) {
            const out: SandboxVolumeMount[] = [];
            for (const entry of raw) {
                if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
                    const rec = entry as Record<string, unknown>;
                    if ("name" in rec && "path" in rec) {
                        out.push({ name: String(rec.name), path: String(rec.path) });
                    }
                }
            }
            return out;
        }
        if (typeof raw === "object" && raw !== null) {
            const out: SandboxVolumeMount[] = [];
            for (const [mountPath, volName] of Object.entries(raw as Record<string, unknown>)) {
                out.push({ name: String(volName), path: String(mountPath) });
            }
            return out;
        }
        return [];
    }

    public withReplica(replica: number): Sandbox {
        if (!Number.isInteger(replica) || replica < 0) {
            throw new Error(`replica must be a non-negative integer, got ${replica}`);
        }
        const copy = new Sandbox(this._client, this._data, {
            replica,
            brokerInsecure: this._sessionManagerOpts?.insecure,
            brokerRootCertificates: this._sessionManagerOpts?.rootCertificates,
        });
        copy._explicitIdleTimeout = this._explicitIdleTimeout;
        return copy;
    }

    public get stream(): SandboxStream {
        if (!this._stream) {
            const manager = getSessionManagerForClient(this._client, this._sessionManagerOpts);
            this._stream = createSandboxStreamInternal(manager, this.id, this._replica);
        }
        return this._stream;
    }

    public get fs(): SandboxFilesystem {
        return this.stream.fs;
    }

    // ------------------------------------------------------------ Lifecycle

    public async refresh(options?: {
        waitSeconds?: number;
        /** Seconds this request may take; the client's own timeout if omitted. */
        timeoutSeconds?: number;
        signal?: AbortSignal;
    }): Promise<Sandbox> {
        const params: Record<string, number | undefined> = {};
        let clampedWait: number | undefined;
        if (options?.waitSeconds !== undefined && options.waitSeconds > 0) {
            clampedWait = Math.min(MAX_WAIT_SECONDS, Math.floor(options.waitSeconds));
            if (clampedWait > 0) {
                params.wait_seconds = clampedWait;
            }
        }
        const { data } = await apiRequest(this._client, "GET", `sandboxes/${encodeURIComponent(this.id)}`, {
            params: Object.keys(params).length > 0 ? params : undefined,
            timeoutInSeconds: options?.timeoutSeconds ?? (clampedWait !== undefined ? clampedWait + 15 : undefined),
            abortSignal: options?.signal,
        });
        this._data = asRecord(data);
        return this;
    }

    public async waitUntilActive(options?: WaitUntilActiveOptions): Promise<Sandbox> {
        const timeout = options?.timeout ?? 600.0;
        const pollInterval = options?.pollInterval ?? 1.0;
        const probeExec = options?.probeExec ?? true;
        const maxWaitSeconds = Math.min(MAX_WAIT_SECONDS, options?.waitSeconds ?? 25);
        const deadlineMs = Date.now() + timeout * 1000;
        let refreshedOnce = false;
        let lastPollError: SandboxStreamError | undefined;

        const isTransientRefreshError = (err: unknown): err is SandboxStreamError =>
            !options?.signal?.aborted && isTransientPollError(err);

        while (true) {
            const st = this.status;
            if (TERMINAL_SANDBOX_STATUSES.has(st)) {
                const reason = String(this._data.end_reason || "sandbox_not_ready");
                const endMsg = this._data.end_message;
                const message = endMsg
                    ? String(endMsg)
                    : `sandbox ${this.id} entered status ${JSON.stringify(st)} (${reason})`;
                throw new SandboxStreamError(reason, message, {
                    sandbox_id: this.id,
                    status: st,
                });
            }

            if (st === "active") {
                const instances = this._data.instances;
                if (instances == null && !refreshedOnce) {
                    const remainingSec = Math.max(0, (deadlineMs - Date.now()) / 1000);
                    const ws =
                        maxWaitSeconds > 0 && remainingSec > 0
                            ? Math.min(maxWaitSeconds, Math.max(1, Math.ceil(remainingSec)))
                            : undefined;
                    try {
                        await this.refresh({ waitSeconds: ws, signal: options?.signal });
                        refreshedOnce = true;
                        lastPollError = undefined;
                        continue;
                    } catch (err) {
                        if (!isTransientRefreshError(err)) {
                            throw err;
                        }
                        lastPollError = err;
                    }
                }
                if (instances == null && refreshedOnce) {
                    break;
                }
                if (Array.isArray(instances) && instances.length > 0) {
                    let targetInst: Record<string, unknown> | undefined;
                    for (const entry of instances) {
                        if (
                            typeof entry === "object" &&
                            entry !== null &&
                            (entry as Record<string, unknown>).replica === this._replica
                        ) {
                            targetInst = entry as Record<string, unknown>;
                            break;
                        }
                    }
                    if (targetInst) {
                        const instStatus = String(targetInst.status ?? "");
                        const restarting = Boolean(targetInst.restarting);
                        if (instStatus === "running" && !restarting) {
                            break;
                        }
                        if (instStatus === "failed" || instStatus === "stopped") {
                            const reason = String(
                                targetInst.failure_reason || this._data.end_reason || "sandbox_not_ready",
                            );
                            const failMsg = targetInst.failure_message || this._data.end_message;
                            const message = failMsg
                                ? String(failMsg)
                                : `sandbox ${this.id} replica ${this._replica} entered status ${JSON.stringify(instStatus)} (${reason})`;
                            throw new SandboxStreamError(reason, message, {
                                sandbox_id: this.id,
                                replica: this._replica,
                                status: instStatus,
                                failure_reason: reason,
                            });
                        }
                    }
                }
            }

            const remainingMs = deadlineMs - Date.now();
            if (remainingMs <= 0) {
                throw pollTimeoutError(
                    `sandbox ${this.id} did not become ready within ${timeout}s (status=${JSON.stringify(st)})`,
                    { sandbox_id: this.id, status: st },
                    lastPollError,
                );
            }

            const callStart = Date.now();
            const ws =
                maxWaitSeconds > 0 ? Math.min(maxWaitSeconds, Math.max(1, Math.ceil(remainingMs / 1000))) : undefined;
            try {
                await this.refresh({ waitSeconds: ws, signal: options?.signal });
                refreshedOnce = true;
                lastPollError = undefined;
            } catch (err) {
                if (!isTransientRefreshError(err)) {
                    throw err;
                }
                lastPollError = err;
            }

            // If server returned immediately (e.g. doesn't long-poll), throttle by pollInterval.
            const elapsedMs = Date.now() - callStart;
            const pollMs = pollInterval * 1000;
            if (elapsedMs < pollMs) {
                const postRemaining = deadlineMs - Date.now();
                if (postRemaining > 0) {
                    await sleepMs(Math.min(pollMs - elapsedMs, postRemaining), options?.signal);
                }
            }
        }

        if (probeExec) {
            let backoffMs = Math.min(250, Math.max(10, pollInterval * 1000));
            while (true) {
                const remainingMs = deadlineMs - Date.now();
                if (remainingMs <= 0) {
                    throw new SandboxStreamError(
                        "timeout",
                        `sandbox ${this.id} exec readiness probe timed out after ${timeout}s`,
                        { sandbox_id: this.id, replica: this._replica },
                    );
                }
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), Math.min(remainingMs, MAX_SET_TIMEOUT_MS));
                const onOuterAbort = (): void => controller.abort();
                options?.signal?.addEventListener("abort", onOuterAbort, { once: true });
                try {
                    await this.stream.exec(["true"], { signal: controller.signal });
                    break;
                } catch (err) {
                    if (options?.signal?.aborted) {
                        throw err;
                    }
                    if (controller.signal.aborted) {
                        throw new SandboxStreamError(
                            "timeout",
                            `sandbox ${this.id} exec readiness probe timed out after ${timeout}s`,
                            { sandbox_id: this.id, replica: this._replica },
                        );
                    }
                    if (
                        err instanceof SandboxStreamError &&
                        (err.code === "permission_denied" || err.code === "quota_exceeded")
                    ) {
                        // permission_denied: key lacks sandboxes:exec; quota_exceeded: workspace hit open-session limit.
                        // In both cases the replica is already running — return the sandbox without stopping it.
                        break;
                    }
                    const shouldRecheckStatus =
                        err instanceof SandboxDisconnectedError ||
                        (err instanceof SandboxStreamError &&
                            (err.code === "failed_precondition" || err.code === "sandbox_disconnected"));
                    if (
                        err instanceof SandboxDisconnectedError ||
                        err instanceof SandboxUnreachableError ||
                        isTransientRefreshError(err)
                    ) {
                        // transient, retry
                    } else if (err instanceof SandboxStreamError && TRANSIENT_PROBE_ERROR_CODES.has(err.code)) {
                        // transient, retry
                    } else {
                        throw err;
                    }
                    if (shouldRecheckStatus) {
                        try {
                            await this.refresh({ signal: controller.signal });
                        } catch (refreshErr) {
                            if (options?.signal?.aborted) {
                                throw refreshErr;
                            }
                            if (controller.signal.aborted) {
                                throw new SandboxStreamError(
                                    "timeout",
                                    `sandbox ${this.id} exec readiness probe timed out after ${timeout}s`,
                                    { sandbox_id: this.id, replica: this._replica },
                                );
                            }
                            if (!isTransientRefreshError(refreshErr)) {
                                throw refreshErr;
                            }
                        }
                        const st = this.status;
                        if (TERMINAL_SANDBOX_STATUSES.has(st)) {
                            const reason = String(this._data.end_reason || "sandbox_not_ready");
                            const endMsg = this._data.end_message;
                            const message = endMsg
                                ? String(endMsg)
                                : `sandbox ${this.id} entered status ${JSON.stringify(st)} (${reason})`;
                            throw new SandboxStreamError(reason, message, {
                                sandbox_id: this.id,
                                status: st,
                            });
                        }
                        const instances = this._data.instances;
                        if (Array.isArray(instances)) {
                            for (const entry of instances) {
                                if (
                                    typeof entry === "object" &&
                                    entry !== null &&
                                    (entry as Record<string, unknown>).replica === this._replica
                                ) {
                                    const instRec = entry as Record<string, unknown>;
                                    const instStatus = String(instRec.status ?? "");
                                    if (instStatus === "failed" || instStatus === "stopped") {
                                        const reason = String(
                                            instRec.failure_reason || this._data.end_reason || "sandbox_not_ready",
                                        );
                                        const failMsg = instRec.failure_message || this._data.end_message;
                                        const message = failMsg
                                            ? String(failMsg)
                                            : `sandbox ${this.id} replica ${this._replica} entered status ${JSON.stringify(instStatus)} (${reason})`;
                                        throw new SandboxStreamError(reason, message, {
                                            sandbox_id: this.id,
                                            replica: this._replica,
                                            status: instStatus,
                                            failure_reason: reason,
                                        });
                                    }
                                    break;
                                }
                            }
                        }
                    }
                } finally {
                    clearTimeout(timer);
                    options?.signal?.removeEventListener("abort", onOuterAbort);
                }

                const postRemaining = deadlineMs - Date.now();
                if (postRemaining <= 0) {
                    throw new SandboxStreamError(
                        "timeout",
                        `sandbox ${this.id} exec readiness probe timed out after ${timeout}s`,
                        { sandbox_id: this.id, replica: this._replica },
                    );
                }
                await sleepMs(Math.min(backoffMs, postRemaining), options?.signal);
                backoffMs = Math.min(backoffMs * 2, 2000);
            }
        }

        return this;
    }

    public async update(patch: SandboxUpdatePatch): Promise<Sandbox> {
        const body: Record<string, unknown> = {};
        if (patch.ttlEndsAt !== undefined) {
            body.ttl_ends_at =
                patch.ttlEndsAt === null
                    ? null
                    : patch.ttlEndsAt instanceof Date
                      ? patch.ttlEndsAt.toISOString()
                      : patch.ttlEndsAt;
        }
        if (patch.stopAfterInactiveSeconds !== undefined) {
            validateIdleTimeoutSeconds(patch.stopAfterInactiveSeconds);
            body.stop_after_inactive_seconds = patch.stopAfterInactiveSeconds;
        }
        if (patch.labels !== undefined) {
            body.labels = { ...patch.labels };
        }
        if (Object.keys(body).length === 0) {
            throw new Error("update requires at least one field to update");
        }
        const { data } = await apiRequest(this._client, "PATCH", `sandboxes/${encodeURIComponent(this.id)}`, {
            json: body,
        });
        this._data = asRecord(data);
        if (patch.stopAfterInactiveSeconds !== undefined) {
            this._explicitIdleTimeout = patch.stopAfterInactiveSeconds;
        }
        return this;
    }

    public async setTimeout(ttl: Date | number | null): Promise<Sandbox> {
        if (ttl === null) {
            return this.update({ ttlEndsAt: null });
        }
        if (typeof ttl === "number") {
            if (!Number.isFinite(ttl) || ttl <= 0) {
                throw new Error(`ttl seconds must be a positive finite number, got ${ttl}`);
            }
            return this.update({ ttlEndsAt: new Date(Date.now() + ttl * 1000) });
        }
        return this.update({ ttlEndsAt: ttl });
    }

    public async setTtl(ttl: Date | number | null): Promise<Sandbox> {
        return this.setTimeout(ttl);
    }

    public async setIdleTimeout(seconds: number | null): Promise<Sandbox> {
        return this.update({ stopAfterInactiveSeconds: seconds });
    }

    public async setLabels(labels: Record<string, string>): Promise<Sandbox> {
        return this.update({ labels });
    }

    public async setEgress(options: EgressOptions): Promise<Sandbox> {
        const egressPayload = buildEgressPayload(options);
        if (egressPayload === undefined) {
            throw new Error("setEgress requires egress, blockNetwork=true, cidrAllowlist, or hostAllowlist");
        }
        let data: unknown;
        try {
            const res = await apiRequest(this._client, "PATCH", `sandboxes/${encodeURIComponent(this.id)}/egress`, {
                json: { egress: egressPayload },
            });
            data = res.data;
        } catch (err) {
            mapFeatureUnavailableError(err, "sandbox egress updates", ["sandbox"]);
        }
        if (typeof data === "object" && data !== null && !Array.isArray(data) && "id" in data) {
            this._data = { ...(data as Record<string, unknown>) };
        }
        return this;
    }

    public async poll(): Promise<string | null> {
        await this.refresh();
        const st = this.status;
        if (FINAL_STOPPED_STATUSES.has(st)) {
            return st;
        }
        return null;
    }

    public async terminate(options?: TerminateOptions): Promise<void> {
        const wait = options?.wait ?? false;
        const timeout = options?.timeout ?? 60.0;
        const pollInterval = options?.pollInterval ?? 0.5;
        const deadlineMs = Date.now() + timeout * 1000;

        while (true) {
            try {
                const { data } = await apiRequest(
                    this._client,
                    "POST",
                    `sandboxes/${encodeURIComponent(this.id)}/stop`,
                    // Without an explicit timeout the client's own request timeout applies.
                    options?.timeout !== undefined ? { timeoutInSeconds: options.timeout } : undefined,
                );
                this._data = asRecord(data);
                break;
            } catch (err) {
                if (err instanceof SandboxStreamError) {
                    if (
                        err.code === "sandbox_not_found" ||
                        err.code === "not_found" ||
                        err.details.http_status === 404
                    ) {
                        if (isSandboxGoneError(err)) {
                            return;
                        }
                        // Nothing was stopped.
                        mapFeatureUnavailableError(err, "sandbox stops");
                    }
                    if (
                        wait &&
                        (err.details.http_status === 409 || err.code === "already_in_progress") &&
                        Date.now() < deadlineMs
                    ) {
                        await sleepMs(Math.min(pollInterval * 1000, Math.max(0, deadlineMs - Date.now())));
                        continue;
                    }
                }
                throw err;
            }
        }

        if (!wait) {
            return;
        }

        let lastPollError: SandboxStreamError | undefined;
        while (!FINAL_STOPPED_STATUSES.has(this.status)) {
            const remainingMs = deadlineMs - Date.now();
            if (remainingMs <= 0) {
                throw pollTimeoutError(
                    `sandbox ${this.id} did not terminate within ${timeout}s (status=${JSON.stringify(this.status)})`,
                    { sandbox_id: this.id, status: this.status },
                    lastPollError,
                );
            }
            await sleepMs(Math.min(pollInterval * 1000, remainingMs));
            try {
                await this.refresh({ timeoutSeconds: pollRequestTimeout(this._client, deadlineMs) });
                lastPollError = undefined;
            } catch (err) {
                if (
                    err instanceof SandboxStreamError &&
                    (err.code === "sandbox_not_found" || err.code === "not_found" || err.details.http_status === 404)
                ) {
                    if (isSandboxGoneError(err)) {
                        return;
                    }
                    // The stop was accepted, but nothing says that it has finished.
                    mapFeatureUnavailableError(err, "sandbox status checks");
                }
                if (!isTransientPollError(err)) {
                    throw err;
                }
                lastPollError = err;
            }
        }
    }

    public async stop(options?: TerminateOptions): Promise<void> {
        return this.terminate(options);
    }

    public async restart(options?: RestartOptions): Promise<Sandbox> {
        const replica = options?.replica ?? this._replica;
        let data: unknown;
        try {
            const res = await apiRequest(this._client, "POST", `sandboxes/${encodeURIComponent(this.id)}/restart`, {
                params: { replica },
                abortSignal: options?.signal,
            });
            data = res.data;
        } catch (err) {
            mapFeatureUnavailableError(err, "sandbox restarts", ["sandbox"]);
        }
        this._data = asRecord(data);
        if (options?.wait) {
            const waitTarget = replica === this._replica ? this : this.withReplica(replica);
            await waitTarget.waitUntilActive({
                timeout: options.timeout ?? 600.0,
                pollInterval: options.pollInterval ?? 1.0,
                probeExec: options.probeExec ?? true,
                signal: options.signal,
            });
            if (waitTarget !== this) {
                this._data = { ...waitTarget.data };
            }
        }
        return this;
    }

    public async events(options?: { replica?: number }): Promise<SandboxEvent[]> {
        const replica = options?.replica ?? this._replica;
        const { data } = await apiRequest(this._client, "GET", `sandboxes/${encodeURIComponent(this.id)}/events`, {
            params: { replica },
        });
        const rawItems = Array.isArray(data)
            ? data
            : Array.isArray(asRecord(data).data)
              ? (asRecord(data).data as unknown[])
              : [];
        return rawItems.map((item) => eventFromRecord(asRecord(item)));
    }

    // ------------------------------------------------------------ Tunnels

    public async tunnels(options?: ListTunnelsOptions): Promise<Record<number, SandboxTunnel>> {
        const params: Record<string, number | undefined> = {};
        if (this._replica !== 0) {
            params.replica = this._replica;
        }
        if (options?.timeout !== undefined) {
            if (!Number.isFinite(options.timeout) || options.timeout < 0) {
                throw new Error(`timeout must be a finite number >= 0, got ${options.timeout}`);
            }
            params.timeout = Math.min(options.timeout, 50.0);
        }

        let data: unknown;
        try {
            const res = await apiRequest(this._client, "GET", `sandboxes/${encodeURIComponent(this.id)}/tunnels`, {
                params: Object.keys(params).length > 0 ? params : undefined,
            });
            data = res.data;
        } catch (err) {
            mapFeatureUnavailableError(err, "sandbox tunnels", ["sandbox", "tunnel"]);
        }

        const result: Record<number, SandboxTunnel> = {};
        if (Array.isArray(data)) {
            for (const item of data) {
                const t = tunnelFromRecord(asRecord(item));
                result[t.port] = t;
            }
            return result;
        }

        const dumped = asRecord(data);
        if (Array.isArray(dumped.data)) {
            for (const item of dumped.data) {
                const t = tunnelFromRecord(asRecord(item));
                result[t.port] = t;
            }
            return result;
        }

        for (const [key, val] of Object.entries(dumped)) {
            if (typeof val === "object" && val !== null && !Array.isArray(val)) {
                const parsedPort = Number.parseInt(key, 10);
                const t = tunnelFromRecord(
                    val as Record<string, unknown>,
                    Number.isNaN(parsedPort) ? undefined : parsedPort,
                );
                result[t.port] = t;
            }
        }
        return result;
    }

    public async openTunnel(port: number, options?: OpenTunnelOptions): Promise<SandboxTunnel> {
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error(`port must be between 1 and 65535, got ${port}`);
        }
        const payload: Record<string, unknown> = {
            port,
            protocol: options?.protocol ?? "encrypted",
            auth_mode: options?.authMode ?? "none",
        };
        if (options?.inboundCidrAllowlist !== undefined) {
            payload.inbound_cidr_allowlist = [...options.inboundCidrAllowlist];
        }
        if (options?.customDomain !== undefined) {
            payload.custom_domain = options.customDomain;
        }
        if (this._replica !== 0) {
            payload.replica = this._replica;
        }
        try {
            const { data } = await apiRequest(
                this._client,
                "POST",
                `sandboxes/${encodeURIComponent(this.id)}/tunnels`,
                { json: payload, abortSignal: options?.signal },
            );
            return tunnelFromRecord(asRecord(data), port);
        } catch (err) {
            if (options?.signal?.aborted) {
                throw new SandboxStreamError("cancelled", "sandbox tunnel request aborted", { sandbox_id: this.id });
            }
            mapFeatureUnavailableError(err, "sandbox tunnels", ["sandbox", "tunnel"]);
        }
    }

    public async closeTunnel(port: number): Promise<void> {
        const params = this._replica !== 0 ? { replica: this._replica } : undefined;
        try {
            await apiRequest(this._client, "DELETE", `sandboxes/${encodeURIComponent(this.id)}/tunnels/${port}`, {
                params,
            });
        } catch (err) {
            if (err instanceof SandboxStreamError && err.details.http_status === 404) {
                if (!isRouteUnavailableError(err, ["tunnel", "port"])) {
                    return;
                }
            }
            mapFeatureUnavailableError(err, "sandbox tunnels", ["sandbox", "tunnel"]);
        }
    }

    public async createConnectToken(options: CreateConnectTokenOptions): Promise<SandboxConnectToken> {
        if (
            !options ||
            typeof options.port !== "number" ||
            !Number.isInteger(options.port) ||
            options.port < 1 ||
            options.port > 65535
        ) {
            throw new Error(`port must be an integer between 1 and 65535, got ${String(options?.port)}`);
        }
        const payload: Record<string, unknown> = {
            port: options.port,
        };
        if (options.userMetadata !== undefined) {
            if (
                typeof options.userMetadata !== "object" ||
                options.userMetadata === null ||
                Array.isArray(options.userMetadata)
            ) {
                throw new TypeError("userMetadata must be a Record<string, string>");
            }
            const validatedMeta: Record<string, string> = {};
            for (const [k, v] of Object.entries(options.userMetadata)) {
                if (typeof v !== "string") {
                    throw new TypeError(`userMetadata[${JSON.stringify(k)}] must be a string, got ${typeof v}`);
                }
                validatedMeta[k] = v;
            }
            payload.user_metadata = validatedMeta;
        }
        if (options.ttlSeconds !== undefined) {
            payload.ttl_seconds = options.ttlSeconds;
        }
        if (this._replica !== 0) {
            payload.replica = this._replica;
        }
        try {
            const { data } = await apiRequest(
                this._client,
                "POST",
                `sandboxes/${encodeURIComponent(this.id)}/tunnels/connect-token`,
                { json: payload },
            );
            return connectTokenFromRecord(asRecord(data));
        } catch (err) {
            mapFeatureUnavailableError(err, "sandbox connect tokens", ["sandbox", "tunnel"]);
        }
    }

    // ------------------------------------------------------------ Snapshots

    public async snapshotFilesystem(options?: SnapshotFilesystemOptions): Promise<SandboxSnapshot> {
        const payload: Record<string, unknown> = {};
        if (options?.excludePaths !== undefined) {
            payload.exclude_paths = [...options.excludePaths];
        }
        if (this._replica !== 0) {
            payload.replica = this._replica;
        }
        let createdRaw: unknown;
        try {
            const res = await apiRequest(this._client, "POST", `sandboxes/${encodeURIComponent(this.id)}/snapshots`, {
                json: payload,
            });
            createdRaw = res.data;
        } catch (err) {
            mapFeatureUnavailableError(err, "sandbox snapshots", ["sandbox", "snapshot"]);
        }
        let snap = snapshotFromRecord(asRecord(createdRaw));
        const wait = options?.wait ?? true;
        if (!wait) {
            return snap;
        }

        const timeout = options?.timeout ?? 600.0;
        const pollInterval = options?.pollInterval ?? 1.0;
        const deadlineMs = Date.now() + timeout * 1000;
        let lastPollError: SandboxStreamError | undefined;

        while (true) {
            if (snap.status === "ready" || snap.status === "succeeded") {
                return snap;
            }
            if (snap.status === "failed" || snap.status === "cancelled") {
                const failure = snap.failure ?? {};
                const code = String(failure.code || (snap.status === "cancelled" ? "cancelled" : "snapshot_failed"));
                const msg = String(failure.message || `snapshot ${snap.id} ${snap.status}`);
                throw new SandboxStreamError(code, msg, {
                    snapshot_id: snap.id,
                    status: snap.status,
                });
            }
            const remainingMs = deadlineMs - Date.now();
            if (remainingMs <= 0) {
                throw pollTimeoutError(
                    `snapshot ${snap.id} did not complete within ${timeout}s (status=${JSON.stringify(snap.status)})`,
                    { snapshot_id: snap.id, status: snap.status },
                    lastPollError,
                );
            }
            await sleepMs(Math.min(pollInterval * 1000, remainingMs));
            try {
                const { data: nextRaw } = await apiRequest(
                    this._client,
                    "GET",
                    `sandboxes/snapshots/${encodeURIComponent(snap.id)}`,
                    { timeoutInSeconds: pollRequestTimeout(this._client, deadlineMs) },
                );
                snap = snapshotFromRecord(asRecord(nextRaw));
                lastPollError = undefined;
            } catch (err) {
                if (isTransientPollError(err)) {
                    lastPollError = err;
                    continue;
                }
                mapFeatureUnavailableError(err, "sandbox snapshots", ["snapshot"]);
            }
        }
    }

    /**
     * Pause the sandbox to stop compute billing while preserving state.
     *
     * Attempts native server-side pause (`POST /sandboxes/{id}/pause`) first so
     * the sandbox can be resumed in-place with the same ID (preserving memory
     * when `keepMemory` is true). If native pause is not enabled on the server
     * (HTTP 404/405/501), automatically falls back to capturing a filesystem
     * snapshot and terminating the live sandbox (resume via
     * `Sandbox.resume(snapshot)` or `client.sandboxes.resume(snapshot)`).
     *
     * Note: When falling back to snapshot + terminate on a handle reopened via
     * `Sandbox.fromId()`, `Sandbox.fromName()`, or `Sandbox.list()`, if the
     * server response does not include `stop_after_inactive_seconds`, the
     * original `idleTimeout` (including `null` to disable auto-stop) cannot be
     * inferred and `Sandbox.resume()` will apply the default idle timeout for
     * idle sandboxes unless `idleTimeout` is passed explicitly to `resume()`.
     */
    public async pause(options?: PauseOptions): Promise<SandboxSnapshot> {
        const sourceConfig = extractSourceConfig(this._data);
        if (this._explicitIdleTimeout !== undefined && !("stopAfterInactiveSeconds" in sourceConfig)) {
            sourceConfig.stopAfterInactiveSeconds = this._explicitIdleTimeout;
        }
        const maybeSourceConfig = Object.keys(sourceConfig).length > 0 ? sourceConfig : undefined;

        try {
            const { data } = await apiRequest(this._client, "POST", `sandboxes/${encodeURIComponent(this.id)}/pause`, {
                json: { keep_memory: options?.keepMemory ?? true },
            });
            if (typeof data === "object" && data !== null && !Array.isArray(data)) {
                this._data = { ...this._data, ...(data as Record<string, unknown>) };
            }
            if (typeof this._data.status !== "string" || !this._data.status) {
                this._data.status = "paused";
            }
            return new SandboxSnapshot({
                id: this.id,
                status: "paused",
                sandboxId: this.id,
                nativePause: true,
                sourceConfig: maybeSourceConfig,
            });
        } catch (err) {
            if (!(err instanceof SandboxStreamError && isRouteUnavailableError(err, ["sandbox"]))) {
                throw err;
            }
        }

        const snap = await this.snapshotFilesystem({
            excludePaths: options?.excludePaths,
            wait: true,
            timeout: options?.timeout,
            pollInterval: options?.pollInterval,
        });
        try {
            await this.terminate({
                wait: options?.wait ?? true,
                timeout: options?.timeout,
                pollInterval: options?.pollInterval,
            });
        } catch (err) {
            if (err instanceof SandboxStreamError) {
                Object.assign(err.details, {
                    snapshot_id: snap.id,
                    sandbox_id: this.id,
                });
            }
            throw err;
        }
        return new SandboxSnapshot({
            id: snap.id,
            status: snap.status,
            image: snap.image,
            sizeBytes: snap.sizeBytes,
            createdAt: snap.createdAt,
            completedAt: snap.completedAt,
            failure: snap.failure,
            sourceConfig: maybeSourceConfig,
        });
    }

    public async [Symbol.asyncDispose](): Promise<void> {
        await this.terminate();
    }

    // ------------------------------------------------------------ Streaming Delegation

    public logs(options: SandboxLogsOptions & { raw: true; lines?: false }): AsyncGenerator<Uint8Array>;
    public logs(options?: SandboxLogsOptions & { raw?: false }): AsyncGenerator<string>;
    public async *logs(options?: SandboxLogsOptions): AsyncGenerator<string | Uint8Array> {
        const rawMode = options?.raw === true;
        const linesMode = options?.lines === true;
        if (rawMode && linesMode) {
            throw new Error("cannot combine logs({ raw: true, lines: true })");
        }
        const keepEnds = options?.keepEnds ?? false;
        let carry = "";

        for await (const chunk of this.stream.logs({
            since: options?.since,
            follow: options?.follow,
            signal: options?.signal,
        })) {
            if (rawMode) {
                if (chunk.data.length > 0) {
                    yield chunk.data;
                }
                continue;
            }
            const decoded = chunk.text;
            if (!decoded) {
                continue;
            }
            if (!linesMode) {
                yield decoded;
                continue;
            }
            carry += decoded;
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
                    yield rawLine.endsWith("\r\n") ? rawLine.slice(0, -2) : rawLine.slice(0, -1);
                }
            }
        }

        if (!rawMode && linesMode && carry.length > 0) {
            yield carry;
        }
    }

    public async exec(argv: string | readonly string[], options?: ExecOptions): Promise<CommandResult> {
        const raw = await this.stream.exec(argv, options);
        return CommandResult.fromExecResult(raw);
    }

    public async execTty(argv: string | readonly string[], options?: ExecTtyOptions): Promise<TTYSession> {
        return this.stream.execTty(argv, options);
    }

    public async spawn(argv: string | readonly string[], options?: SpawnOptions): Promise<SandboxProcess> {
        return this.stream.spawn(argv, options);
    }

    public async open(path: string, mode: FileOpenMode = "r", options?: FileOpenOptions): Promise<SandboxFile> {
        return this.fs.open(path, mode, options);
    }

    public async portForward(remotePort: number, options?: PortForwardOptions): Promise<PortForward> {
        return this.stream.portForward(remotePort, options);
    }

    public async upload(localPath: string, remotePath: string, options?: SandboxCpOptions): Promise<void> {
        return this.cpTo(localPath, remotePath, options);
    }

    public async download(remotePath: string, localPath: string, options?: SandboxCpOptions): Promise<void> {
        return this.cpFrom(remotePath, localPath, options);
    }

    public async cpTo(localPath: string, remotePath: string, options?: SandboxCpOptions): Promise<void> {
        if (options?.useBlobTransfer) {
            const threshold = options.blobThresholdBytes ?? 4 << 20;
            const transferred = await this.tryBlobCpTo(
                localPath,
                remotePath,
                threshold,
                options.signal,
                options.maxBytes,
                options.timeoutSeconds,
            );
            if (transferred) {
                return;
            }
        }
        await this.stream.cpTo(localPath, remotePath, {
            compress: options?.compress,
            signal: options?.signal,
            maxBytes: options?.maxBytes,
        });
    }

    public async cpFrom(remotePath: string, localPath: string, options?: SandboxCpOptions): Promise<void> {
        if (options?.useBlobTransfer) {
            const transferred = await this.tryBlobCpFrom(
                remotePath,
                localPath,
                options.signal,
                options.maxBytes,
                options.timeoutSeconds,
            );
            if (transferred) {
                return;
            }
        }
        await this.stream.cpFrom(remotePath, localPath, {
            compress: options?.compress,
            signal: options?.signal,
            maxBytes: options?.maxBytes,
        });
    }

    private async tryBlobCpTo(
        localPath: string,
        remotePath: string,
        blobThresholdBytes: number,
        signal?: AbortSignal,
        maxBytes: number = MAX_BUFFERED_COPY_BYTES,
        timeoutSeconds?: number,
    ): Promise<boolean> {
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
        if (st.isFile()) {
            assertWithinBufferedCopyLimit(st.size, `local file ${JSON.stringify(localPath)}`, maxBytes);
        }
        const cleanRemote = validateRemotePath(remotePath);
        const lastSlash = cleanRemote.lastIndexOf("/");
        const parentRemote = lastSlash > 0 ? cleanRemote.slice(0, lastSlash) : "/";

        const rawSize = await localPathSize(src, blobThresholdBytes);
        if (rawSize < blobThresholdBytes) {
            return false;
        }

        const strippedLocal = localPath.replace(/[\\/]+$/, "") || localPath;
        const mergeContents =
            strippedLocal === "." || strippedLocal.endsWith("/.") || strippedLocal.endsWith(`${path.sep}.`);
        const topName = mergeContents ? "." : path.basename(absLocal);
        const targetBasename = cleanRemote.slice(cleanRemote.lastIndexOf("/") + 1);

        const rawTar = await packLocalPathToTar(src, topName, { deterministic: false, maxBytes });
        const gzTar = await gzipBufferDeterministic(rawTar, 1);
        const digest = await sha256Hex(gzTar);

        let transfer: Record<string, unknown>;
        try {
            const { data } = await apiRequest(
                this._client,
                "POST",
                `sandboxes/${encodeURIComponent(this.id)}/transfers`,
                {
                    json: {
                        direction: "upload",
                        sha256: digest,
                        size_bytes: gzTar.length,
                        replica: this._replica,
                    },
                    abortSignal: signal,
                },
            );
            transfer = asRecord(data);
        } catch (err) {
            if (err instanceof SandboxStreamError && isTransferUnavailable(err)) {
                return false;
            }
            throw err;
        }

        const reused = Boolean(transfer.reused);
        const uploadUrl = typeof transfer.upload_url === "string" ? transfer.upload_url : undefined;
        const uploadHeaders = extractStrHeaders(transfer.upload_headers);
        const downloadUrl = typeof transfer.download_url === "string" ? transfer.download_url : undefined;
        const downloadHeaders = extractStrHeaders(transfer.download_headers);
        if (!downloadUrl) {
            return false;
        }

        if (!reused) {
            if (!uploadUrl) {
                return false;
            }
            try {
                const bodyBuf = gzTar.buffer.slice(
                    gzTar.byteOffset,
                    gzTar.byteOffset + gzTar.byteLength,
                ) as ArrayBuffer;
                const resp = await fetchWithTimeout(
                    this._client,
                    uploadUrl,
                    {
                        method: "PUT",
                        headers: uploadHeaders,
                        body: bodyBuf,
                        timeoutInSeconds: timeoutSeconds,
                        signal,
                    },
                    "sandbox blob transfer upload",
                );
                if (resp.status >= 300) {
                    return false;
                }
            } catch (err) {
                if (signal?.aborted) {
                    throw err;
                }
                return false;
            }
        }

        const pullEnv: Record<string, string> = { _HEDRA_TRANSFER_URL: downloadUrl };
        if (Object.keys(downloadHeaders).length > 0) {
            pullEnv._HEDRA_TRANSFER_HEADERS = JSON.stringify(downloadHeaders);
        }

        try {
            const res = await this.stream.exec(
                ["sh", "-c", BLOB_PULL_SCRIPT, "cp", remotePath, parentRemote, topName, targetBasename],
                { env: pullEnv, signal },
            );
            return res.exitCode === 0;
        } catch (err) {
            if (signal?.aborted) {
                throw err;
            }
            return false;
        }
    }

    private async tryBlobCpFrom(
        remotePath: string,
        localPath: string,
        signal?: AbortSignal,
        maxBytes: number = MAX_BUFFERED_COPY_BYTES,
        timeoutSeconds?: number,
    ): Promise<boolean> {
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

        let transfer: Record<string, unknown>;
        try {
            const { data } = await apiRequest(
                this._client,
                "POST",
                `sandboxes/${encodeURIComponent(this.id)}/transfers`,
                {
                    json: {
                        direction: "download",
                        replica: this._replica,
                    },
                    abortSignal: signal,
                },
            );
            transfer = asRecord(data);
        } catch (err) {
            if (err instanceof SandboxStreamError && isTransferUnavailable(err)) {
                return false;
            }
            throw err;
        }

        const uploadUrl = typeof transfer.upload_url === "string" ? transfer.upload_url : undefined;
        const uploadHeaders = extractStrHeaders(transfer.upload_headers);
        const downloadUrl = typeof transfer.download_url === "string" ? transfer.download_url : undefined;
        const downloadHeaders = extractStrHeaders(transfer.download_headers);
        if (!uploadUrl || !downloadUrl) {
            return false;
        }

        const pushEnv: Record<string, string> = { _HEDRA_TRANSFER_URL: uploadUrl };
        if (Object.keys(uploadHeaders).length > 0) {
            pushEnv._HEDRA_TRANSFER_HEADERS = JSON.stringify(uploadHeaders);
        }

        try {
            const res = await this.stream.exec(["sh", "-c", BLOB_PUSH_SCRIPT, "cp", parent, base], {
                env: pushEnv,
                signal,
            });
            if (res.exitCode !== 0) {
                return false;
            }
        } catch (err) {
            if (signal?.aborted) {
                throw err;
            }
            return false;
        }

        let rawWire: Uint8Array;
        try {
            const { status: dlStatus, data } = await fetchArrayBufferWithTimeout(
                this._client,
                downloadUrl,
                {
                    method: "GET",
                    headers: downloadHeaders,
                    timeoutInSeconds: timeoutSeconds,
                    maxBytes,
                    signal,
                },
                "sandbox blob transfer download",
            );
            if (dlStatus >= 300) {
                return false;
            }
            rawWire = data;
        } catch (err) {
            if (signal?.aborted || (err instanceof SandboxStreamError && err.code === "invalid_argument")) {
                throw err;
            }
            return false;
        }

        let tarBytes: Uint8Array;
        try {
            const decoded = await maybeGunzipBuffer(rawWire, maxBytes);
            tarBytes = decoded.tarBytes;
        } catch (err) {
            if (err instanceof SandboxStreamError && err.code === "invalid_argument") {
                throw err;
            }
            return false;
        }

        await extractTarToLocal(tarBytes, destDir, base, targetName);
        return true;
    }
}

Object.defineProperty(Sandbox.prototype, Symbol.for("nodejs.util.inspect.custom"), {
    value(this: Sandbox): string {
        return this.toString();
    },
    enumerable: false,
    configurable: true,
});
