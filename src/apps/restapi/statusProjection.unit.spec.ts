import { describe, expect, it, vi } from "vitest";
import { REPLICATION_COMPLETED, REPLICATION_CANCELLED, replicationFailed, replicationBlocked } from "@vrtmrz/livesync-commonlib/replication";
import { buildStatusProjection, type StatusPort } from "./statusProjection";

function portFrom(overrides: Partial<StatusPort> = {}): StatusPort {
    return {
        remoteLocked: vi.fn(async () => false),
        deviceAccepted: vi.fn(async () => true),
        remoteEstimatedSize: vi.fn(async () => 12345),
        lastReplicationOutcome: vi.fn(() => REPLICATION_COMPLETED),
        ...overrides,
    };
}

describe("buildStatusProjection", () => {
    it("projects the selected fields with the settled remote", async () => {
        const projection = await buildStatusProjection(portFrom());
        expect(projection).toStrictEqual({
            remoteLocked: false,
            deviceAccepted: true,
            remoteEstimatedSize: 12345,
            coverage: { lastOutcome: "completed", upToDate: true },
        });
    });

    it("projects the lock state and the acceptance state", async () => {
        const projection = await buildStatusProjection(portFrom({ remoteLocked: vi.fn(async () => true), deviceAccepted: vi.fn(async () => false) }));
        expect(projection.remoteLocked).toBe(true);
        expect(projection.deviceAccepted).toBe(false);
    });

    it("reports null when the remote size read is unavailable", async () => {
        const projection = await buildStatusProjection(portFrom({ remoteEstimatedSize: vi.fn(async () => null) }));
        expect(projection.remoteEstimatedSize).toBeNull();
    });

    it("classifies the coverage as up to date only for a completed replication", async () => {
        const settled = await buildStatusProjection(portFrom());
        expect(settled.coverage.upToDate).toBe(true);
        const cancelled = await buildStatusProjection(portFrom({ lastReplicationOutcome: vi.fn(() => REPLICATION_CANCELLED) }));
        expect(cancelled.coverage.upToDate).toBe(false);
        expect(cancelled.coverage.lastOutcome).toBe("cancelled");
        const failed = await buildStatusProjection(portFrom({ lastReplicationOutcome: vi.fn(() => replicationFailed(new Error("remote rejected"))) }));
        expect(failed.coverage.lastOutcome).toBe("failed");
        expect(failed.coverage.blockedReason).toBeUndefined();
    });

    it("carries the blocked reason for a blocked replication", async () => {
        const projection = await buildStatusProjection(
            portFrom({
                lastReplicationOutcome: vi.fn(() => replicationBlocked("rate-limited")),
            })
        );
        expect(projection.coverage.lastOutcome).toBe("blocked");
        expect(projection.coverage.blockedReason).toBe("rate-limited");
        expect(projection.coverage.upToDate).toBe(false);
    });

    it("reports an unknown coverage before the first replication", async () => {
        const projection = await buildStatusProjection(portFrom({ lastReplicationOutcome: vi.fn(() => undefined) }));
        expect(projection.coverage).toStrictEqual({ lastOutcome: "none", upToDate: false });
    });

    it("exposes no raw status passthrough or secrets", async () => {
        const projection = await buildStatusProjection(portFrom());
        expect(Object.keys(projection).sort()).toStrictEqual(["coverage", "deviceAccepted", "remoteEstimatedSize", "remoteLocked"]);
        expect(JSON.stringify(projection)).not.toContain("password");
    });
});
