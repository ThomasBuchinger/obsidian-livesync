import { describe, expect, it, vi } from "vitest";
import { isStartupFailure, runStartupChecks, type StartupPort } from "./startupChecks";

function portFrom(
    answers: Partial<Record<keyof StartupPort, string | undefined | (() => string | undefined) | Promise<string | undefined>>>
): StartupPort {
    const full: StartupPort = {
        checkDatabaseDirectory: vi.fn(async () => undefined),
        resetLocalState: vi.fn(async () => undefined),
        prepareSettings: vi.fn(async () => undefined),
        checkRemoteConfigured: vi.fn(async () => undefined),
        checkRemoteReachable: vi.fn(async () => undefined),
        runFirstUnattendedSynchronisation: vi.fn(async () => undefined),
        checkDeviceAcceptance: vi.fn(async () => undefined),
    };
    for (const [name, answer] of Object.entries(answers)) {
        if (answer === undefined) continue;
        const key = name as keyof typeof full;
        (full[key] as unknown as (answer: unknown) => unknown) = () => answer;
    }
    return full;
}

const SOME_FAILURE = "Something needs attention.";

describe("runStartupChecks", () => {
    it("passes when every check holds no objection", async () => {
        const port = portFrom({});
        expect(await runStartupChecks(port)).toStrictEqual({ ok: true });
    });

    it("runs the checks in the documented order", async () => {
        const calls: string[] = [];
        const port = portFrom({});
        for (const name of Object.keys(port) as (keyof StartupPort)[]) {
            Object.defineProperty(port, name, {
                value: async () => {
                    calls.push(name);
                    return undefined;
                },
            });
        }
        expect(await runStartupChecks(port)).toStrictEqual({ ok: true });
        expect(calls).toStrictEqual([
            "checkDatabaseDirectory",
            "resetLocalState",
            "prepareSettings",
            "checkRemoteConfigured",
            "checkRemoteReachable",
            "runFirstUnattendedSynchronisation",
            "checkDeviceAcceptance",
        ]);
    });

    it("short-circuits at the first failure with the failed step and its message", async () => {
        const laterChecks = [
            "runFirstUnattendedSynchronisation",
            "checkDeviceAcceptance",
        ] as const;
        const port = portFrom({
            checkDatabaseDirectory: undefined,
            prepareSettings: undefined,
            checkRemoteConfigured: SOME_FAILURE,
        });
        const observed: string[] = [];
        for (const name of Object.keys(port) as (keyof StartupPort)[]) {
            Object.defineProperty(port, name, {
                value: async () => {
                    observed.push(name);
                    if (name === "checkRemoteConfigured") return SOME_FAILURE;
                    return undefined;
                },
            });
        }
        const outcome = await runStartupChecks(port);
        expect(isStartupFailure(outcome)).toBe(true);
        if (isStartupFailure(outcome)) {
            expect(outcome.step).toBe("remoteConfigured");
            expect(outcome.message).toBe(SOME_FAILURE);
        }
        expect(observed).not.toContain(laterChecks[0]);
    });

    it("classifies the database directory failure with its own step", async () => {
        const port = portFrom({ checkDatabaseDirectory: "The database directory is not usable." });
        const outcome = await runStartupChecks(port);
        expect(isStartupFailure(outcome)).toBe(true);
        if (isStartupFailure(outcome)) {
            expect(outcome.step).toBe("databaseDirectory");
            expect(outcome.message).toContain("database directory");
        }
        expect(port.prepareSettings).not.toHaveBeenCalled();
    });

    it("classifies the local state reset failure with its own step", async () => {
        const port = portFrom({ resetLocalState: "The local state reset could not remove the settings file." });
        const outcome = await runStartupChecks(port);
        expect(isStartupFailure(outcome)).toBe(true);
        if (isStartupFailure(outcome)) {
            expect(outcome.step).toBe("localStateReset");
            expect(outcome.message).toContain("local state reset");
        }
        expect(port.prepareSettings).not.toHaveBeenCalled();
    });

    it("runs the local state reset before the settings import", async () => {
        const calls: string[] = [];
        const port = portFrom({});
        for (const name of ["resetLocalState", "prepareSettings"] as const) {
            Object.defineProperty(port, name, {
                value: async () => {
                    calls.push(name);
                    return undefined;
                },
            });
        }
        await runStartupChecks(port);
        expect(calls).toStrictEqual(["resetLocalState", "prepareSettings"]);
    });

    it("classifies the first synchronisation failure with its own step", async () => {
        const port = portFrom({ runFirstUnattendedSynchronisation: "The first synchronisation did not complete." });
        const outcome = await runStartupChecks(port);
        expect(isStartupFailure(outcome)).toBe(true);
        if (isStartupFailure(outcome)) {
            expect(outcome.step).toBe("firstSynchronisation");
            expect(outcome.message).toContain("first synchronisation");
        }
        expect(port.checkDeviceAcceptance).not.toHaveBeenCalled();
    });
});
