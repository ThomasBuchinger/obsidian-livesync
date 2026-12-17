import { describe, expect, it, vi } from "vitest";
import type { ReplicationOutcome } from "@vrtmrz/livesync-commonlib/replication";
import { createGateway, createSerialQueue } from "./gateway";
import type { CoreGatewayPort, DocumentMeta, GatewayResult, ListingDocument } from "./gatewayPolicy";

/**
 * The gateway scenarios run against a fake core port: no real database, no
 * real remote, no wire. Every semantic decision of the gateway — bucket
 * checks, key mapping, preconditions, racing-write rejections, the
 * commit-and-verify pipeline, the rebuild-on-conflict policy, and the
 * serialisation queue — is observable through the port's calls and the typed
 * results.
 */

const BUCKET = "vault-bucket";
const COMPLETED: ReplicationOutcome = { status: "completed" };
const CANCELLED: ReplicationOutcome = { status: "cancelled" };
const FAILED: ReplicationOutcome = { status: "failed", error: "boom" };
const FAILED_NODE_LOCKED: ReplicationOutcome = {
    status: "failed",
    error: "locked",
    recoveryHint: { reason: "node-locked" },
};

const META: DocumentMeta = { revision: "3-abc", size: 12, mtime: 1700000000000, deleted: false };
const TOMBSTONE: DocumentMeta = { revision: "4-del", size: 0, mtime: 1700000000000, deleted: true };
const BODY = Buffer.from("object content");

function createFakePort(overrides: Partial<CoreGatewayPort> = {}): CoreGatewayPort {
    return {
        expectedBucket: vi.fn(() => BUCKET),
        sync: vi.fn(async () => COMPLETED),
        fetchMeta: vi.fn(async () => META),
        fetchContent: vi.fn(async () => BODY),
        listDocuments: vi.fn(async (): Promise<ListingDocument[]> => []),
        storeContent: vi.fn(async () => "5-new"),
        storeNewContent: vi.fn(async () => "1-new"),
        storeDeletion: vi.fn(async () => "6-del"),
        conflictedRevisions: vi.fn(async (): Promise<string[]> => []),
        heal: vi.fn(async () => COMPLETED),
        ...overrides,
    };
}

/** A scripted call sequence: the last value repeats after the list is exhausted. */
function sequence<T>(...values: T[]): () => Promise<T> {
    let index = 0;
    return async () => {
        const value = values[Math.min(index, values.length - 1)] as T;
        index++;
        return value;
    };
}

/** The value of a successful gateway result, or a descriptive failure. */
function okValue<TResult>(result: GatewayResult<TResult>): TResult {
    if (!result.ok) {
        const detail = JSON.stringify(result, (_key, value: unknown) =>
            value instanceof Buffer ? `<buffer ${value.length}>` : value
        );
        throw new Error(`expected a successful gateway result, got: ${detail}`);
    }
    return result.value;
}

describe("createGateway: bucket policy", () => {
    it("rejects a wrong bucket for every operation, before any synchronisation", async () => {
        const port = createFakePort();
        const gateway = createGateway(port);
        const results = await Promise.all([
            gateway.putObject("other-bucket", "a.md", BODY),
            gateway.getObject("other-bucket", "a.md"),
            gateway.headObject("other-bucket", "a.md"),
            gateway.deleteObject("other-bucket", "a.md"),
            gateway.listObjects("other-bucket", {}),
        ]);
        for (const result of results) {
            expect(result.ok).toBe(false);
            if (!result.ok) expect(result.reason).toBe("bucket-mismatch");
        }
        expect(port.sync).not.toHaveBeenCalled();
    });

    it("serves the configured bucket", async () => {
        const gateway = createGateway(createFakePort());
        okValue(await gateway.headObject(BUCKET, "a.md"));
    });

    it("proceeds without a bucket check when no bucket is configured, for a surface without buckets", async () => {
        const gateway = createGateway(createFakePort({ expectedBucket: vi.fn(() => undefined) }));
        okValue(await gateway.getObject(undefined, "a.md"));
    });

    it("never bucket-checks a surface without a bucket concept, even when a bucket is configured", async () => {
        // The MCP surface passes undefined for every call and is served for
        // every remote kind, including the ones which carry a bucket.
        const port = createFakePort({ expectedBucket: vi.fn(() => BUCKET) });
        const gateway = createGateway(port);
        okValue(await gateway.getObject(undefined, "a.md"));
        okValue(await gateway.searchContent(undefined, { query: "needle", maxMatches: 10 }));
    });

    it("rejects any bucket when no bucket is configured", async () => {
        const gateway = createGateway(createFakePort({ expectedBucket: vi.fn(() => undefined) }));
        const result = await gateway.listObjects("some-bucket", {});
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("bucket-mismatch");
    });
});

