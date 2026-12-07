import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeSettingsFromSetupURI } from "@vrtmrz/livesync-commonlib/compat/API/processSetting";
import {
    initialiseSettingsIfMissing,
    isSettingsBootstrapCompleted,
    type SettingsBootstrapPort,
} from "./settingsBootstrap";

vi.mock("@vrtmrz/livesync-commonlib/compat/API/processSetting", () => ({
    decodeSettingsFromSetupURI: vi.fn(),
}));

const SET_UP_URI = "obsidian://setuplivesync?settings=enctext";
const SET_UP_PASSPHRASE = "shared pass phrase";
const DEFAULT_ONLY_SETTING_KEY = "notifyThresholdOfRemoteStorageSize";
const asDecoded = (value: unknown) => value as Awaited<ReturnType<typeof decodeSettingsFromSetupURI>>;

type ControlledPort = SettingsBootstrapPort & {
    settingsFileExists: ReturnType<typeof vi.fn>;
    readSetupConfiguration: ReturnType<typeof vi.fn>;
    writeSettingsFile: ReturnType<typeof vi.fn>;
};

function makePort(
    overrides: Partial<SettingsBootstrapPort> & {
        readonly setupUri?: string;
        readonly setupPassphrase?: string;
    } = {}
): ControlledPort {
    return {
        settingsFileExists: vi.fn(async () => false),
        readSetupConfiguration: vi.fn(() => ({
            setupUri: "setupUri" in overrides ? overrides.setupUri : SET_UP_URI,
            setupPassphrase: "setupPassphrase" in overrides ? overrides.setupPassphrase : SET_UP_PASSPHRASE,
        })),
        writeSettingsFile: vi.fn(async () => void 0),
        ...overrides,
    } as ControlledPort;
}

