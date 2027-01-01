import { NO_INTERACTION, replicationFailed, type ReplicationOutcome } from "@vrtmrz/livesync-commonlib/replication";
import { REMOTE_COUCHDB, REMOTE_MINIO, type FilePathWithPrefix, type ObsidianLiveSyncSettings, type UXFileInfo } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { isPlainText, stripAllPrefixes } from "@vrtmrz/livesync-commonlib/compat/string_and_binary/path";
import { createBlob, createTextBlob } from "@vrtmrz/livesync-commonlib/compat/common/utils";
import type { LiveSyncBaseCore } from "@/LiveSyncBaseCore";
import type { NodeServiceContext } from "@/apps/cli/services/NodeServiceHub";
import { createNodeIdentityDatabase, seedNodeIdentity } from "@/apps/restapi/nodeIdentity";
import { INTERNAL_DOCUMENT_PREFIXES, type CoreGatewayPort, type DocumentMeta, type ListingDocument } from "./gatewayPolicy";

/**
 * The narrow core port over the LiveSync core: one-shot synchronisation, content
 * access through the document model, conflict queries, revision retrieval, and
 * the forced re-synchronisation (healing) of the disposable local cache. The
 * gateway is the single policy-bearing module; this adapter is straight-line
 * wiring onto the core's existing services.
 */

type RestApiCore = LiveSyncBaseCore<NodeServiceContext, never>;

export interface CorePortDependencies {
    readonly core: RestApiCore;
    /** The pinned node identity, re-seeded after a database reset destroys the node-info document. */
    readonly nodeId: string;
    log(message: string, error?: unknown): void;
}

/**
 * Derive the bucket identifier from the active remote configuration: the object
 * storage bucket for MINIO, the database name for CouchDB. Remote kinds which
 * carry no bucket identifier (P2P, direct file access) answer undefined, and
 * the host refuses to serve S3 for them.
 */
export function deriveExpectedBucket(settings: ObsidianLiveSyncSettings): string | undefined {
    if (settings.remoteType === REMOTE_MINIO) {
        return settings.bucket === "" ? undefined : settings.bucket;
    }
    if (settings.remoteType === REMOTE_COUCHDB) {
        return settings.couchDB_DBNAME === "" ? undefined : settings.couchDB_DBNAME;
    }
    return undefined;
}

/** True when the document's raw path addresses one of the internal document namespaces. */
function isInternalDocumentPath(documentPath: string): boolean {
    return INTERNAL_DOCUMENT_PREFIXES.some((prefix) => documentPath.startsWith(prefix));
}

/** The Vault path of a document, with any internal prefix and any leading slash removed. */
function toVaultKey(documentPath: string): string {
    const stripped = stripAllPrefixes(documentPath as FilePathWithPrefix);
    return stripped.startsWith("/") ? stripped.slice(1) : stripped;
}

/**
 * Compose the stored document for a body write. The blob kind must follow the
 * Vault path's extension: the core encodes chunk payloads by the blob's MIME
 * type (text/plain as raw text, anything else as base64) while readers decide
 * by the path extension, so a text-extension path stored with a binary blob
 * reads back as base64 text and other clients reject the file as corrupted.
 */
function buildFileInfo(vaultPath: string, body: Buffer): UXFileInfo {
    return {
        name: vaultPath.split("/").pop() ?? vaultPath,
        path: vaultPath as FilePathWithPrefix,
        stat: {
            size: body.byteLength,
            ctime: Date.now(),
            mtime: Date.now(),
            type: "file",
        },
        body: isPlainText(vaultPath) ? createTextBlob(body.toString("utf-8")) : createBlob(new Uint8Array(body)),
    };
}

/**
 * Compose the core port over a booted LiveSync core. Document access goes
 * through `core.serviceModules.databaseFileAccess`, so the core's path-identity
 * rules — case folding, Unicode normalisation, the target-file rules of the
 * host configuration — apply unchanged; the gateway passes plain path strings
 * and never a second identity regime of its own.
 */
