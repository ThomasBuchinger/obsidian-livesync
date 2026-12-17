import http from "node:http";
import type { RestApiOptions } from "./restApiOptions";
import type { StatusProjection } from "./statusProjection";
import type { S3RequestHandler } from "./s3/s3Adapter";
import type { McpRequestHandler } from "./mcp/mcpAdapter";
import { renderHomePage } from "./homePage";

/**
 * The S3 surface of the host: the configured bucket name and the protocol
 * adapter serving it. The surface is present only when the active remote
 * configuration carries a bucket identifier; remote kinds without one (P2P,
 * direct file access) are refused at start-up and leave it undefined.
 */
export interface S3Surface {
    readonly bucket: string;
    readonly handler: S3RequestHandler;
}

export interface HostPorts {
    log(message: string, error?: unknown): void;
    statusProjection(): Promise<StatusProjection>;
    /** The amount of files which exist, shown on the home page, or null when it cannot be read. */
    fileCount(): Promise<number | null>;
    /** The S3 surface, or undefined when the host does not serve S3. */
    s3?: S3Surface;
    /** The MCP surface handler, serving the reserved path /mcp. The surface is always on. */
    mcp: McpRequestHandler;
}

export interface RestApiHost {
    start(): Promise<void>;
    stop(): Promise<void>;
}

const RESTAPI_RESERVED_PATHS = ["/", "/healthz", "/_status", "/mcp"] as const;
const RESTAPI_STOP_DRAIN_MS = 5000;

function json(response: http.ServerResponse, status: number, payload: unknown): void {
    response.statusCode = status;
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.end(JSON.stringify(payload));
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The first path segment of a raw origin-form path, percent-decoded. */
function firstPathSegment(rawPath: string): string {
    const segment = rawPath.slice(1).split("/")[0] ?? "";
    try {
        return decodeURIComponent(segment);
    } catch {
        return segment;
    }
}

export function createRestApiHost(options: RestApiOptions, ports: HostPorts): RestApiHost {
    let listening = false;
    const server = http.createServer((request, response) => {
        const method = request.method ?? "GET";
        const rawTarget = request.url ?? "/";
        const queryIndex = rawTarget.indexOf("?");
        const rawPath = queryIndex === -1 ? rawTarget : rawTarget.slice(0, queryIndex);

        // Reserved paths are matched before bucket interpretation, except when
        // the first path segment equals the configured bucket name. The
        // accepted limitation: a bucket literally named 'mcp' would swallow
        // the MCP path; no special-casing is added for it.
        const isReserved =
            RESTAPI_RESERVED_PATHS.some((reserved) => reserved === rawPath) && firstPathSegment(rawPath) !== ports.s3?.bucket;
        if (isReserved) {
            if (rawPath === "/mcp") {
                // The MCP surface serves the reserved path. Every method is
                // delegated to the MCP handler, which serves POST and refuses
                // the other methods itself with 405.
                void ports.mcp.handle(request, response).catch((error) => {
                    ports.log("The MCP handler failed while serving a request.", error);
                    if (!response.headersSent) {
                        response.statusCode = 500;
                    }
                    response.end();
                });
                return;
            }
            if (method !== "GET") {
                response.setHeader("allow", "GET");
                json(response, 405, { error: `${method} is not supported on ${rawPath}` });
                return;
            }
            if (rawPath === "/healthz") {
                response.statusCode = 200;
                response.end();
                return;
            }
            if (rawPath === "/") {
                // The home page: the endpoint follows the Host header the client
                // used, falling back to the bind address.
                const endpoint = `http://${request.headers.host ?? `${options.host}:${options.port}`}`;
                Promise.all([ports.statusProjection(), ports.fileCount()])
                    .then(([projection, fileCount]) => {
                        response.statusCode = 200;
                        response.setHeader("content-type", "text/html; charset=utf-8");
                        response.end(renderHomePage({ status: projection, fileCount, endpoint, bucket: ports.s3?.bucket }));
                    })
                    .catch((error) => {
                        ports.log("Failed to build the home page.", error);
                        if (!response.headersSent) {
                            response.statusCode = 500;
                            response.setHeader("content-type", "text/plain; charset=utf-8");
                            response.end("The home page is temporarily unavailable.");
                        } else {
                            response.end();
                        }
                    });
                return;
            }
            ports
                .statusProjection()
                .then((projection) => {
                    json(response, 200, projection);
                })
                .catch((error) => {
                    ports.log("Failed to build the status projection.", error);
                    if (!response.headersSent) {
                        json(response, 500, { error: "Status is temporarily unavailable." });
                    } else {
                        response.end();
                    }
                });
            return;
        }
        if (ports.s3 === undefined) {
            // S3 is not served: plain errors, never S3 error documents.
            response.statusCode = 404;
            response.end();
            return;
        }
        void ports.s3.handler.handle(request, response).catch((error) => {
            ports.log("The S3 adapter failed while serving a request.", error);
            if (!response.headersSent) {
                response.statusCode = 500;
            }
            response.end();
        });
    });
    server.on("error", (error) => ports.log(`The host reporting an error while serving: ${String(error)}`));

    return {
        async start(): Promise<void> {
            if (listening) {
                throw new Error("The host is already listening.");
            }
            listening = true;
            await new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(options.port, options.host, () => resolve());
            });
        },
        async stop(): Promise<void> {
            const drained = new Promise<void>((resolve) => {
                server.close(() => resolve());
            });
            await Promise.race([
                drained,
                delay(RESTAPI_STOP_DRAIN_MS).then(() => {
                    server.closeAllConnections();
                }),
            ]);
            await drained;
        },
    };
}