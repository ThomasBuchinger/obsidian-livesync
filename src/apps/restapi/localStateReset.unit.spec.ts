import { describe, expect, it, vi } from "vitest";
import { resetLocalState, type LocalStateResetPort } from "./localStateReset";

function makePort(
    overrides: Partial<LocalStateResetPort> = {},
    configuration: { databaseDirectory?: string; settingsPath?: string; databaseEntries?: readonly string[] } = {}
): LocalStateResetPort & { removePath: ReturnType<typeof vi.fn>; listDatabaseDirectory: ReturnType<typeof vi.fn> } {
    return {
        databaseDirectory: vi.fn(() => configuration.databaseDirectory ?? "/srv/livesync/db"),
        settingsPath: vi.fn(() => configuration.settingsPath ?? "/srv/livesync/db/.livesync/settings.json"),
        listDatabaseDirectory: vi.fn(async () => configuration.databaseEntries ?? []),
        removePath: vi.fn(async () => true),
        ...overrides,
    } as LocalStateResetPort & { removePath: ReturnType<typeof vi.fn>; listDatabaseDirectory: ReturnType<typeof vi.fn> };
}

function removedPaths(port: ReturnType<typeof makePort>): string[] {
    return port.removePath.mock.calls.map((call) => String(call[0]));
}

const DATABASE_DIRECTORY = "/srv/livesync/db";
const SETTINGS_PATH = "/srv/livesync/db/.livesync/settings.json";
const DEVICE_DATABASE_PATH = "/srv/livesync/db/headless-vault-livesync-v2";
const RUNTIME_STATE_PATH = "/srv/livesync/db/.livesync/runtime";
const CHECKPOINT_STORE_PATH = "/srv/livesync/db/.livesync/runtime/keyvalue-db.json";

