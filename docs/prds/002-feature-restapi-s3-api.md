# PRD 002: restapi — S3-compatible file API

This PRD builds on the groundwork in **PRD 001** (the restapi host). The MCP surface specified in **PRD 003** shares the gateway specified here.

## Problem Statement

I share my Vault across my devices with LiveSync, end-to-end encrypted over a central remote. I also want scripts, agents, back-up jobs, desktop search, and other tooling to work with my Vault's documents from machines where the Obsidian application does not run.

The Vault's stored form does not help them: content is split into chunks and encrypted, and the remote stores an internal journal that mirrors the plug-in's storage model. No ordinary client can read a single file out of it. The command-line application is a hands-on console for a device I operate, not an interface a script can call.

What is missing is a small, well-defined door: my Vault exposed as a bucket of files with real-world semantics, reachable with a dedicated credential pair, speaking the AWS S3 wire protocol my integrations already understand — with the correctness guarantees I expect from LiveSync: I never see stale content, my writes reach my devices, and nothing half-written ever survives.

## Solution

A gateway inside restapi (PRD 001) that exposes the Vault's documents as objects in an S3 bucket on the same host and port as the groundwork's reserved endpoints. Five operations — PutObject, GetObject, HeadObject, DeleteObject, ListObjectsV2 — are admitted behind Signature Version 4 authentication with a dedicated frontend credential pair and delivered through the Vault's existing document model, with:

- **Always-current reads**: the device synchronises before answering, so a read reflects the remote's current state even when its cache alone would not.
- **Verified atomic writes**: a write is synchronised to the central remote and verified there before it is reported as success; if it cannot be completed and verified, the pre-write state (including the pre-write revision) stands and the caller receives an error.
- **Document revisions as ETags**: reading and conditional writing express versioning through standard S3 semantics (the ETag echoes the document revision; If-Match rejects a stale write).

Failures map to standard S3 error statuses so that existing tooling behaves predictably. Anything outside the admitted operations is rejected explicitly rather than half-supported. When the device's local cache is unusable, the gateway rebuilds it from the remote in place, so recovery does not depend on me noticing.

## User Stories

1. As a person with a shared Vault, I want PutObject to create or update a document identified by my object key, so that scripts and integrations can write files into my Vault.
2. As a person with a shared Vault, I want GetObject to fetch a document's current content and metadata, so that I can process my files from any tool.
3. As a person with a shared Vault, I want HeadObject to inspect a document's revision and size without its content, so that I can probe existence and freshness cheaply.
4. As a person with a shared Vault, I want DeleteObject to remove a document in a way other devices understand, so that deletions propagate to my devices like plug-in deletions do.
5. As a person with a shared Vault, I want ListObjectsV2 with prefix, delimiter, and pagination parameters, so that I can enumerate large Vaults with ordinary tooling.
6. As a person with a shared Vault, I want every read and listing to be answered from the remote's current state (the device synchronises before answering), so that I never act on stale content.
7. As a person with a shared Vault, I want every write synchronised to the central remote and verified there before success is reported, so that other devices see my writes immediately.
8. As a person with a shared Vault, I want writes to be atomic — succeed completely or fail completely, so that no half-written document can ever appear on any device.
9. As a person with a shared Vault, I want a failed write to leave the object exactly as it was, including its revision, so that a conditional retry with the same If-Match succeeds unmodified.
10. As a person with a shared Vault, I want a write that races an upstream change to fail, so that no conflicting revision is ever created for my plug-in devices to resolve.
11. As a person with a shared Vault, I want the ETag to echo the document's revision, so that I can implement optimistic concurrency with the conditional semantics I already know.
12. As a person with a shared Vault, I want an If-Match precondition that no longer holds to fail with the standard 412 before anything is written, so that my automation treats stale writes the same way it does against ordinary S3.
13. As a person with a shared Vault, I want reads of absent keys to answer 404 NoSuchKey, so that lookups behave exactly as they do against ordinary object storage.
14. As a person with a shared Vault, I want listings to exclude documents that other devices have deleted, so that I never resurrect deleted files.
15. As a person with a shared Vault, I want deletion of an already-absent key to be a no-op, so that delete-heavy workflows stay idempotent.
16. As a person with a shared Vault, I want the bucket to expose only my Vault's files, so that the device's internal documents (chunks, device metadata, settings) never leak through the surface.
17. As a person with a shared Vault, I want requests against any bucket name other than the configured one to fail with 404 NoSuchBucket, so that mistakes are loud rather than silently served.
18. As an integration developer, I want Signature Version 4 authentication with a dedicated frontend credential pair — a username and a password supplied as environment variables, separate from the device's backend credentials — so that vanilla object-storage clients work against the endpoint unmodified.
19. As an integration developer, I want a hard cap on request body size answered with 400 EntityTooLarge, so that runaway uploads fail fast without exhausting the device's memory.
20. As an integration developer, I want unsupported S3 features to answer 501 Not Implemented, so that half-support never pretends to work.
21. As a vault owner, I want the status surface to report a device the remote does not accept as unaccepted, so that my monitoring tells me to accept the API device.
22. As a vault owner, I want the gateway to rebuild its local database from the remote when the device's cache is unusable, so that recovery happens inside the device without my intervention.
23. As a maintainer, I want the gateway's document-revision rules (revision comparison, precondition evaluation, conflict classification, replication-outcome mapping, listing semantics, ETag shapes) composed as pure functions, so that each is unit-testable without a wire or a remote.
24. As a maintainer, I want the gateway as a deep module over a narrow core port (one-shot synchronisation, content access, conflict queries, revision retrieval, forced re-synchronisation), so that the S3 and MCP surfaces share one tested policy.
25. As a maintainer, I want the S3 protocol adapter to contain no policy, so that changes to semantics never require changes to wire plumbing.