describe("initialiseSettingsIfMissing", () => {
    beforeEach(() => {
        vi.mocked(decodeSettingsFromSetupURI).mockReset();
    });

    it("skips the import when a settings file already exists", async () => {
        const port = makePort({ settingsFileExists: vi.fn(async () => true) });
        const outcome = await initialiseSettingsIfMissing(port);
        expect(outcome.state).toBe("present");
        expect(isSettingsBootstrapCompleted(outcome)).toBe(true);
        expect(port.readSetupConfiguration).not.toHaveBeenCalled();
        expect(port.writeSettingsFile).not.toHaveBeenCalled();
        expect(decodeSettingsFromSetupURI).not.toHaveBeenCalled();
    });

    it("fails with an actionable message when no set-up URI is configured", async () => {
        const port = makePort({ setupUri: undefined });
        const outcome = await initialiseSettingsIfMissing(port);
        expect(outcome.state).toBe("failure");
        expect(outcome.message).toContain("LIVESYNC_RESTAPI_SETUP_URI");
        expect(decodeSettingsFromSetupURI).not.toHaveBeenCalled();
        expect(port.writeSettingsFile).not.toHaveBeenCalled();
    });

    it("refuses a set-up URI outside the existing set-up flow", async () => {
        const port = makePort({ setupUri: "obsidian://setupinvalid?settings=enctext" });
        const outcome = await initialiseSettingsIfMissing(port);
        expect(outcome.state).toBe("refused");
        expect(outcome.message).toContain("obsidian://setupinvalid");
        expect(decodeSettingsFromSetupURI).not.toHaveBeenCalled();
    });

    it("fails with an actionable message when the decode passphrase is missing", async () => {
        const port = makePort({ setupPassphrase: undefined });
        const outcome = await initialiseSettingsIfMissing(port);
        expect(outcome.state).toBe("failure");
        expect(outcome.message).toContain("LIVESYNC_RESTAPI_SETUP_PASSPHRASE");
        expect(decodeSettingsFromSetupURI).not.toHaveBeenCalled();
        expect(port.writeSettingsFile).not.toHaveBeenCalled();
    });

    it("refuses when the set-up URI cannot be decoded", async () => {
        vi.mocked(decodeSettingsFromSetupURI).mockResolvedValueOnce(false);
        const port = makePort();
        const outcome = await initialiseSettingsIfMissing(port);
        expect(outcome.state).toBe("refused");
        expect(port.writeSettingsFile).not.toHaveBeenCalled();
    });

    it("refuses an expired time-bound set-up URI with an actionable message", async () => {
        // The decoder throws for an ephemeral URI whose window has passed.
        vi.mocked(decodeSettingsFromSetupURI).mockRejectedValueOnce(new Error("Cannot open Setup URI"));
        const port = makePort();
        const outcome = await initialiseSettingsIfMissing(port);
        expect(outcome.state).toBe("refused");
        expect(outcome.message).toContain("expired");
        expect(outcome.message).toContain("fresh set-up URI");
        expect(port.writeSettingsFile).not.toHaveBeenCalled();
    });

    it("refuses a wrong passphrase without prompting", async () => {
        // The decoder also throws when the passphrase cannot open the URI.
        vi.mocked(decodeSettingsFromSetupURI).mockRejectedValueOnce(new Error("Cannot open Setup URI"));
        const port = makePort();
        const outcome = await initialiseSettingsIfMissing(port);
        expect(outcome.state).toBe("refused");
        expect(outcome.message).toContain("passphrase may be wrong");
        expect(port.writeSettingsFile).not.toHaveBeenCalled();
    });

    it("refuses a launch-time passphrase configuration", async () => {
        vi.mocked(decodeSettingsFromSetupURI).mockResolvedValueOnce(asDecoded({
            configPassphraseStore: "ASK_AT_LAUNCH",
            couchDB_URI: "http://remote:5984",
        }));
        const port = makePort();
        const outcome = await initialiseSettingsIfMissing(port);
        expect(outcome.state).toBe("refused");
        expect(outcome.message).toContain("passphrase");
        expect(port.writeSettingsFile).not.toHaveBeenCalled();
    });

    it("imports the decoded configuration with the device settings defaults", async () => {
        vi.mocked(decodeSettingsFromSetupURI).mockResolvedValueOnce(asDecoded({
            configPassphraseStore: "LOCALSTORAGE",
            couchDB_URI: "http://remote:5984",
            couchDB_DBNAME: "shared-vault",
            liveSync: true,
        }));
        const port = makePort();
        const outcome = await initialiseSettingsIfMissing(port);
        expect(outcome.state).toBe("imported");
        expect(isSettingsBootstrapCompleted(outcome)).toBe(true);
        expect(port.writeSettingsFile).toHaveBeenCalledTimes(1);
        const payload = JSON.parse(String(vi.mocked(port.writeSettingsFile).mock.calls[0][0]));
        expect(payload.isConfigured).toBe(true);
        expect(payload.useIndexedDBAdapter).toBe(false);
        expect(payload.couchDB_URI).toBe("http://remote:5984");
        expect(payload.couchDB_DBNAME).toBe("shared-vault");
        expect(payload.liveSync).toBe(true);
        expect(payload.configPassphraseStore).toBe("LOCALSTORAGE");
        expect(payload[DEFAULT_ONLY_SETTING_KEY]).toBe(-1);
    });

    it("hands the trimmed set-up URI and the raw passphrase to the decoder", async () => {
        vi.mocked(decodeSettingsFromSetupURI).mockResolvedValueOnce(asDecoded({ configPassphraseStore: "" }));
        const port = makePort({ setupUri: `  ${SET_UP_URI}  ` });
        await initialiseSettingsIfMissing(port);
        expect(decodeSettingsFromSetupURI).toHaveBeenCalledExactlyOnceWith(SET_UP_URI, SET_UP_PASSPHRASE);
    });

    it("reports a settings-write failure as a failure outcome", async () => {
        vi.mocked(decodeSettingsFromSetupURI).mockResolvedValueOnce(asDecoded({ configPassphraseStore: "" }));
        const port = makePort({ writeSettingsFile: vi.fn(async () => Promise.reject(new Error("disk perished"))) });
        const outcome = await initialiseSettingsIfMissing(port);
        expect(outcome.state).toBe("failure");
        expect(outcome.message).toContain("disk perished");
        expect(isSettingsBootstrapCompleted(outcome)).toBe(false);
    });
});