describe("resetLocalState", () => {
    it("removes the settings file, the local database directory, the runtime state, and the journal checkpoint store", async () => {
        const port = makePort({}, { databaseDirectory: DATABASE_DIRECTORY, settingsPath: SETTINGS_PATH });
        const outcome = await resetLocalState(port);
        expect(outcome).toStrictEqual({ ok: true });
        expect(removedPaths(port)).toStrictEqual([
            SETTINGS_PATH,
            DEVICE_DATABASE_PATH,
            RUNTIME_STATE_PATH,
            CHECKPOINT_STORE_PATH,
        ]);
    });

    it("preserves unrelated files in the database directory", async () => {
        const port = makePort({}, { databaseDirectory: DATABASE_DIRECTORY, settingsPath: SETTINGS_PATH });
        await resetLocalState(port);
        const removed = removedPaths(port);
        expect(removed).toStrictEqual([SETTINGS_PATH, DEVICE_DATABASE_PATH, RUNTIME_STATE_PATH, CHECKPOINT_STORE_PATH]);
        for (const unrelated of [
            "/srv/livesync/db/notes.txt",
            "/srv/livesync/db/operator-notes",
            "/srv/livesync/db/.livesync/unrelated.json",
        ]) {
            expect(removed).not.toContain(unrelated);
        }
    });

    it("refuses an empty database directory", async () => {
        const port = makePort({}, { databaseDirectory: "   ", settingsPath: SETTINGS_PATH });
        const outcome = await resetLocalState(port);
        expect(outcome.ok).toBe(false);
        expect((outcome as { message: string }).message).toContain("database directory is not configured");
        expect(port.removePath).not.toHaveBeenCalled();
    });

    it("refuses a relative database directory", async () => {
        const port = makePort({}, { databaseDirectory: "relative/database", settingsPath: SETTINGS_PATH });
        const outcome = await resetLocalState(port);
        expect(outcome.ok).toBe(false);
        expect((outcome as { message: string }).message).toContain("not an absolute path");
        expect(port.removePath).not.toHaveBeenCalled();
    });

    it("refuses the file system root as the database directory", async () => {
        const port = makePort({}, { databaseDirectory: "/", settingsPath: "/settings.json" });
        const outcome = await resetLocalState(port);
        expect(outcome.ok).toBe(false);
        expect((outcome as { message: string }).message).toContain("file system root");
        expect(port.removePath).not.toHaveBeenCalled();
    });

    it("refuses a settings file outside the database directory", async () => {
        const port = makePort(
            {},
            { databaseDirectory: DATABASE_DIRECTORY, settingsPath: "/etc/livesync/settings.json" }
        );
        const outcome = await resetLocalState(port);
        expect(outcome.ok).toBe(false);
        expect((outcome as { message: string }).message).toContain("not inside the database directory");
        expect(port.removePath).not.toHaveBeenCalled();
    });

    it("refuses a settings file naming the database directory itself", async () => {
        const port = makePort({}, { databaseDirectory: DATABASE_DIRECTORY, settingsPath: DATABASE_DIRECTORY });
        const outcome = await resetLocalState(port);
        expect(outcome.ok).toBe(false);
        expect((outcome as { message: string }).message).toContain("settings file");
        expect(port.removePath).not.toHaveBeenCalled();
    });

    it("accepts a settings file in a custom location inside the database directory", async () => {
        const port = makePort(
            {},
            { databaseDirectory: DATABASE_DIRECTORY, settingsPath: "/srv/livesync/db/custom/settings.json" }
        );
        const outcome = await resetLocalState(port);
        expect(outcome).toStrictEqual({ ok: true });
        expect(removedPaths(port)[0]).toBe("/srv/livesync/db/custom/settings.json");
    });

    it("classifies a removal failure with its own message", async () => {
        const port = makePort(
            {
                removePath: vi.fn(async (pathTo: string) => pathTo !== DEVICE_DATABASE_PATH),
            },
            { databaseDirectory: DATABASE_DIRECTORY, settingsPath: SETTINGS_PATH }
        );
        const outcome = await resetLocalState(port);
        expect(outcome.ok).toBe(false);
        expect((outcome as { message: string }).message).toContain(DEVICE_DATABASE_PATH);
        expect((outcome as { message: string }).message).toContain("local database directory");
        const attempts = removedPaths(port);
        expect(attempts[0]).toBe(SETTINGS_PATH);
        expect(attempts[1]).toBe(DEVICE_DATABASE_PATH);
        expect(attempts).not.toContain(RUNTIME_STATE_PATH);
    });

    it("treats an already absent artifact as removed", async () => {
        const port = makePort();
        const outcome = await resetLocalState(port);
        expect(outcome).toStrictEqual({ ok: true });
        expect(port.removePath).toHaveBeenCalledTimes(4);
    });

    it("removes a suffixed device database directory which the database directory actually holds", async () => {
        // A set-up URI may add a suffix to the database name, so the leveldb
        // directory is not the default name on later boots.
        const suffixed = "/srv/livesync/db/headless-vault-work-livesync-v2";
        const port = makePort(
            {},
            {
                databaseDirectory: DATABASE_DIRECTORY,
                settingsPath: SETTINGS_PATH,
                databaseEntries: ["headless-vault-work-livesync-v2", "notes.txt", "operator-notes"],
            }
        );
        const outcome = await resetLocalState(port);
        expect(outcome).toStrictEqual({ ok: true });
        expect(removedPaths(port)).toStrictEqual([
            SETTINGS_PATH,
            DEVICE_DATABASE_PATH,
            suffixed,
            RUNTIME_STATE_PATH,
            CHECKPOINT_STORE_PATH,
        ]);
    });

    it("removes every device database directory without touching unrelated entries", async () => {
        const port = makePort(
            {},
            {
                databaseDirectory: DATABASE_DIRECTORY,
                settingsPath: SETTINGS_PATH,
                databaseEntries: [
                    "headless-vault-a-livesync-v2",
                    "headless-vault-b-livesync-v2",
                    "other-app-livesync-v2",
                    "notes.txt",
                    ".livesync",
                ],
            }
        );
        const outcome = await resetLocalState(port);
        expect(outcome).toStrictEqual({ ok: true });
        const removed = removedPaths(port);
        expect(removed).toContain("/srv/livesync/db/headless-vault-a-livesync-v2");
        expect(removed).toContain("/srv/livesync/db/headless-vault-b-livesync-v2");
        expect(removed).not.toContain("/srv/livesync/db/other-app-livesync-v2");
        expect(removed).not.toContain("/srv/livesync/db/notes.txt");
    });

    it("removes the default database directory once when the listing repeats it", async () => {
        const port = makePort(
            {},
            {
                databaseDirectory: DATABASE_DIRECTORY,
                settingsPath: SETTINGS_PATH,
                databaseEntries: ["headless-vault-livesync-v2"],
            }
        );
        const outcome = await resetLocalState(port);
        expect(outcome).toStrictEqual({ ok: true });
        const databaseRemovals = removedPaths(port).filter((removed) => removed.endsWith("-livesync-v2"));
        expect(databaseRemovals).toStrictEqual([DEVICE_DATABASE_PATH]);
    });

    it("refuses when the database directory cannot be listed", async () => {
        const port = makePort(
            { listDatabaseDirectory: vi.fn(async () => Promise.reject(new Error("permission denied"))) },
            { databaseDirectory: DATABASE_DIRECTORY, settingsPath: SETTINGS_PATH }
        );
        const outcome = await resetLocalState(port);
        expect(outcome.ok).toBe(false);
        expect((outcome as { message: string }).message).toContain("could not list the database directory");
        expect((outcome as { message: string }).message).toContain("permission denied");
        expect(port.removePath).not.toHaveBeenCalled();
    });

    it("refuses a listing entry which is not a plain name", async () => {
        const port = makePort(
            {},
            {
                databaseDirectory: DATABASE_DIRECTORY,
                settingsPath: SETTINGS_PATH,
                databaseEntries: ["../outside"],
            }
        );
        const outcome = await resetLocalState(port);
        expect(outcome.ok).toBe(false);
        expect((outcome as { message: string }).message).toContain("not a plain entry name");
        expect(port.removePath).not.toHaveBeenCalled();
    });
});
