import {
    LOG_LEVEL_DEBUG,
    LOG_LEVEL_INFO,
    LOG_LEVEL_NOTICE,
    LOG_LEVEL_URGENT,
    LOG_LEVEL_VERBOSE,
    type LOG_LEVEL,
} from "octagonal-wheels/common/logger";

export interface RestApiOptions {
    readonly databasePath: string;
    readonly settingsPath: string | undefined;
    readonly host: string;
    readonly port: number;
    readonly logLevel: LOG_LEVEL;
    readonly setupUri: string | undefined;
    readonly setupPassphrase: string | undefined;
    readonly deviceName: string;
    readonly nodeId: string;
    readonly firstBootAutoAcceptDevice: boolean;
    /** The Signature Version 4 access key of the S3 frontend credential pair. */
    readonly username: string;
    /** The Signature Version 4 secret key of the S3 frontend credential pair. Environment-only, never logged. */
    readonly password: string;
    /** The request body cap of the S3 file API, in bytes. */
    readonly maxBodySize: number;
    /**
     * The raw MCP read-whitelist variable: a semi-colon separated list of
     * Vault-relative path entries, or undefined when unset. Parsing and
     * matching are MCP-surface policy (mcpPolicy); the options contract only
     * carries the environment strings. Environment-only, with no flag form.
     */
    readonly mcpWhitelistRead: string | undefined;
    /** The raw MCP write-whitelist variable, in the same format; implicitly grants read. */
    readonly mcpWhitelistWrite: string | undefined;
}

export interface ConfigurationFailure {
    readonly message: string;
}

export function isConfigurationFailure(value: RestApiOptions | ConfigurationFailure): value is ConfigurationFailure {
    return "message" in value;
}

export const RESTAPI_DEFAULT_HOST = "0.0.0.0";
export const RESTAPI_DEFAULT_PORT = 30012;
export const RESTAPI_DEFAULT_LOG_LEVEL_NAME = "notice";
/** The default request body cap of the S3 file API: 256 MiB. */
export const RESTAPI_DEFAULT_MAX_BODY_SIZE = 256 * 1024 * 1024;

export const RESTAPI_LOG_LEVEL_NAMES: Readonly<Record<string, LOG_LEVEL>> = {
    debug: LOG_LEVEL_DEBUG,
    verbose: LOG_LEVEL_VERBOSE,
    info: LOG_LEVEL_INFO,
    notice: LOG_LEVEL_NOTICE,
    urgent: LOG_LEVEL_URGENT,
};

export const RESTAPI_ACCEPTED_LOG_LEVELS = Object.keys(RESTAPI_LOG_LEVEL_NAMES).join(", ");

export const RESTAPI_ENVIRONMENT_VARIABLES = {
    database: "LIVESYNC_RESTAPI_DATABASE",
    settings: "LIVESYNC_RESTAPI_SETTINGS",
    host: "LIVESYNC_RESTAPI_HOST",
    port: "LIVESYNC_RESTAPI_PORT",
    logLevel: "LIVESYNC_RESTAPI_LOG_LEVEL",
    setupUri: "LIVESYNC_RESTAPI_SETUP_URI",
    setupPassphrase: "LIVESYNC_RESTAPI_SETUP_PASSPHRASE",
    deviceName: "LIVESYNC_RESTAPI_DEVICE_NAME",
    nodeId: "LIVESYNC_RESTAPI_NODE_ID",
    firstBootAutoAcceptDevice: "LIVESYNC_RESTAPI_FIRST_BOOT_AUTO_ACCEPT_DEVICE",
    username: "LIVESYNC_RESTAPI_USERNAME",
    password: "LIVESYNC_RESTAPI_PASSWORD",
    maxBodySize: "LIVESYNC_RESTAPI_MAX_BODY_SIZE",
    mcpWhitelistRead: "LIVESYNC_RESTAPI_MCP_WHITELIST_READ",
    mcpWhitelistWrite: "LIVESYNC_RESTAPI_MCP_WHITELIST_WRITE",
} as const;

export const RESTAPI_FLAG_NAMES = {
    database: "--database",
    settings: "--settings",
    host: "--host",
    port: "--port",
    logLevel: "--log-level",
    setupUri: "--setup-uri",
    deviceName: "--device-name",
    nodeId: "--node-id",
    firstBootAutoAcceptDevice: "--first-boot-auto-accept-device",
    username: "--username",
    maxBodySize: "--max-body-size",
} as const;