describe("createGateway: key policy", () => {
    it("rejects internal-namespace and malformed keys for every operation", async () => {
        const port = createFakePort();
        const gateway = createGateway(port);
        const invalidKeys = ["h:chunk-doc", "i:internal", "ix:customisation", "ps:plugin", "", "/leading", "trailing/", "double//segment"];
        for (const key of invalidKeys) {
            for (const result of [
                await gateway.putObject(BUCKET, key, BODY),
                await gateway.getObject(BUCKET, key),
                await gateway.headObject(BUCKET, key),
                await gateway.deleteObject(BUCKET, key),
            ]) {
                expect(result.ok, `the key '${key}' should be rejected`).toBe(false);
                if (!result.ok) expect(result.reason).toBe("invalid-key");
            }
        }
        expect(port.sync).not.toHaveBeenCalled();
    });

    it("maps an ordinary key onto the Vault path one-to-one", async () => {
        const fetchMeta = vi.fn(async () => META);
        const gateway = createGateway(createFakePort({ fetchMeta }));
        okValue(await gateway.getObject(BUCKET, "folder/note.md"));
        expect(fetchMeta).toHaveBeenCalledWith("folder/note.md");
    });
});

describe("createGateway: PutObject", () => {
    it("commits over the current leaf and verifies the write", async () => {
        const storeContent = vi.fn(async () => "5-new");
        const conflictedRevisions = vi.fn(async (): Promise<string[]> => []);
        const port = createFakePort({ storeContent, conflictedRevisions });
        const gateway = createGateway(port);
        const value = okValue(await gateway.putObject(BUCKET, "a.md", BODY));
        expect(value.etag).toBe('"5-new"');
        expect(storeContent).toHaveBeenCalledWith("a.md", BODY, META.revision);
        expect(port.storeNewContent).not.toHaveBeenCalled();
        // One refresh before the read and one verifying the commit.
        expect(port.sync).toHaveBeenCalledTimes(2);
        expect(conflictedRevisions).toHaveBeenCalledTimes(2);
    });

    it("stores an independent revision for an absent key", async () => {
        const port = createFakePort({ fetchMeta: vi.fn(async () => undefined) });
        const gateway = createGateway(port);
        okValue(await gateway.putObject(BUCKET, "a.md", BODY));
        expect(port.storeNewContent).toHaveBeenCalledWith("a.md", BODY);
        expect(port.storeContent).not.toHaveBeenCalled();
    });

    it("rejects a stale If-Match without writing", async () => {
        const port = createFakePort();
        const gateway = createGateway(port);
        const result = await gateway.putObject(BUCKET, "a.md", BODY, { ifMatch: { wildcard: false, revisions: ["2-old"] } });
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.reason).toBe("precondition-failed");
            expect(result.sync).toEqual(COMPLETED);
        }
        expect(port.storeContent).not.toHaveBeenCalled();
        expect(port.storeNewContent).not.toHaveBeenCalled();
        expect(port.sync).toHaveBeenCalledTimes(1);
    });

    it("admits If-Match when the listed revision matches", async () => {
        const port = createFakePort();
        const gateway = createGateway(port);
        okValue(await gateway.putObject(BUCKET, "a.md", BODY, { ifMatch: { wildcard: false, revisions: ["2-old", META.revision] } }));
        expect(port.storeContent).toHaveBeenCalledOnce();
    });

    it("matches the wildcard against an existing key only", async () => {
        const gateway = createGateway(createFakePort());
        const wildcard = { wildcard: true, revisions: [] } as const;
        okValue(await gateway.putObject(BUCKET, "a.md", BODY, { ifMatch: wildcard }));

        const absent = createGateway(createFakePort({ fetchMeta: vi.fn(async () => undefined) }));
        const rejected = await absent.putObject(BUCKET, "a.md", BODY, { ifMatch: wildcard });
        expect(rejected.ok).toBe(false);
        if (!rejected.ok) expect(rejected.reason).toBe("precondition-failed");
    });

    it("answers a conflict when the racing-write checks reject the commit", async () => {
        const port = createFakePort({ storeContent: vi.fn(async (): Promise<string | false> => false) });
        const gateway = createGateway(port);
        const result = await gateway.putObject(BUCKET, "a.md", BODY);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("conflict");
        expect(port.heal).not.toHaveBeenCalled();
    });

    it("rebuilds from the remote and answers a conflict when the post-write verification finds a race", async () => {
        const port = createFakePort({ conflictedRevisions: vi.fn(sequence<string[]>([], ["2-race"])) });
        const gateway = createGateway(port);
        const result = await gateway.putObject(BUCKET, "a.md", BODY);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("conflict");
        expect(port.heal).toHaveBeenCalledOnce();
    });

    it("rebuilds from the remote and answers replication-failed when the verification sync does not complete", async () => {
        const port = createFakePort({ sync: vi.fn(sequence<ReplicationOutcome>(COMPLETED, FAILED)) });
        const gateway = createGateway(port);
        const result = await gateway.putObject(BUCKET, "a.md", BODY);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("replication-failed");
        expect(port.heal).toHaveBeenCalledOnce();
    });

    it("rebuilds a conflicted path before the precondition read", async () => {
        const fetchMeta = vi.fn(sequence(META, { ...META, revision: "9-healed" }));
        const port = createFakePort({ fetchMeta, conflictedRevisions: vi.fn(async () => ["2-race"]) });
        const gateway = createGateway(port);
        const value = okValue(await gateway.headObject(BUCKET, "a.md"));
        expect(value.revision).toBe("9-healed");
        expect(port.heal).toHaveBeenCalledOnce();
        expect(fetchMeta).toHaveBeenCalledTimes(2);
    });
});

