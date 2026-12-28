/**
 * Zero-dependency pure-TypeScript POSIX USTAR + PAX tar encoder/decoder
 * and gzip helpers (lazy-loading Node builtins only at call time).
 */

import { SandboxStreamError } from "./errors.js";

const BLOCK_SIZE = 512;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export interface TarEntryInput {
    name: string;
    type: "file" | "dir" | "symlink" | "hardlink";
    mode: number;
    mtime: number;
    size?: number;
    data?: Uint8Array;
    linkname?: string;
}

function writeAscii(buf: Uint8Array, offset: number, length: number, text: string): void {
    const encoded = textEncoder.encode(text);
    const n = Math.min(encoded.length, length);
    buf.set(encoded.subarray(0, n), offset);
}

function writeOctal(buf: Uint8Array, offset: number, length: number, value: number): void {
    const maxOctal = Math.max(0, Math.trunc(value));
    const str = maxOctal.toString(8);
    const digits = length - 1;
    const padded = str.length >= digits ? str.slice(str.length - digits) : str.padStart(digits, "0");
    writeAscii(buf, offset, digits, padded);
    buf[offset + digits] = 0;
}

function encodePaxRecords(records: Array<[string, string]>): Uint8Array {
    const parts: Uint8Array[] = [];
    let total = 0;
    for (const [key, val] of records) {
        const body = ` ${key}=${val}\n`;
        const bodyBytes = textEncoder.encode(body);
        let len = bodyBytes.length + 1;
        while (true) {
            const candidate = String(len).length + bodyBytes.length;
            if (candidate === len) {
                break;
            }
            len = candidate;
        }
        const record = textEncoder.encode(`${len}${body}`);
        parts.push(record);
        total += record.length;
    }
    const out = new Uint8Array(total);
    let pos = 0;
    for (const part of parts) {
        out.set(part, pos);
        pos += part.length;
    }
    return out;
}

function buildHeaderBlock(params: {
    name: string;
    mode: number;
    size: number;
    mtime: number;
    typeflag: string;
    linkname: string;
    prefix?: string;
}): Uint8Array {
    const header = new Uint8Array(BLOCK_SIZE);
    writeAscii(header, 0, 100, params.name);
    writeOctal(header, 100, 8, params.mode & 0o7777);
    writeOctal(header, 108, 8, 0); // uid
    writeOctal(header, 116, 8, 0); // gid
    writeOctal(header, 124, 12, params.size);
    writeOctal(header, 136, 12, params.mtime);
    // Checksum field filled with spaces before calculation.
    for (let i = 148; i < 156; i++) {
        header[i] = 0x20;
    }
    header[156] = params.typeflag.charCodeAt(0);
    if (params.linkname) {
        writeAscii(header, 157, 100, params.linkname);
    }
    writeAscii(header, 257, 6, "ustar\0");
    writeAscii(header, 263, 2, "00");
    if (params.prefix) {
        writeAscii(header, 345, 155, params.prefix);
    }

    let sum = 0;
    for (let i = 0; i < BLOCK_SIZE; i++) {
        sum += header[i];
    }
    const chk = sum.toString(8).padStart(6, "0");
    writeAscii(header, 148, 6, chk);
    header[154] = 0;
    header[155] = 0x20;
    return header;
}

function splitUstarName(name: string): { name: string; prefix: string; needsPax: boolean } {
    const bytes = textEncoder.encode(name);
    if (bytes.length <= 100 && /^[\x20-\x7e]*$/.test(name)) {
        return { name, prefix: "", needsPax: false };
    }
    return {
        name: name.slice(0, 100),
        prefix: "",
        needsPax: true,
    };
}