const RESTAPI_ACCEPTED_FLAGS = Object.values(RESTAPI_FLAG_NAMES).join(", ");
const RESTAPI_PASSPHRASE_ONLY_ENVIRONMENT = `The decode passphrase is accepted only through the environment variable ${RESTAPI_ENVIRONMENT_VARIABLES.setupPassphrase}, so that it does not appear in process listings or shell histories.`;
const RESTAPI_PASSWORD_ONLY_ENVIRONMENT = `The S3 frontend password is accepted only through the environment variable ${RESTAPI_ENVIRONMENT_VARIABLES.password}, so that it does not appear in process listings or shell histories.`;
const RESTAPI_CREDENTIALS_REQUIRED = `The S3 file API requires a frontend credential pair: set the environment variable ${RESTAPI_ENVIRONMENT_VARIABLES.username} and the environment variable ${RESTAPI_ENVIRONMENT_VARIABLES.password}. The username may also be given with ${RESTAPI_FLAG_NAMES.username}, but the password is accepted only through the environment.`;
const RESTAPI_SWITCH_FLAG = RESTAPI_FLAG_NAMES.firstBootAutoAcceptDevice;
const RESTAPI_SWITCH_ENVIRONMENT = RESTAPI_ENVIRONMENT_VARIABLES.firstBootAutoAcceptDevice;

function parseSwitchBoolean(source: string): boolean | undefined {
    const normalised = source.trim().toLowerCase();
    return normalised === "true" || normalised === "1" ? true
        : normalised === "false" || normalised === "0" ? false
        : undefined;
}

function environmentValue(
    name: keyof typeof RESTAPI_ENVIRONMENT_VARIABLES,
    environment: Record<string, string | undefined>
): string | undefined {
    const value = environment[RESTAPI_ENVIRONMENT_VARIABLES[name]];
    return value === undefined ? undefined : value.trim();
}

function providedValue(source: string | undefined): string | undefined {
    if (source === undefined) return undefined;
    const trimmed = source.trim();
    return trimmed === "" ? undefined : trimmed;
}

function readOption(
    flags: Record<string, string>,
    environment: Record<string, string | undefined>,
    flag: string,
    environmentName: keyof typeof RESTAPI_ENVIRONMENT_VARIABLES
): string | undefined {
    return providedValue(flags[flag] ?? environmentValue(environmentName, environment));
}

interface restapiParsedArguments {
    readonly flags: Record<string, string>;
    readonly failure: string | undefined;
}

function parseRestApiArguments(argumentsList: string[]): restapiParsedArguments {
    const flags: Record<string, string> = {};
    for (let index = 0; index < argumentsList.length; index++) {
        const argument = argumentsList[index];
        const inlineSeparator = argument.indexOf("=");
        const flagName = inlineSeparator === -1 ? argument : argument.slice(0, inlineSeparator);
        if (flagName === "--setup-passphrase") {
            return { flags, failure: RESTAPI_PASSPHRASE_ONLY_ENVIRONMENT };
        }
        if (flagName === "--password") {
            return { flags, failure: RESTAPI_PASSWORD_ONLY_ENVIRONMENT };
        }
        if (!(Object.values(RESTAPI_FLAG_NAMES) as string[]).includes(flagName)) {
            return { flags, failure: `Unknown argument '${argument}'. Accepted flags are: ${RESTAPI_ACCEPTED_FLAGS}.` };
        }
        if (flagName === RESTAPI_SWITCH_FLAG) {
            // The first-boot auto-accept switch takes no separate value: it is
            // given bare, or with an explicit boolean after '='.
            if (inlineSeparator !== -1) {
                const value = parseSwitchBoolean(argument.slice(inlineSeparator + 1));
                if (value === undefined) {
                    return {
                        flags,
                        failure: `The switch ${RESTAPI_SWITCH_ENVIRONMENT} or ${RESTAPI_SWITCH_FLAG} accepts 'true', 'false', '1', or '0', not '${argument.slice(inlineSeparator + 1)}'.`,
                    };
                }
                flags[flagName] = value ? "true" : "false";
                continue;
            }
            const next = argumentsList[index + 1];
            if (next !== undefined && !next.startsWith("--")) {
                return {
                    flags,
                    failure: `The switch '${RESTAPI_SWITCH_FLAG}' takes no separate value. Give it bare to enable it, or with '=true' or '=false'.`,
                };
            }
            flags[flagName] = "true";
            continue;
        }
        if (inlineSeparator !== -1) {
            flags[flagName] = argumentsList[index].slice(inlineSeparator + 1);
            continue;
        }
        const next = argumentsList[index + 1];
        if (next === undefined || next.startsWith("--")) {
            return { flags, failure: `The flag '${flagName}' requires a value.` };
        }
        flags[flagName] = next;
        index++;
    }
    return { flags, failure: undefined };
}

