import { REMOTE_RESOURCE_KINDS, NO_INTERACTION, FILE_REFLECTION_POLICY, type ReplicationOutcome } from "@vrtmrz/livesync-commonlib/replication";
import type { LiveSyncAbstractReplicator } from "@vrtmrz/livesync-commonlib/compat/replication/LiveSyncAbstractReplicator";
import { getPathFromUXFileInfo } from "@vrtmrz/livesync-commonlib/compat/common/typeUtils";
import { stripAllPrefixes } from "@vrtmrz/livesync-commonlib/compat/string_and_binary/path";

import { fs as nodeFs, fsPromises as fs, path } from "@vrtmrz/livesync-commonlib/node";
import type { StandardIo } from "@vrtmrz/livesync-commonlib/context";
import {
    defaultLoggerEnv,
    LOG_LEVEL_DEBUG,
    LOG_LEVEL_INFO,
    LOG_LEVEL_NOTICE,
    LOG_LEVEL_URGENT,
    LOG_LEVEL_VERBOSE,
    setGlobalLogFunction,
    type LOG_LEVEL,
} from "octagonal-wheels/common/logger";
import { NodeServiceContext, NodeServiceHub } from "@/apps/cli/services/NodeServiceHub";
import { LiveSyncBaseCore, type StartupDatabaseOptions } from "@/LiveSyncBaseCore";
import type { InjectableSettingService } from "@vrtmrz/livesync-commonlib/compat/services/implements/injectable/InjectableSettingService";
import { initialiseServiceModulesCLI } from "@/apps/cli/serviceModules/CLIServiceModules";
import { registerDatabaseOpenAfterSettings } from "@/serviceFeatures/startupDatabase";
import type { ObsidianLiveSyncSettings } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { withOwnedRemoteResource } from "@/common/core/replication/ownedRemoteResource";
import { writeStderrLine } from "@/apps/cli/cliOutput";
import { createRestApiHost, type S3Surface } from "./restApiHost";
import { isConfigurationFailure, parseRestApiOptions, type RestApiOptions } from "./restApiOptions";
import { createCoreGatewayPort, deriveExpectedBucket } from "./s3/corePort";
import { createGateway } from "./s3/gateway";
import { INTERNAL_DOCUMENT_PREFIXES } from "./s3/gatewayPolicy";
import { createS3Adapter } from "./s3/s3Adapter";
import { createMcpAdapter } from "./mcp/mcpAdapter";
import { createMcpPathPermissions } from "./mcp/mcpPolicy";
import { initialiseSettingsIfMissing, isSettingsBootstrapCompleted, type SettingsBootstrapPort, type SettingsBootstrapOutcome } from "./settingsBootstrap";
import { runStartupChecks, isStartupFailure } from "./startupChecks";
import { resetLocalState, type LocalStateResetPort } from "./localStateReset";
import { createNodeIdentityDatabase, seedNodeIdentity } from "./nodeIdentity";
import { runFirstSynchronisation, type FirstSynchronisationAttempt } from "./firstSynchronisation";
import { runRemoteProbe, type RemoteProbeAttempt } from "./remoteProbe";
import { runDeviceAcceptance, type DeviceAcceptanceView } from "./deviceAcceptance";
import { buildStatusProjection, type StatusPort } from "./statusProjection";
import { overrideRestApiApplicationIdentity } from "./applicationIdentity";

const RESTAPI_SETTINGS_FILE = ".livesync/settings.json";

type RestApiCore = LiveSyncBaseCore<NodeServiceContext, never>;

interface RestApiBootState {
    core?: RestApiCore;
    booting?: Promise<string | undefined>;
}

const RESTAPI_STARTUP_DATABASE_OPTIONS: StartupDatabaseOptions = { ignoreSuspending: true, continueOnFileFailure: true };

function restapiLevelPrefix(level: LOG_LEVEL): string {
    switch (level) {
        case LOG_LEVEL_DEBUG:
            return "debug";
        case LOG_LEVEL_VERBOSE:
            return "Verbose";
        case LOG_LEVEL_INFO:
            return "Info";
        case LOG_LEVEL_NOTICE:
            return "Notice";
        case LOG_LEVEL_URGENT:
            return "Urgent";
        default:
            return String(level);
    }
}

function redactCredentials(value: string): string {
    return value.replace(/\/\/([^@/\s]+)@/gu, "//***@");
}

