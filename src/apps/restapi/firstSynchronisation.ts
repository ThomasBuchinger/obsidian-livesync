import { CENTRAL_COMPATIBILITY_REJECTION_REASONS } from "@vrtmrz/livesync-commonlib/replication";
import { RESTAPI_ENVIRONMENT_VARIABLES, RESTAPI_FLAG_NAMES } from "./restApiOptions";

/**
 * One classified unattended synchronisation attempt, expressed in this
 * module's own vocabulary so that the check does not depend on the core's
 * open-ended outcome type.
 */
export type FirstSynchronisationAttempt =
    | { readonly status: "completed" }
    | { readonly status: "cancelled" }
    | { readonly status: "partial" }
    | { readonly status: "failed"; readonly rejectionReason?: string }
    | { readonly status: "blocked"; readonly reason: string };

export interface FirstSynchronisationPort {
    /** Run the core's unattended replication once, classified for this check. */
    attempt(): Promise<FirstSynchronisationAttempt>;
    /** Call the core's existing mark-resolved action for this node. */
    acceptDevice(): Promise<unknown>;
    /** Report one diagnostic line, with an optional detail. */
    report(message: string, detail?: unknown): void;
    /** Report the detail of the most recent failed attempt. */
    reportFailureDetail(): void;
}

export interface FirstSynchronisationOptions {
    readonly firstBootAutoAcceptDevice: boolean;
    readonly deviceName: string;
}

/**
 * Run the first unattended synchronisation and classify its outcome.
 *
 * When the remote reports `node-locked` and the first-boot auto-accept option
 * is present, this device is accepted through the core's existing
 * mark-resolved action (which adds the node to the accepted set without
 * unlocking the remote) and the synchronisation is retried exactly once.
 * `node-cleaned` is never auto-accepted: it requires a fresh set-up or a
 * rebuilt remote.
 *
 * It answers with an actionable failure message, or with undefined when the
 * synchronisation completed.
 */
export async function runFirstSynchronisation(
    port: FirstSynchronisationPort,
    options: FirstSynchronisationOptions
): Promise<string | undefined> {
    const rejectionReasonOf = (attempt: FirstSynchronisationAttempt): string | undefined =>
        attempt.status === "failed" ? attempt.rejectionReason : undefined;
    try {
        let attempt = await port.attempt();
        if (attempt.status === "completed") {
            port.report("[Info] The first unattended synchronisation is complete.");
            return undefined;
        }
        let rejectionReason = rejectionReasonOf(attempt);
        if (rejectionReason === CENTRAL_COMPATIBILITY_REJECTION_REASONS.NODE_LOCKED && options.firstBootAutoAcceptDevice) {
            // The first-boot auto-accept option accepts this node on the locked
            // remote without unlocking the remote. It is a one-time switch: once
            // the node is accepted, retrying the synchronisation once is all it
            // takes.
            port.report(
                "[Notice] The remote is locked, and the first-boot auto-accept option is enabled. Accepting this device without unlocking the remote."
            );
            try {
                await port.acceptDevice();
                port.report("[Notice] This device has been accepted on the locked remote. Retrying the first synchronisation once.");
            } catch (error) {
                port.report("[Error] Accepting this device on the locked remote failed:", error);
                return `Accepting this device on the locked remote failed (${String(error)}). Resolve the remote's state from an existing set-up device, remove the first-boot auto-accept option after a successful boot, and let the orchestrator restart restapi.`;
            }
            attempt = await port.attempt();
            if (attempt.status === "completed") {
                port.report("[Info] The first unattended synchronisation is complete after accepting this device.");
                return undefined;
            }
            rejectionReason = rejectionReasonOf(attempt);
        }
        if (rejectionReason === CENTRAL_COMPATIBILITY_REJECTION_REASONS.NODE_CLEANED) {
            port.reportFailureDetail();
            return "The remote database has been cleaned. The first-boot auto-accept option does not accept a cleaned remote. Re-run the set-up with a fresh set-up URI, or rebuild the remote, and let the orchestrator restart restapi.";
        }
        if (rejectionReason === CENTRAL_COMPATIBILITY_REJECTION_REASONS.NODE_LOCKED) {
            port.reportFailureDetail();
            if (!options.firstBootAutoAcceptDevice) {
                return `The remote is locked and does not accept this device ('${options.deviceName}') yet. Accept '${options.deviceName}' from an existing set-up device, resolve the remote's state, or supply the first-boot auto-accept option (${RESTAPI_ENVIRONMENT_VARIABLES.firstBootAutoAcceptDevice} or ${RESTAPI_FLAG_NAMES.firstBootAutoAcceptDevice}) on this boot and remove it afterwards. Let the orchestrator restart restapi once the remote's state is resolved.`;
            }
            return "The remote is locked, and accepting this device with the first-boot auto-accept option did not complete the synchronisation. Resolve the remote's lock from an existing set-up device, and let the orchestrator restart restapi.";
        }
        const classification = attempt.status === "blocked" ? `blocked (${attempt.reason})` : attempt.status;
        port.report(`[Error] The first synchronisation failed: ${classification}`);
        port.reportFailureDetail();
        return `The first unattended synchronisation did not complete (${classification}). Inspect the messages above, resolve the remote's state, and let the orchestrator restart restapi.`;
    } catch (error) {
        port.report("[Error] The first synchronisation failed:", error);
        return `The first unattended synchronisation failed unexpectedly: ${String(error)}. Let the orchestrator restart restapi after resolving the remote's state.`;
    }
}
