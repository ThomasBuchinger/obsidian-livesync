import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOG_LEVEL_NOTICE } from "octagonal-wheels/common/logger";
import { createRestApiHost, type HostPorts, type RestApiHost, type S3Surface } from "./restApiHost";
import type { McpRequestHandler } from "./mcp/mcpAdapter";
import type { RestApiOptions } from "./restApiOptions";
import type { StatusProjection } from "./statusProjection";

/**
 * The host's routing over a real HTTP server: the root path serves the home
 * page, the reserved paths keep their answers, the MCP path reaches the MCP
 * surface for every method, and every other path reaches the S3 surface.
 */

const STATUS: StatusProjection = {
    remoteLocked: false,
    deviceAccepted: true,
    remoteEstimatedSize: 12345,
    coverage: { lastOutcome: "completed", upToDate: true },
};

function optionsFor(port: number): RestApiOptions {
    return {
        databasePath: "/tmp/restapi-host-unit-database",
        settingsPath: undefined,
        host: "127.0.0.1",
        port,
        logLevel: LOG_LEVEL_NOTICE,
        setupUri: undefined,
        setupPassphrase: undefined,
        deviceName: "restapi-host-unit",
        nodeId: "restapi-host-unit-node",
        firstBootAutoAcceptDevice: false,
        username: "host-unit-user",
        password: "host-unit-secret",
        maxBodySize: 1024,
        mcpWhitelistRead: undefined,
        mcpWhitelistWrite: undefined,
    };
}

function portsFor(overrides: Partial<HostPorts> = {}): HostPorts {
    return {
        log: vi.fn(),
        statusProjection: vi.fn(async () => STATUS),
        fileCount: vi.fn(async () => 42),
        mcp: mcpHandlerFor(),
        ...overrides,
    };
}

interface RecordedS3Surface extends S3Surface {
    readonly requests: string[];
}

function s3SurfaceFor(): RecordedS3Surface {
    const requests: string[] = [];
    return {
        bucket: "unit-bucket",
        handler: {
            handle: async (request, response) => {
                requests.push(request.url ?? "");
                response.statusCode = 200;
                response.end("s3-surface");
            },
        },
        requests,
    };
}

interface RecordedMcpSurface extends McpRequestHandler {
    readonly requests: string[];
    readonly methods: string[];
}

function mcpHandlerFor(): RecordedMcpSurface {
    const requests: string[] = [];
    const methods: string[] = [];
    return {
        requests,
        methods,
        handle: async (request, response) => {
            requests.push(request.url ?? "");
            methods.push(request.method ?? "");
            response.statusCode = 200;
            response.end("mcp-surface");
        },
    };
}

/** A port the operating system reports as free, for the host to bind. */
async function reserveFreePort(): Promise<number> {
    return await new Promise<number>((resolve, reject) => {
        const probe = net.createServer();
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", () => {
            const address = probe.address();
            if (address === null || typeof address === "string") {
                probe.close();
                reject(new Error("The probe did not receive a TCP address."));
                return;
            }
            const { port } = address;
            probe.close(() => resolve(port));
        });
    });
}