/**
 * The log redactor of the host: URL userinfo credentials, and the S3 frontend
 * credential pair. The password is never logged; the username is not secret
 * (Signature Version 4 transmits the access key in every request's credential
 * scope), but it is redacted in logs as well.
 */
function createCredentialRedactor(options: RestApiOptions): (value: string) => string {
    const secrets = [options.username, options.password].filter((secret) => secret !== "");
    return (value: string) => {
        let redacted = redactCredentials(value);
        for (const secret of secrets) {
            redacted = redacted.split(secret).join("[redacted]");
        }
        return redacted;
    };
}

async function checkDatabaseDirectoryUsable(databasePath: string): Promise<string | undefined> {
    try {
        await fs.mkdir(databasePath, { recursive: true });
        const stat = await fs.stat(databasePath);
        if (!stat.isDirectory()) {
            return `The database path ${databasePath} is not a directory.`;
        }
        await fs.access(databasePath, nodeFs.constants.W_OK | nodeFs.constants.X_OK);
        return undefined;
    } catch (error) {
        return `The database directory ${databasePath} is not usable: ${String(error)}`;
    }
}

async function settingsFileExists(settingsPath: string): Promise<boolean> {
    try {
        const stat = await fs.stat(settingsPath);
        return stat.isFile();
    } catch {
        return false;
    }
}

function settingsBootstrapOutcomeFailure(outcome: SettingsBootstrapOutcome): string | undefined {
    if (isSettingsBootstrapCompleted(outcome)) return undefined;
    return outcome.message;
}

async function removeLocalStatePath(pathToRemove: string): Promise<boolean> {
    try {
        await fs.rm(pathToRemove, { recursive: true, force: true });
        return true;
    } catch {
        return false;
    }
}

async function bootRestApiCore(standardIo: StandardIo, options: RestApiOptions, databasePath: string, settingsPath: string): Promise<RestApiCore | string> {
    // The local state reset has already discarded the previous runtime state.
    // The service hub injects the device storage afresh from the database
    // directory, so no stale runtime state can be served from memory.
    const context = new NodeServiceContext(databasePath, standardIo);
    const serviceHubInstance = new NodeServiceHub<NodeServiceContext>(databasePath, context);
    overrideRestApiApplicationIdentity(serviceHubInstance);
    const redact = createCredentialRedactor(options);
    serviceHubInstance.API.addLog.setHandler((message: unknown, level: LOG_LEVEL) => {
        if (level < options.logLevel) return;
        writeStderrLine(standardIo, `(${restapiLevelPrefix(level)}) ${redact(String(message))}`);
    }, true);
    serviceHubInstance.replication.processSynchroniseResult.addHandler(async () => {
        writeStderrLine(standardIo, `[Info] Replication result received, but not processed automatically by restapi.`);
        return FILE_REFLECTION_POLICY;
    }, -100);

    const settingService = serviceHubInstance.setting as InjectableSettingService<NodeServiceContext>;
    settingService.saveData.setHandler(async (data: ObsidianLiveSyncSettings) => {
        await writeSettingsFile(standardIo, settingsPath, JSON.stringify(data, null, 2));
    });
    settingService.loadData.setHandler(async (): Promise<ObsidianLiveSyncSettings | undefined> => {
        try {
            const content = await fs.readFile(settingsPath, "utf-8");
            const data = JSON.parse(content) as ObsidianLiveSyncSettings;
            return { ...data, useIndexedDBAdapter: false };
        } catch {
            return undefined;
        }
    });

    settingService.setDeviceAndVaultName(options.deviceName);
    await settingService.saveDeviceAndVaultName();

    const core = new LiveSyncBaseCore(
        serviceHubInstance,
        (core: LiveSyncBaseCore<NodeServiceContext, never>, serviceHub: NodeServiceHub<NodeServiceContext>) => {
            return initialiseServiceModulesCLI(databasePath, core, serviceHub, undefined, false);
        },
        (core) => [],
        () => [],
        (core) => {            core.services.vault.isTargetFile.addHandler(async (target) => {
                const targetPath = stripAllPrefixes(getPathFromUXFileInfo(target));
                const parts = targetPath.split(path.sep);
                if (parts.some((part) => part.startsWith("."))) {
                    return await Promise.resolve(false);
                }
                if (parts[0]?.endsWith("-livesync-v2")) {
                    return await Promise.resolve(false);
                }
                return await Promise.resolve(true);
            }, -1);
            // Open the local database after the settings-load handlers, as the
            // CLI and the WebApp do: the start-up checks below read the local
            // database before the replicator is configured.
            registerDatabaseOpenAfterSettings(core);
        },
        RESTAPI_STARTUP_DATABASE_OPTIONS
    );

    const loadResult = await core.services.control.onLoad();
    if (!loadResult) {
        return "Failed to initialise the LiveSync core.";
    }
    // The pinned node identity must be in place before any replicator reads
    // the node-info document, so that a fresh database keeps the same remote
    // device across boots. The replicator's configuration transition, and the
    // first unattended synchronisation, both happen after the core start-up.
    const seedOutcome = await seedNodeIdentity(
        createNodeIdentityDatabase(core.services.database.localDatabase.localDatabase),
        options.nodeId
    );
    if (!seedOutcome) {
        await core.services.control.onUnload();
        return `Failed to write the pinned node identity ('${options.nodeId}') into the local database's node-info document. Inspect the database directory, and let the orchestrator restart restapi.`;
    }
    writeStderrLine(standardIo, `[Identity] This device's node identity is '${options.nodeId}'.`);
    await core.services.setting.suspendAllSync();
    const readyResult = await core.services.control.onReady();
    if (!readyResult) {
        await core.services.control.onUnload();
        return "Failed to complete the LiveSync core start-up.";
    }
    await core.services.control.activated;
    await core.services.setting.applyPartial({ disableCheckingConfigMismatch: true }, true);
    return core;
}

