import { describe, expect, it } from "vitest";
import type { ReplicationOutcome } from "@vrtmrz/livesync-commonlib/replication";
import {
    GATEWAY_FAILURE_REASONS,
    INTERNAL_DOCUMENT_PREFIXES,
    LISTING_DEFAULT_MAX_KEYS,
    LISTING_MAX_KEYS_CAP,
    classifyConflictState,
    compareRevisions,
    decodeContinuationToken,
    encodeContinuationToken,
    evaluatePreconditions,
    filterAndPaginateEntries,
    formatETag,
    mapKeyToVaultPath,
    mapReplicationOutcome,
    parseIfMatch,
    type ListingEntry,
} from "./gatewayPolicy";

// The test fakes stand in for the common library's typed replication outcomes.
const COMPLETED: ReplicationOutcome = { status: "completed" };
const CANCELLED: ReplicationOutcome = { status: "cancelled" };
const BLOCKED: ReplicationOutcome = { status: "blocked", reason: "no-targets" };
const PARTIAL: ReplicationOutcome = { status: "partial", detail: "some" };
const FAILED: ReplicationOutcome = { status: "failed", error: "boom" };
const FAILED_NODE_LOCKED: ReplicationOutcome = {
    status: "failed",
    error: "locked",
    recoveryHint: { reason: "node-locked" },
};

function entry(key: string, overrides: Partial<ListingEntry> = {}): ListingEntry {
    return { key, revision: `1-${key}`, size: key.length, mtime: 1000, ...overrides };
}

function keys(entries: readonly ListingEntry[]): string[] {
    return entries.map((item) => item.key);
}

describe("GATEWAY_FAILURE_REASONS", () => {
    it("is exactly the eight defined failure reasons", () => {
        expect([...GATEWAY_FAILURE_REASONS]).toEqual([
            "bucket-mismatch",
            "invalid-key",
            "not-found",
            "precondition-failed",
            "conflict",
            "replication-failed",
            "internal-error",
            "device-not-accepted",
        ]);
    });
});

describe("compareRevisions", () => {
    it("answers zero for equal revisions", () => {
        expect(compareRevisions("3-abc", "3-abc")).toBe(0);
        expect(compareRevisions(" 3-abc ", "3-abc")).toBe(0);
    });

    it("orders by generation first", () => {
        expect(compareRevisions("2-abc", "3-abc")).toBe(-1);
        expect(compareRevisions("10-abc", "9-abc")).toBe(1);
    });

    it("breaks equal generations by hash", () => {
        expect(compareRevisions("3-aaa", "3-bbb")).toBe(-1);
        expect(compareRevisions("3-bbb", "3-aaa")).toBe(1);
        expect(compareRevisions("3-abc", "3-abc")).toBe(0);
    });

    it("falls back to a lexicographic comparison for malformed revisions, keeping the order total", () => {
        expect(compareRevisions("not-a-revision", "3-abc")).toBe(1);
        expect(compareRevisions("3-abc", "not-a-revision")).toBe(-1);
        expect(compareRevisions("zzz", "aaa")).toBe(1);
    });
});

describe("parseIfMatch", () => {
    it("carries no precondition for an absent, blank, or empty header", () => {
        expect(parseIfMatch(undefined)).toBeUndefined();
        expect(parseIfMatch("")).toBeUndefined();
        expect(parseIfMatch("   ")).toBeUndefined();
    });

    it("parses the wildcard", () => {
        expect(parseIfMatch("*")).toEqual({ wildcard: true, revisions: [] });
        expect(parseIfMatch("  *  ")).toEqual({ wildcard: true, revisions: [] });
    });

    it("accepts quoted and unquoted revisions, in lists", () => {
        expect(parseIfMatch('"3-abc"')).toEqual({ wildcard: false, revisions: ["3-abc"] });
        expect(parseIfMatch("3-abc")).toEqual({ wildcard: false, revisions: ["3-abc"] });
        expect(parseIfMatch('"3-abc", "4-def"')).toEqual({ wildcard: false, revisions: ["3-abc", "4-def"] });
        expect(parseIfMatch("3-abc,4-def")).toEqual({ wildcard: false, revisions: ["3-abc", "4-def"] });
    });

    it("drops empty tokens", () => {
        expect(parseIfMatch('"3-abc",,')).toEqual({ wildcard: false, revisions: ["3-abc"] });
    });
});

