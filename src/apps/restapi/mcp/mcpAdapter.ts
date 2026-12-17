import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Gateway } from "@/apps/restapi/s3/gateway";
import { verifyBearerAuthorization } from "./bearerVerification";
import type { McpPathPermissions } from "./mcpPolicy";
import { createMcpToolServer } from "./mcpTools";

/**
 * The MCP wire adapter: the bearer check, the body cap, and the stateless
 * Streamable HTTP transport mounted at the reserved path. It is straight-line
 * wiring and holds no policy — the bearer comparison is a tested pure function
 * (bearerVerification), and every semantic decision comes from the tool layer
 * (mcpTools) or the gateway.
 *
 * The surface is stateless: every request gets a fresh transport and server,
 * no session state is held between requests, and responses are plain JSON
 * rather than server-sent events. GET and DELETE are not offered — there is no
 * server-initiated stream and no session to terminate — so they are refused
 * with 405 before the transport handoff.
 */

export interface McpAdapterOptions {
    readonly gateway: Gateway;
    readonly permissions: McpPathPermissions;
    /** The frontend password presented as the bearer token. Never logged. */
    readonly password: string;
    /** The request body cap, in bytes; the same variable and meaning as the S3 surface. */
    readonly maxBodySize: number;
    log(message: string, error?: unknown): void;
}

export interface McpRequestHandler {
    handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void>;
}

function jsonError(response: http.ServerResponse, status: number, message: string): void {
    response.statusCode = status;
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

async function handleRequest(options: McpAdapterOptions, request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    // The bearer token is the frontend password; the comparison is the tested
    // pure function. The raw secret travels on every request, so the surface
    // requires TLS termination or a trusted network — an operational
    // requirement, not a code feature.
    const verification = verifyBearerAuthorization(request.headers.authorization, options.password);
    if (!verification.ok) {
        response.setHeader("www-authenticate", "Bearer realm=\"restapi-mcp\"");
        jsonError(response, 401, verification.message);
        return;
    }

    if (request.method !== "POST") {
        response.setHeader("allow", "POST");
        jsonError(response, 405, `The method ${request.method ?? "unknown"} is not supported on /mcp; the MCP surface admits POST only.`);
        return;
    }

    // The body cap is checked before the transport handoff, so an oversized
    // request is refused without reading its body. The transport enforces the
    // same cap for requests which carry no Content-Length.
    const contentLength = Number.parseInt(request.headers["content-length"] ?? "", 10);
    if (Number.isFinite(contentLength) && contentLength > options.maxBodySize) {
        jsonError(response, 413, "The request body exceeds the configured body-size cap.");
        return;
    }

    // Stateless Streamable HTTP: a fresh transport and server per request, so
    // no message-id collisions between clients and no session state to leak.
    const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: options.maxBodySize,
    });
    transport.onerror = (error) => options.log("The MCP transport reported an error.", error);
    response.on("close", () => {
        void transport.close();
    });
    const server = createMcpToolServer({ gateway: options.gateway, permissions: options.permissions });
    await server.connect(transport);
    await transport.handleRequest(request, response);
}

export function createMcpAdapter(options: McpAdapterOptions): McpRequestHandler {
    return {
        handle: (request, response) => handleRequest(options, request, response),
    };
}