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
    assertNotDotSegment(String(param));
    return encodeURIComponent(param as string | number | boolean);
}

// The WHATWG URL parser collapses "." and ".." path segments (including
// percent-encoded forms such as "%2e%2e"), so such a value would redirect the
// request to a different endpoint instead of being sent as a literal ID.
function assertNotDotSegment(value: string): void {
    if (isDotSegment(value)) {
        throw new Error(`Invalid path parameter ${JSON.stringify(value)}: "." and ".." are not allowed`);
    }
}

function isDotSegment(value: string): boolean {
    if (value === "." || value === "..") {
        return true;
    }
    let decoded: string;
    try {
        decoded = decodeURIComponent(value);
    } catch {
        return false;
    }
    return decoded === "." || decoded === "..";
}
