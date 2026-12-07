export type StartupCheckStep =
    | "databaseDirectory"
    | "localStateReset"
    | "settings"
    | "remoteConfigured"
    | "remoteReachable"
    | "firstSynchronisation"
    | "deviceAcceptance";

/**
 * Each check answers with an actionable failure message, or with undefined
 * when it holds no objection.
 */
export type StartupCheckResult = Promise<string | undefined> | string | undefined;

export interface StartupPort {
    checkDatabaseDirectory(): StartupCheckResult;
    resetLocalState(): StartupCheckResult;
    prepareSettings(): StartupCheckResult;
    checkRemoteConfigured(): StartupCheckResult;
    checkRemoteReachable(): StartupCheckResult;
    runFirstUnattendedSynchronisation(): StartupCheckResult;
    checkDeviceAcceptance(): StartupCheckResult;
}

export type StartupOutcome =
    | { readonly ok: true }
    | { readonly ok: false; readonly step: StartupCheckStep; readonly message: string };

const STARTUP_CHECK_ORDER: readonly (readonly [StartupCheckStep, keyof StartupPort])[] = [
    ["databaseDirectory", "checkDatabaseDirectory"],
    ["localStateReset", "resetLocalState"],
    ["settings", "prepareSettings"],
    ["remoteConfigured", "checkRemoteConfigured"],
    ["remoteReachable", "checkRemoteReachable"],
    ["firstSynchronisation", "runFirstUnattendedSynchronisation"],
    ["deviceAcceptance", "checkDeviceAcceptance"],
];

export async function runStartupChecks(port: StartupPort): Promise<StartupOutcome> {
    for (const [step, check] of STARTUP_CHECK_ORDER) {
        const answer = await port[check]();
        if (answer !== undefined) {
            return { ok: false, step, message: answer };
        }
    }
    return { ok: true };
}

export function isStartupFailure(outcome: StartupOutcome): outcome is { readonly ok: false; readonly step: StartupCheckStep; readonly message: string } {
    return !outcome.ok;
}