async function restapiRemoteConfiguredFailure(standardIo: StandardIo, core: RestApiCore): Promise<string | undefined> {
    const settings = core.services.setting.currentSettings();
    if (settings.isConfigured) {
        writeStderrLine(standardIo, `[Info] The remote is configured.`);
        if (settings.couchDB_URI) {
            writeStderrLine(standardIo, `[Info] Database: ${redactCredentials(settings.couchDB_URI)}/${settings.couchDB_DBNAME}`);
        }
        return undefined;
    }
    writeStderrLine(standardIo, `[Error] LiveSync is not configured yet.`);
    return "No remote is configured in the settings. Import a set-up URI on the first boot, or place a configured settings file.";
}

async function restapiRemoteProbeFailure(standardIo: StandardIo, core: RestApiCore, redact: (value: string) => string): Promise<string | undefined> {
    const settings = core.services.setting.currentSettings();
    return await runRemoteProbe({
        probe: async (): Promise<RemoteProbeAttempt> => {
            const resource = await core.services.replicator.createRemoteResource(REMOTE_RESOURCE_KINDS.CONNECTION, settings);
            if (!resource) {
                return { status: "unsupported" };
            }
            const checkResult = await withOwnedRemoteResource(resource, (probe) => probe.check({ createIfMissing: true }));
            if (checkResult.ok) {
                return { status: "reachable" };
            }
            if (checkResult.reason === undefined) {
                return { status: "unreachable" };
            }
            const reasonText =
                typeof checkResult.reason === "string" ? checkResult.reason : JSON.stringify(checkResult.reason);
            return { status: "unreachable", reason: redact(reasonText) };
        },
        report: (message, detail) => {
            if (detail === undefined) {
                writeStderrLine(standardIo, message);
            } else {
                writeStderrLine(standardIo, message, detail);
            }
        },
    });
}

