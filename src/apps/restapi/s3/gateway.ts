import type { ReplicationOutcome } from "@vrtmrz/livesync-commonlib/replication";
import {
    classifyConflictState,
    evaluatePreconditions,
    filterAndPaginateEntries,
    formatETag,
    mapKeyToVaultPath,
    mapReplicationOutcome,
    normalizeSearchMaxMatches,
    scanContentForQuery,
    type CoreGatewayPort,
    type DeleteOutput,
    type DocumentMeta,
    type FileContent,
    type FileMetadata,
    type GatewayFailureReason,
    type GatewayResult,
    type ListParams,
    type Listing,
    type PutOptions,
    type PutOutput,
    type SearchMatch,
    type SearchOutput,
    type SearchParams,
    type VaultKey,
} from "./gatewayPolicy";

/**
 * The gateway's six admitted operations. Both wire surfaces — the S3 protocol
 * adapter and the MCP tools — call the gateway and nothing else. The sixth
 * operation, `searchContent`, amends PRD 002's five; the amendment and its
 * rejected alternatives are recorded in the content-search decision record
 * (docs/adr/2026_12_mcp_content_search_gateway_operation.md).
 *
 * The requested bucket is carried as the first parameter of every operation:
 * bucket validation is gateway policy, so the adapter passes the bucket and the
 * raw key through, and the gateway answers a mismatch as a typed failure. The
 * MCP surface, which has no bucket concept, passes undefined and is never
 * bucket-checked.
 */
export interface Gateway {
    putObject(bucket: string | undefined, key: VaultKey, body: Buffer, options?: PutOptions): Promise<GatewayResult<PutOutput>>;
    getObject(bucket: string | undefined, key: VaultKey): Promise<GatewayResult<FileContent>>;
    headObject(bucket: string | undefined, key: VaultKey): Promise<GatewayResult<FileMetadata>>;
    deleteObject(bucket: string | undefined, key: VaultKey): Promise<GatewayResult<DeleteOutput>>;
    listObjects(bucket: string | undefined, params: ListParams): Promise<GatewayResult<Listing>>;
    searchContent(bucket: string | undefined, params: SearchParams): Promise<GatewayResult<SearchOutput>>;
}

/** A task queue which runs one task at a time, in submission order. */
export function createSerialQueue(): <TResult>(task: () => Promise<TResult>) => Promise<TResult> {
    let queue: Promise<unknown> = Promise.resolve();
    return function schedule<TResult>(task: () => Promise<TResult>): Promise<TResult> {
        // The task runs once the previous task has settled, whatever its outcome;
        // the chain continues regardless, so one failure never wedges the queue.
        const run = queue.then(task, task);
        queue = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    };
}

type BucketCheck = { readonly ok: true } | { readonly ok: false; readonly detail: string };

/**
 * Validate the requested bucket against the bucket identifier derived from the
 * active remote configuration. A caller without a bucket concept — the MCP
 * surface — passes undefined and is never bucket-checked, so the surface is
 * served for every remote kind. A remote kind which carries no bucket
 * identifier serves no S3 surface; any concrete bucket must equal the derived
 * identifier.
 */
function checkBucket(port: CoreGatewayPort, requestedBucket: string | undefined): BucketCheck {
    if (requestedBucket === undefined) {
        return { ok: true };
    }
    const expectedBucket = port.expectedBucket();
    if (expectedBucket === undefined) {
        return { ok: false, detail: "The active remote configuration carries no bucket identifier, so no S3 bucket is served." };
    }
    if (requestedBucket !== expectedBucket) {
        return { ok: false, detail: "The requested bucket does not match the configured bucket." };
    }
    return { ok: true };
}

type RefreshOutcome =
    | { readonly ok: true; readonly sync: ReplicationOutcome }
    | { readonly ok: false; readonly reason: Extract<GatewayFailureReason, "replication-failed" | "device-not-accepted">; readonly detail: string; readonly sync: ReplicationOutcome };