describe("evaluatePreconditions", () => {
    it("admits a write without a precondition", () => {
        expect(evaluatePreconditions(undefined, { revision: "3-abc" })).toBe(true);
        expect(evaluatePreconditions(undefined, undefined)).toBe(true);
    });

    it("matches the wildcard against an existing key only", () => {
        const wildcard = { wildcard: true, revisions: [] } as const;
        expect(evaluatePreconditions(wildcard, { revision: "3-abc" })).toBe(true);
        expect(evaluatePreconditions(wildcard, undefined)).toBe(false);
    });

    it("matches a listed revision against the current revision", () => {
        const clause = { wildcard: false, revisions: ["2-abc", "3-abc"] } as const;
        expect(evaluatePreconditions(clause, { revision: "3-abc" })).toBe(true);
        expect(evaluatePreconditions(clause, { revision: "4-abc" })).toBe(false);
        expect(evaluatePreconditions(clause, undefined)).toBe(false);
    });
});

describe("classifyConflictState", () => {
    it("classifies an empty revision list as clean and any conflict as conflicted", () => {
        expect(classifyConflictState([])).toBe("clean");
        expect(classifyConflictState(["3-abc"])).toBe("conflicted");
        expect(classifyConflictState(["2-abc", "3-def"])).toBe("conflicted");
    });
});

describe("mapReplicationOutcome", () => {
    it("maps a completed outcome to success", () => {
        expect(mapReplicationOutcome(COMPLETED)).toEqual({ ok: true });
    });

    it("classifies a node-locked rejection as device-not-accepted", () => {
        expect(mapReplicationOutcome(FAILED_NODE_LOCKED)).toEqual({ ok: false, reason: "device-not-accepted" });
    });

    it("maps every other non-completed outcome to replication-failed", () => {
        expect(mapReplicationOutcome(CANCELLED)).toEqual({ ok: false, reason: "replication-failed" });
        expect(mapReplicationOutcome(BLOCKED)).toEqual({ ok: false, reason: "replication-failed" });
        expect(mapReplicationOutcome(PARTIAL)).toEqual({ ok: false, reason: "replication-failed" });
        expect(mapReplicationOutcome(FAILED)).toEqual({ ok: false, reason: "replication-failed" });
    });
});

describe("formatETag", () => {
    it("always quotes the revision", () => {
        expect(formatETag("3-abc")).toBe('"3-abc"');
    });
});

describe("mapKeyToVaultPath", () => {
    it("maps an ordinary key one-to-one onto a Vault path", () => {
        expect(mapKeyToVaultPath("a/b.md")).toBe("a/b.md");
        expect(mapKeyToVaultPath("note.md")).toBe("note.md");
        expect(mapKeyToVaultPath("a/b/c/d.bin")).toBe("a/b/c/d.bin");
    });

    it("rejects empty, leading-slash, trailing-slash, and empty-segment keys", () => {
        expect(mapKeyToVaultPath("")).toBeNull();
        expect(mapKeyToVaultPath("/a/b.md")).toBeNull();
        expect(mapKeyToVaultPath("a/b.md/")).toBeNull();
        expect(mapKeyToVaultPath("a//b.md")).toBeNull();
        expect(mapKeyToVaultPath("a/")).toBeNull();
    });

    it("rejects keys addressing the internal document namespaces", () => {
        expect(INTERNAL_DOCUMENT_PREFIXES).toEqual(["h:", "i:", "ix:", "ps:"]);
        expect(mapKeyToVaultPath("h:chunk")).toBeNull();
        expect(mapKeyToVaultPath("i:doc")).toBeNull();
        expect(mapKeyToVaultPath("ix:customisation")).toBeNull();
        expect(mapKeyToVaultPath("ps:plugin")).toBeNull();
        expect(mapKeyToVaultPath("folder/i:doc")).toBe("folder/i:doc");
    });

    it("admits the obfuscated-document prefix, which only arises from encrypted documents and strips harmlessly", () => {
        expect(mapKeyToVaultPath("f:something")).toBe("f:something");
    });
});