describe("createGateway: GetObject and HeadObject", () => {
    it("reads the content of a synced document", async () => {
        const gateway = createGateway(createFakePort());
        const value = okValue(await gateway.getObject(BUCKET, "a.md"));
        expect(value.body).toEqual(BODY);
        expect(value.revision).toBe(META.revision);
        expect(value.size).toBe(META.size);
        expect(value.mtime).toBe(META.mtime);
    });

    it("answers not-found for an absent or tombstoned key, without reading content", async () => {
        const absent = createGateway(createFakePort({ fetchMeta: vi.fn(async () => undefined) }));
        const absentResult = await absent.getObject(BUCKET, "a.md");
        expect(absentResult.ok).toBe(false);
        if (!absentResult.ok) expect(absentResult.reason).toBe("not-found");

        const tombstonedPort = createFakePort({ fetchMeta: vi.fn(async () => TOMBSTONE) });
        const tombstoned = createGateway(tombstonedPort);
        const tombstoneResult = await tombstoned.headObject(BUCKET, "a.md");
        expect(tombstoneResult.ok).toBe(false);
        if (!tombstoneResult.ok) expect(tombstoneResult.reason).toBe("not-found");
        expect(tombstonedPort.fetchContent).not.toHaveBeenCalled();
    });

    it("answers metadata without content on HeadObject", async () => {
        const port = createFakePort();
        const gateway = createGateway(port);
        const value = okValue(await gateway.headObject(BUCKET, "a.md"));
        expect(value).toEqual({ revision: META.revision, size: META.size, mtime: META.mtime });
        expect(port.fetchContent).not.toHaveBeenCalled();
    });

    it("heals and retries once when the content cannot be read", async () => {
        const retried = { ...META, revision: "9-healed" };
        const fetchMeta = vi.fn(sequence(META, retried));
        const fetchContent = vi.fn(sequence<Buffer | undefined>(undefined, Buffer.from("rebuilt")));
        const port = createFakePort({ fetchMeta, fetchContent });
        const gateway = createGateway(port);
        const value = okValue(await gateway.getObject(BUCKET, "a.md"));
        expect(value.body).toEqual(Buffer.from("rebuilt"));
        expect(value.revision).toBe("9-healed");
        expect(port.heal).toHaveBeenCalledOnce();
        expect(fetchContent).toHaveBeenCalledTimes(2);
    });

    it("answers internal-error when the rebuilt content is still unreadable", async () => {
        const port = createFakePort({ fetchContent: vi.fn(async () => undefined) });
        const gateway = createGateway(port);
        const result = await gateway.getObject(BUCKET, "a.md");
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("internal-error");
        expect(port.heal).toHaveBeenCalledOnce();
    });

    it("answers the heal's failure when the rebuild does not complete", async () => {
        const port = createFakePort({
            fetchContent: vi.fn(async () => undefined),
            heal: vi.fn(async () => FAILED),
        });
        const gateway = createGateway(port);
        const result = await gateway.getObject(BUCKET, "a.md");
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("replication-failed");
    });

    it("answers device-not-accepted when the rebuild is refused by a locked remote", async () => {
        const port = createFakePort({
            fetchContent: vi.fn(async () => undefined),
            heal: vi.fn(async () => FAILED_NODE_LOCKED),
        });
        const gateway = createGateway(port);
        const result = await gateway.getObject(BUCKET, "a.md");
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("device-not-accepted");
    });
});