export function encodeTarEntryBlocks(entry: TarEntryInput): Uint8Array[] {
    const blocks: Uint8Array[] = [];
    const normalizedName =
        entry.type === "dir" && entry.name !== "." && !entry.name.endsWith("/") ? `${entry.name}/` : entry.name;
    const data = entry.type === "file" ? (entry.data ?? new Uint8Array(0)) : new Uint8Array(0);
    const size = entry.type === "file" ? (entry.size ?? data.length) : 0;
    const linkname = entry.linkname ?? "";

    const split = splitUstarName(normalizedName);
    const linkBytes = textEncoder.encode(linkname);
    const needsLinkPax = linkBytes.length > 100 || (linkname.length > 0 && !/^[\x20-\x7e]*$/.test(linkname));
    const needsSizePax = size > 0o77777777777;

    if (split.needsPax || needsLinkPax || needsSizePax) {
        const paxRecords: Array<[string, string]> = [];
        if (split.needsPax) {
            paxRecords.push(["path", normalizedName]);
        }
        if (needsLinkPax) {
            paxRecords.push(["linkpath", linkname]);
        }
        if (needsSizePax) {
            paxRecords.push(["size", String(size)]);
        }
        const paxData = encodePaxRecords(paxRecords);
        const paxHeader = buildHeaderBlock({
            name: `PaxHeaders.0/${split.name.slice(0, 80)}`,
            mode: 0o644,
            size: paxData.length,
            mtime: entry.mtime,
            typeflag: "x",
            linkname: "",
        });
        blocks.push(paxHeader);
        blocks.push(paxData);
        const pad = (BLOCK_SIZE - (paxData.length % BLOCK_SIZE)) % BLOCK_SIZE;
        if (pad > 0) {
            blocks.push(new Uint8Array(pad));
        }
    }

    const typeflag =
        entry.type === "dir" ? "5" : entry.type === "symlink" ? "2" : entry.type === "hardlink" ? "1" : "0";

    const header = buildHeaderBlock({
        name: split.name,
        prefix: split.prefix,
        mode: entry.mode,
        size: needsSizePax ? 0 : size,
        mtime: entry.mtime,
        typeflag,
        linkname: linkname.slice(0, 100),
    });
    blocks.push(header);

    if (data.length > 0) {
        blocks.push(data);
        const pad = (BLOCK_SIZE - (data.length % BLOCK_SIZE)) % BLOCK_SIZE;
        if (pad > 0) {
            blocks.push(new Uint8Array(pad));
        }
    }

    return blocks;
}