export function createCoreGatewayPort(dependencies: CorePortDependencies): CoreGatewayPort {
    const { core, nodeId } = dependencies;
    const log = (message: string, error?: unknown): void => dependencies.log(message, error);

    const fileAccess = () => core.serviceModules.databaseFileAccess;

    return {
        expectedBucket(): string | undefined {
            return deriveExpectedBucket(core.services.setting.currentSettings());
        },

        async sync(): Promise<ReplicationOutcome> {
            return await core.services.replication.replicateUnattended({
                trigger: "daemon",
                interaction: NO_INTERACTION,
            });
        },

        async fetchMeta(vaultPath: string): Promise<DocumentMeta | undefined> {
            try {
                const meta = await fileAccess().fetchEntryMeta(vaultPath as FilePathWithPrefix);
                if (meta === false) return undefined;
                return {
                    revision: meta._rev ?? "",
                    size: meta.size,
                    mtime: meta.mtime,
                    deleted: Boolean(meta._deleted || meta.deleted),
                };
            } catch (error) {
                log(`The metadata read of '${vaultPath}' failed.`, error);
                return undefined;
            }
        },

        async fetchContent(vaultPath: string): Promise<Buffer | undefined> {
            try {
                const content = await fileAccess().fetch(vaultPath as FilePathWithPrefix, undefined, true);
                if (content === false || content.deleted) return undefined;
                return Buffer.from(await content.body.arrayBuffer());
            } catch (error) {
                log(`The content read of '${vaultPath}' failed.`, error);
                return undefined;
            }
        },

        async listDocuments(): Promise<ListingDocument[]> {
            const documents: ListingDocument[] = [];
            for await (const doc of core.services.database.localDatabase.findAllNormalDocs()) {
                if (doc._deleted || doc.deleted) continue;
                const rawPath = typeof doc.path === "string" ? doc.path : "";
                if (isInternalDocumentPath(rawPath)) continue;
                documents.push({
                    path: toVaultKey(rawPath),
                    revision: doc._rev ?? "",
                    size: doc.size,
                    mtime: doc.mtime,
                });
            }
            return documents;
        },

        async storeContent(vaultPath: string, body: Buffer, baseRevision: string): Promise<string | false> {
            try {
                return await fileAccess().storeWithLiveBaseRevision(buildFileInfo(vaultPath, body), baseRevision);
            } catch (error) {
                log(`The racing-write-checked write of '${vaultPath}' failed.`, error);
                return false;
            }
        },

        async storeNewContent(vaultPath: string, body: Buffer): Promise<string | false> {
            try {
                return await fileAccess().storeIndependentRevision(buildFileInfo(vaultPath, body));
            } catch (error) {
                log(`The independent write of '${vaultPath}' failed.`, error);
                return false;
            }
        },

        async storeDeletion(vaultPath: string, baseRevision: string): Promise<string | false> {
            try {
                return await fileAccess().storeDeletionWithBaseRevision(vaultPath as FilePathWithPrefix, baseRevision);
            } catch (error) {
                log(`The tombstoning of '${vaultPath}' failed.`, error);
                return false;
            }
        },

        async conflictedRevisions(vaultPath: string): Promise<string[]> {
            try {
                return await fileAccess().getConflictedRevs(vaultPath as FilePathWithPrefix);
            } catch (error) {
                log(`The conflict query of '${vaultPath}' failed.`, error);
                return [];
            }
        },

        async heal(): Promise<ReplicationOutcome> {
            // The local database is a disposable cache: rebuild it from the
            // remote in place. The reset destroys the node-info document, so the
            // pinned identity is re-seeded before replication resumes; the pin
            // survives by design, and no new connected-device entry is created.
            let reset: boolean;
            try {
                reset = await core.services.database.resetDatabase();
            } catch (error) {
                log("The database reset of the healing rebuild threw.", error);
                return replicationFailed(error);
            }
            if (!reset) {
                log("The database reset of the healing rebuild was refused or failed.");
                return replicationFailed(new Error("The local database could not be reset for the healing rebuild."));
            }
            const rawDatabase = core.services.database.localDatabaseDirect?.localDatabase;
            if (rawDatabase === undefined || rawDatabase === null) {
                log("The local database is not available after the healing rebuild's reset.");
                return replicationFailed(new Error("The local database is not available after the reset."));
            }
            const seeded = await seedNodeIdentity(createNodeIdentityDatabase(rawDatabase), nodeId);
            if (!seeded) {
                log(`The pinned node identity ('${nodeId}') could not be re-seeded after the database reset.`);
                return replicationFailed(new Error("The pinned node identity could not be re-seeded after the database reset."));
            }
            return await core.services.replication.replicateUnattended({
                trigger: "daemon",
                interaction: NO_INTERACTION,
            });
        },
    };
}