## Implementation Decisions

### The gateway

- The gateway is the single policy-bearing module of the feature. Both wire surfaces — the S3 protocol adapter specified here and the MCP tools specified in PRD 003 — call it and nothing else. It never exposes raw document access.
- The gateway sits behind a narrow core port. In prose, the port lets the gateway: request a one-shot synchronisation; read and write content through the document model (metadata-document-aware); query the conflict state of a path; retrieve the local revision of a path for conditional-write semantics; and request a forced re-synchronisation.
- Every operation returns a typed result whose `sync` member summarises the operation's synchronisation outcome — the common library's existing `ReplicationOutcome`, used unchanged — and whose failure reasons form the taxonomy below:

```typescript
type GatewayResult<T> =
  | { ok: true; value: T; sync: ReplicationOutcome }
  | { ok: false; reason: GatewayFailureReason; detail?: string; sync?: ReplicationOutcome };
```

- The gateway serialises every operation through one global queue — reads, writes, and metadata operations alike — so that concurrent requests cannot interleave half-steps within the device.

### The operation pipeline

1. **Serialise.** The operation takes the global queue.
2. **Refresh.** A one-shot synchronisation runs first, so the local cache is either exactly the remote's state or known unusable.
3. **Classify or heal.** Discovered conflicts — or any state the device cannot trust — are treated as a rebuild signal: the gateway rebuilds the local database from the remote within the same operation. After a successful rebuild the interrupted operation proceeds; a rebuild failure leaves the cache empty and every subsequent operation retryable until a rebuild succeeds.
4. **Precondition check (writes).** An If-Match precondition is evaluated against the freshly read revision. A stale precondition fails before anything is written.
5. **Commit.** Writes are committed locally and then synchronised to the remote. The synchronisation outcome must verify that the upstream accepted the write; anything short of that (transient failure, incomplete acknowledgement) triggers the classify-or-heal step and reports a retryable failure with the object exactly at its pre-write state.

Atomicity invariants, decided explicitly:

- Succeed completely or fail completely; there is no dirty state in between.
- The gateway never resolves conflicts by hand-merging; a conflict is a rebuild signal (the remote's revision stands, including for revision identity — a rolled-back write reverts to the pre-write revision).
- The local database is a disposable cache: after healing, its contents are exactly the remote's state at that moment.
- An empty cache is treated as un-synchronised, not broken: the next operation's refresh bootstraps it. Because PRD 001 is ephemeral, an empty cache is the normal start-up state rather than an exceptional one.

Acknowledged consequences of this model, accepted in the design dialogue:

- A rebuild reuses the pinned device identity from PRD 001: because the core's database reset destroys the local node-info document, the healing path re-seeds the identity from `LIVESYNC_RESTAPI_NODE_ID` before replication resumes, so the pin survives by design rather than by luck. No new connected-device entry is created, and an existing acceptance remains valid. On a locked remote the pinned identity must already be accepted, or the operator must have used the first-boot auto-accept option; otherwise the device is refused as device-not-accepted (below).
- A write racing an upstream change may leave a partially journalled upstream trail that cannot be un-journalled; the next refresh's classification heals the local state accordingly. The device never edits upstream history to undo it.

### Failure taxonomy

- The gateway's typed failure reasons are exactly eight, all defined in this feature's own code in the restapi workspace, with no commonlib change: `bucket-mismatch`, `invalid-key`, `not-found`, `precondition-failed`, `conflict`, `replication-failed`, `internal-error`, and `device-not-accepted`.
- The statuses follow plainly from the reasons: 404 NoSuchBucket for bucket mismatch; `invalid-key` answers 400 on write, 404 on read, and 204 on delete; 404 NoSuchKey for absent keys; 412 for a stale If-Match; 409 for a write rejected by the racing-write checks; 502 for transient replication or remote failures; 500 for unresolvable internal states. `device-not-accepted` maps to HTTP 503 with an actionable explanation, and the groundwork's status projection reports the same classification.
- Bucket and key validation are gateway policy — the adapter passes the bucket and raw key through. Authentication failures (401/403), malformed requests, oversized bodies (400 EntityTooLarge), and unsupported-feature answers (501) are decided in the adapter and never become a `GatewayResult`.
- Unsupported features answer 501 Not Implemented with a clear reason: Range requests; condition headers other than If-Match on PutObject — including If-Match on GetObject, HeadObject, and DeleteObject, and If-None-Match, If-Modified-Since, If-Unmodified-Since, and friends everywhere; checksum-chunked uploads of any form; and unsupported listing syntaxes. Nothing is silently ignored.
- Non-S3 paths produce plain errors, not S3 error documents.

### S3 wire surface

- Path-style addressing only; the bucket is the first path segment. The bucket identifier is derived from the active remote configuration — `settings.bucket` for object storage, `couchDB_DBNAME` for CouchDB — and no additional configuration is introduced. Remote kinds with no bucket identifier (P2P, direct file access) are out of scope: the host refuses to serve S3 for them. Requests against any other bucket name answer 404 NoSuchBucket.
- HEAD on the bucket root answers 200 (an existence shim), so that tools whose initial probe expects it succeed.
- GET on the bucket root requires `list-type=2`; the response is the ListObjectsV2 document. The legacy plain listing answers 405.
- Requests with malformed or too-large bodies are rejected before the body is read. The body cap is a configuration item (default 256 MiB) and exists to protect the device's memory, because the gateway buffers bodies.
- The adapter depends explicitly on `@smithy/signature-v4` — the official signing library the workspace's AWS tooling already resolves — declared as an explicit dependency rather than assumed transitively. The library signs outgoing requests only; verification is re-sign-and-compare: the adapter rebuilds the received request, re-signs it with the configured frontend password, compares the resulting signature against the received one in constant time, requires the access key to equal the configured username, and rejects requests whose signing date is more than 15 minutes old. The signature's region is taken from the request's credential scope, and any region is accepted.
- Accepted payload hashing modes: the signed literal hash and `UNSIGNED-PAYLOAD`. aws-chunked streaming uploads of any form — with or without trailers — answer 501: verifying them would require per-chunk signature verification, which is deliberately left out until a real client needs it.
- ETags are always quoted; If-Match accepts both the quoted and the unquoted form, only on PutObject. Last-Modified is the document's modification time; Content-Type is always `application/octet-stream`; Content-Length is the document's byte size. Per-object custom metadata is not plumbed anywhere.
- Object keys map one-to-one onto Vault paths: the S3 key `a/b.md` is the Vault path `/a/b.md`. Percent-decoding is applied once, per the S3 specification. Empty keys, leading-slash keys, and trailing-slash keys are rejected (400 on write, 404 on read, 204 on delete); this validation applies to the raw key. Mapping then applies the device's existing path-identity rules unchanged — case folding per `handleFilenameCaseSensitive`, Unicode normalisation per `pathNormalizationVersion` (see the Unicode path identity decision record) — so on a case-insensitive Vault `Report.md` and `report.md` are the same object, and the gateway derives the same document identities the plug-in devices do. The gateway never applies a second case or normalisation regime of its own.
- PutObject, GetObject, HeadObject, DeleteObject, and ListObjectsV2 are implemented as documented; DeleteObject is idempotent (204 even when the key does not exist) and creates the document model's deleted-flagged tombstone form, the same form plug-in deletions use. A tombstoned key is absent: GetObject and HeadObject answer 404 NoSuchKey, DeleteObject on an already-tombstoned key is again an idempotent 204 with no second tombstone, and if a plug-in device recreates the file, reads resume normally.
- ListObjectsV2 honours prefix, delimiter (prefix groups derived from keys), max-keys (capped at 1000), start-after and continuation-token (the legacy marker accepted for compatibility), and `encoding-type=url` (keys URL-encoded in the response). Documents the device has tombstoned are excluded. Ordering is lexicographic over mapped keys.
- Any other S3 operation (multipart upload, versioning, tagging, ACL, lifecycle, and so on) answers 501 with a standard error document rather than being silently passed over the gateway.

### Composition of new logic

- The gateway (deep module), its narrow port, and the pure policy functions are new code in the restapi workspace.
- The pure policy functions encapsulate decisions as small, isolated units: `compareRevisions`, `evaluatePreconditions`, `classifyConflictState`, `mapReplicationOutcome`, `filterAndPaginateEntries`, `formatETag`, `parseIfMatch`, `mapKeyToVaultPath`.
- The S3 protocol adapter encodes XML responses, decodes request parameters, verifies signatures, and calls the gateway. It is straight-line mapping code and holds no policy.
- The body cap and any wire-level limits join the groundwork's configuration contract as restapi-prefixed environment names, as does the frontend credential pair. `LIVESYNC_RESTAPI_USERNAME` and `LIVESYNC_RESTAPI_PASSWORD` are both required at boot: the host refuses to start when either is missing, with an actionable message naming both variables. The password follows the groundwork's setup-passphrase precedent — environment-only, no command-line flag, never logged — and joins the host's credential redaction. The username is not secret, because Signature Version 4 transmits the access key in every request's credential scope, but it is redacted in logs as well.
- No changes to the common library's document model, and no new document kinds: writes reuse the existing document forms, with the tombstone being the metadata deleted flag.

## Public Interface

### Gateway

```typescript
createGateway(port: CoreGatewayPort): Gateway

putObject(key: VaultKey, body: Buffer, options: PutOptions): Promise<GatewayResult<PutOutput>>
getObject(key: VaultKey): Promise<GatewayResult<FileContent>>
headObject(key: VaultKey): Promise<GatewayResult<FileMetadata>>
deleteObject(key: VaultKey): Promise<GatewayResult<DeleteOutput>>
listObjects(params: ListParams): Promise<GatewayResult<Listing>>
```

- `PutOptions` carries the optional If-Match revision. `PutOutput` carries the new quoted revision as its ETag.
- `FileContent` carries the body, revision, size, and modification time. `FileMetadata` carries all of these except the body.
- `DeleteOutput` reports whether a tombstone was created or the key was already absent.
- `ListParams` carries prefix, delimiter, max-keys, start-after, and continuation-token. `Listing` carries the matched rows (key, revision, size, modification time), the prefix groups, and the truncation continuation when the listing is incomplete.
- `CoreGatewayPort` is the narrow port over the core described in prose above. It is an internal interface of the application; its members are listed, not frozen, and may evolve with the core.

`GatewayResult` and its failure-reason union are as given in 'The gateway'; the failure reasons are the eight-member taxonomy defined in 'Failure taxonomy'.

### API contracts

- The five operations under the configured bucket, path-style, with the statuses from the taxonomy; the detailed behaviour rules (ETag and condition semantics, tombstones, listing mechanics, key rules) are in 'The operation pipeline' and 'S3 wire surface' and are the binding wire contract.
- Reserved non-S3 paths (`/healthz`, `/_status`) are unaffected; see PRD 001.

### Schema changes

None. No new document kinds are introduced; the tombstone is the existing metadata deleted-flag form; the failure-reason union is a typed value in code, not a persisted schema change.

## Testing Decisions

- Policy in the common library is assumed tested. What is tested is the gateway's policy and the pure functions that encode it — the logic genuinely new in this PRD.
- Good tests exercise external behaviour through the gateway's public surface or a pure function's signature, with no real database, no real remote, and no HTTP wire (London style, per the development guide).
- Gateway scenarios worth pinning: the pre-synchronised read path; precondition rejections; the classification and healing pathways (conflict on write, incomplete upstream acknowledgement, empty-cache bootstrap); the atomic outcome that nothing is written when verification fails; and listing filter and pagination behaviour.
- Deliberately not tested: the S3 protocol adapter (XML shapes, parameter decoding, routing) and the value-level mapping between the gateway's results and S3 statuses, which is straight-line wiring. Signature verification is the one exception: it is composed as a small, pure function — rebuild, re-sign, compare — and tested in the same style, because a signature-comparison bug is a security bug. If any other function beyond mapping emerges in the adapter, it is composed as a small, pure function and tested in the same style.
- Prior art: the command-line application's colocated unit specifications with mocked collaborators, and the seeded content tests used by the mobile application's unit tests, which exercise policy against fakes.
- Gates: the repository's check command (type-check, lint, Svelte) and the unit test command. Operational verification with real object-storage clients is manual and is not a committed suite.

## Out of Scope

- The MCP surface (PRD 003), which shares this gateway.
- Continuous, periodic, or background replication: synchronisation happens within operations (before and after) and at start-up (PRD 001), nowhere else.
- Partial reads (Range/streaming responses) and multipart or checksum-chunked uploads.
- S3 object versioning, tagging, ACLs, and lifecycle features; unsupported operations answer 501.
- Per-object custom metadata (Content-Type, user metadata); the derived values in the wire rules are the whole truth.
- Authentication schemes other than Signature Version 4.
- Vault reflection to any file system, and any P2P replication involvement.
- Serving P2P or direct-file-access remotes, which carry no bucket identifier; the host refuses to serve S3 for them.
- Remote administration operations (lock, unlock, mark-resolved) over the API.

## Further Notes

- The ETag equals the document revision; because a revision is unique per document change, optimistic concurrency with If-Match behaves as clients expect.
- A rolled-back write reverts the revision: if the verbatim pre-write revision matters to a client, it re-reads or retries after the failure — the invariant is the remote's state, not the client's expectation of monotonic revisions.
- The throughput trade-off is deliberate: every operation pays one synchronisation before it and, for writes, one verified synchronisation after, because correctness is enforced before and after each operation rather than amortised.
- Within one device, operations are serialised by the gateway's queue. Across devices, API devices follow the same remote semantics as plug-in devices: divergence is caught by the refresh and verification steps, and heals into the upstream state.
- A configuration whose remote does not accept the device is a start-up or status concern (PRD 001). Use the first-boot auto-accept option on the first boot, then remove it. Per operation, an unaccepted device is classified as device-not-accepted and mapped to 503 by the wire adapter.