export function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
    let total = 0;
    for (const c of chunks) {
        total += c.length;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

export function encodeTarArchive(entries: readonly TarEntryInput[]): Uint8Array {
    const chunks: Uint8Array[] = [];
    for (const entry of entries) {
        chunks.push(...encodeTarEntryBlocks(entry));
    }
    chunks.push(new Uint8Array(BLOCK_SIZE * 2));
    return concatUint8Arrays(chunks);
}

// ------------------------------------------------------------------ Tar Decoder

export interface DecodedTarEntry {
    name: string;
    type: "file" | "dir" | "symlink" | "hardlink" | "other";
    mode: number;
    mtime: number;
    size: number;
    linkname: string;
    data: Uint8Array;
}

function isZeroBlock(block: Uint8Array): boolean {
    for (let i = 0; i < block.length; i++) {
        if (block[i] !== 0) {
            return false;
        }
    }
    return true;
}

function readCString(buf: Uint8Array, offset: number, length: number): string {
    let end = offset;
    const limit = offset + length;
    while (end < limit && buf[end] !== 0) {
        end++;
    }
    return textDecoder.decode(buf.subarray(offset, end));
}

function readOctalOrBase256(buf: Uint8Array, offset: number, length: number): number {
    if ((buf[offset] & 0x80) !== 0) {
        // GNU base-256 (positive big-endian binary)
        let val = buf[offset] & 0x7f;
        for (let i = 1; i < length; i++) {
            val = val * 256 + buf[offset + i];
        }
        return val;
    }
    const raw = readCString(buf, offset, length).trim();
    if (!raw) {
        return 0;
    }
    const parsed = Number.parseInt(raw, 8);
    if (Number.isNaN(parsed)) {
        throw new SandboxStreamError("internal", `corrupt tar stream: invalid octal field ${raw}`);
    }
    return parsed;
}

function parsePaxRecords(buf: Uint8Array): Record<string, string> {
    const records: Record<string, string> = {};
    let pos = 0;
    while (pos < buf.length) {
        let space = pos;
        while (space < buf.length && buf[space] !== 0x20) {
            space++;
        }
        if (space >= buf.length) {
            break;
        }
        const lenStr = textDecoder.decode(buf.subarray(pos, space));
        const len = Number.parseInt(lenStr, 10);
        if (!Number.isFinite(len) || len <= 0 || pos + len > buf.length) {
            break;
        }
        const recordBytes = buf.subarray(space + 1, pos + len);
        let text = textDecoder.decode(recordBytes);
        if (text.endsWith("\n")) {
            text = text.slice(0, -1);
        }
        const eq = text.indexOf("=");
        if (eq > 0) {
            records[text.slice(0, eq)] = text.slice(eq + 1);
        }
        pos += len;
    }
    return records;
}

export function decodeTarArchive(raw: Uint8Array): DecodedTarEntry[] {
    const entries: DecodedTarEntry[] = [];
    let offset = 0;
    let nextLongName: string | undefined;
    let nextLongLink: string | undefined;
    let nextPax: Record<string, string> = {};
    let globalPax: Record<string, string> = {};
    let sawEofMarker = false;

    while (offset + BLOCK_SIZE <= raw.length) {
        const header = raw.subarray(offset, offset + BLOCK_SIZE);
        offset += BLOCK_SIZE;

        if (isZeroBlock(header)) {
            sawEofMarker = true;
            if (offset + BLOCK_SIZE <= raw.length && isZeroBlock(raw.subarray(offset, offset + BLOCK_SIZE))) {
                break;
            }
            continue;
        }

        // Verify USTAR/old-tar header checksum.
        const expectedChk = readOctalOrBase256(header, 148, 8);
        let unsignedSum = 0;
        let signedSum = 0;
        for (let i = 0; i < BLOCK_SIZE; i++) {
            const byte = i >= 148 && i < 156 ? 0x20 : header[i];
            unsignedSum += byte;
            signedSum += byte >= 128 ? byte - 256 : byte;
        }
        if (expectedChk !== unsignedSum && expectedChk !== signedSum) {
            throw new SandboxStreamError("internal", "corrupt tar stream: header checksum mismatch");
        }

        const rawName = readCString(header, 0, 100);
        const mode = readOctalOrBase256(header, 100, 8);
        let size = readOctalOrBase256(header, 124, 12);
        let mtime = readOctalOrBase256(header, 136, 12);
        const typeChar = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
        let linkname = readCString(header, 157, 100);
        const magic = readCString(header, 257, 6);
        const prefix = magic.startsWith("ustar") ? readCString(header, 345, 155) : "";

        const mergedPax: Record<string, string> = { ...globalPax, ...nextPax };
        if (mergedPax.size !== undefined) {
            const paxSize = Number(mergedPax.size);
            if (Number.isFinite(paxSize) && paxSize >= 0) {
                size = paxSize;
            }
        }
        if (mergedPax.mtime !== undefined) {
            const paxMtime = Number(mergedPax.mtime);
            if (Number.isFinite(paxMtime)) {
                mtime = paxMtime;
            }
        }

        const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
        if (offset + size > raw.length) {
            throw new SandboxStreamError("internal", "corrupt tar stream: unexpected EOF in entry data");
        }
        const data = raw.subarray(offset, offset + size);
        offset = Math.min(raw.length, offset + paddedSize);

        if (typeChar === "L") {
            nextLongName = readCString(data, 0, data.length);
            continue;
        }
        if (typeChar === "K") {
            nextLongLink = readCString(data, 0, data.length);
            continue;
        }
        if (typeChar === "x") {
            nextPax = { ...nextPax, ...parsePaxRecords(data) };
            continue;
        }
        if (typeChar === "g") {
            globalPax = { ...globalPax, ...parsePaxRecords(data) };
            continue;
        }

        let name = prefix ? `${prefix}/${rawName}` : rawName;
        if (nextLongName !== undefined) {
            name = nextLongName;
        }
        if (mergedPax.path !== undefined) {
            name = mergedPax.path;
        }
        if (nextLongLink !== undefined) {
            linkname = nextLongLink;
        }
        if (mergedPax.linkpath !== undefined) {
            linkname = mergedPax.linkpath;
        }

        nextLongName = undefined;
        nextLongLink = undefined;
        nextPax = {};

        let type: DecodedTarEntry["type"] = "other";
        if (typeChar === "0") {
            type = "file";
        } else if (typeChar === "5") {
            type = "dir";
        } else if (typeChar === "2") {
            type = "symlink";
        } else if (typeChar === "1") {
            type = "hardlink";
        }

        entries.push({
            name,
            type,
            mode,
            mtime,
            size,
            linkname,
            data: type === "file" ? data.slice() : new Uint8Array(0),
        });
    }

    if (raw.length > 0 && !sawEofMarker) {
        throw new SandboxStreamError("internal", "corrupt tar stream: unexpected EOF (missing end-of-archive marker)");
    }

    return entries;
}

// ------------------------------------------------------------------ Node Local FS + Gzip Helpers (Lazy-Loaded)

export async function gzipBuffer(data: Uint8Array, level = 1): Promise<Uint8Array> {
    const zlib = await import("zlib");
    const compressed = zlib.gzipSync(data, { level });
    return new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);
}

