import { describe, expect, it, vi } from "vitest";
import { runRemoteProbe, type RemoteProbeAttempt, type RemoteProbePort } from "./remoteProbe";

type ControlledPort = RemoteProbePort & {
    probe: ReturnType<typeof vi.fn>;
    report: ReturnType<typeof vi.fn>;
};

function makePort(answer: RemoteProbeAttempt | Error): ControlledPort {
    return {
        probe: vi.fn(async () => {
            if (answer instanceof Error) throw answer;
            return answer;
        }),
        report: vi.fn(),
    } as ControlledPort;
}

describe("runRemoteProbe", () => {
    it("accepts a reachable remote without reporting anything", async () => {
        const port = makePort({ status: "reachable" });
        const outcome = await runRemoteProbe(port);
        expect(outcome).toBeUndefined();
        expect(port.report).not.toHaveBeenCalled();
    });

    it("refuses a remote type which provides no connection check", async () => {
        const port = makePort({ status: "unsupported" });
        const outcome = await runRemoteProbe(port);
        expect(outcome).toContain("does not provide a connection check");
        expect(port.report).not.toHaveBeenCalled();
    });

    it("refuses an unreachable remote and reports the rejection reason", async () => {
        const port = makePort({ status: "unreachable", reason: "//user:secret@remote is unreachable" });
        const outcome = await runRemoteProbe(port);
        expect(outcome).toContain("could not be reached");
        expect(port.report).toHaveBeenCalledExactlyOnceWith(
            "[Error] The remote rejected the connection:",
            "//user:secret@remote is unreachable"
        );
    });

    it("refuses an unreachable remote which gave no reason", async () => {
        const port = makePort({ status: "unreachable" });
        const outcome = await runRemoteProbe(port);
        expect(outcome).toContain("could not be reached");
        expect(port.report).not.toHaveBeenCalled();
    });

    it("classifies an explicit probe failure and reports it", async () => {
        const failure = new Error("the socket was closed");
        const port = makePort({ status: "failed", error: failure });
        const outcome = await runRemoteProbe(port);
        expect(outcome).toContain("could not be reached");
        expect(port.report).toHaveBeenCalledExactlyOnceWith("[Error] The connection probe failed:", failure);
    });

    it("classifies a probe which throws like an explicit probe failure", async () => {
        const failure = new Error("the remote resource could not be created");
        const port = makePort(failure);
        const outcome = await runRemoteProbe(port);
        expect(outcome).toContain("could not be reached");
        expect(port.report).toHaveBeenCalledExactlyOnceWith("[Error] The connection probe failed:", failure);
    });
});
