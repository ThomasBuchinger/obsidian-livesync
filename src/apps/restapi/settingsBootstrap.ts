import { decodeSettingsFromSetupURI } from "@vrtmrz/livesync-commonlib/compat/API/processSetting";
import { configURIBase } from "@vrtmrz/livesync-commonlib/compat/common/models/shared.const";
import { DEFAULT_SETTINGS, type ObsidianLiveSyncSettings } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { RESTAPI_ENVIRONMENT_VARIABLES } from "./restApiOptions";

export interface SettingsBootstrapPort {
    settingsFileExists(): Promise<boolean>;
    readSetupConfiguration(): { readonly setupUri: string | undefined; readonly setupPassphrase: string | undefined };
    writeSettingsFile(content: string): Promise<void>;
}

export type SettingsBootstrapState = "present" | "imported" | "refused" | "failure";

export interface SettingsBootstrapOutcome {
    readonly state: SettingsBootstrapState;
    readonly message?: string;
}

export function isSettingsBootstrapCompleted(outcome: SettingsBootstrapOutcome): boolean {
    return outcome.state === "present" || outcome.state === "imported";
}

function failure(message: string): SettingsBootstrapOutcome {
    return { state: "failure", message };
}

function refusal(message: string): SettingsBootstrapOutcome {
    return { state: "refused", message };
}

export async function initialiseSettingsIfMissing(port: SettingsBootstrapPort): Promise<SettingsBootstrapOutcome> {
    if (await port.settingsFileExists()) {
        return { state: "present" };
    }

    const { setupUri, setupPassphrase } = port.readSetupConfiguration();
    if (setupUri === undefined) {
        return failure(
            `No set-up URI is configured, and the local state reset has discarded any previously placed settings file. That is why the set-up URI is required on every boot: provide it with the environment variable ${RESTAPI_ENVIRONMENT_VARIABLES.setupUri} or the flag --setup-uri, together with the decode passphrase ${RESTAPI_ENVIRONMENT_VARIABLES.setupPassphrase}.`
        );
    }
    const trimmedUri = setupUri.trim();
    if (!trimmedUri.startsWith(configURIBase)) {
        return refusal(
            `The set-up URI must start with ${configURIBase}, so that only the existing set-up flow is accepted. Received instead: ${trimmedUri}`
        );
    }

    if (setupPassphrase === undefined) {
        return failure(
            `Decoding the set-up URI requires the passphrase which generated it. Provide it with the environment variable ${RESTAPI_ENVIRONMENT_VARIABLES.setupPassphrase}.`
        );
    }
    const decodedFailure =
        "The set-up URI could not be decoded. The passphrase may be wrong, or a time-limited set-up URI has expired. Generate a fresh set-up URI without a time limit, or supply the correct passphrase.";
    let decoded: Awaited<ReturnType<typeof decodeSettingsFromSetupURI>>;
    try {
        // The decoder throws for a wrong passphrase and for an expired
        // time-bound URI, and answers false when the decrypted content is not
        // a settings document. Both are import failures, never prompts.
        decoded = await decodeSettingsFromSetupURI(trimmedUri, setupPassphrase);
    } catch {
        return refusal(decodedFailure);
    }
    if (!decoded) {
        return refusal(decodedFailure);
    }
    if (decoded.configPassphraseStore === "ASK_AT_LAUNCH") {
        return refusal(
            "The set-up URI's configuration demands a passphrase at every launch, which cannot boot unattended. Re-copy the set-up URI with a stored passphrase instead."
        );
    }

    const importedSettings = {
        ...DEFAULT_SETTINGS,
        ...decoded,
        useIndexedDBAdapter: false,
        isConfigured: true,
    } as ObsidianLiveSyncSettings;
    try {
        await port.writeSettingsFile(JSON.stringify(importedSettings, null, 2));
    } catch (error) {
        return failure(`The imported settings could not be written: ${String(error)}`);
    }
    return { state: "imported" };
}