export async function gzipBufferDeterministic(data: Uint8Array, level = 1): Promise<Uint8Array> {
    const gz = await gzipBuffer(data, level);
    // Zero out gzip header MTIME (bytes 4..7) and OS byte (byte 9) for determinism.
    if (gz.length >= 10 && gz[0] === 0x1f && gz[1] === 0x8b) {
        gz[4] = 0;
        gz[5] = 0;
        gz[6] = 0;
        gz[7] = 0;
        gz[9] = 0xff;
    }
    return gz;
}

/** Fallback for `buffer.constants.MAX_LENGTH` when a runtime does not expose it (4 GiB). */
export const FALLBACK_MAX_BUFFER_LENGTH: number = 2 ** 32;

/** The largest Buffer the runtime can allocate, from `buffer.constants` or the 4 GiB fallback. */
export function resolveMaxBufferLength(constants: { MAX_LENGTH?: number } | undefined): number {
    const maxLength = constants?.MAX_LENGTH;
    return typeof maxLength === "number" && maxLength > 0 ? maxLength : FALLBACK_MAX_BUFFER_LENGTH;
}

/**
 * The output limit `maybeGunzipBuffer` hands to `gunzipSync`: the caller's cap (512 MiB when
 * omitted), never above the largest Buffer the runtime can allocate.
 */
export function resolveGunzipMaxOutputLength(maxOutputLength: number | undefined, maxBufferLength: number): number {
    const requested = maxOutputLength ?? MAX_BUFFERED_COPY_BYTES;
    return Number.isFinite(requested) && requested >= 1
        ? Math.min(Math.floor(requested), maxBufferLength)
        : maxBufferLength;
}

export async function maybeGunzipBuffer(
    data: Uint8Array,
    maxOutputLength?: number,
    maxBufferLengthOverride?: number,
): Promise<{ tarBytes: Uint8Array; wasGzipped: boolean }> {
    if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) {
        const zlib = await import("zlib");
        const bufferMod = await import("buffer");
        const maxBufferLength = maxBufferLengthOverride ?? resolveMaxBufferLength(bufferMod?.constants);
        const appliedLimit = resolveGunzipMaxOutputLength(maxOutputLength, maxBufferLength);
        try {
            const inflated = zlib.gunzipSync(data, { maxOutputLength: appliedLimit });
            const tarBytes = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
            assertWithinBufferedCopyLimit(tarBytes.length, "decompressed download", maxOutputLength);
            return {
                tarBytes,
                wasGzipped: true,
            };
        } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === "ERR_BUFFER_TOO_LARGE") {
                const limitMiB = Math.round(appliedLimit / (1024 * 1024));
                throw new SandboxStreamError(
                    "invalid_argument",
                    `decompressed download exceeds the ${limitMiB} MiB buffered transfer limit`,
                    { max_bytes: appliedLimit },
                );
            }
            throw err;
        }
    }
    assertWithinBufferedCopyLimit(data.length, "downloaded archive", maxOutputLength);
    return { tarBytes: data, wasGzipped: false };
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
    const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
    if (subtle && typeof subtle.digest === "function") {
        const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
        const hashBuf = await subtle.digest("SHA-256", buf);
        const bytes = new Uint8Array(hashBuf);
        let hex = "";
        for (let i = 0; i < bytes.length; i++) {
            hex += bytes[i].toString(16).padStart(2, "0");
        }
        return hex;
    }
    const crypto = await import("crypto");
    return crypto.createHash("sha256").update(data).digest("hex");
}

/**
 * 64-bit FNV-1a of `data` as 16 lowercase hex characters. Not cryptographic: it is the
 * deterministic fallback where `sha256Hex` cannot run (no `crypto.subtle` on an insecure
 * browser origin), so the same input still gives the same output.
 */
export function fnv1a64Hex(data: Uint8Array): string {
    // The 64-bit state lives in four 16-bit limbs, least significant first, so every product
    // stays exact in a double. Offset basis 0xcbf29ce484222325, prime 0x100000001b3 (2^40 + 0x1b3).
    let h0 = 0x2325;
    let h1 = 0x8422;
    let h2 = 0x9ce4;
    let h3 = 0xcbf2;
    for (let i = 0; i < data.length; i++) {
        h0 ^= data[i];
        const t0 = h0 * 0x1b3;
        const t1 = h1 * 0x1b3 + (t0 >>> 16);
        const t2 = h2 * 0x1b3 + h0 * 0x100 + (t1 >>> 16);
        const t3 = h3 * 0x1b3 + h1 * 0x100 + (t2 >>> 16);
        h0 = t0 & 0xffff;
        h1 = t1 & 0xffff;
        h2 = t2 & 0xffff;
        h3 = t3 & 0xffff;
    }
    return [h3, h2, h1, h0].map((limb) => limb.toString(16).padStart(4, "0")).join("");
}

