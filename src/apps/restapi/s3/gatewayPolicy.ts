import {
    CENTRAL_COMPATIBILITY_REJECTION_REASONS,
    isReplicationCompleted,
    type ReplicationOutcome,
} from "@vrtmrz/livesync-commonlib/replication";
import { CHeader, ICHeader, ICXHeader, PSCHeader } from "@vrtmrz/livesync-commonlib/compat/common/models/fileaccess.const";

/**
 * The gateway's typed failure reasons — exactly eight, defined by this feature
 * and mapped to standard S3 statuses by the wire adapter. Authentication
 * failures, malformed requests, oversized bodies, and unsupported features are
 * decided by the adapter and never become a `GatewayResult`.
 */
export const GATEWAY_FAILURE_REASONS = [
    "bucket-mismatch",
    "invalid-key",
    "not-found",
    "precondition-failed",
    "conflict",
    "replication-failed",
    "internal-error",
    "device-not-accepted",
] as const;

export type GatewayFailureReason = (typeof GATEWAY_FAILURE_REASONS)[number];

/**
 * The typed result of one gateway operation. The `sync` member summarises the
 * operation's synchronisation outcome — the common library's existing
 * `ReplicationOutcome`, used unchanged.
 */
export type GatewayResult<T> =
    | { readonly ok: true; readonly value: T; readonly sync: ReplicationOutcome }
    | { readonly ok: false; readonly reason: GatewayFailureReason; readonly detail?: string; readonly sync?: ReplicationOutcome };

/** A raw, percent-decoded S3 object key. */
export type VaultKey = string;

/** Options of PutObject; the optional If-Match revision is the only condition admitted. */
export interface PutOptions {
    /** The parsed If-Match clause of the request, when the request carried one. */
    readonly ifMatch?: IfMatchClause;
}

/** The outcome of a committed PutObject: the new quoted revision as its ETag. */
export interface PutOutput {
    readonly etag: string;
}

/** The full content of one document, with its versioning metadata. */
export interface FileContent {
    readonly body: Buffer;
    readonly revision: string;
    readonly size: number;
    readonly mtime: number;
}

/** The versioning metadata of one document, without its content. */
export interface FileMetadata {
    readonly revision: string;
    readonly size: number;
    readonly mtime: number;
}

/** The outcome of DeleteObject: whether a tombstone was created or the key was already absent. */
export interface DeleteOutput {
    readonly tombstoneCreated: boolean;
}

/** One row of a listing: a document's key and versioning metadata. */
export interface ListingEntry {
    readonly key: string;
    readonly revision: string;
    readonly size: number;
    readonly mtime: number;
}

/** The parameters of ListObjectsV2. */
export interface ListParams {
    readonly prefix?: string;
    readonly delimiter?: string;
    readonly maxKeys?: number;
    readonly startAfter?: string;
    readonly continuationToken?: string;
}

/** The matched rows, the prefix groups, and the truncation continuation of a listing. */
export interface Listing {
    readonly entries: readonly ListingEntry[];
    readonly commonPrefixes: readonly string[];
    readonly isTruncated: boolean;
    readonly nextContinuationToken?: string;
}

/** The metadata-document view of one document, as read through the port. */
export interface DocumentMeta {
    readonly revision: string;
    readonly size: number;
    readonly mtime: number;
    /** True for the metadata deleted-flag tombstone form. */
    readonly deleted: boolean;
}

/** One non-internal, non-tombstoned document of the local database. */
export interface ListingDocument {
    readonly path: string;
    readonly revision: string;
    readonly size: number;
    readonly mtime: number;
}

/**
 * The parameters of the content search. The query is a literal substring —
 * regular expressions are not admitted — and the search is case-insensitive
 * unless `caseSensitive` is set. `maxMatches` is the caller-supplied total
 * bound, exactly like `ListParams.maxKeys`: the scan stops when it is reached,
 * and there is no hidden server-side ceiling.
 */
export interface SearchParams {
    readonly query: string;
    readonly caseSensitive?: boolean;
    readonly maxMatches: number;
}

/** One raw content-search match: the document's Vault path, the 1-based line number, and the matched line. */
export interface SearchMatch {
    readonly path: string;
    readonly line: number;
    readonly text: string;
}

/** The raw matches of a content search, in scan order, truncated at the caller's bound. */
export interface SearchOutput {
    readonly matches: readonly SearchMatch[];
}