async function restapiFirstSynchronisationFailure(
    standardIo: StandardIo,
    core: RestApiCore,
    options: RestApiOptions,
    observedReplication: { last?: ReplicationOutcome }
): Promise<string | undefined> {
    let lastOutcome: ReplicationOutcome | undefined;
    const redact = createCredentialRedactor(options);
    return await runFirstSynchronisation(
        {
            attempt: async (): Promise<FirstSynchronisationAttempt> => {
                const outcome = await core.services.replication.replicateUnattended({
                    trigger: "daemon",
                    interaction: NO_INTERACTION,
                });
                lastOutcome = outcome;
                observedReplication.last = outcome;
                if (outcome.status === "completed") {
                    return { status: "completed" };
                }
                if (outcome.status === "blocked") {
                    return { status: "blocked", reason: String(outcome.reason) };
                }
                if (outcome.status === "failed") {
                    return outcome.recoveryHint === undefined
                        ? { status: "failed" }
                        : { status: "failed", rejectionReason: outcome.recoveryHint.reason };
                }
                return { status: outcome.status };
            },
            acceptDevice: () => core.services.replication.markResolved(),
            report: (message, detail) => {
                if (detail === undefined) {
                    writeStderrLine(standardIo, message);
                } else {
                    writeStderrLine(standardIo, message, detail);
                }
            },
            reportFailureDetail: () => {
                if (lastOutcome === undefined || lastOutcome.status !== "failed") return;
                if (lastOutcome.recoveryHint !== undefined) {
                    writeStderrLine(standardIo, `[Error] The remote's compatibility recovery hint:`, lastOutcome.recoveryHint.reason);
                }
                const failureDetail =
                    typeof lastOutcome.error === "string" ? lastOutcome.error
                    : lastOutcome.error === undefined ? "no error detail"
                    : lastOutcome.error instanceof Error ? `${lastOutcome.error.name}: ${lastOutcome.error.message}`
                    : JSON.stringify(lastOutcome.error);
                writeStderrLine(standardIo, `[Error] ${redact(failureDetail)}`);
                if (lastOutcome.error instanceof Error && lastOutcome.error.stack) {
                    writeStderrLine(standardIo, `[Error] ${redact(lastOutcome.error.stack)}`);
                }
            },
        },
        { firstBootAutoAcceptDevice: options.firstBootAutoAcceptDevice, deviceName: options.deviceName }
    );
}

interface RestapiAcceptanceView extends DeviceAcceptanceView {
    deviceAccepted: boolean;
}

async function restapiAcceptanceView(core: RestApiCore): Promise<RestapiAcceptanceView | undefined> {
    return await readReplicatorView(core, async (replicator) => {
        const devices = await replicator.getConnectedDeviceList().catch(() => false as const);
        const deviceAccepted = devices
            ? devices.accepted_nodes.includes(replicator.nodeid)
            : !replicator.remoteLockedAndDeviceNotAccepted && !replicator.remoteLocked;
        return {
            remoteLocked: replicator.remoteLocked,
            remoteCleaned: replicator.remoteCleaned,
            remoteLockedAndDeviceNotAccepted: replicator.remoteLockedAndDeviceNotAccepted,
            tweakSettingsMismatched: replicator.tweakSettingsMismatched,
            deviceAccepted,
        };
    });
}

async function restapiDeviceAcceptanceFailure(core: RestApiCore, deviceName: string): Promise<string | undefined> {
    return await runDeviceAcceptance({ view: () => restapiAcceptanceView(core) }, deviceName);
}

async function readReplicatorView<TResult>(
    core: RestApiCore,
    reader: (replicator: LiveSyncAbstractReplicator) => TResult | Promise<TResult>
): Promise<TResult | undefined> {
    let captured: TResult | undefined;
    await core.services.replicator.runWithActiveReplicatorContext(async (context) => {
        captured = await reader(context.replicator as LiveSyncAbstractReplicator);
        return true as const;
    });
    return captured;
}

function createRestApiStatusPort(
    standardIo: StandardIo,
    core: RestApiCore,
    observedReplication: { last?: ReplicationOutcome }
): StatusPort {
    return {
        remoteLocked: async () => (await restapiAcceptanceView(core))?.remoteLocked ?? false,
        deviceAccepted: async () => (await restapiAcceptanceView(core))?.deviceAccepted ?? false,
        remoteEstimatedSize: async () => {
            try {
                const settings = core.services.setting.currentSettings();
                const resource = await core.services.replicator.createRemoteResource(REMOTE_RESOURCE_KINDS.CONNECTION, settings);
                if (!resource) return null;
                const status = await withOwnedRemoteResource(resource, (probe) => probe.getStatus());
                if (!status) return null;
                return typeof status.estimatedSize === "number" ? status.estimatedSize : null;
            } catch (error) {
                writeStderrLine(standardIo, `[Host] The remote size read failed:`, error);
                return null;
            }
        },
        lastReplicationOutcome: () => observedReplication.last,
    };
}

async function writeSettingsFile(standardIo: StandardIo, settingsPath: string, content: string): Promise<void> {
    const temporaryPath = `${settingsPath}.${process.pid}.tmp`;
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(temporaryPath, content, "utf-8");
    await fs.rename(temporaryPath, settingsPath);
    writeStderrLine(standardIo, `[Settings] Saved to ${settingsPath}`);
}

async function unloadIfBooted(standardIo: StandardIo, bootState: RestApiBootState): Promise<void> {
    const core = bootState.core;
    if (core === undefined) return;
    try {
        await core.services.control.onUnload();
    } catch (error) {
        writeStderrLine(standardIo, `[Error] Unloading the core after the start-up failure failed: ${String(error)}`);
    }
}

