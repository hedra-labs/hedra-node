import { HedraClient } from "../../src/Client";
import { mockServerPool } from "../mock-server/MockServerPool";

describe("path parameter dot segments", () => {
    test.each(["", ".", "..", "%2e%2e"])("listModelJobs(%j) errors without sending a request", async (model) => {
        const server = mockServerPool.createServer();
        const fetchSpy = vi.fn(fetch);
        const client = new HedraClient({ maxRetries: 0, apiKey: "test", environment: server.baseUrl, fetch: fetchSpy });

        server
            .mockEndpoint({ once: false })
            .get("/jobs")
            .respondWith()
            .statusCode(200)
            .jsonBody({ data: [], next_cursor: null })
            .build();

        await expect(client.models.listModelJobs(model)).rejects.toThrow(/not allowed/);
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});