/**
 * The narrow port over the core. In prose, the port lets the gateway: request
 * a one-shot synchronisation; read and write content through the document
 * model (metadata-document-aware); query the conflict state of a path;
 * retrieve the local revision of a path for conditional-write semantics; and
 * request a forced re-synchronisation. It is an internal interface of the
 * application; its members are listed, not frozen, and may evolve with the core.
 */
export interface CoreGatewayPort {
    /** The bucket identifier derived from the active remote configuration, or undefined when the remote kind carries none. */
    expectedBucket(): string | undefined;
    /** Run one unattended synchronisation round and answer its outcome. */
    sync(): Promise<ReplicationOutcome>;
    /** Read the metadata document of a Vault path, or undefined when it is absent. */
    fetchMeta(vaultPath: string): Promise<DocumentMeta | undefined>;
    /** Read the content of a Vault path, or undefined when it cannot be read. */
    fetchContent(vaultPath: string): Promise<Buffer | undefined>;
    /** List every non-internal, non-tombstoned document of the local database. */
    listDocuments(): Promise<ListingDocument[]>;
    /**
     * Extend a current leaf with ordinary MVCC and answer its exact revision,
     * or false when the base advanced (the racing-write rejection).
     */
    storeContent(vaultPath: string, body: Buffer, baseRevision: string): Promise<string | false>;
    /** Store content whose ancestry is unknown and answer the new revision, or false. */
    storeNewContent(vaultPath: string, body: Buffer): Promise<string | false>;
    /** Record the deleted-flagged tombstone below the displayed branch and answer its exact revision, or false. */
    storeDeletion(vaultPath: string, baseRevision: string): Promise<string | false>;
    /** The conflicted revisions of a Vault path; empty when the document is unconflicted or absent. */
    conflictedRevisions(vaultPath: string): Promise<string[]>;
    /** Rebuild the local database from the remote and answer the resulting outcome. */
    heal(): Promise<ReplicationOutcome>;
}

/** The upper bound of one listing page. */
export const LISTING_MAX_KEYS_CAP = 1000;

/** The default listing page size, as in ordinary S3. */
export const LISTING_DEFAULT_MAX_KEYS = 1000;

/**
 * Compare two document revisions by generation, then by hash. Malformed
 * revisions fall back to a lexicographic comparison, so the ordering is total.
 */
export function compareRevisions(left: string, right: string): -1 | 0 | 1 {
    if (left === right) return 0;
    const leftParts = splitRevision(left);
    const rightParts = splitRevision(right);
    if (leftParts !== undefined && rightParts !== undefined) {
        if (leftParts.generation !== rightParts.generation) {
            return leftParts.generation < rightParts.generation ? -1 : 1;
        }
        if (leftParts.hash !== rightParts.hash) {
            return leftParts.hash < rightParts.hash ? -1 : 1;
        }
        return 0;
    }
    return left < right ? -1 : 1;
}

function splitRevision(revision: string): { readonly generation: number; readonly hash: string } | undefined {
    const match = /^(\d+)-(.+)$/u.exec(revision.trim());
    if (match === null) return undefined;
    return { generation: Number.parseInt(match[1], 10), hash: match[2] };
}

/**
 * A parsed If-Match clause: either the wildcard `*`, or the list of revisions
 * the client is willing to match against, in their unquoted form.
 */
export interface IfMatchClause {
    readonly wildcard: boolean;
    readonly revisions: readonly string[];
}

/**
 * Parse an If-Match header value. ETags are always quoted on the wire; both
 * the quoted and the unquoted form are accepted. An absent or empty header
 * carries no precondition and answers undefined.
 */
export function parseIfMatch(header: string | undefined): IfMatchClause | undefined {
    if (header === undefined) return undefined;
    const trimmed = header.trim();
    if (trimmed === "") return undefined;
    if (trimmed === "*") return { wildcard: true, revisions: [] };
    const revisions = trimmed
        .split(",")
        .map((token) => token.trim().replace(/^"(.*)"$/u, "$1").trim())
        .filter((token) => token !== "");
    return { wildcard: false, revisions };
}

/**
 * Evaluate the admitted preconditions of a write. The only admitted condition
 * is If-Match on PutObject; `current` is undefined when the key is absent or
 * tombstoned, and a wildcard matches any existing key.
 */
export function evaluatePreconditions(
    ifMatch: IfMatchClause | undefined,
    current: { readonly revision: string } | undefined
): boolean {
    if (ifMatch === undefined) return true;
    if (ifMatch.wildcard) return current !== undefined;
    if (current === undefined) return false;
    return ifMatch.revisions.some((revision) => compareRevisions(revision, current.revision) === 0);
}