/** Run the operation's one-shot refresh and map its outcome onto the taxonomy. */
async function refresh(port: CoreGatewayPort): Promise<RefreshOutcome> {
    const outcome = await port.sync();
    const mapping = mapReplicationOutcome(outcome);
    if (mapping.ok) return { ok: true, sync: outcome };
    return {
        ok: false,
        reason: mapping.reason,
        detail:
            mapping.reason === "device-not-accepted"
                ? "The remote does not accept this device. Accept the API device on the remote, or use the first-boot auto-accept option on the first boot."
                : "The one-shot synchronisation before the operation did not complete.",
        sync: outcome,
    };
}

/**
 * Rebuild the local database from the remote when the path is conflicted. A
 * conflict is a rebuild signal: the gateway never resolves conflicts by hand.
 * Answers undefined when no rebuild was needed, and the rebuild's outcome otherwise.
 */
async function rebuildIfConflicted(port: CoreGatewayPort, vaultPath: string): Promise<ReplicationOutcome | undefined> {
    const conflictedRevisions = await port.conflictedRevisions(vaultPath);
    if (classifyConflictState(conflictedRevisions) === "clean") return undefined;
    return await port.heal();
}

/** The typed failure of a rebuild whose outcome did not complete. */
function healFailure(outcome: ReplicationOutcome): { readonly ok: false; readonly reason: GatewayFailureReason; readonly detail: string; readonly sync: ReplicationOutcome } {
    const mapping = mapReplicationOutcome(outcome);
    if (mapping.ok) {
        return { ok: false, reason: "replication-failed", detail: "The rebuild from the remote did not complete.", sync: outcome };
    }
    return {
        ok: false,
        reason: mapping.reason,
        detail:
            mapping.reason === "device-not-accepted"
                ? "The rebuild was refused: the remote does not accept this device."
                : "The rebuild from the remote did not complete.",
        sync: outcome,
    };
}

/**
 * Commit a write and verify it upstream. The commit is local; the verification
 * is one further synchronisation which must complete and must find no conflict
 * on the path. Anything short of that triggers the rebuild of the disposable
 * local cache, so the object stands exactly at its pre-write state and a
 * conditional retry with the same If-Match succeeds unmodified.
 */
async function commitAndVerify(port: CoreGatewayPort, vaultPath: string, committedRevision: string): Promise<GatewayResult<PutOutput>> {
    const verified = await refresh(port);
    if (!verified.ok) {
        // The write could not be verified upstream: rebuild the disposable cache
        // from the remote so the pre-write state stands, and report the retryable
        // verification failure.
        await port.heal();
        return { ok: false, reason: verified.reason, detail: verified.detail, sync: verified.sync };
    }
    const conflictedRevisions = await port.conflictedRevisions(vaultPath);
    if (classifyConflictState(conflictedRevisions) !== "clean") {
        // The write raced an upstream change; the remote's revision stands.
        await port.heal();
        return {
            ok: false,
            reason: "conflict",
            detail: "The write raced an upstream change; the remote's revision stands and the local cache was rebuilt from it.",
            sync: verified.sync,
        };
    }
    return { ok: true, value: { etag: formatETag(committedRevision) }, sync: verified.sync };
}

/**
 * Refresh, classify or heal, and answer the freshly read metadata of a path.
 * The result's `sync` member summarises the operation's refresh.
 */
async function readMetaAfterRefresh(port: CoreGatewayPort, vaultPath: string): Promise<GatewayResult<DocumentMeta | undefined>> {
    const refreshed = await refresh(port);
    if (!refreshed.ok) return { ok: false, reason: refreshed.reason, detail: refreshed.detail, sync: refreshed.sync };

    let meta = await port.fetchMeta(vaultPath);
    const healOutcome = await rebuildIfConflicted(port, vaultPath);
    if (healOutcome !== undefined) {
        if (!mapReplicationOutcome(healOutcome).ok) return healFailure(healOutcome);
        meta = await port.fetchMeta(vaultPath);
    }
    return { ok: true, value: meta, sync: refreshed.sync };
}

function invalidKey(): GatewayResult<never> {
    return { ok: false, reason: "invalid-key", detail: "The object key is empty, or carries a leading, trailing, or empty path segment." };
}

