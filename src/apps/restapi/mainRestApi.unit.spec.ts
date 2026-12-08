import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, readFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mainRestApi } from "./main";
import { DEFAULT_SETTINGS, REMOTE_COUCHDB } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { decodeSettingsFromSetupURI } from "@vrtmrz/livesync-commonlib/compat/API/processSetting";

vi.mock("@vrtmrz/livesync-commonlib/compat/API/processSetting", () => ({
    decodeSettingsFromSetupURI: vi.fn(),
}));

const SET_UP_URI = "obsidian://setuplivesync?settings=unit-encoded";
const SET_UP_PASSPHRASE = "unit pass phrase";
const NODE_ID = "restapi-unit-node";
const S3_USERNAME = "restapi-s3-user";
const S3_PASSWORD = "restapi-s3-secret";

const asDecoded = (value: unknown) => value as Awaited<ReturnType<typeof decodeSettingsFromSetupURI>>;

const UNIT_REMOTE_CONFIGURATION = {
    remoteType: REMOTE_COUCHDB,
    couchDB_URI: "http://127.0.0.1:1",
    couchDB_USER: "user",
    couchDB_PASSWORD: "secret",
    couchDB_DBNAME: "restapi-probe",
    configPassphraseStore: "",
    remoteConfigurations: {
        "rcfg-unit": {
            id: "rcfg-unit",
            name: "unit",
            uri: "sls+couchdb://user:secret@127.0.0.1:1?db=restapi-probe",
            isEncrypted: false,
        },
    },
    activeConfigurationId: "rcfg-unit",
};

function createStandardIoMock() {
    return {
        readStdin: vi.fn(async () => ""),
        prompt: vi.fn(async () => ""),
        writeStdout: vi.fn(),
        writeStderr: vi.fn(),
    };
}

function stderrLines(standardIo: ReturnType<typeof createStandardIoMock>): string[] {
    return standardIo.writeStderr.mock.calls.map((call) => call.map((part) => String(part)).join(""));
}