/**
 * Classify the conflict state of one path. A discovered conflict is a rebuild
 * signal: the gateway rebuilds the local database from the remote rather than
 * resolving the conflict by hand.
 */
export function classifyConflictState(conflictedRevisions: readonly string[]): "clean" | "conflicted" {
    return conflictedRevisions.length > 0 ? "conflicted" : "clean";
}

/** The mapping of a replication outcome onto the gateway's failure reasons. */
export type ReplicationOutcomeMapping =
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: Extract<GatewayFailureReason, "device-not-accepted" | "replication-failed"> };

/**
 * Map a one-shot synchronisation outcome onto the gateway's taxonomy. A
 * remote which rejects this device because it is locked is classified
 * device-not-accepted; every other non-completed outcome is a retryable
 * replication failure.
 */
export function mapReplicationOutcome(outcome: ReplicationOutcome): ReplicationOutcomeMapping {
    if (isReplicationCompleted(outcome)) return { ok: true };
    if (
        outcome.status === "failed" &&
        outcome.recoveryHint?.reason === CENTRAL_COMPATIBILITY_REJECTION_REASONS.NODE_LOCKED
    ) {
        return { ok: false, reason: "device-not-accepted" };
    }
    return { ok: false, reason: "replication-failed" };
}

/**
 * Format a document revision as an S3 ETag. ETags are always quoted; because
 * a revision is unique per document change, optimistic concurrency with
 * If-Match behaves as clients expect.
 */
export function formatETag(revision: string): string {
    return `"${revision}"`;
}

/**
 * The internal document namespaces of the document model: chunks (`h:`),
 * internal metadata (`i:`), customisation sync metadata (`ix:`), and plugin
 * metadata (`ps:`). Keys carrying one of these prefixes never name a Vault
 * file, and the device's internal documents must never leak through the
 * surface, so the gateway rejects them as invalid keys, and the core port
 * excludes documents whose raw path carries one from the listing.
 */
export const INTERNAL_DOCUMENT_PREFIXES = [CHeader, ICHeader, ICXHeader, PSCHeader];

/**
 * Map an S3 object key onto a Vault path. Keys map one-to-one onto Vault
 * paths: the S3 key `a/b.md` is the Vault path `/a/b.md`. Empty keys,
 * leading-slash keys, and trailing-slash keys are rejected, and so are keys
 * carrying empty path segments and keys addressing the internal document
 * namespaces. The mapping then applies the device's existing path-identity
 * rules unchanged, through the core's document identities.
 */
export function mapKeyToVaultPath(key: VaultKey): string | null {
    if (key === "") return null;
    if (key.startsWith("/")) return null;
    if (key.endsWith("/")) return null;
    if (key.split("/").some((segment) => segment === "")) return null;
    if (INTERNAL_DOCUMENT_PREFIXES.some((prefix) => key.startsWith(prefix))) return null;
    return key;
}

/**
 * Filter and paginate listing entries: prefix filtering, delimiter grouping,
 * the max-keys cap, and the start-after / continuation-token resume position.
 * Ordering is lexicographic over mapped keys; the continuation token is an
 * opaque resume position pointing strictly before the first unreturned entry.
 */
