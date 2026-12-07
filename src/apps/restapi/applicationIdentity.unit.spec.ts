import { describe, expect, it } from "vitest";
import type { StandardIo } from "@vrtmrz/livesync-commonlib/context";
import { NodeServiceContext, NodeServiceHub } from "@/apps/cli/services/NodeServiceHub";
import { RESTAPI_APPLICATION_ID, overrideRestApiApplicationIdentity } from "./applicationIdentity";

const DATABASE_PATH = "/tmp/restapi-identity-contract";

const standardIo: StandardIo = {
    readStdin: async () => "",
    prompt: async () => "",
    writeStdout: () => undefined,
    writeStderr: () => undefined,
};

describe("overrideRestApiApplicationIdentity", () => {
    it("replaces the headless host's application identifier on the composed hub", () => {
        const context = new NodeServiceContext(DATABASE_PATH, standardIo);
        const hub = new NodeServiceHub(context.databasePath, context);
        expect(hub.API.getAppID()).not.toBe(RESTAPI_APPLICATION_ID);
        overrideRestApiApplicationIdentity(hub);
        expect(hub.API.getAppID()).toBe(RESTAPI_APPLICATION_ID);
    });

    it("keeps the override stable for repeated reads", () => {
        const context = new NodeServiceContext(DATABASE_PATH, standardIo);
        const hub = new NodeServiceHub(context.databasePath, context);
        overrideRestApiApplicationIdentity(hub);
        expect([hub.API.getAppID(), hub.API.getAppID()]).toStrictEqual([RESTAPI_APPLICATION_ID, RESTAPI_APPLICATION_ID]);
    });
});