describe("restapi main bootstrap", () => {
    const originalArgv = process.argv.slice();
    const originalEnvironment = Object.entries(process.env);
    let directory: string;
    let databasePath: string;
    let settingsPath: string;
    let standardIo: ReturnType<typeof createStandardIoMock>;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "livesync-restapi-bootstrap-"));
        databasePath = join(directory, "database");
        settingsPath = join(databasePath, ".livesync/settings.json");
        standardIo = createStandardIoMock();
        // The S3 frontend credential pair is required at boot; the tests below
        // never reach the S3 surface, but the options parse refuses the boot
        // without it.
        process.env.LIVESYNC_RESTAPI_USERNAME = S3_USERNAME;
        process.env.LIVESYNC_RESTAPI_PASSWORD = S3_PASSWORD;
    });

    afterEach(async () => {
        process.argv = originalArgv.slice();
        process.env = Object.fromEntries(originalEnvironment);
        await rm(directory, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    it("refuses a set-up URI outside the existing set-up flow before loading the core", async () => {
        process.argv = [
            "node",
            "restapi",
            "--database",
            databasePath,
            "--device-name",
            "restapi-unit",
            `--node-id=${NODE_ID}`,
            "--setup-uri",
            "obsidian://setup-invalid?settings=data",
        ];
        process.exitCode = undefined;
        vi.spyOn(process, "exit").mockImplementation((code) => {
            throw new Error(`__EXIT__:${code ?? 0}`);
        });

        await expect(mainRestApi(standardIo)).rejects.toThrow("__EXIT__:1");

        const lines = stderrLines(standardIo).join("\n");
        expect(lines).toContain("Start-up check 'settings' failed");
        expect(lines).toContain("obsidian://setup-invalid");
        expect(lines).toContain("obsidian://setuplivesync?settings=");
    });

    it("boots the core after the local state reset and the settings import, and fails on an unreachable remote", async () => {
        // The reset discards any previously placed settings file, so the
        // configuration is imported from the set-up URI on every boot.
        process.env.LIVESYNC_RESTAPI_SETUP_URI = SET_UP_URI;
        process.env.LIVESYNC_RESTAPI_SETUP_PASSPHRASE = SET_UP_PASSPHRASE;
        vi.mocked(decodeSettingsFromSetupURI).mockResolvedValueOnce(asDecoded({
            ...DEFAULT_SETTINGS,
            ...UNIT_REMOTE_CONFIGURATION,
        }));
        process.argv = [
            "node",
            "restapi",
            "--database",
            databasePath,
            "--device-name",
            "restapi-unit",
            `--node-id=${NODE_ID}`,
        ];
        process.exitCode = undefined;
        vi.spyOn(process, "exit").mockImplementation((code) => {
            throw new Error(`__EXIT__:${code ?? 0}`);
        });
        await mkdir(join(databasePath, ".livesync"), { recursive: true });

        await expect(mainRestApi(standardIo)).rejects.toThrow("__EXIT__:1");

        const lines = stderrLines(standardIo).join("\n");
        expect(lines).toContain("The remote is configured.");
        expect(lines).toContain("Database: http://127.0.0.1:1/restapi-probe");
        expect(lines).toContain("Start-up check 'remoteReachable' failed");
        expect(lines).toContain(`[Identity] This device's node identity is '${NODE_ID}'.`);
        // The S3 frontend password is never logged.
        expect(lines).not.toContain(S3_PASSWORD);

        const savedSettings = JSON.parse(await readFile(settingsPath, "utf-8"));
        expect(savedSettings.isConfigured).toBe(true);
        expect(savedSettings.nodeId).toBeUndefined();
        expect(savedSettings.remoteType).toBe(REMOTE_COUCHDB);
        expect(savedSettings.liveSync).toBe(false);
        expect(savedSettings.periodicReplication).toBe(false);
        expect(savedSettings.syncOnSave).toBe(false);
        expect(savedSettings.useIndexedDBAdapter).toBe(false);
        expect(savedSettings.disableCheckingConfigMismatch).toBe(true);
    });

    it("refuses the boot without the S3 frontend credential pair, before loading the core", async () => {
        delete process.env.LIVESYNC_RESTAPI_USERNAME;
        delete process.env.LIVESYNC_RESTAPI_PASSWORD;
        process.argv = [
            "node",
            "restapi",
            "--database",
            databasePath,
            "--device-name",
            "restapi-unit",
            `--node-id=${NODE_ID}`,
        ];
        process.exitCode = undefined;
        vi.spyOn(process, "exit").mockImplementation((code) => {
            throw new Error(`__EXIT__:${code ?? 0}`);
        });

        await expect(mainRestApi(standardIo)).rejects.toThrow("__EXIT__:1");

        const lines = stderrLines(standardIo).join("\n");
        expect(lines).toContain("LIVESYNC_RESTAPI_USERNAME");
        expect(lines).toContain("LIVESYNC_RESTAPI_PASSWORD");
        // The refusal precedes every boot side effect: no database is created
        // and no core is loaded.
        expect(lines).not.toContain("Database Path:");
    });

    it("imports the pinned node identity into the local database's node-info document", async () => {
        process.env.LIVESYNC_RESTAPI_SETUP_URI = SET_UP_URI;
        process.env.LIVESYNC_RESTAPI_SETUP_PASSPHRASE = SET_UP_PASSPHRASE;
        vi.mocked(decodeSettingsFromSetupURI).mockResolvedValueOnce(asDecoded({
            ...DEFAULT_SETTINGS,
            ...UNIT_REMOTE_CONFIGURATION,
        }));
        process.argv = [
            "node",
            "restapi",
            "--database",
            databasePath,
            "--device-name",
            "restapi-unit",
            `--node-id=${NODE_ID}`,
        ];
        process.exitCode = undefined;
        vi.spyOn(process, "exit").mockImplementation((code) => {
            throw new Error(`__EXIT__:${code ?? 0}`);
        });

        await expect(mainRestApi(standardIo)).rejects.toThrow("__EXIT__:1");

        // The node-info document lives inside the device database, which the
        // local state reset has discarded; the boot writes it afresh. Read it
        // back through the same PouchDB adapter the core uses.
        const databaseDirectory = join(databasePath, "headless-vault-livesync-v2");
        const { PouchDB } = await import("@/apps/cli/lib/pouchdb-node");
        const pouch = new PouchDB(databaseDirectory, { adapter: "leveldb" });
        try {
            const nodeInfo = await pouch.get("_local/obsydian_livesync_nodeinfo") as Record<string, unknown>;
            expect(nodeInfo.nodeid).toBe(NODE_ID);
            expect(nodeInfo.type).toBe("nodeinfo");
            expect(nodeInfo._id).toBe("_local/obsydian_livesync_nodeinfo");
        } finally {
            await pouch.close();
        }
    });
});
