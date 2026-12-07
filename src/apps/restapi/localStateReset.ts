import { path } from "@vrtmrz/livesync-commonlib/node";

/**
 * The known local-state artifacts, in the order in which they are discarded.
 *
 * The composition names its device database after the headless vault name
 * (pinned by the headless host) plus the common library's database-name
 * suffix. The settings file location is operator configuration, supplied
 * through the port; the remaining paths follow the shared conventions of the
 * device database directory.
 */
const RUNTIME_STATE_DIRECTORY = ".livesync/runtime";
const JOURNAL_CHECKPOINT_STORE_FILE = "keyvalue-db.json";
const HEADLESS_VAULT_NAME = "headless-vault";
const DEVICE_DATABASE_NAME_SUFFIX = "-livesync-v2";

export interface LocalStateResetPort {
    /** The operator's dedicated database directory: the safety boundary and the module base path. */
    databaseDirectory(): string;
    /** The resolved settings file location, whose default lies inside the database directory. */
    settingsPath(): string;
    /**
     * List the entries of the database directory, or answer with an empty list
     * when it does not exist yet. The reset enumerates the device database
     * directories instead of assuming a single name, because a set-up URI may
     * add a suffix to the database name.
     */
    listDatabaseDirectory(): Promise<readonly string[]>;
    /**
     * Remove a path recursively. It answers true when the path is gone or was
     * already absent, and false when it could not be removed.
     */
    removePath(pathTo: string): Promise<boolean>;
}

export type LocalStateResetOutcome =
    | { readonly ok: true }
    | { readonly ok: false; readonly message: string };

export type LocalStateResetArtifact = {
    readonly kind: "settings file" | "local database directory" | "journal checkpoint store" | "runtime state";
    readonly path: string;
};

/**
 * The device database directory names owned by this composition.
 *
 * The composition names its device database after the headless vault name
 * (pinned by the headless host) plus the common library's database-name
 * suffix. A set-up URI may add a further suffix to that name, so the reset
 * takes the names which the database directory actually holds and falls back
 * to the default name for a directory which does not exist yet.
 */
function deviceDatabaseDirectoryNames(listedEntries: readonly string[]): string[] {
    const names = new Set<string>([HEADLESS_VAULT_NAME + DEVICE_DATABASE_NAME_SUFFIX]);
    for (const entry of listedEntries) {
        if (entry.startsWith(HEADLESS_VAULT_NAME) && entry.endsWith(DEVICE_DATABASE_NAME_SUFFIX)) {
            names.add(entry);
        }
    }
    return [...names].sort();
}

/**
 * The known local-state artifacts of this composition.
 *
 * Everything restapi owns lives inside the database directory: the device
 * database directories, the journal checkpoint store and the runtime state
 * within `.livesync/runtime`, and the settings file. Unrelated files in the
 * database directory are left untouched.
 */
export function localStateArtifactPaths(
    databaseDirectory: string,
    settingsPath: string,
    listedEntries: readonly string[] = []
): LocalStateResetArtifact[] {
    return [
        { kind: "settings file", path: settingsPath },
        ...deviceDatabaseDirectoryNames(listedEntries).map(
            (name): LocalStateResetArtifact => ({
                kind: "local database directory",
                path: path.join(databaseDirectory, name),
            })
        ),
        { kind: "runtime state", path: path.join(databaseDirectory, RUNTIME_STATE_DIRECTORY) },
        { kind: "journal checkpoint store", path: path.join(databaseDirectory, RUNTIME_STATE_DIRECTORY, JOURNAL_CHECKPOINT_STORE_FILE) },
    ];
}

function isPlainEntryName(name: string): boolean {
    return (
        typeof name === "string" &&
        name !== "" &&
        name !== "." &&
        name !== ".." &&
        !name.includes("/") &&
        !name.includes("\\") &&
        !path.isAbsolute(name)
    );
}

function isInsideDirectory(directory: string, insidePath: string): boolean {
    const relative = path.relative(directory, insidePath);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Discard the disposable local state on every boot: the local database
 * directories, the journal checkpoint store, the runtime state, and the
 * settings file. Unrelated files in the database directory are preserved.
 *
 * The database directory itself remains the operator's dedicated location.
 * The reset refuses to operate outside it, or on unsafe boundaries such as
 * the file system root.
 */
export async function resetLocalState(port: LocalStateResetPort): Promise<LocalStateResetOutcome> {
    const boundarySource = port.databaseDirectory();
    if (typeof boundarySource !== "string" || boundarySource.trim() === "") {
        return {
            ok: false,
            message: "The database directory is not configured, so the local state reset refused to run.",
        };
    }
    const boundary = path.resolve(boundarySource);
    if (!path.isAbsolute(boundarySource)) {
        return {
            ok: false,
            message: `The database directory '${boundarySource}' is not an absolute path, so the local state reset refused to run.`,
        };
    }
    if (path.parse(boundary).root === boundary) {
        return {
            ok: false,
            message: "The database directory is the file system root, so the local state reset refused to run.",
        };
    }

    let listedEntries: readonly string[];
    try {
        listedEntries = await port.listDatabaseDirectory();
    } catch (error) {
        return {
            ok: false,
            message: `The local state reset could not list the database directory '${boundary}': ${String(error)}`,
        };
    }
    if (!Array.isArray(listedEntries)) {
        return {
            ok: false,
            message: `The local state reset could not list the database directory '${boundary}'.`,
        };
    }
    for (const entry of listedEntries) {
        if (!isPlainEntryName(entry)) {
            return {
                ok: false,
                message: `The database directory listing contains '${entry}', which is not a plain entry name, so the local state reset refused to run.`,
            };
        }
    }

    const artifacts = localStateArtifactPaths(boundary, port.settingsPath(), listedEntries);
    for (const artifact of artifacts) {
        if (typeof artifact.path !== "string" || artifact.path.trim() === "" || !path.isAbsolute(artifact.path)) {
            return {
                ok: false,
                message: `The ${artifact.kind} is not an absolute path, so the local state reset refused to run.`,
            };
        }
        if (!isInsideDirectory(boundary, artifact.path)) {
            return {
                ok: false,
                message: `The ${artifact.kind} at '${artifact.path}' is not inside the database directory '${boundary}', so the local state reset refused to run. Keep the settings file inside the database directory, or rely on its default location.`,
            };
        }
        let removed: boolean;
        try {
            removed = await port.removePath(artifact.path);
        } catch (error) {
            return {
                ok: false,
                message: `The local state reset could not remove the ${artifact.kind} at '${artifact.path}': ${String(error)}`,
            };
        }
        if (!removed) {
            return {
                ok: false,
                message: `The local state reset could not remove the ${artifact.kind} at '${artifact.path}'. Resolve the failure (for example, a running process or a read-only file system), and let the orchestrator restart restapi.`,
            };
        }
    }
    return { ok: true };
}