export function filterAndPaginateEntries(entries: readonly ListingEntry[], params: ListParams): Listing {
    const prefix = params.prefix ?? "";
    const delimiter = params.delimiter ?? "";
    const maxKeys = normalizeMaxKeys(params.maxKeys);
    const after = resolveStartAfter(params);

    const sorted = [...entries].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
    const candidates = sorted.filter((entry) => entry.key.startsWith(prefix));
    const remaining = after === undefined ? candidates : candidates.filter((entry) => entry.key > after);

    // Walk the keys into the virtual list of returned items: an entry, or the
    // common prefix of its group, emitted once per group at its first key.
    const emittedPrefixes = new Set<string>();
    const virtualKinds: ("entry" | "prefix")[] = [];
    const virtualItems: (ListingEntry | string)[] = [];
    const producingKeys: string[] = [];
    for (const entry of remaining) {
        const rest = entry.key.slice(prefix.length);
        const delimiterIndex = delimiter === "" ? -1 : rest.indexOf(delimiter);
        if (delimiterIndex >= 0) {
            const groupPrefix = prefix + rest.slice(0, delimiterIndex + delimiter.length);
            if (emittedPrefixes.has(groupPrefix)) continue;
            emittedPrefixes.add(groupPrefix);
            virtualKinds.push("prefix");
            virtualItems.push(groupPrefix);
        } else {
            virtualKinds.push("entry");
            virtualItems.push(entry);
        }
        producingKeys.push(entry.key);
    }

    const pageCount = Math.min(maxKeys, virtualKinds.length);
    // A zero-key page can never advance a pagination loop: a truncated
    // zero-key page would hand back a token resuming at the same position
    // forever, so an empty request for zero keys answers an empty, complete
    // listing instead.
    const isTruncated = maxKeys > 0 && virtualKinds.length > maxKeys;
    let nextContinuationToken: string | undefined;
    if (isTruncated) {
        // Resume strictly before the key which produced the first unreturned
        // item, so that the item itself — and nothing already returned — is
        // reconsidered on the next page.
        const firstUnemittedKey = producingKeys[pageCount];
        const index = remaining.findIndex((entry) => entry.key === firstUnemittedKey);
        const previousKey = index > 0 ? remaining[index - 1].key : "";
        nextContinuationToken = encodeContinuationToken(previousKey);
    }

    const listingEntries: ListingEntry[] = [];
    const commonPrefixes: string[] = [];
    for (let index = 0; index < pageCount; index++) {
        if (virtualKinds[index] === "prefix") {
            commonPrefixes.push(virtualItems[index] as string);
        } else {
            listingEntries.push(virtualItems[index] as ListingEntry);
        }
    }
    return {
        entries: listingEntries,
        commonPrefixes,
        isTruncated,
        ...(nextContinuationToken === undefined ? {} : { nextContinuationToken }),
    };
}

function normalizeMaxKeys(maxKeys: number | undefined): number {
    if (maxKeys === undefined) return LISTING_DEFAULT_MAX_KEYS;
    if (!Number.isFinite(maxKeys)) return LISTING_DEFAULT_MAX_KEYS;
    return Math.max(0, Math.min(Math.trunc(maxKeys), LISTING_MAX_KEYS_CAP));
}

function resolveStartAfter(params: ListParams): string | undefined {
    if (params.continuationToken !== undefined && params.continuationToken !== "") {
        const decoded = decodeContinuationToken(params.continuationToken);
        // An undecodable token never reaches the gateway through the S3
        // adapter, which rejects it before the call; ignoring it here keeps
        // direct callers total.
        return decoded ?? params.startAfter;
    }
    return params.startAfter;
}

/** Encode the opaque continuation token of a listing page. */
export function encodeContinuationToken(after: string): string {
    return Buffer.from(JSON.stringify({ after }), "utf-8").toString("base64url");
}

/** Decode an opaque continuation token, or undefined when it is not one of ours. */
export function decodeContinuationToken(token: string): string | undefined {
    try {
        const parsed: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf-8"));
        if (typeof parsed === "object" && parsed !== null && typeof (parsed as { after?: unknown }).after === "string") {
            return (parsed as { after: string }).after;
        }
        return undefined;
    } catch {
        return undefined;
    }
}

/** Normalise the caller-supplied search bound: a non-negative whole number. */
export function normalizeSearchMaxMatches(maxMatches: number): number {
    if (!Number.isFinite(maxMatches)) return 0;
    return Math.max(0, Math.trunc(maxMatches));
}

/** One matching line of a scanned document: the 1-based line number and the matched line. */
export interface ContentLineMatch {
    readonly line: number;
    readonly text: string;
}

/**
 * Scan one document's content for the literal query and answer the matching
 * lines: at most one match per line, with the 1-based line number and the
 * matched line itself. The match is case-insensitive unless `caseSensitive`
 * is set. The scan is extension-agnostic — binary content is decoded as
 * UTF-8 and scanned like any other content — and the gateway returns raw
 * matches; the text-extension filtering is MCP-surface policy applied
 * downstream. An empty query matches nothing. A single trailing carriage
 * return of a CRLF line is not part of the matched line.
 */
export function scanContentForQuery(content: Buffer, query: string, caseSensitive: boolean): readonly ContentLineMatch[] {
    if (query === "") return [];
    const lines = content.toString("utf-8").split("\n");
    const needle = caseSensitive ? query : query.toLowerCase();
    const matches: { line: number; text: string }[] = [];
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index].endsWith("\r") ? lines[index].slice(0, -1) : lines[index];
        const haystack = caseSensitive ? line : line.toLowerCase();
        if (haystack.includes(needle)) {
            matches.push({ line: index + 1, text: line });
        }
    }
    return matches;
}
