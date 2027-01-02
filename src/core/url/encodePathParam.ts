export function encodePathParam(param: unknown): string {
    if (param === null) {
        return "null";
    }
    const typeofParam = typeof param;
    switch (typeofParam) {
        case "undefined":
            return "undefined";
        case "string":
        case "number":
        case "boolean":
            break;
        default:
            param = String(param);
            break;
    }
    if (isUnsafeSegment(String(param))) {
        throw new Error(`Invalid path parameter ${JSON.stringify(param)}: "", "." and ".." are not allowed`);
    }
    return encodeURIComponent(param as string | number | boolean);
}

// new URL() collapses "." and ".." segments and keeps "" as an empty segment, so each could send the request to
// another endpoint. Values that percent-decode to one are rejected too, in case a proxy or server decodes twice.
const UNSAFE_SEGMENTS: ReadonlySet<string> = new Set(["", ".", ".."]);

function isUnsafeSegment(value: string): boolean {
    if (UNSAFE_SEGMENTS.has(value)) {
        return true;
    }
    try {
        return UNSAFE_SEGMENTS.has(decodeURIComponent(value));
    } catch {
        return false;
    }
}