describe("createGateway: DeleteObject", () => {
    it("creates a tombstone below the displayed branch and verifies it", async () => {
        const storeDeletion = vi.fn(async () => "6-del");
        const port = createFakePort({ storeDeletion });
        const gateway = createGateway(port);
        const value = okValue(await gateway.deleteObject(BUCKET, "a.md"));
        expect(value.tombstoneCreated).toBe(true);
        expect(storeDeletion).toHaveBeenCalledWith("a.md", META.revision);
        expect(port.sync).toHaveBeenCalledTimes(2);
    });

    it("is idempotent on an absent or tombstoned key, without creating a second tombstone", async () => {
        const absentPort = createFakePort({ fetchMeta: vi.fn(async () => undefined) });
        const absent = createGateway(absentPort);
        const absentValue = okValue(await absent.deleteObject(BUCKET, "a.md"));
        expect(absentValue.tombstoneCreated).toBe(false);
        expect(absentPort.storeDeletion).not.toHaveBeenCalled();
        expect(absentPort.sync).toHaveBeenCalledTimes(1);

        const tombstonedPort = createFakePort({ fetchMeta: vi.fn(async () => TOMBSTONE) });
        const tombstoned = createGateway(tombstonedPort);
        const tombstoneValue = okValue(await tombstoned.deleteObject(BUCKET, "a.md"));
        expect(tombstoneValue.tombstoneCreated).toBe(false);
        expect(tombstonedPort.storeDeletion).not.toHaveBeenCalled();
    });

    it("answers a conflict when the racing-write checks reject the deletion", async () => {
        const port = createFakePort({ storeDeletion: vi.fn(async (): Promise<string | false> => false) });
        const gateway = createGateway(port);
        const result = await gateway.deleteObject(BUCKET, "a.md");
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("conflict");
    });

    it("rebuilds from the remote and answers a conflict when the post-delete verification finds a race", async () => {
        const port = createFakePort({ conflictedRevisions: vi.fn(sequence<string[]>([], ["2-race"])) });
        const gateway = createGateway(port);
        const result = await gateway.deleteObject(BUCKET, "a.md");
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("conflict");
        expect(port.heal).toHaveBeenCalledOnce();
    });

    it("writes over a tombstone based on the tombstone revision, preserving the history", async () => {
        const storeContent = vi.fn(async () => "7-restored");
        const port = createFakePort({ fetchMeta: vi.fn(async () => TOMBSTONE), storeContent });
        const gateway = createGateway(port);
        okValue(await gateway.putObject(BUCKET, "a.md", BODY));
        expect(storeContent).toHaveBeenCalledWith("a.md", BODY, TOMBSTONE.revision);
    });
});

describe("createGateway: ListObjectsV2", () => {
    it("maps the local documents onto listing entries and paginates", async () => {
        const documents: ListingDocument[] = [
            { path: "docs/b.md", revision: "1-b", size: 2, mtime: 1 },
            { path: "docs/a.md", revision: "1-a", size: 3, mtime: 2 },
            { path: "other.md", revision: "1-o", size: 4, mtime: 3 },
        ];
        const port = createFakePort({ listDocuments: vi.fn(async () => documents) });
        const gateway = createGateway(port);
        const listing = okValue(await gateway.listObjects(BUCKET, { prefix: "docs/", delimiter: "/" }));
        expect(listing.entries.map((entry) => entry.key)).toEqual(["docs/a.md", "docs/b.md"]);
        expect(listing.commonPrefixes).toEqual([]);
        expect(listing.isTruncated).toBe(false);
    });

    it("answers replication-failed when the listing's synchronisation does not complete", async () => {
        for (const outcome of [CANCELLED, FAILED, FAILED_NODE_LOCKED]) {
            const port = createFakePort({ sync: vi.fn(async () => outcome) });
            const gateway = createGateway(port);
            const result = await gateway.listObjects(BUCKET, {});
            expect(result.ok).toBe(false);
            if (!result.ok) {
                expect(result.reason).toBe(outcome === FAILED_NODE_LOCKED ? "device-not-accepted" : "replication-failed");
            }
            expect(port.listDocuments).not.toHaveBeenCalled();
        }
    });

    it("carries the synchronisation outcome in a failed result", async () => {
        const outcome: ReplicationOutcome = { status: "partial", detail: "some" };
        const port = createFakePort({ sync: vi.fn(async () => outcome) });
        const gateway = createGateway(port);
        const result = await gateway.headObject(BUCKET, "a.md");
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.reason).toBe("replication-failed");
            expect(result.sync).toEqual(outcome);
        }
    });
});