/**
 * Maximum total uncompressed payload size supported by buffered `cpTo` /
 * `cpFrom` / `Volume.putFile` transfers (512 MiB). Inputs larger than this are
 * refused upfront with a clear `invalid_argument` error before reading into
 * memory.
 */
export const MAX_BUFFERED_COPY_BYTES: number = 512 * 1024 * 1024;

export function assertWithinBufferedCopyLimit(
    sizeBytes: number,
    label: string,
    maxBytes: number = MAX_BUFFERED_COPY_BYTES,
): void {
    if (sizeBytes > maxBytes) {
        const limitMiB = Math.round(maxBytes / (1024 * 1024));
        const actualMiB = (sizeBytes / (1024 * 1024)).toFixed(1);
        throw new SandboxStreamError(
            "invalid_argument",
            `${label} (${actualMiB} MiB) exceeds the ${limitMiB} MiB buffered transfer limit`,
            { size_bytes: sizeBytes, max_bytes: maxBytes },
        );
    }
}

export async function packLocalPathToTar(
    localPath: string,
    arcname: string,
    options?: { deterministic?: boolean; maxBytes?: number },
): Promise<Uint8Array> {
    const fs = await import("fs/promises");
    const path = await import("path");
    const deterministic = options?.deterministic ?? false;
    const maxBytes = options?.maxBytes ?? MAX_BUFFERED_COPY_BYTES;
    let totalBytes = 0;
    const entries: TarEntryInput[] = [];

    async function walk(fullPath: string, entryArc: string): Promise<void> {
        const st = await fs.lstat(fullPath);
        const mtime = deterministic ? 0 : Math.floor(st.mtimeMs / 1000);
        if (st.isDirectory()) {
            if (entryArc !== ".") {
                entries.push({
                    name: entryArc,
                    type: "dir",
                    mode: st.mode & 0o777,
                    mtime,
                });
            }
            const children = (await fs.readdir(fullPath)).sort();
            for (const child of children) {
                const childPath = path.join(fullPath, child);
                const childArc = entryArc === "." ? child : `${entryArc}/${child}`;
                await walk(childPath, childArc);
            }
        } else if (st.isFile()) {
            totalBytes += st.size;
            assertWithinBufferedCopyLimit(totalBytes, `copy input ${JSON.stringify(fullPath)}`, maxBytes);
            const content = await fs.readFile(fullPath);
            entries.push({
                name: entryArc,
                type: "file",
                mode: st.mode & 0o777,
                mtime,
                data: new Uint8Array(content.buffer, content.byteOffset, content.byteLength),
            });
        } else if (st.isSymbolicLink()) {
            const linkTarget = await fs.readlink(fullPath);
            entries.push({
                name: entryArc,
                type: "symlink",
                mode: 0o777,
                mtime,
                linkname: linkTarget,
            });
        }
    }

    await walk(localPath, arcname);
    return encodeTarArchive(entries);
}

export function normalizePosixPath(p: string): string {
    const isAbs = p.startsWith("/");
    const parts = p.split("/");
    const stack: string[] = [];
    for (const part of parts) {
        if (!part || part === ".") {
            continue;
        }
        if (part === "..") {
            if (stack.length > 0 && stack[stack.length - 1] !== "..") {
                stack.pop();
            } else if (!isAbs) {
                stack.push("..");
            }
        } else {
            stack.push(part);
        }
    }
    const joined = stack.join("/");
    if (isAbs) {
        return `/${joined}`;
    }
    return joined || ".";
}

export function validateRemotePath(remote: string): string {
    if (!remote?.startsWith("/")) {
        throw new Error("remote path must be absolute");
    }
    if (remote.split("/").includes("..")) {
        throw new Error("remote path must not contain '..'");
    }
    const clean = normalizePosixPath(remote);
    if (clean.startsWith("//")) {
        return `/${clean.replace(/^\/+/, "")}`;
    }
    return clean;
}

