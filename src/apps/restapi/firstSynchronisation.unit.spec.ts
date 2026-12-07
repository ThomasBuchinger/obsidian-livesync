import { describe, expect, it, vi } from "vitest";
import { CENTRAL_COMPATIBILITY_REJECTION_REASONS } from "@vrtmrz/livesync-commonlib/replication";
import { RESTAPI_ENVIRONMENT_VARIABLES, RESTAPI_FLAG_NAMES } from "./restApiOptions";
import {
    runFirstSynchronisation,
    type FirstSynchronisationAttempt,
    type FirstSynchronisationPort,
} from "./firstSynchronisation";

type ControlledPort = FirstSynchronisationPort & {
    attempt: ReturnType<typeof vi.fn>;
    acceptDevice: ReturnType<typeof vi.fn>;
    report: ReturnType<typeof vi.fn>;
    reportFailureDetail: ReturnType<typeof vi.fn>;
};

function makePort(attempts: FirstSynchronisationAttempt[]): ControlledPort {
    const remaining = [...attempts];
    return {
        attempt: vi.fn(async () => {
            const next = remaining.shift();
            if (next === undefined) {
                throw new Error("The check attempted more synchronisations than the test allowed.");
            }
            return next;
        }),
        acceptDevice: vi.fn(async () => undefined),
        report: vi.fn(),
        reportFailureDetail: vi.fn(),
    } as ControlledPort;
}

function reportedLines(port: ControlledPort): string[] {
    return port.report.mock.calls.map((call) => call.map((part) => String(part)).join(" "));
}

const DEVICE_NAME = "restapi-unit-device";
const AUTO_ACCEPT_OPTIONS = { firstBootAutoAcceptDevice: true, deviceName: DEVICE_NAME };
const MANUAL_OPTIONS = { firstBootAutoAcceptDevice: false, deviceName: DEVICE_NAME };

const LOCKED: FirstSynchronisationAttempt = {
    status: "failed",
    rejectionReason: CENTRAL_COMPATIBILITY_REJECTION_REASONS.NODE_LOCKED,
};
const CLEANED: FirstSynchronisationAttempt = {
    status: "failed",
    rejectionReason: CENTRAL_COMPATIBILITY_REJECTION_REASONS.NODE_CLEANED,
};

describe("runFirstSynchronisation", () => {
    it("completes without accepting when the first attempt completes", async () => {
        const port = makePort([{ status: "completed" }]);
        const outcome = await runFirstSynchronisation(port, MANUAL_OPTIONS);
        expect(outcome).toBeUndefined();
        expect(port.attempt).toHaveBeenCalledTimes(1);
        expect(port.acceptDevice).not.toHaveBeenCalled();
        expect(reportedLines(port)).toContain("[Info] The first unattended synchronisation is complete.");
    });

    it("accepts this device on a locked remote and retries the synchronisation exactly once", async () => {
        const port = makePort([LOCKED, { status: "completed" }]);
        const outcome = await runFirstSynchronisation(port, AUTO_ACCEPT_OPTIONS);
        expect(outcome).toBeUndefined();
        expect(port.acceptDevice).toHaveBeenCalledTimes(1);
        expect(port.attempt).toHaveBeenCalledTimes(2);
        const lines = reportedLines(port).join("\n");
        expect(lines).toContain("Accepting this device without unlocking the remote.");
        expect(lines).toContain("The first unattended synchronisation is complete after accepting this device.");
    });

    it("refuses a locked remote without the first-boot option and names the option", async () => {
        const port = makePort([LOCKED]);
        const outcome = await runFirstSynchronisation(port, MANUAL_OPTIONS);
        expect(outcome).toBeDefined();
        expect(outcome).toContain(DEVICE_NAME);
        expect(outcome).toContain(RESTAPI_ENVIRONMENT_VARIABLES.firstBootAutoAcceptDevice);
        expect(outcome).toContain(RESTAPI_FLAG_NAMES.firstBootAutoAcceptDevice);
        expect(port.acceptDevice).not.toHaveBeenCalled();
        expect(port.attempt).toHaveBeenCalledTimes(1);
        expect(port.reportFailureDetail).toHaveBeenCalledTimes(1);
    });

    it("refuses when the retry after acceptance is still locked, without accepting twice", async () => {
        const port = makePort([LOCKED, LOCKED]);
        const outcome = await runFirstSynchronisation(port, AUTO_ACCEPT_OPTIONS);
        expect(outcome).toContain("did not complete the synchronisation");
        expect(port.acceptDevice).toHaveBeenCalledTimes(1);
        expect(port.attempt).toHaveBeenCalledTimes(2);
    });

    it("refuses a cleaned remote without ever accepting this device", async () => {
        const port = makePort([CLEANED]);
        const outcome = await runFirstSynchronisation(port, AUTO_ACCEPT_OPTIONS);
        expect(outcome).toContain("cleaned");
        expect(outcome).toContain("fresh set-up URI");
        expect(port.acceptDevice).not.toHaveBeenCalled();
        expect(port.attempt).toHaveBeenCalledTimes(1);
    });

    it("refuses a remote which reports cleaning on the retry after acceptance", async () => {
        const port = makePort([LOCKED, CLEANED]);
        const outcome = await runFirstSynchronisation(port, AUTO_ACCEPT_OPTIONS);
        expect(outcome).toContain("cleaned");
        expect(port.acceptDevice).toHaveBeenCalledTimes(1);
        expect(port.attempt).toHaveBeenCalledTimes(2);
    });

    it("reports an acceptance failure as an actionable refusal", async () => {
        const port = makePort([LOCKED]);
        port.acceptDevice.mockRejectedValueOnce(new Error("the remote refused the acceptance"));
        const outcome = await runFirstSynchronisation(port, AUTO_ACCEPT_OPTIONS);
        expect(outcome).toContain("Accepting this device on the locked remote failed");
        expect(outcome).toContain("the remote refused the acceptance");
        expect(port.attempt).toHaveBeenCalledTimes(1);
    });

    it("classifies a generic failure and reports its detail", async () => {
        const port = makePort([{ status: "failed" }]);
        const outcome = await runFirstSynchronisation(port, MANUAL_OPTIONS);
        expect(outcome).toContain("did not complete (failed)");
        expect(port.reportFailureDetail).toHaveBeenCalledTimes(1);
    });

    it("classifies a blocked attempt with its reason", async () => {
        const port = makePort([{ status: "blocked", reason: "no-active-replicator" }]);
        const outcome = await runFirstSynchronisation(port, MANUAL_OPTIONS);
        expect(outcome).toContain("blocked (no-active-replicator)");
        expect(port.acceptDevice).not.toHaveBeenCalled();
    });

    it("classifies a partial attempt as incomplete", async () => {
        const port = makePort([{ status: "partial" }]);
        const outcome = await runFirstSynchronisation(port, MANUAL_OPTIONS);
        expect(outcome).toContain("did not complete (partial)");
    });

    it("classifies an unexpected error from the core", async () => {
        const port = makePort([]);
        port.attempt.mockRejectedValueOnce(new Error("the core is unloaded"));
        const outcome = await runFirstSynchronisation(port, MANUAL_OPTIONS);
        expect(outcome).toContain("failed unexpectedly");
        expect(outcome).toContain("the core is unloaded");
    });
});