describe("createGateway: searchContent", () => {
    const SEARCH = { query: "needle", maxMatches: 200 };

    function documentsWith(contents: [string, string][], overrides: Partial<CoreGatewayPort> = {}): CoreGatewayPort {
        return createFakePort({
            listDocuments: vi.fn(async (): Promise<ListingDocument[]> => contents.map(([path]) => ({ path, revision: "1-rev", size: 0, mtime: 0 }))),
            fetchContent: vi.fn(async (vaultPath: string) => {
                const found = contents.find(([path]) => path === vaultPath);
                return found === undefined ? undefined : Buffer.from(found[1], "utf-8");
            }),
            ...overrides,
        });
    }

    it("refreshes once per search and scans the documents' content in scan order", async () => {
        const port = documentsWith([
            ["a.md", "first line\nthe needle is here\n"],
            ["b.md", "nothing to see\nthe NEEDLE is also here\n"],
        ]);
        const gateway = createGateway(port);
        const value = okValue(await gateway.searchContent(undefined, SEARCH));
        expect(port.sync).toHaveBeenCalledTimes(1);
        expect(value.matches).toEqual([
            { path: "a.md", line: 2, text: "the needle is here" },
            { path: "b.md", line: 2, text: "the NEEDLE is also here" },
        ]);
    });

    it("is case-insensitive by default and honours the caseSensitive flag", async () => {
        const port = documentsWith([["a.md", "Needle here\nNEEDLE there\nneedle again\n"]]);
        const gateway = createGateway(port);
        const insensitive = okValue(await gateway.searchContent(undefined, SEARCH));
        expect(insensitive.matches.map((match) => match.line)).toEqual([1, 2, 3]);

        const sensitive = okValue(await gateway.searchContent(undefined, { ...SEARCH, caseSensitive: true }));
        expect(sensitive.matches.map((match) => match.line)).toEqual([3]);
    });

    it("stops scanning when the caller-supplied maxMatches bound is reached", async () => {
        const fetchContent = vi.fn(async (vaultPath: string) => Buffer.from(`needle in ${vaultPath}\n`, "utf-8"));
        const port = createFakePort({
            listDocuments: vi.fn(async (): Promise<ListingDocument[]> => [
                { path: "a.md", revision: "1-a", size: 0, mtime: 0 },
                { path: "b.md", revision: "1-b", size: 0, mtime: 0 },
                { path: "c.md", revision: "1-c", size: 0, mtime: 0 },
            ]),
            fetchContent,
        });
        const gateway = createGateway(port);
        const value = okValue(await gateway.searchContent(undefined, { query: "needle", maxMatches: 2 }));
        expect(value.matches.map((match) => match.path)).toEqual(["a.md", "b.md"]);
        // The scan stopped at the bound: the third document was never read.
        expect(fetchContent).toHaveBeenCalledTimes(2);
    });

    it("scans binary content and returns the raw matches", async () => {
        const binary = Buffer.from([0x00, 0x01, 0x02, ...Buffer.from("needle\n", "utf-8")]);
        const port = createFakePort({
            listDocuments: vi.fn(async (): Promise<ListingDocument[]> => [{ path: "image.png", revision: "1-rev", size: 0, mtime: 0 }]),
            fetchContent: vi.fn(async () => binary),
        });
        const gateway = createGateway(port);
        const value = okValue(await gateway.searchContent(undefined, SEARCH));
        // The gateway stays extension-agnostic: the binary match is returned raw.
        expect(value.matches).toHaveLength(1);
        expect(value.matches[0]?.path).toBe("image.png");
    });

    it("skips a document whose content cannot be read", async () => {
        const port = createFakePort({
            listDocuments: vi.fn(async (): Promise<ListingDocument[]> => [
                { path: "broken.md", revision: "1-broken", size: 0, mtime: 0 },
                { path: "fine.md", revision: "1-fine", size: 0, mtime: 0 },
            ]),
            fetchContent: vi.fn(async (vaultPath: string) => (vaultPath === "fine.md" ? Buffer.from("needle\n", "utf-8") : undefined)),
        });
        const gateway = createGateway(port);
        const value = okValue(await gateway.searchContent(undefined, SEARCH));
        expect(value.matches).toEqual([{ path: "fine.md", line: 1, text: "needle" }]);
    });

    it("answers the unchanged failure mapping when the search's synchronisation does not complete", async () => {
        for (const outcome of [CANCELLED, FAILED, FAILED_NODE_LOCKED]) {
            const port = createFakePort({ sync: vi.fn(async () => outcome) });
            const gateway = createGateway(port);
            const result = await gateway.searchContent(undefined, SEARCH);
            expect(result.ok).toBe(false);
            if (!result.ok) {
                expect(result.reason).toBe(outcome === FAILED_NODE_LOCKED ? "device-not-accepted" : "replication-failed");
            }
            expect(port.listDocuments).not.toHaveBeenCalled();
        }
    });

    it("answers internal-error when the scan throws", async () => {
        const port = createFakePort({
            listDocuments: vi.fn(async (): Promise<ListingDocument[]> => {
                throw new Error("the document store is unreadable");
            }),
        });
        const gateway = createGateway(port);
        const result = await gateway.searchContent(undefined, SEARCH);
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.reason).toBe("internal-error");
            expect(result.detail).toContain("the document store is unreadable");
            expect(result.sync).toEqual(COMPLETED);
        }
    });

    it("applies the bucket check before any synchronisation, like every other operation", async () => {
        const port = createFakePort();
        const gateway = createGateway(port);
        const result = await gateway.searchContent("other-bucket", SEARCH);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("bucket-mismatch");
        expect(port.sync).not.toHaveBeenCalled();
    });

    it("runs inside the gateway's serial queue, so a search cannot interleave with a write", async () => {
        let active = 0;
        let maxActive = 0;
        const port = documentsWith([["a.md", "needle\n"]], {
            sync: vi.fn(async (): Promise<ReplicationOutcome> => {
                active++;
                maxActive = Math.max(maxActive, active);
                await new Promise((resolve) => setTimeout(resolve, 5));
                active--;
                return COMPLETED;
            }),
        });
        const gateway = createGateway(port);
        const results = await Promise.all([
            gateway.searchContent(undefined, SEARCH),
            gateway.getObject(undefined, "a.md"),
            gateway.putObject(undefined, "b.md", BODY),
        ]);
        for (const result of results) {
            expect(result.ok).toBe(true);
        }
        expect(maxActive).toBe(1);
    });
});