export async function mainRestApi(standardIo: StandardIo): Promise<void> {
    const parsedOptions = parseRestApiOptions(process.argv.slice(2), process.env);
    if (isConfigurationFailure(parsedOptions)) {
        writeStderrLine(standardIo, `restapi: ${parsedOptions.message}`);
        process.exit(1);
    }
    const options: RestApiOptions = parsedOptions;
    const redact = createCredentialRedactor(options);

    defaultLoggerEnv.minLogLevel = options.logLevel;
    setGlobalLogFunction(() => undefined);

    const databasePath = path.resolve(options.databasePath);
    const settingsPath = options.settingsPath ? path.resolve(options.settingsPath) : path.join(databasePath, RESTAPI_SETTINGS_FILE);

    writeStderrLine(standardIo, `Self-hosted LiveSync restapi`);
    writeStderrLine(standardIo, `Database Path: ${databasePath}`);
    writeStderrLine(standardIo, `Settings:      ${settingsPath}`);
    writeStderrLine(standardIo, "");

    const observedReplication: { last?: ReplicationOutcome } = {};
    const bootState: RestApiBootState = {};
    const ensureBoot = async (): Promise<string | undefined> => {
        if (bootState.booting === undefined) {
            bootState.booting = bootRestApiCore(standardIo, options, databasePath, settingsPath).then((state) => {
                if (typeof state === "string") return state;
                bootState.core = state;
                return undefined;
            });
        }
        return await bootState.booting;
    };

    const bootstrapPort: SettingsBootstrapPort = {
        settingsFileExists: () => settingsFileExists(settingsPath),
        readSetupConfiguration: () => ({ setupUri: options.setupUri, setupPassphrase: options.setupPassphrase }),
        writeSettingsFile: (content) => writeSettingsFile(standardIo, settingsPath, content),
    };

    const localStateResetPort: LocalStateResetPort = {
        databaseDirectory: () => databasePath,
        settingsPath: () => settingsPath,
        listDatabaseDirectory: async () => {
            try {
                const entries = await fs.readdir(databasePath, { withFileTypes: true });
                // Only plain directories are candidates: symlinks are left
                // alone, so the reset never follows a link out of the
                // operator's database directory.
                return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
                throw error;
            }
        },
        removePath: (pathToRemove) => removeLocalStatePath(pathToRemove),
    };

    const startupPort = {
        checkDatabaseDirectory: () => checkDatabaseDirectoryUsable(databasePath),
        resetLocalState: async () => {
            const outcome = await resetLocalState(localStateResetPort);
            return outcome.ok ? undefined : outcome.message;
        },
        prepareSettings: async () => settingsBootstrapOutcomeFailure(await initialiseSettingsIfMissing(bootstrapPort)),
        checkRemoteConfigured: async () => (await ensureBoot()) ?? restapiRemoteConfiguredFailure(standardIo, bootState.core!),
        checkRemoteReachable: async () => restapiRemoteProbeFailure(standardIo, bootState.core!, redact),
        runFirstUnattendedSynchronisation: async () => restapiFirstSynchronisationFailure(standardIo, bootState.core!, options, observedReplication),
        checkDeviceAcceptance: async () => restapiDeviceAcceptanceFailure(bootState.core!, options.deviceName),
    };

    const startupOutcome = await runStartupChecks(startupPort);
    if (isStartupFailure(startupOutcome)) {
        writeStderrLine(standardIo, `[Error] Start-up check '${startupOutcome.step}' failed: ${startupOutcome.message}`);
        await unloadIfBooted(standardIo, bootState);
        process.exit(1);
    }
    const restapiCore = bootState.core;
    if (restapiCore === undefined) {
        writeStderrLine(standardIo, `[Error] The core was not initialised, but the start-up checks did not report a failure.`);
        process.exit(1);
    }

    const statusPort = createRestApiStatusPort(standardIo, restapiCore, observedReplication);

    // The gateway over the core port, shared by both wire surfaces. It is
    // created whatever the remote kind: the MCP surface has no bucket concept
    // and is served for every remote kind, while the S3 surface exists only
    // for remote kinds which carry a bucket identifier.
    const gatewayLog = (message: string, error?: unknown) => {
        if (error === undefined) {
            writeStderrLine(standardIo, `[Gateway] ${redact(message)}`);
        } else {
            writeStderrLine(standardIo, `[Gateway] ${redact(message)}`, error);
        }
    };
    const gateway = createGateway(createCoreGatewayPort({ core: restapiCore, nodeId: options.nodeId, log: gatewayLog }));

    // The S3 surface is served only when the active remote configuration
    // carries a bucket identifier; remote kinds without one (P2P, direct file
    // access) are refused at start-up, and the host then answers plain errors
    // instead of S3 error documents.
    const expectedBucket = deriveExpectedBucket(restapiCore.services.setting.currentSettings());
    let s3Surface: S3Surface | undefined;
    if (expectedBucket === undefined) {
        writeStderrLine(standardIo, `[S3] The active remote configuration carries no bucket identifier; the S3 file API is disabled.`);
    } else {
        const s3Log = (message: string, error?: unknown) => {
            if (error === undefined) {
                writeStderrLine(standardIo, `[S3] ${redact(message)}`);
            } else {
                writeStderrLine(standardIo, `[S3] ${redact(message)}`, error);
            }
        };
        s3Surface = {
            bucket: expectedBucket,
            handler: createS3Adapter({
                gateway,
                bucket: expectedBucket,
                username: options.username,
                password: options.password,
                maxBodySize: options.maxBodySize,
                log: s3Log,
            }),
        };
        writeStderrLine(standardIo, `[S3] Serving the S3 file API for bucket '${expectedBucket}'.`);
    }

    // The MCP surface is always on: the frontend password is required at boot,
    // so there is no missing-token state and no enable flag, and the surface
    // has no bucket concept, so it is served for every remote kind, including
    // the ones which cannot serve S3.
    const mcpPermissions = createMcpPathPermissions(options.mcpWhitelistRead, options.mcpWhitelistWrite);
    const mcpLog = (message: string, error?: unknown) => {
        if (error === undefined) {
            writeStderrLine(standardIo, `[MCP] ${redact(message)}`);
        } else {
            writeStderrLine(standardIo, `[MCP] ${redact(message)}`, error);
        }
    };
    if (mcpPermissions.unrestricted) {
        writeStderrLine(standardIo, `[MCP] Serving the MCP surface at /mcp; the path whitelists are unset, so access is unrestricted.`);
    } else {
        writeStderrLine(
            standardIo,
            `[MCP] Serving the MCP surface at /mcp; readable entries: ${mcpPermissions.readEntries.join("; ") || "(none)"}; writable entries: ${mcpPermissions.writeEntries.join("; ") || "(none)"}.`
        );
    }
    const mcpSurface = createMcpAdapter({
        gateway,
        permissions: mcpPermissions,
        password: options.password,
        maxBodySize: options.maxBodySize,
        log: mcpLog,
    });

    const host = createRestApiHost(options, {
        log: (message, error) => {
            if (error === undefined) {
                writeStderrLine(standardIo, `[Host] ${message}`);
            } else {
                writeStderrLine(standardIo, `[Host] ${message}`, error);
            }
        },
        statusProjection: () => buildStatusProjection(statusPort),
        fileCount: async () => {
            // Count the same population the S3 listing enumerates: the live,
            // non-internal documents of the local database.
            try {
                let count = 0;
                for await (const doc of restapiCore.services.database.localDatabase.findAllNormalDocs()) {
                    if (doc._deleted || doc.deleted) continue;
                    const rawPath = typeof doc.path === "string" ? doc.path : "";
                    if (INTERNAL_DOCUMENT_PREFIXES.some((prefix) => rawPath.startsWith(prefix))) continue;
                    count++;
                }
                return count;
            } catch (error) {
                writeStderrLine(standardIo, `[Host] The home page file count read failed:`, error);
                return null;
            }
        },
        s3: s3Surface,
        mcp: mcpSurface,
    });

    const shutdown = async (signal: string) => {
        writeStderrLine(standardIo, `[Shutdown] Received ${signal}, shutting down gracefully...`);
        try {
            await host.stop();
            await restapiCore.services.control.onUnload();
            writeStderrLine(standardIo, `[Shutdown] Complete`);
            process.exit(0);
        } catch (error) {
            writeStderrLine(standardIo, `[Shutdown] Error:`, error);
            process.exit(1);
        }
    };
    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));

    await host.start();
    writeStderrLine(standardIo, `[Ready] restapi is listening on http://${options.host}:${options.port}`);
    writeStderrLine(standardIo, `[Ready] Press Ctrl+C to stop`);
    await new Promise(() => {});
}
