import { describe, expect, it, vi } from "vitest";
import { seedNodeIdentity, type NodeIdentityDatabase } from "./nodeIdentity";

const NODE_ID = "restapi-node-01";
const NODE_INFO_DOCUMENT_ID = "_local/obsydian_livesync_nodeinfo";

type ControlledDatabase = NodeIdentityDatabase & {
    readNodeInfoDocument: ReturnType<typeof vi.fn>;
    writeNodeInfoDocument: ReturnType<typeof vi.fn>;
};

function makeDatabase(
    overrides: Partial<NodeIdentityDatabase> = {},
    stored: Record<string, unknown> | undefined = undefined
): ControlledDatabase {
    return {
        readNodeInfoDocument: vi.fn(async () => stored),
        writeNodeInfoDocument: vi.fn(async () => true),
        ...overrides,
    } as ControlledDatabase;
}

describe("seedNodeIdentity", () => {
    it("inserts the document with the replicator's own shape when none exists", async () => {
        const database = makeDatabase(undefined, undefined);
        const result = await seedNodeIdentity(database, NODE_ID);
        expect(result).toBe(true);
        expect(database.writeNodeInfoDocument).toHaveBeenCalledTimes(1);
        const document = database.writeNodeInfoDocument.mock.calls[0][0] as Record<string, unknown>;
        expect(document._id).toBe(NODE_INFO_DOCUMENT_ID);
        expect(document.type).toBe("nodeinfo");
        expect(document.nodeid).toBe(NODE_ID);
        expect(document.v20220607).toBe(true);
    });

    it("updates the stored identity in place when it is mismatched", async () => {
        const stored = {
            _id: NODE_INFO_DOCUMENT_ID,
            _rev: "2-abcdef",
            type: "nodeinfo",
            nodeid: "older-node",
            v20220607: true,
        };
        const database = makeDatabase(undefined, stored);
        const result = await seedNodeIdentity(database, NODE_ID);
        expect(result).toBe(true);
        expect(database.writeNodeInfoDocument).toHaveBeenCalledTimes(1);
        const document = database.writeNodeInfoDocument.mock.calls[0][0] as Record<string, unknown>;
        expect(document._id).toBe(NODE_INFO_DOCUMENT_ID);
        expect(document._rev).toBe("2-abcdef");
        expect(document.nodeid).toBe(NODE_ID);
        expect(document.v20220607).toBe(true);
    });

    it("leaves the document untouched when the identity already matches", async () => {
        const stored = { _id: NODE_INFO_DOCUMENT_ID, type: "nodeinfo", nodeid: NODE_ID, v20220607: true };
        const database = makeDatabase(undefined, stored);
        const result = await seedNodeIdentity(database, `  ${NODE_ID}  `);
        expect(result).toBe(true);
        expect(database.writeNodeInfoDocument).not.toHaveBeenCalled();
    });

    it("answers false when the document cannot be written", async () => {
        const database = makeDatabase(
            { writeNodeInfoDocument: vi.fn(async () => false) },
            undefined
        );
        const result = await seedNodeIdentity(database, NODE_ID);
        expect(result).toBe(false);
    });

    it("answers false when the write throws", async () => {
        const database = makeDatabase(
            {
                writeNodeInfoDocument: vi.fn(async () => {
                    throw new Error("disk perished");
                }),
            },
            { _id: NODE_INFO_DOCUMENT_ID, type: "nodeinfo", nodeid: "older-node" }
        );
        const result = await seedNodeIdentity(database, NODE_ID);
        expect(result).toBe(false);
    });

    it("answers false when the read fails instead of overwriting blindly", async () => {
        const database = makeDatabase({
            readNodeInfoDocument: vi.fn(async () => {
                throw new Error("database is closed");
            }),
        });
        const result = await seedNodeIdentity(database, NODE_ID);
        expect(result).toBe(false);
        expect(database.writeNodeInfoDocument).not.toHaveBeenCalled();
    });

    it("answers false when the pinned identity is blank", async () => {
        for (const nodeId of ["", "   "]) {
            const database = makeDatabase();
            const result = await seedNodeIdentity(database, nodeId);
            expect(result).toBe(false);
            expect(database.writeNodeInfoDocument).not.toHaveBeenCalled();
        }
    });
});
