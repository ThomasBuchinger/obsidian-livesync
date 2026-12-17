import { describe, expect, it } from "vitest";
import { LOG_LEVEL_NOTICE } from "octagonal-wheels/common/logger";
import {
    RESTAPI_DEFAULT_HOST,
    RESTAPI_DEFAULT_PORT,
    RESTAPI_DEFAULT_MAX_BODY_SIZE,
    RESTAPI_LOG_LEVEL_NAMES,
    RESTAPI_ENVIRONMENT_VARIABLES,
    RESTAPI_FLAG_NAMES,
    isConfigurationFailure,
    parseRestApiOptions,
    type ConfigurationFailure,
    type RestApiOptions,
} from "./restApiOptions";

function environmentFrom(values: Partial<Record<keyof typeof RESTAPI_ENVIRONMENT_VARIABLES, string>>): Record<string, string> {
    return Object.fromEntries(
        Object.entries(values)
            .filter(([, value]) => value !== undefined)
            .map(([name, value]) => [RESTAPI_ENVIRONMENT_VARIABLES[name as keyof typeof RESTAPI_ENVIRONMENT_VARIABLES], String(value)])
    );
}

const BASE_ENVIRONMENT = { database: "/srv/db", deviceName: "device", nodeId: "node-a", username: "s3-user", password: "s3-secret" };