export function parseRestApiOptions(
    argumentsList: string[],
    environment: Record<string, string | undefined>
): RestApiOptions | ConfigurationFailure {
    const parsedArguments = parseRestApiArguments(argumentsList);
    if (parsedArguments.failure !== undefined) {
        return { message: parsedArguments.failure };
    }

    const databasePath = readOption(
        parsedArguments.flags,
        environment,
        RESTAPI_FLAG_NAMES.database,
        "database"
    );
    if (databasePath === undefined) {
        return {
            message: `A database directory is required. Provide it with ${RESTAPI_FLAG_NAMES.database} or the environment variable ${RESTAPI_ENVIRONMENT_VARIABLES.database}.`,
        };
    }

    const deviceName = readOption(parsedArguments.flags, environment, RESTAPI_FLAG_NAMES.deviceName, "deviceName");
    if (deviceName === undefined) {
        return {
            message: `A device name is required to identify this restapi instance. Provide it with ${RESTAPI_FLAG_NAMES.deviceName} or the environment variable ${RESTAPI_ENVIRONMENT_VARIABLES.deviceName}.`,
        };
    }

    const nodeId = readOption(parsedArguments.flags, environment, RESTAPI_FLAG_NAMES.nodeId, "nodeId");
    if (nodeId === undefined) {
        return {
            message: `A node identity is required so that ephemeral boots keep the same remote device. Provide it with ${RESTAPI_FLAG_NAMES.nodeId} or the environment variable ${RESTAPI_ENVIRONMENT_VARIABLES.nodeId}, and make it unique per device.`,
        };
    }

    // The S3 frontend credential pair is required at boot. The password follows
    // the setup-passphrase precedent: environment-only, never a command-line
    // flag, and never logged.
    const username = readOption(parsedArguments.flags, environment, RESTAPI_FLAG_NAMES.username, "username");
    const password = providedValue(environmentValue("password", environment));
    if (username === undefined || password === undefined) {
        return { message: RESTAPI_CREDENTIALS_REQUIRED };
    }

    const maxBodySizeSource = readOption(parsedArguments.flags, environment, RESTAPI_FLAG_NAMES.maxBodySize, "maxBodySize");
    let maxBodySize = RESTAPI_DEFAULT_MAX_BODY_SIZE;
    if (maxBodySizeSource !== undefined) {
        const parsedMaxBodySize = Number.parseInt(maxBodySizeSource, 10);
        if (Number.isNaN(parsedMaxBodySize) || `${parsedMaxBodySize}` !== maxBodySizeSource || parsedMaxBodySize < 1) {
            return {
                message: `Invalid body size cap '${maxBodySizeSource}'. The cap must be a positive whole number of bytes, given with ${RESTAPI_FLAG_NAMES.maxBodySize} or the environment variable ${RESTAPI_ENVIRONMENT_VARIABLES.maxBodySize}.`,
            };
        }
        maxBodySize = parsedMaxBodySize;
    }

    const portSource = readOption(parsedArguments.flags, environment, RESTAPI_FLAG_NAMES.port, "port");
    if (portSource !== undefined) {
        const port = Number.parseInt(portSource, 10);
        if (Number.isNaN(port) || `${port}` !== portSource || port < 1 || port > 65535) {
            return {
                message: `Invalid port value '${portSource}'. Port must be an integer between 1 and 65535.`,
            };
        }
    }
    const port = portSource === undefined ? RESTAPI_DEFAULT_PORT : Number.parseInt(portSource, 10);

    const logLevelName = readOption(parsedArguments.flags, environment, RESTAPI_FLAG_NAMES.logLevel, "logLevel");
    const logLevel = logLevelName === undefined ? undefined : RESTAPI_LOG_LEVEL_NAMES[logLevelName.toLowerCase()];
    if (logLevelName !== undefined && logLevel === undefined) {
        return {
            message: `Invalid log level '${logLevelName}'. Accepted levels are: ${RESTAPI_ACCEPTED_LOG_LEVELS}.`,
        };
    }

    const switchFlagValue = providedValue(parsedArguments.flags[RESTAPI_SWITCH_FLAG]);
    const switchEnvironmentValue = providedValue(environment[RESTAPI_SWITCH_ENVIRONMENT]);
    // Where both are given, the flag wins over the environment.
    const switchSource = switchFlagValue ?? switchEnvironmentValue;
    let firstBootAutoAcceptDevice = false;
    if (switchSource !== undefined) {
        const switchValue = parseSwitchBoolean(switchSource);
        if (switchValue === undefined) {
            return {
                message: `The switch ${RESTAPI_ENVIRONMENT_VARIABLES.firstBootAutoAcceptDevice} accepts 'true', 'false', '1', or '0', not '${switchSource}'.`,
            };
        }
        firstBootAutoAcceptDevice = switchValue;
    }

    return {
        databasePath,
        settingsPath: readOption(parsedArguments.flags, environment, RESTAPI_FLAG_NAMES.settings, "settings"),
        host: readOption(parsedArguments.flags, environment, RESTAPI_FLAG_NAMES.host, "host") ?? RESTAPI_DEFAULT_HOST,
        port,
        logLevel: logLevel ?? RESTAPI_LOG_LEVEL_NAMES[RESTAPI_DEFAULT_LOG_LEVEL_NAME],
        setupUri: readOption(parsedArguments.flags, environment, RESTAPI_FLAG_NAMES.setupUri, "setupUri"),
        setupPassphrase: environmentValue("setupPassphrase", environment),
        deviceName,
        nodeId,
        firstBootAutoAcceptDevice,
        username,
        password,
        maxBodySize,
        // The MCP whitelists are environment-only: no flag form exists, so a
        // flag attempt fails with the unknown-argument error.
        mcpWhitelistRead: providedValue(environmentValue("mcpWhitelistRead", environment)),
        mcpWhitelistWrite: providedValue(environmentValue("mcpWhitelistWrite", environment)),
    };
}