describe("createRestApiHost routing", () => {
    let host: RestApiHost | undefined;
    let port: number;

    beforeEach(async () => {
        port = await reserveFreePort();
    });

    afterEach(async () => {
        await host?.stop();
        host = undefined;
        vi.restoreAllMocks();
    });

    it("serves the home page at the root path", async () => {
        host = createRestApiHost(optionsFor(port), portsFor({ s3: s3SurfaceFor() }));
        await host.start();

        const response = await fetch(`http://127.0.0.1:${port}/`);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
        const body = await response.text();
        expect(body).toContain("<title>Self-hosted LiveSync restapi</title>");
        expect(body).toContain("Remote locked: no");
        expect(body).toContain("Device accepted: yes");
        expect(body).toContain("Last replication: completed");
        expect(body).toContain("42 files exist in the synchronised vault.");
        expect(body).toContain("The S3 file API of this instance serves the bucket 'unit-bucket'.");
        expect(body).toContain(`http://127.0.0.1:${port}/unit-bucket/key`);
        expect(body).not.toContain("<style");
        expect(body).not.toContain("<script");
    });

    it("refuses a non-GET request on the root path", async () => {
        host = createRestApiHost(optionsFor(port), portsFor());
        await host.start();

        const response = await fetch(`http://127.0.0.1:${port}/`, { method: "POST" });
        expect(response.status).toBe(405);
        expect(response.headers.get("allow")).toBe("GET");
    });

    it("reports an unreadable file count and the disabled S3 file API on the home page", async () => {
        host = createRestApiHost(optionsFor(port), portsFor({ fileCount: vi.fn(async () => null) }));
        await host.start();

        const body = await fetch(`http://127.0.0.1:${port}/`).then((response) => response.text());
        expect(body).toContain("The file count is unavailable.");
        expect(body).toContain("the S3 file API is disabled for this instance");

        // Without an S3 surface, non-reserved paths answer plain errors.
        const other = await fetch(`http://127.0.0.1:${port}/anything`);
        expect(other.status).toBe(404);
    });

    it("answers 500 when the home page data cannot be built", async () => {
        const ports = portsFor({
            fileCount: vi.fn(async (): Promise<number | null> => {
                throw new Error("the database is unreadable");
            }),
        });
        host = createRestApiHost(optionsFor(port), ports);
        await host.start();

        const response = await fetch(`http://127.0.0.1:${port}/`);
        expect(response.status).toBe(500);
        expect(await response.text()).toBe("The home page is temporarily unavailable.");
        expect(ports.log).toHaveBeenCalledOnce();
    });

    it("keeps the liveness probe and the status endpoint", async () => {
        host = createRestApiHost(optionsFor(port), portsFor());
        await host.start();

        const healthz = await fetch(`http://127.0.0.1:${port}/healthz`);
        expect(healthz.status).toBe(200);
        expect(await healthz.text()).toBe("");

        const status = await fetch(`http://127.0.0.1:${port}/_status`);
        expect(status.status).toBe(200);
        expect(await status.json()).toStrictEqual(STATUS);
    });

    it("routes non-reserved paths to the S3 surface", async () => {
        const surface = s3SurfaceFor();
        host = createRestApiHost(optionsFor(port), portsFor({ s3: surface }));
        await host.start();

        const response = await fetch(`http://127.0.0.1:${port}/unit-bucket/note.md`);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("s3-surface");
        expect(surface.requests).toStrictEqual(["/unit-bucket/note.md"]);
    });

    it("routes the MCP path to the MCP surface for every method", async () => {
        const mcp = mcpHandlerFor();
        host = createRestApiHost(optionsFor(port), portsFor({ s3: s3SurfaceFor(), mcp }));
        await host.start();

        // The host delegates every method to the MCP handler, which serves
        // POST and refuses the other methods itself.
        const post = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", body: "{}" });
        expect(post.status).toBe(200);
        expect(await post.text()).toBe("mcp-surface");

        const get = await fetch(`http://127.0.0.1:${port}/mcp`);
        expect(get.status).toBe(200);
        expect(mcp.methods).toStrictEqual(["POST", "GET"]);
        expect(mcp.requests).toStrictEqual(["/mcp", "/mcp"]);
    });

    it("routes the MCP path even when no S3 surface is served", async () => {
        const mcp = mcpHandlerFor();
        host = createRestApiHost(optionsFor(port), portsFor({ mcp }));
        await host.start();

        // The MCP surface has no bucket concept, so it is served whatever the
        // remote kind; the reserved path reaches it even without S3.
        const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", body: "{}" });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("mcp-surface");
        expect(mcp.requests).toStrictEqual(["/mcp"]);
    });

    it("answers 500 when the MCP handler fails", async () => {
        const mcp: McpRequestHandler = {
            handle: async () => {
                throw new Error("the MCP surface is unavailable");
            },
        };
        const ports = portsFor({ mcp });
        host = createRestApiHost(optionsFor(port), ports);
        await host.start();

        const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", body: "{}" });
        expect(response.status).toBe(500);
        expect(ports.log).toHaveBeenCalledOnce();
    });

    it("defers the MCP path to bucket interpretation when the bucket is named mcp, the accepted limitation", async () => {
        // The reserved-path matcher defers to bucket interpretation when the
        // first path segment equals the configured bucket name; no
        // special-casing is added for a bucket named 'mcp'.
        const surface = s3SurfaceFor();
        host = createRestApiHost(optionsFor(port), portsFor({ s3: { bucket: "mcp", handler: surface.handler }, mcp: mcpHandlerFor() }));
        await host.start();

        const response = await fetch(`http://127.0.0.1:${port}/mcp`);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("s3-surface");
        expect(surface.requests).toStrictEqual(["/mcp"]);
    });
});