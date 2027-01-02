import { encodePathParam } from "../../src/core/url/index";

describe("encodePathParam", () => {
    it("encodes ordinary values", () => {
        expect(encodePathParam("model")).toBe("model");
        expect(encodePathParam("a/b c")).toBe("a%2Fb%20c");
        expect(encodePathParam("...")).toBe("...");
        expect(encodePathParam("a..")).toBe("a..");
        expect(encodePathParam("../x")).toBe("..%2Fx");
        expect(encodePathParam(42)).toBe("42");
        expect(encodePathParam(true)).toBe("true");
        expect(encodePathParam(null)).toBe("null");
        expect(encodePathParam(undefined)).toBe("undefined");
    });

    it.each(["", ".", "..", "%2e", "%2E", "%2e%2e", "%2E%2e", ".%2e", "%2e."])("rejects unsafe segment %j", (value) => {
        expect(() => encodePathParam(value)).toThrow(/not allowed/);
    });

    it("rejects objects whose string form is a dot segment", () => {
        expect(() => encodePathParam({ toString: () => ".." })).toThrow(/not allowed/);
    });

    it("does not throw on malformed percent-encoding", () => {
        expect(encodePathParam("%")).toBe("%25");
    });
});