async function putObjectImpl(port: CoreGatewayPort, bucket: string | undefined, key: VaultKey, body: Buffer, options: PutOptions): Promise<GatewayResult<PutOutput>> {
    const bucketCheck = checkBucket(port, bucket);
    if (!bucketCheck.ok) return { ok: false, reason: "bucket-mismatch", detail: bucketCheck.detail };

    const vaultPath = mapKeyToVaultPath(key);
    if (vaultPath === null) return invalidKey();

    const read = await readMetaAfterRefresh(port, vaultPath);
    if (!read.ok) return read;
    const meta = read.value;

    // A tombstoned key is absent: the precondition sees no current revision, but
    // the write still extends the current leaf (the tombstone) so the document
    // history is preserved.
    const current = meta !== undefined && !meta.deleted ? { revision: meta.revision } : undefined;
    if (!evaluatePreconditions(options.ifMatch, current)) {
        return {
            ok: false,
            reason: "precondition-failed",
            detail: "The If-Match precondition no longer holds; nothing was written.",
            sync: read.sync,
        };
    }

    const committedRevision = meta === undefined ? await port.storeNewContent(vaultPath, body) : await port.storeContent(vaultPath, body, meta.revision);
    if (committedRevision === false) {
        return {
            ok: false,
            reason: "conflict",
            detail: "The write was rejected by the racing-write checks; the object stands exactly at its pre-write state.",
            sync: read.sync,
        };
    }

    return await commitAndVerify(port, vaultPath, committedRevision);
}

async function getObjectImpl(port: CoreGatewayPort, bucket: string | undefined, key: VaultKey): Promise<GatewayResult<FileContent>> {
    const bucketCheck = checkBucket(port, bucket);
    if (!bucketCheck.ok) return { ok: false, reason: "bucket-mismatch", detail: bucketCheck.detail };

    const vaultPath = mapKeyToVaultPath(key);
    if (vaultPath === null) return invalidKey();

    const read = await readMetaAfterRefresh(port, vaultPath);
    if (!read.ok) return read;
    const meta = read.value;
    if (meta === undefined || meta.deleted) {
        return { ok: false, reason: "not-found", sync: read.sync };
    }

    const body = await port.fetchContent(vaultPath);
    if (body !== undefined) {
        return { ok: true, value: { body, revision: meta.revision, size: meta.size, mtime: meta.mtime }, sync: read.sync };
    }

    // Unreadable content is a state the device cannot trust: rebuild the
    // disposable cache from the remote and retry the read once.
    const healOutcome = await port.heal();
    if (!mapReplicationOutcome(healOutcome).ok) return healFailure(healOutcome);
    const retried = await port.fetchMeta(vaultPath);
    if (retried === undefined || retried.deleted) {
        return { ok: false, reason: "not-found", sync: healOutcome };
    }
    const retriedBody = await port.fetchContent(vaultPath);
    if (retriedBody === undefined) {
        return { ok: false, reason: "internal-error", detail: "The document's content could not be read even after the rebuild.", sync: healOutcome };
    }
    return { ok: true, value: { body: retriedBody, revision: retried.revision, size: retried.size, mtime: retried.mtime }, sync: healOutcome };
}

async function headObjectImpl(port: CoreGatewayPort, bucket: string | undefined, key: VaultKey): Promise<GatewayResult<FileMetadata>> {
    const bucketCheck = checkBucket(port, bucket);
    if (!bucketCheck.ok) return { ok: false, reason: "bucket-mismatch", detail: bucketCheck.detail };

    const vaultPath = mapKeyToVaultPath(key);
    if (vaultPath === null) return invalidKey();

    const read = await readMetaAfterRefresh(port, vaultPath);
    if (!read.ok) return read;
    const meta = read.value;
    if (meta === undefined || meta.deleted) {
        return { ok: false, reason: "not-found", sync: read.sync };
    }
    return { ok: true, value: { revision: meta.revision, size: meta.size, mtime: meta.mtime }, sync: read.sync };
}