describe("encodeContinuationToken / decodeContinuationToken", () => {
    it("round-trips a resume position", () => {
        const token = encodeContinuationToken("a/b.md");
        expect(decodeContinuationToken(token)).toBe("a/b.md");
        expect(decodeContinuationToken(encodeContinuationToken(""))).toBe("");
    });

    it("answers undefined for a token which is not one of ours", () => {
        expect(decodeContinuationToken("not-a-token")).toBeUndefined();
        expect(decodeContinuationToken(Buffer.from('"plain-string"', "utf-8").toString("base64url"))).toBeUndefined();
        expect(decodeContinuationToken(Buffer.from(JSON.stringify({ other: "x" }), "utf-8").toString("base64url"))).toBeUndefined();
        expect(decodeContinuationToken(Buffer.from(JSON.stringify({ after: 5 }), "utf-8").toString("base64url"))).toBeUndefined();
        expect(decodeContinuationToken(Buffer.from("null", "utf-8").toString("base64url"))).toBeUndefined();
    });
});

describe("filterAndPaginateEntries", () => {
    it("sorts lexicographically and returns every entry without truncation", () => {
        const listing = filterAndPaginateEntries([entry("b.md"), entry("a.md"), entry("c.md")], {});
        expect(keys(listing.entries)).toEqual(["a.md", "b.md", "c.md"]);
        expect(listing.commonPrefixes).toEqual([]);
        expect(listing.isTruncated).toBe(false);
        expect(listing.nextContinuationToken).toBeUndefined();
    });

    it("filters by prefix", () => {
        const entries = [entry("docs/a.md"), entry("docs/sub/b.md"), entry("other/c.md")];
        const listing = filterAndPaginateEntries(entries, { prefix: "docs/" });
        expect(keys(listing.entries)).toEqual(["docs/a.md", "docs/sub/b.md"]);
    });

    it("groups by delimiter, emitting each common prefix once at its first key", () => {
        const entries = [entry("docs/a.md"), entry("docs/sub/b.md"), entry("docs/c.md"), entry("top.md")];
        const listing = filterAndPaginateEntries(entries, { delimiter: "/" });
        expect(keys(listing.entries)).toEqual(["top.md"]);
        expect(listing.commonPrefixes).toEqual(["docs/"]);
    });

    it("combines the prefix filter with the delimiter, including the prefix in the group", () => {
        const entries = [entry("docs/a.md"), entry("docs/sub/b.md"), entry("other/c.md")];
        const listing = filterAndPaginateEntries(entries, { prefix: "docs/", delimiter: "/" });
        // The key directly under the prefix is an entry; the nested key rolls
        // up into the group, whose common prefix includes the filter prefix.
        expect(keys(listing.entries)).toEqual(["docs/a.md"]);
        expect(listing.commonPrefixes).toEqual(["docs/sub/"]);
    });

    it("caps the page at max-keys and truncates", () => {
        const entries = [entry("a"), entry("b"), entry("c")];
        const listing = filterAndPaginateEntries(entries, { maxKeys: 2 });
        expect(keys(listing.entries)).toEqual(["a", "b"]);
        expect(listing.isTruncated).toBe(true);
        expect(listing.nextContinuationToken).toBeDefined();
    });

    it("answers a zero-key request as an empty, complete listing, never a non-advancing page", () => {
        const entries = [entry("a"), entry("b")];
        const listing = filterAndPaginateEntries(entries, { maxKeys: 0 });
        expect(listing.entries).toEqual([]);
        expect(listing.commonPrefixes).toEqual([]);
        expect(listing.isTruncated).toBe(false);
        expect(listing.nextContinuationToken).toBeUndefined();
    });

    it("caps max-keys at the listing maximum and defaults it", () => {
        const entries = Array.from({ length: LISTING_MAX_KEYS_CAP + 5 }, (_, index) => entry(`key-${index}`));
        const capped = filterAndPaginateEntries(entries, { maxKeys: LISTING_MAX_KEYS_CAP + 5 });
        expect(capped.entries).toHaveLength(LISTING_MAX_KEYS_CAP);
        expect(capped.isTruncated).toBe(true);
        const defaulted = filterAndPaginateEntries(entries.slice(0, 3), {});
        expect(defaulted.entries).toHaveLength(3);
        expect(defaulted.isTruncated).toBe(false);
        expect(LISTING_DEFAULT_MAX_KEYS).toBe(1000);
    });

    it("resumes strictly after start-after", () => {
        const entries = [entry("a"), entry("b"), entry("c"), entry("d")];
        const listing = filterAndPaginateEntries(entries, { startAfter: "b" });
        expect(keys(listing.entries)).toEqual(["c", "d"]);
    });

    it("prefers the decoded continuation token over start-after", () => {
        const entries = [entry("a"), entry("b"), entry("c")];
        const listing = filterAndPaginateEntries(entries, {
            startAfter: "a",
            continuationToken: encodeContinuationToken("b"),
        });
        expect(keys(listing.entries)).toEqual(["c"]);
    });

    it("ignores an undecodable continuation token, falling back to start-after", () => {
        const entries = [entry("a"), entry("b"), entry("c")];
        const listing = filterAndPaginateEntries(entries, { startAfter: "a", continuationToken: "garbage!!" });
        expect(keys(listing.entries)).toEqual(["b", "c"]);
    });

    it("pages through every entry and common prefix exactly once, in order", () => {
        const entries = [
            entry("alpha/1.md"),
            entry("alpha/2.md"),
            entry("beta/1.md"),
            entry("gamma.md"),
            entry("delta/1.md"),
            entry("delta/2.md"),
            entry("delta/3.md"),
        ];
        const seenKeys: string[] = [];
        const seenPrefixes: string[] = [];
        let params: { continuationToken?: string } = {};
        let pages = 0;
        for (;;) {
            const listing = filterAndPaginateEntries(entries, { delimiter: "/", maxKeys: 2, ...params });
            pages++;
            seenKeys.push(...keys(listing.entries));
            seenPrefixes.push(...listing.commonPrefixes);
            if (!listing.isTruncated) break;
            expect(listing.nextContinuationToken).toBeDefined();
            params = { continuationToken: listing.nextContinuationToken };
            expect(pages).toBeLessThanOrEqual(10);
        }
        expect(seenKeys).toEqual(["gamma.md"]);
        expect(seenPrefixes).toEqual(["alpha/", "beta/", "delta/"]);
        expect(pages).toBeGreaterThan(1);
    });

    it("resumes mid-group without losing or duplicating the group", () => {
        // The page boundary falls inside the alpha group: the group's common
        // prefix is emitted on the first page, and the resume position keeps
        // the later keys of the group out of the entry list.
        const entries = [entry("alpha/1.md"), entry("alpha/2.md"), entry("alpha/3.md"), entry("beta.md")];
        const first = filterAndPaginateEntries(entries, { delimiter: "/", maxKeys: 1 });
        expect(first.commonPrefixes).toEqual(["alpha/"]);
        expect(first.isTruncated).toBe(true);
        const second = filterAndPaginateEntries(entries, { delimiter: "/", maxKeys: 1, continuationToken: first.nextContinuationToken });
        expect(second.commonPrefixes).toEqual([]);
        expect(keys(second.entries)).toEqual(["beta.md"]);
        expect(second.isTruncated).toBe(false);
    });
});
