import { isReplicationCompleted, type ReplicationOutcome } from "@vrtmrz/livesync-commonlib/replication";

export interface StatusPort {
    remoteLocked(): Promise<boolean>;
    deviceAccepted(): Promise<boolean>;
    remoteEstimatedSize(): Promise<number | null>;
    lastReplicationOutcome(): ReplicationOutcome | undefined;
}

export type ReplicationOutcomeClassification = "completed" | "cancelled" | "blocked" | "partial" | "failed" | "none";

export interface StatusProjectionCoverage {
    readonly lastOutcome: ReplicationOutcomeClassification;
    readonly blockedReason?: string;
    readonly upToDate: boolean;
}

export interface StatusProjection {
    readonly remoteLocked: boolean;
    readonly deviceAccepted: boolean;
    readonly remoteEstimatedSize: number | null;
    readonly coverage: StatusProjectionCoverage;
}

function classify(outcome: ReplicationOutcome | undefined): ReplicationOutcomeClassification {
    return outcome?.status ?? "none";
}

export async function buildStatusProjection(port: StatusPort): Promise<StatusProjection> {
    const [remoteLocked, deviceAccepted, remoteEstimatedSize] = await Promise.all([
        port.remoteLocked(),
        port.deviceAccepted(),
        port.remoteEstimatedSize(),
    ]);
    const lastOutcome = port.lastReplicationOutcome();
    const blockedReason = lastOutcome?.status === "blocked" ? String(lastOutcome.reason) : undefined;
    return {
        remoteLocked,
        deviceAccepted,
        remoteEstimatedSize,
        coverage: {
            lastOutcome: classify(lastOutcome),
            ...(blockedReason === undefined ? {} : { blockedReason }),
            upToDate: lastOutcome !== undefined && isReplicationCompleted(lastOutcome),
        },
    };
}
