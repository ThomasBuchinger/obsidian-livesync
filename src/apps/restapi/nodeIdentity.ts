import { NODEINFO_DOCID } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { resolveWithIgnoreKnownError } from "@vrtmrz/livesync-commonlib/compat/common/utils";

/**
 * The node-info document through which the composition establishes its
 * identity to the remote. This is the existing document kind; it carries no
 * new document type.
 */
export interface NodeIdentityDocument {
    readonly [key: string]: unknown;
    readonly nodeid?: unknown;
}

export interface NodeIdentityDatabase {
    /**
     * Read the stored node-info document, or undefined when the document does
     * not exist yet. Reading may throw when the database is unusable.
     */
    readNodeInfoDocument(): Promise<NodeIdentityDocument | undefined>;
    /**
     * Persist the node-info document. It answers true when the write is
     * durably stored, and false when it is not.
     */
    writeNodeInfoDocument(document: NodeIdentityDocument): Promise<boolean>;
}

const NODE_INFO_DOCUMENT_ID = String(NODEINFO_DOCID);

function isNodeIdentityDocument(value: Record<string, unknown> | undefined | null): value is NodeIdentityDocument {
    return typeof value === "object" && value !== null;
}

/**
 * Pin the operator's node identity before any replicator reads it.
 *
 * The device's node-info document is the existing `_local/obsydian_livesync_nodeinfo`
 * document of the local database. Left alone, a fresh database generates a
 * random identity on the replicator's first read, so an ephemeral boot becomes
 * a new remote device every time. Writing the pinned identity first keeps the
 * same remote device across boots: the document is inserted when missing,
 * updated when it carries a mismatched identity, and left untouched when it
 * already matches.
 *
 * It answers true when the local database now holds the pinned identity, and
 * false when the document could not be read or written.
 */
export async function seedNodeIdentity(database: NodeIdentityDatabase, nodeId: string): Promise<boolean> {
    const trimmed = nodeId.trim();
    if (trimmed === "") {
        return false;
    }
    let existing: NodeIdentityDocument | undefined;
    try {
        const read = await database.readNodeInfoDocument();
        if (isNodeIdentityDocument(read)) {
            existing = read;
        }
    } catch {
        return false;
    }
    try {
        if (existing === undefined) {
            // The document shape follows the replicator's own initialisation,
            // so the replicator adopts the pinned identity instead of
            // generating a random one.
            return await database.writeNodeInfoDocument({
                _id: NODE_INFO_DOCUMENT_ID,
                type: "nodeinfo",
                nodeid: trimmed,
                v20220607: true,
            });
        }
        if (existing.nodeid === trimmed) {
            return true;
        }
        return await database.writeNodeInfoDocument({ ...existing, nodeid: trimmed });
    } catch {
        return false;
    }
}

/**
 * Compose the node-identity database over a raw local PouchDB instance. A
 * missing node-info document reads as undefined, so the seeding inserts the
 * pinned identity instead of failing on the first boot of a fresh database.
 */
export function createNodeIdentityDatabase(rawLocalDatabase: PouchDB.Database): NodeIdentityDatabase {
    return {
        async readNodeInfoDocument(): Promise<NodeIdentityDocument | undefined> {
            return await resolveWithIgnoreKnownError(
                rawLocalDatabase.get<NodeIdentityDocument>("_local/obsydian_livesync_nodeinfo") as Promise<NodeIdentityDocument>,
                undefined
            );
        },
        async writeNodeInfoDocument(document: NodeIdentityDocument): Promise<boolean> {
            try {
                await rawLocalDatabase.put(document);
                return true;
            } catch {
                return false;
            }
        },
    };
}
