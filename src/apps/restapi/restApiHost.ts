import http from "node:http";
import type { RestApiOptions } from "./restApiOptions";
import type { StatusProjection } from "./statusProjection";

export interface HostPorts {
    log(message: string, error?: unknown): void;
    statusProjection(): Promise<StatusProjection>;
}

export interface RestApiHost {
    start(): Promise<void>;
    stop(): Promise<void>;
}

const RESTAPI_RESERVED_PATHS = ["/healthz", "/_status"] as const;
const RESTAPI_STOP_DRAIN_MS = 5000;

function json(response: http.ServerResponse, status: number, payload: unknown): void {
    response.statusCode = status;
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.end(JSON.stringify(payload));
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createRestApiHost(options: RestApiOptions, ports: HostPorts): RestApiHost {
    let listening = false;
    const server = http.createServer((request, response) => {
        const method = request.method ?? "GET";
        const url = new URL(request.url ?? "/", "http://restapi.invalid");
        const path = url.pathname;
        if (method !== "GET") {
            response.setHeader("allow", "GET");
            json(response, 405, { error: `${method} is not supported on ${path}` });
            return;
        }
        if (!RESTAPI_RESERVED_PATHS.some((reserved) => reserved === path)) {
            response.statusCode = 404;
            response.end();
            return;
        }
        if (path === "/healthz") {
            response.statusCode = 200;
            response.end();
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