async function deleteObjectImpl(port: CoreGatewayPort, bucket: string | undefined, key: VaultKey): Promise<GatewayResult<DeleteOutput>> {
    const bucketCheck = checkBucket(port, bucket);
    if (!bucketCheck.ok) return { ok: false, reason: "bucket-mismatch", detail: bucketCheck.detail };

    const vaultPath = mapKeyToVaultPath(key);
    if (vaultPath === null) return invalidKey();

    const read = await readMetaAfterRefresh(port, vaultPath);
    if (!read.ok) return read;
    const meta = read.value;

    // An absent or already-tombstoned key is an idempotent no-op: no second
    // tombstone is created.
    if (meta === undefined || meta.deleted) {
        return { ok: true, value: { tombstoneCreated: false }, sync: read.sync };
    }

    const deletionRevision = await port.storeDeletion(vaultPath, meta.revision);
    if (deletionRevision === false) {
        return {
            ok: false,
            reason: "conflict",
            detail: "The deletion was rejected by the racing-write checks; the object stands exactly at its pre-delete state.",
            sync: read.sync,
        };
    }

    const verified = await commitAndVerify(port, vaultPath, deletionRevision);
    if (!verified.ok) return verified;
    return { ok: true, value: { tombstoneCreated: true }, sync: verified.sync };
}

async function listObjectsImpl(port: CoreGatewayPort, bucket: string | undefined, params: ListParams): Promise<GatewayResult<Listing>> {
    const bucketCheck = checkBucket(port, bucket);
    if (!bucketCheck.ok) return { ok: false, reason: "bucket-mismatch", detail: bucketCheck.detail };

    const refreshed = await refresh(port);
    if (!refreshed.ok) return { ok: false, reason: refreshed.reason, detail: refreshed.detail, sync: refreshed.sync };

    const documents = await port.listDocuments();
    const entries = documents.map((document) => ({
        key: document.path,
        revision: document.revision,
        size: document.size,
        mtime: document.mtime,
    }));
    return { ok: true, value: filterAndPaginateEntries(entries, params), sync: refreshed.sync };
}

/**
 * One refresh per search, not per note: the single synchronisation brings the
 * local documents current, then the scan runs inside the device over the
 * existing port members. The scan is extension-agnostic — every non-tombstoned
 * document's content is scanned, binaries included — and the raw matches are
 * filtered downstream by the MCP surface. A document whose content cannot be
 * read is skipped by the scan; an unexpected scan failure is an internal error.
 */
async function searchContentImpl(port: CoreGatewayPort, bucket: string | undefined, params: SearchParams): Promise<GatewayResult<SearchOutput>> {
    const bucketCheck = checkBucket(port, bucket);
    if (!bucketCheck.ok) return { ok: false, reason: "bucket-mismatch", detail: bucketCheck.detail };

    const refreshed = await refresh(port);
    if (!refreshed.ok) return { ok: false, reason: refreshed.reason, detail: refreshed.detail, sync: refreshed.sync };

    const maxMatches = normalizeSearchMaxMatches(params.maxMatches);
    const caseSensitive = params.caseSensitive === true;
    const matches: SearchMatch[] = [];
    try {
        const documents = await port.listDocuments();
        for (const document of documents) {
            if (matches.length >= maxMatches) break;
            const content = await port.fetchContent(document.path);
            if (content === undefined) continue;
            for (const lineMatch of scanContentForQuery(content, params.query, caseSensitive)) {
                matches.push({ path: document.path, line: lineMatch.line, text: lineMatch.text });
                if (matches.length >= maxMatches) break;
            }
        }
    } catch (error) {
        return { ok: false, reason: "internal-error", detail: `The content scan failed: ${String(error)}`, sync: refreshed.sync };
    }
    return { ok: true, value: { matches }, sync: refreshed.sync };
}

/**
 * Compose the gateway over the narrow core port. Every operation is serialised
 * through one global queue, so concurrent requests cannot interleave half-steps
 * within the device.
 */
export function createGateway(port: CoreGatewayPort): Gateway {
    const serialise = createSerialQueue();
    return {
        putObject: (bucket, key, body, options) => serialise(() => putObjectImpl(port, bucket, key, body, options ?? {})),
        getObject: (bucket, key) => serialise(() => getObjectImpl(port, bucket, key)),
        headObject: (bucket, key) => serialise(() => headObjectImpl(port, bucket, key)),
        deleteObject: (bucket, key) => serialise(() => deleteObjectImpl(port, bucket, key)),
        listObjects: (bucket, params) => serialise(() => listObjectsImpl(port, bucket, params)),
        searchContent: (bucket, params) => serialise(() => searchContentImpl(port, bucket, params)),
    };
}