describe("parseRestApiOptions", () => {
    it("returns the defaults with only the required configuration given", () => {
        const result = parseRestApiOptions(
            [],
            environmentFrom({ database: "/srv/livesync/db", deviceName: "backup-node", nodeId: "node-abc123", username: "s3-user", password: "s3-secret" })
        );
        expect(isConfigurationFailure(result)).toBe(false);
        const options = result as RestApiOptions;
        expect(options.databasePath).toBe("/srv/livesync/db");
        expect(options.settingsPath).toBeUndefined();
        expect(options.host).toBe(RESTAPI_DEFAULT_HOST);
        expect(options.port).toBe(RESTAPI_DEFAULT_PORT);
        expect(options.logLevel).toBe(LOG_LEVEL_NOTICE);
        expect(options.setupUri).toBeUndefined();
        expect(options.setupPassphrase).toBeUndefined();
        expect(options.deviceName).toBe("backup-node");
        expect(options.nodeId).toBe("node-abc123");
        expect(options.firstBootAutoAcceptDevice).toBe(false);
        expect(options.username).toBe("s3-user");
        expect(options.password).toBe("s3-secret");
        expect(options.maxBodySize).toBe(RESTAPI_DEFAULT_MAX_BODY_SIZE);
    });

    it("requires the node identity with an actionable message when it is absent", () => {
        const result = parseRestApiOptions([], environmentFrom({ database: "/srv/db", deviceName: "device" }));
        expect(isConfigurationFailure(result)).toBe(true);
        if (isConfigurationFailure(result)) {
            expect(result.message).toContain(RESTAPI_FLAG_NAMES.nodeId);
            expect(result.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.nodeId);
        }
        const blank = parseRestApiOptions(
            [`${RESTAPI_FLAG_NAMES.nodeId}=   `],
            environmentFrom({ database: "/srv/db", deviceName: "device" })
        );
        expect(isConfigurationFailure(blank)).toBe(true);
        if (isConfigurationFailure(blank)) {
            expect(blank.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.nodeId);
        }
    });

    it("accepts the first-boot auto-accept switch bare, with an explicit value, and from the environment", () => {
        const bare = parseRestApiOptions([RESTAPI_FLAG_NAMES.firstBootAutoAcceptDevice], environmentFrom(BASE_ENVIRONMENT));
        expect(isConfigurationFailure(bare)).toBe(false);
        expect(!isConfigurationFailure(bare) && bare.firstBootAutoAcceptDevice).toBe(true);

        const explicitFalse = parseRestApiOptions(
            [`${RESTAPI_FLAG_NAMES.firstBootAutoAcceptDevice}=false`],
            environmentFrom(BASE_ENVIRONMENT)
        );
        expect(isConfigurationFailure(explicitFalse)).toBe(false);
        expect(!isConfigurationFailure(explicitFalse) && explicitFalse.firstBootAutoAcceptDevice).toBe(false);

        const explicitOne = parseRestApiOptions(
            [`${RESTAPI_FLAG_NAMES.firstBootAutoAcceptDevice}=1`],
            environmentFrom(BASE_ENVIRONMENT)
        );
        expect(isConfigurationFailure(explicitOne)).toBe(false);
        expect(!isConfigurationFailure(explicitOne) && explicitOne.firstBootAutoAcceptDevice).toBe(true);

        const fromEnvironment = parseRestApiOptions([], environmentFrom({ ...BASE_ENVIRONMENT, firstBootAutoAcceptDevice: "true" }));
        expect(isConfigurationFailure(fromEnvironment)).toBe(false);
        expect(!isConfigurationFailure(fromEnvironment) && fromEnvironment.firstBootAutoAcceptDevice).toBe(true);

        const zeroFromEnvironment = parseRestApiOptions(
            [],
            environmentFrom({ ...BASE_ENVIRONMENT, firstBootAutoAcceptDevice: "0" })
        );
        expect(isConfigurationFailure(zeroFromEnvironment)).toBe(false);
        expect(!isConfigurationFailure(zeroFromEnvironment) && zeroFromEnvironment.firstBootAutoAcceptDevice).toBe(false);
    });

    it("prefers the switch flag over the environment, honouring 'false' over a true environment", () => {
        const result = parseRestApiOptions(
            [`${RESTAPI_FLAG_NAMES.firstBootAutoAcceptDevice}=0`],
            environmentFrom({ ...BASE_ENVIRONMENT, firstBootAutoAcceptDevice: "true" })
        );
        expect(isConfigurationFailure(result)).toBe(false);
        expect(!isConfigurationFailure(result) && result.firstBootAutoAcceptDevice).toBe(false);
    });

    it("refuses invalid boolean values for the first-boot auto-accept switch", () => {
        const fromFlag = parseRestApiOptions(
            [`${RESTAPI_FLAG_NAMES.firstBootAutoAcceptDevice}=maybe`],
            environmentFrom(BASE_ENVIRONMENT)
        );
        expect(isConfigurationFailure(fromFlag)).toBe(true);
        if (isConfigurationFailure(fromFlag)) {
            expect(fromFlag.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.firstBootAutoAcceptDevice);
            expect(fromFlag.message).toContain("maybe");
        }
        const fromEnvironment = parseRestApiOptions(
            [],
            environmentFrom({ ...BASE_ENVIRONMENT, firstBootAutoAcceptDevice: "yes" })
        );
        expect(isConfigurationFailure(fromEnvironment)).toBe(true);
        if (isConfigurationFailure(fromEnvironment)) {
            expect(fromEnvironment.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.firstBootAutoAcceptDevice);
            expect(fromEnvironment.message).toContain("yes");
        }
    });

    it("refuses a separate value after the first-boot auto-accept switch", () => {
        const result = parseRestApiOptions(
            [RESTAPI_FLAG_NAMES.firstBootAutoAcceptDevice, "true"],
            environmentFrom(BASE_ENVIRONMENT)
        );
        expect(isConfigurationFailure(result)).toBe(true);
        if (isConfigurationFailure(result)) {
            expect(result.message).toContain(RESTAPI_FLAG_NAMES.firstBootAutoAcceptDevice);
            expect(result.message).toContain("takes no separate value");
        }
    });

    it("prefers flags over the environment, accepting both flag spelling forms", () => {
        const environment = environmentFrom({
            database: "/env/database",
            settings: "/env/settings.json",
            host: "127.0.0.1",
            port: "30099",
            logLevel: "verbose",
            setupUri: "obsidian://setuplivesync?settings=env",
            setupPassphrase: "env-passphrase",
            deviceName: "env-device",
            nodeId: "env-node",
            username: "env-user",
            password: "env-secret",
        });
        const argumentsList = [
            RESTAPI_FLAG_NAMES.database,
            "/flag/database",
            `${RESTAPI_FLAG_NAMES.settings}=/flag/settings.json`,
            RESTAPI_FLAG_NAMES.host,
            "10.0.0.1",
            `${RESTAPI_FLAG_NAMES.port}=31000`,
            RESTAPI_FLAG_NAMES.logLevel,
            "info",
            `${RESTAPI_FLAG_NAMES.setupUri}=obsidian://setuplivesync?settings=flag`,
            `${RESTAPI_FLAG_NAMES.deviceName}=flag-device`,
            `${RESTAPI_FLAG_NAMES.nodeId}=flag-node`,
        ];
        const result = parseRestApiOptions(argumentsList, environment);
        expect(isConfigurationFailure(result)).toBe(false);
        const options = result as RestApiOptions;
        expect(options.databasePath).toBe("/flag/database");
        expect(options.settingsPath).toBe("/flag/settings.json");
        expect(options.host).toBe("10.0.0.1");
        expect(options.port).toBe(31000);
        expect(options.logLevel).toBe(RESTAPI_LOG_LEVEL_NAMES["info"]);
        expect(options.setupUri).toBe("obsidian://setuplivesync?settings=flag");
        expect(options.setupPassphrase).toBe("env-passphrase");
        expect(options.deviceName).toBe("flag-device");
        expect(options.nodeId).toBe("flag-node");
    });

    it("refuses the passphrase flag with the environment-only guidance", () => {
        const configuration = [
            RESTAPI_FLAG_NAMES.database,
            "/flag/database",
            `${RESTAPI_FLAG_NAMES.deviceName}=flag-device`,
            `${RESTAPI_FLAG_NAMES.nodeId}=flag-node`,
        ];
        for (const form of ["--setup-passphrase", "--setup-passphrase=value"]) {
            const result = parseRestApiOptions([...configuration, form], environmentFrom({ deviceName: "device" }));
            expect(isConfigurationFailure(result), `the form '${form}' should be refused`).toBe(true);
            if (isConfigurationFailure(result)) {
                expect(result.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.setupPassphrase);
                expect(result.message).toContain("environment variable");
            }
        }
        const result = parseRestApiOptions(["--setup-passphrase"], {});
        expect(isConfigurationFailure(result)).toBe(true);
    });

    it("accepts all documented log level names regardless of case", () => {
        for (const name of Object.keys(RESTAPI_LOG_LEVEL_NAMES)) {
            const result = parseRestApiOptions(
                [RESTAPI_FLAG_NAMES.logLevel, name.toUpperCase()],
                environmentFrom(BASE_ENVIRONMENT)
            );
            expect(isConfigurationFailure(result), `the level '${name}' should be accepted`).toBe(false);
            if (!isConfigurationFailure(result)) {
                expect(result.logLevel).toBe(RESTAPI_LOG_LEVEL_NAMES[name]);
            }
        }
    });

    it("refuses a missing database path with an actionable message", () => {
        const withFlag = parseRestApiOptions([RESTAPI_FLAG_NAMES.deviceName, "device", RESTAPI_FLAG_NAMES.nodeId, "node-a"], {});
        expect(isConfigurationFailure(withFlag)).toBe(true);
        if (isConfigurationFailure(withFlag)) {
            expect(withFlag.message).toContain(RESTAPI_FLAG_NAMES.database);
        }
        const fromEnvironment = parseRestApiOptions([], environmentFrom({ deviceName: "device", nodeId: "node-a" }));
        expect(isConfigurationFailure(fromEnvironment)).toBe(true);
        if (isConfigurationFailure(fromEnvironment)) {
            expect(fromEnvironment.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.database);
        }
    });

    it("refuses a missing device name with an actionable message", () => {
        const result = parseRestApiOptions([], environmentFrom({ database: "/srv/db", nodeId: "node-a" }));
        expect(isConfigurationFailure(result)).toBe(true);
        if (isConfigurationFailure(result)) {
            expect(result.message).toContain(RESTAPI_FLAG_NAMES.deviceName);
            expect(result.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.deviceName);
        }
    });

    it("treats empty and blank values for required configuration as absent", () => {
        const result = parseRestApiOptions(
            [RESTAPI_FLAG_NAMES.database, "   ", `${RESTAPI_FLAG_NAMES.deviceName}=device`, `${RESTAPI_FLAG_NAMES.database}=`, `${RESTAPI_FLAG_NAMES.nodeId}=node-a`],
            environmentFrom({ deviceName: "device" })
        );
        expect(isConfigurationFailure(result)).toBe(true);
        if (isConfigurationFailure(result)) {
            expect(result.message).toContain(RESTAPI_FLAG_NAMES.database);
        }
    });

    it("refuses unknown arguments", () => {
        const result = parseRestApiOptions(
            [RESTAPI_FLAG_NAMES.database, "/srv/db", "--vault", "/some/vault", `${RESTAPI_FLAG_NAMES.deviceName}=device`],
            {}
        );
        expect(isConfigurationFailure(result)).toBe(true);
        if (isConfigurationFailure(result)) {
            expect(result.message).toContain("--vault");
            expect(result.message).toContain("Accepted flags");
        }
    });

    it("refuses a flag given without a value", () => {
        const result = parseRestApiOptions(
            [RESTAPI_FLAG_NAMES.port, RESTAPI_FLAG_NAMES.deviceName, "device", RESTAPI_FLAG_NAMES.database, "/srv/db"],
            {}
        );
        expect(isConfigurationFailure(result)).toBe(true);
        if (isConfigurationFailure(result)) {
            expect(result.message).toContain("requires a value");
        }
    });

    it("refuses invalid port values", () => {
        for (const port of ["0", "65536", "-3", "abc", "30012.5", "1e4"]) {
            const result = parseRestApiOptions(
                [
                    RESTAPI_FLAG_NAMES.database,
                    "/srv/db",
                    RESTAPI_FLAG_NAMES.deviceName,
                    "device",
                    `${RESTAPI_FLAG_NAMES.nodeId}=node-a`,
                    RESTAPI_FLAG_NAMES.port,
                    port,
                ],
                environmentFrom({ username: "s3-user", password: "s3-secret" })
            );
            expect(isConfigurationFailure(result), `the port '${port}' should be refused`).toBe(true);
            if (isConfigurationFailure(result)) {
                expect(result.message).toContain(port);
            }
        }
    });

    it("refuses an invalid log level with the accepted names", () => {
        const result = parseRestApiOptions(
            [
                RESTAPI_FLAG_NAMES.database,
                "/srv/db",
                RESTAPI_FLAG_NAMES.deviceName,
                "device",
                `${RESTAPI_FLAG_NAMES.nodeId}=node-a`,
                RESTAPI_FLAG_NAMES.logLevel,
                "chatty",
            ],
            environmentFrom({ username: "s3-user", password: "s3-secret" })
        );
        expect(isConfigurationFailure(result)).toBe(true);
        if (isConfigurationFailure(result)) {
            expect(result.message).toContain("chatty");
            expect(result.message).toContain("notice");
        }
    });

    it("trims surrounding white space from environment values", () => {
        const result = parseRestApiOptions(
            [],
            environmentFrom({ database: "  /srv/livesync/db ", deviceName: " device ", nodeId: " node-a ", username: " s3-user ", password: " s3-secret " })
        );
        expect(isConfigurationFailure(result)).toBe(false);
        if (!isConfigurationFailure(result)) {
            expect(result.databasePath).toBe("/srv/livesync/db");
            expect(result.deviceName).toBe("device");
            expect(result.nodeId).toBe("node-a");
            expect(result.username).toBe("s3-user");
            expect(result.password).toBe("s3-secret");
        }
    });

    it("requires the S3 frontend credential pair at boot with an actionable message", () => {
        const withoutPassword = parseRestApiOptions([], environmentFrom({ ...BASE_ENVIRONMENT, password: undefined }));
        expect(isConfigurationFailure(withoutPassword)).toBe(true);
        if (isConfigurationFailure(withoutPassword)) {
            expect(withoutPassword.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.username);
            expect(withoutPassword.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.password);
        }
        const withoutUsername = parseRestApiOptions([], environmentFrom({ ...BASE_ENVIRONMENT, username: undefined }));
        expect(isConfigurationFailure(withoutUsername)).toBe(true);
        if (isConfigurationFailure(withoutUsername)) {
            expect(withoutUsername.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.username);
        }
        const withoutBoth = parseRestApiOptions([], environmentFrom({ database: "/srv/db", deviceName: "device", nodeId: "node-a" }));
        expect(isConfigurationFailure(withoutBoth)).toBe(true);
        if (isConfigurationFailure(withoutBoth)) {
            expect(withoutBoth.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.username);
            expect(withoutBoth.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.password);
        }
    });

    it("treats blank credential values as absent", () => {
        const blankPassword = parseRestApiOptions([], environmentFrom({ ...BASE_ENVIRONMENT, password: "   " }));
        expect(isConfigurationFailure(blankPassword)).toBe(true);
        const blankUsername = parseRestApiOptions(
            [`${RESTAPI_FLAG_NAMES.username}=  `],
            environmentFrom({ ...BASE_ENVIRONMENT, username: undefined })
        );
        expect(isConfigurationFailure(blankUsername)).toBe(true);
        if (isConfigurationFailure(blankUsername)) {
            expect(blankUsername.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.username);
        }
    });

    it("accepts the username from the flag and the password from the environment only", () => {
        const result = parseRestApiOptions(
            [RESTAPI_FLAG_NAMES.username, "flag-user"],
            environmentFrom({ ...BASE_ENVIRONMENT, username: undefined, password: "env-secret" })
        );
        expect(isConfigurationFailure(result)).toBe(false);
        if (!isConfigurationFailure(result)) {
            expect(result.username).toBe("flag-user");
            expect(result.password).toBe("env-secret");
        }
        // The flag wins over the environment for the username.
        const flagWins = parseRestApiOptions(
            [`${RESTAPI_FLAG_NAMES.username}=flag-user`],
            environmentFrom({ ...BASE_ENVIRONMENT, username: "env-user", password: "env-secret" })
        );
        expect(isConfigurationFailure(flagWins)).toBe(false);
        if (!isConfigurationFailure(flagWins)) {
            expect(flagWins.username).toBe("flag-user");
        }
    });

    it("refuses the password flag with the environment-only guidance", () => {
        for (const form of ["--password", "--password=value"]) {
            const result = parseRestApiOptions([form], environmentFrom(BASE_ENVIRONMENT));
            expect(isConfigurationFailure(result), `the form '${form}' should be refused`).toBe(true);
            if (isConfigurationFailure(result)) {
                expect(result.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.password);
                expect(result.message).toContain("environment variable");
            }
        }
        const result = parseRestApiOptions(["--password"], {});
        expect(isConfigurationFailure(result)).toBe(true);
    });

    it("accepts the body size cap from the flag and the environment, and defaults it to 256 MiB", () => {
        const defaulted = parseRestApiOptions([], environmentFrom(BASE_ENVIRONMENT));
        expect(isConfigurationFailure(defaulted)).toBe(false);
        if (!isConfigurationFailure(defaulted)) {
            expect(defaulted.maxBodySize).toBe(256 * 1024 * 1024);
        }
        const fromFlag = parseRestApiOptions(
            [`${RESTAPI_FLAG_NAMES.maxBodySize}=1048576`],
            environmentFrom(BASE_ENVIRONMENT)
        );
        expect(isConfigurationFailure(fromFlag)).toBe(false);
        if (!isConfigurationFailure(fromFlag)) {
            expect(fromFlag.maxBodySize).toBe(1048576);
        }
        const fromEnvironment = parseRestApiOptions(
            [],
            environmentFrom({ ...BASE_ENVIRONMENT, maxBodySize: "2097152" })
        );
        expect(isConfigurationFailure(fromEnvironment)).toBe(false);
        if (!isConfigurationFailure(fromEnvironment)) {
            expect(fromEnvironment.maxBodySize).toBe(2097152);
        }
    });

    it("refuses invalid body size cap values", () => {
        for (const value of ["0", "-5", "abc", "1024.5", "1e4", " 12x "]) {
            const result = parseRestApiOptions(
                [`${RESTAPI_FLAG_NAMES.maxBodySize}=${value}`],
                environmentFrom(BASE_ENVIRONMENT)
            );
            expect(isConfigurationFailure(result), `the body size cap '${value}' should be refused`).toBe(true);
            if (isConfigurationFailure(result)) {
                expect(result.message).toContain(RESTAPI_ENVIRONMENT_VARIABLES.maxBodySize);
            }
        }
        const fromEnvironment = parseRestApiOptions(
            [],
            environmentFrom({ ...BASE_ENVIRONMENT, maxBodySize: "-1" })
        );
        expect(isConfigurationFailure(fromEnvironment)).toBe(true);
    });

    it("leaves the MCP whitelists unset by default", () => {
        const result = parseRestApiOptions([], environmentFrom(BASE_ENVIRONMENT));
        expect(isConfigurationFailure(result)).toBe(false);
        if (!isConfigurationFailure(result)) {
            expect(result.mcpWhitelistRead).toBeUndefined();
            expect(result.mcpWhitelistWrite).toBeUndefined();
        }
    });

    it("carries the MCP whitelists from the environment as raw strings", () => {
        const result = parseRestApiOptions(
            [],
            environmentFrom({ ...BASE_ENVIRONMENT, mcpWhitelistRead: "example;notes", mcpWhitelistWrite: "inbox" })
        );
        expect(isConfigurationFailure(result)).toBe(false);
        if (!isConfigurationFailure(result)) {
            // The options contract carries the raw environment strings; the
            // parsing and matching are MCP-surface policy.
            expect(result.mcpWhitelistRead).toBe("example;notes");
            expect(result.mcpWhitelistWrite).toBe("inbox");
        }
    });

    it("treats a blank MCP whitelist variable as unset", () => {
        const result = parseRestApiOptions([], environmentFrom({ ...BASE_ENVIRONMENT, mcpWhitelistRead: "   " }));
        expect(isConfigurationFailure(result)).toBe(false);
        if (!isConfigurationFailure(result)) {
            expect(result.mcpWhitelistRead).toBeUndefined();
        }
    });

    it("refuses whitelist flag forms, because the whitelists are environment-only", () => {
        for (const form of ["--mcp-whitelist-read=example", "--mcp-whitelist-write=inbox"]) {
            const result = parseRestApiOptions([form], environmentFrom(BASE_ENVIRONMENT));
            expect(isConfigurationFailure(result), `the form '${form}' should be refused`).toBe(true);
            if (isConfigurationFailure(result)) {
                expect(result.message).toContain("Unknown argument");
            }
        }
    });
});