export function localTarMemberName(entry: string, base: string, targetName: string): string {
    if (entry.startsWith("/")) {
        throw new SandboxStreamError("invalid_argument", `unsafe archive member ${JSON.stringify(entry)}`);
    }
    const clean = normalizePosixPath(entry);
    if (clean.split("/").includes("..")) {
        throw new SandboxStreamError("invalid_argument", `unsafe archive member ${JSON.stringify(entry)}`);
    }
    if (base === ".") {
        if (clean === ".") {
            return targetName;
        }
        return targetName === "." ? clean : `${targetName}/${clean}`;
    }
    if (clean === base) {
        return targetName;
    }
    const prefix = `${base}/`;
    if (clean.startsWith(prefix)) {
        return `${targetName}${clean.slice(base.length)}`;
    }
    throw new SandboxStreamError(
        "invalid_argument",
        `archive member ${JSON.stringify(entry)} is outside ${JSON.stringify(base)}`,
    );
}

export async function resolveLocalCopyTarget(
    localPath: string,
    base: string,
): Promise<{ destDir: string; targetName: string }> {
    const fs = await import("fs/promises");
    const path = await import("path");
    const sep = path.sep;
    try {
        const st = await fs.stat(localPath);
        if (st.isDirectory()) {
            return { destDir: localPath, targetName: base === "." ? "." : base };
        }
        if (localPath.endsWith("/") || localPath.endsWith(sep)) {
            throw new Error(`${localPath} is not a directory`);
        }
        const absLocal = path.resolve(localPath);
        return { destDir: path.dirname(absLocal), targetName: path.basename(absLocal) };
    } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
            throw err;
        }
        const bname = path.basename(localPath);
        if (localPath.endsWith("/") || localPath.endsWith(sep) || bname === "." || bname === "..") {
            throw new Error(`${localPath} is not a directory`);
        }
        const parent = path.dirname(localPath) || ".";
        const pst = await fs.stat(parent);
        if (!pst.isDirectory()) {
            throw new Error(`${localPath}: its parent ${parent} is not a directory`);
        }
        return { destDir: parent, targetName: bname };
    }
}

const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³]) *(?:\.|$)/i;

export function assertSafeWindowsPathPart(part: string, relPosix: string): void {
    if (
        part.includes("\\") ||
        part.includes(":") ||
        WINDOWS_RESERVED_DEVICE_RE.test(part) ||
        part.endsWith(" ") ||
        part.endsWith(".")
    ) {
        throw new SandboxStreamError("invalid_argument", `unsafe archive path ${JSON.stringify(relPosix)}`);
    }
}

