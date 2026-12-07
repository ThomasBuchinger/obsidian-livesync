/**
 * One classified result of the connection probe, expressed in this module's
 * own vocabulary so that the check does not depend on the core's open-ended
 * probe result type.
 */
export type RemoteProbeAttempt =
    | { readonly status: "reachable" }
    | { readonly status: "unsupported" }
    | { readonly status: "unreachable"; readonly reason?: unknown }
    | { readonly status: "failed"; readonly error: unknown };

export interface RemoteProbePort {
    /** Run the core's connection probe once, classified for this check. */
    probe(): Promise<RemoteProbeAttempt>;
    /** Report one diagnostic line, with an optional detail. */
    report(message: string, detail?: unknown): void;
}

const UNREACHABLE_MESSAGE =
    "The configured remote could not be reached. Inspect the remote address, credentials, and network, and let the orchestrator restart restapi afterwards.";

/**
 * Probe the configured remote before serving anything.
 *
 * It answers with an actionable failure message, or with undefined when the
 * remote is reachable. A probe which throws is reported and classified like
 * an explicit probe failure.
 */
export async function runRemoteProbe(port: RemoteProbePort): Promise<string | undefined> {
    try {
        const attempt = await port.probe();
        if (attempt.status === "reachable") {
            return undefined;
        }
        if (attempt.status === "unsupported") {
            return "The configured remote type does not provide a connection check. The remote may not be configured completely.";
        }
        if (attempt.status === "unreachable") {
            if (attempt.reason !== undefined) {
                port.report("[Error] The remote rejected the connection:", attempt.reason);
            }
            return UNREACHABLE_MESSAGE;
        }
        port.report("[Error] The connection probe failed:", attempt.error);
        return UNREACHABLE_MESSAGE;
    } catch (error) {
        port.report("[Error] The connection probe failed:", error);
        return UNREACHABLE_MESSAGE;
    }
}