describe("createSerialQueue", () => {
    it("runs the tasks one at a time, in submission order", async () => {
        const queue = createSerialQueue();
        const order: string[] = [];
        let active = 0;
        let maxActive = 0;
        const task = (name: string, delayMs: number) => async (): Promise<string> => {
            active++;
            maxActive = Math.max(maxActive, active);
            order.push(`start:${name}`);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            order.push(`end:${name}`);
            active--;
            return name;
        };
        const results = await Promise.all([queue(task("slow", 20)), queue(task("fast", 1)), queue(task("last", 1))]);
        expect(results).toEqual(["slow", "fast", "last"]);
        expect(order).toEqual(["start:slow", "end:slow", "start:fast", "end:fast", "start:last", "end:last"]);
        expect(maxActive).toBe(1);
    });

    it("keeps running after a failing task", async () => {
        const queue = createSerialQueue();
        await expect(
            queue(async () => {
                throw new Error("boom");
            })
        ).rejects.toThrow("boom");
        await expect(queue(async () => "next")).resolves.toBe("next");
    });
});

describe("createGateway: serialisation", () => {
    it("serialises concurrent operations through one global queue", async () => {
        let active = 0;
        let maxActive = 0;
        const port = createFakePort({
            sync: vi.fn(async () => {
                active++;
                maxActive = Math.max(maxActive, active);
                await new Promise((resolve) => setTimeout(resolve, 5));
                active--;
                return COMPLETED;
            }),
        });
        const gateway = createGateway(port);
        const results = await Promise.all([
            gateway.getObject(BUCKET, "a.md"),
            gateway.putObject(BUCKET, "b.md", BODY),
            gateway.headObject(BUCKET, "c.md"),
            gateway.listObjects(BUCKET, {}),
        ]);
        for (const result of results) {
            expect(result.ok).toBe(true);
        }
        expect(maxActive).toBe(1);
    });
});