export async function extractTarToLocal(
    tarBytes: Uint8Array,
    destDir: string,
    base: string,
    targetName: string,
    onMember?: (relPath: string) => void,
): Promise<void> {
    const fs = await import("fs/promises");
    const fsSync = await import("fs");
    const path = await import("path");

    const destRoot = path.resolve(destDir);
    const entries = decodeTarArchive(tarBytes);
    const pendingDirs: Array<{ dirPath: string; mode: number; mtime: number }> = [];
    const pendingSymlinks: Array<{ target: string; linkname: string }> = [];

    const oNoFollow = fsSync.constants.O_NOFOLLOW ?? 0;
    const openFlags = fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | oNoFollow;

    function validateParts(relPosix: string): string[] {
        if (relPosix === ".") {
            return [];
        }
        const parts = relPosix.split("/").filter((p) => p && p !== ".");
        if (parts.includes("..")) {
            throw new SandboxStreamError("invalid_argument", `unsafe archive path ${JSON.stringify(relPosix)}`);
        }
        if (path.sep === "\\") {
            for (const part of parts) {
                assertSafeWindowsPathPart(part, relPosix);
            }
        }
        return parts;
    }

    function checkContainment(root: string, cur: string, relPosix: string): void {
        const rel = path.relative(root, cur);
        if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
            throw new SandboxStreamError("invalid_argument", `unsafe archive path ${JSON.stringify(relPosix)}`);
        }
    }

    async function prevalidatePath(root: string, relPosix: string): Promise<string> {
        const parts = validateParts(relPosix);
        let cur = root;
        for (let i = 0; i < parts.length; i++) {
            cur = path.join(cur, parts[i]);
            checkContainment(root, cur, relPosix);
            if (i < parts.length - 1) {
                try {
                    const st = await fs.lstat(cur);
                    if (!st.isDirectory()) {
                        throw new SandboxStreamError(
                            "invalid_argument",
                            `cannot traverse non-directory ${JSON.stringify(cur)}`,
                        );
                    }
                } catch (err) {
                    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
                        // Missing intermediate dir will be created during extraction; validate remaining parts statically.
                        for (let j = i + 1; j < parts.length; j++) {
                            cur = path.join(cur, parts[j]);
                            checkContainment(root, cur, relPosix);
                        }
                        return cur;
                    }
                    throw err;
                }
            }
        }
        return cur;
    }

    async function replaceNonDir(targetPath: string): Promise<void> {
        try {
            const st = await fs.lstat(targetPath);
            if (st.isDirectory()) {
                throw new SandboxStreamError("invalid_argument", `${targetPath} is a directory`);
            }
            await fs.unlink(targetPath);
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
                return;
            }
            throw err;
        }
    }

    async function mkdirOver(targetPath: string): Promise<void> {
        try {
            await fs.mkdir(targetPath, { mode: 0o700 });
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
                throw err;
            }
            const st = await fs.lstat(targetPath);
            if (!st.isDirectory()) {
                throw new SandboxStreamError("invalid_argument", `${targetPath} exists and is not a directory`);
            }
        }
    }

    async function safeJoin(root: string, relPosix: string): Promise<string> {
        const parts = validateParts(relPosix);
        let cur = root;
        for (let i = 0; i < parts.length; i++) {
            cur = path.join(cur, parts[i]);
            checkContainment(root, cur, relPosix);
            if (i < parts.length - 1) {
                try {
                    const st = await fs.lstat(cur);
                    if (!st.isDirectory()) {
                        throw new SandboxStreamError(
                            "invalid_argument",
                            `cannot traverse non-directory ${JSON.stringify(cur)}`,
                        );
                    }
                } catch (err) {
                    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
                        await fs.mkdir(cur, { mode: 0o700 });
                    } else {
                        throw err;
                    }
                }
            }
        }
        return cur;
    }

    // Pre-validate all member names, paths, existing parent directories, target
    // type conflicts (both on-disk and archive-internal), and hardlink sources
    // before writing anything to disk.
    const validated: Array<{ member: (typeof entries)[number]; local: string; linkLocal?: string }> = [];
    const plannedRegularFiles = new Set<string>();
    const plannedNonFiles = new Set<string>();
    const plannedNonDirs = new Set<string>();
    const plannedDirs = new Set<string>();
    const assertAndRecordPlannedAncestors = (relPosix: string): void => {
        if (relPosix === ".") {
            return;
        }
        const parts = relPosix.split("/").filter((p) => p && p !== ".");
        for (let i = 0; i < parts.length - 1; i++) {
            const ancestor = parts.slice(0, i + 1).join("/");
            if (plannedNonDirs.has(ancestor)) {
                throw new SandboxStreamError(
                    "invalid_argument",
                    `cannot traverse non-directory ${JSON.stringify(ancestor)}`,
                );
            }
            plannedDirs.add(ancestor);
        }
    };
    const assertNoPlannedNonDirAncestor = (relPosix: string): void => {
        if (relPosix === ".") {
            return;
        }
        const parts = relPosix.split("/").filter((p) => p && p !== ".");
        for (let i = 0; i < parts.length - 1; i++) {
            const ancestor = parts.slice(0, i + 1).join("/");
            if (plannedNonDirs.has(ancestor)) {
                throw new SandboxStreamError(
                    "invalid_argument",
                    `cannot traverse non-directory ${JSON.stringify(ancestor)}`,
                );
            }
        }
    };
    for (const member of entries) {
        const local = localTarMemberName(member.name, base, targetName);
        if (local === targetName && member.type !== "file" && member.type !== "dir") {
            throw new SandboxStreamError(
                "invalid_argument",
                `refused ${JSON.stringify(member.name)}: the copy's top is not a file or a directory`,
            );
        }
        assertAndRecordPlannedAncestors(local);
        const resolvedTarget = await prevalidatePath(destRoot, local);
        // Check archive-internal directory vs non-directory conflicts before mutating disk.
        if (member.type === "dir" && plannedNonDirs.has(local)) {
            throw new SandboxStreamError("invalid_argument", `${resolvedTarget} exists and is not a directory`);
        }
        if (member.type !== "dir" && plannedDirs.has(local)) {
            throw new SandboxStreamError("invalid_argument", `${resolvedTarget} is a directory`);
        }
        // Check existing on-disk leaf type conflicts before mutating disk.
        try {
            const existing = await fs.lstat(resolvedTarget);
            if (member.type === "dir" && !existing.isDirectory()) {
                throw new SandboxStreamError("invalid_argument", `${resolvedTarget} exists and is not a directory`);
            }
            if (member.type !== "dir" && existing.isDirectory()) {
                throw new SandboxStreamError("invalid_argument", `${resolvedTarget} is a directory`);
            }
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
                throw err;
            }
        }

        let linkLocal: string | undefined;
        if (member.type === "hardlink") {
            linkLocal = localTarMemberName(member.linkname, base, targetName);
            if (targetName !== "." && linkLocal === targetName) {
                throw new SandboxStreamError(
                    "invalid_argument",
                    `refused ${JSON.stringify(member.name)}: a hard link to the copy's top`,
                );
            }
            assertNoPlannedNonDirAncestor(linkLocal);
            const resolvedLinkSrc = await prevalidatePath(destRoot, linkLocal);
            if (plannedNonFiles.has(linkLocal)) {
                throw new SandboxStreamError(
                    "invalid_argument",
                    `refused ${JSON.stringify(member.name)}: a hard link to a non-regular file`,
                );
            }
            if (!plannedRegularFiles.has(linkLocal)) {
                try {
                    const srcSt = await fs.lstat(resolvedLinkSrc);
                    if (!srcSt.isFile()) {
                        throw new SandboxStreamError(
                            "invalid_argument",
                            `refused ${JSON.stringify(member.name)}: a hard link to a non-regular file`,
                        );
                    }
                } catch (err) {
                    if (err instanceof SandboxStreamError) {
                        throw err;
                    }
                    throw new SandboxStreamError(
                        "invalid_argument",
                        `refused ${JSON.stringify(member.name)}: hard link source ${JSON.stringify(linkLocal)} does not exist`,
                    );
                }
            }
            plannedRegularFiles.add(local);
            plannedNonDirs.add(local);
        } else if (member.type === "file") {
            plannedRegularFiles.add(local);
            plannedNonFiles.delete(local);
            plannedNonDirs.add(local);
        } else if (member.type === "dir") {
            plannedDirs.add(local);
            plannedNonFiles.add(local);
            plannedRegularFiles.delete(local);
        } else {
            plannedNonFiles.add(local);
            plannedRegularFiles.delete(local);
            plannedNonDirs.add(local);
        }
        validated.push({ member, local, linkLocal });
    }

    for (const { member, local, linkLocal } of validated) {
        if (onMember) {
            onMember(local);
        }
        const target = await safeJoin(destRoot, local);
        const mode = member.mode & 0o777;
        const mtime = member.mtime;

        if (member.type === "dir") {
            await mkdirOver(target);
            if (local !== ".") {
                pendingDirs.push({ dirPath: target, mode, mtime });
            }
        } else if (member.type === "file") {
            await replaceNonDir(target);
            const handle = await fs.open(target, openFlags, mode || 0o644);
            try {
                if (member.data.length > 0) {
                    await handle.writeFile(member.data);
                }
            } catch (err) {
                await handle.close().catch(() => {});
                await fs.unlink(target).catch(() => {});
                throw err;
            }
            await handle.close();
            if (mtime > 0) {
                await fs.utimes(target, mtime, mtime).catch(() => {});
            }
        } else if (member.type === "symlink") {
            pendingSymlinks.push({ target, linkname: member.linkname });
        } else if (member.type === "hardlink") {
            const linkSrc = await safeJoin(destRoot, linkLocal as string);
            const srcSt = await fs.lstat(linkSrc);
            if (!srcSt.isFile()) {
                throw new SandboxStreamError(
                    "invalid_argument",
                    `refused ${JSON.stringify(member.name)}: a hard link to a non-regular file`,
                );
            }
            await replaceNonDir(target);
            await fs.link(linkSrc, target);
        }
    }

    for (const { target, linkname } of pendingSymlinks) {
        await replaceNonDir(target);
        await fs.symlink(linkname, target);
    }

    const mask = typeof process !== "undefined" && typeof process.umask === "function" ? process.umask() : 0o022;
    for (let i = pendingDirs.length - 1; i >= 0; i--) {
        const { dirPath, mode, mtime } = pendingDirs[i];
        await fs.chmod(dirPath, (mode || 0o755) & ~mask).catch(() => {});
        if (mtime > 0) {
            await fs.utimes(dirPath, mtime, mtime).catch(() => {});
        }
    }
}
