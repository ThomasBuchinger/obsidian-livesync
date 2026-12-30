# PRD 003: restapi — MCP surface

This PRD builds on the groundwork in **PRD 001** (the restapi host) and the gateway specified in **PRD 002** (the S3-compatible file API). Both wire surfaces call the gateway and nothing else; the amendment to the gateway's operation count is recorded in the content-search decision record (`docs/adr/2026_12_mcp_content_search_gateway_operation.md`).

Extension note: **PRD 004** (restapi — kanban board tools) admits three further tools on this surface — `kanban_list_items`, `kanban_add_item`, `kanban_move_item` — extending the admitted set from eight to eleven. The scope statements below record the original eight-tool decision and are preserved as written.

## Problem Statement

I share my Vault across my devices with Self-hosted LiveSync, end-to-end encrypted over a central remote. AI agents are now my first-class consumers of that Vault: they answer questions about my notes, draft appendings, and reorganise text through tool interfaces they already understand. The S3 surface of PRD 002 serves file-oriented integrations, but it speaks a wire protocol no agent runtime speaks natively, and it offers a single all-or-nothing credential: an agent that can sign requests can read, write, and delete every file in the Vault.

What is missing is a door built for agents: my Vault exposed as a small set of named tools over the Model Context Protocol, authenticated with the credential my agents already hold, and fenced by an explicit list of the paths an agent may touch — so that an agent can work with my notes without owning my Vault.

## Solution

An MCP server inside restapi (PRD 001), served as Streamable HTTP at the reserved path `/mcp` on the same host and port, authenticated with the existing frontend password as a bearer token. Eight tools are admitted — `find_note`, `read_note`, `read_binary_file`, `append_note`, `edit_note`, `search_note_content`, `list_vault`, `recent_notes` — and every tool call goes through the same gateway the S3 surface uses, so the agent inherits the same correctness guarantees: reads are always current (the device synchronises before answering), writes are verified atomic (succeed completely or fail completely), and conflicts heal inside the device rather than surfacing to the agent.

Two semi-colon separated allow-list environment variables fence the surface: one for readable paths, one for writable paths, with the write list implicitly granting read. Listing and search tools filter their results by the same permission, so the fences cannot be circumvented by enumeration. Anything outside the admitted tools — creating notes, moving, renaming, deleting — is deliberately absent rather than half-supported.

## User Stories

1. As an agent operator, I want my Vault exposed as MCP tools at a reserved path on the restapi host, so that my agent runtime connects to it with the configuration it already supports.
2. As an agent operator, I want the MCP surface authenticated with the frontend password I already hold as a bearer token, so that I do not manage a second credential.
3. As a vault owner, I want the MCP surface always on once the host runs, so that there is no separate enable switch to misconfigure.
4. As a vault owner, I want an explicit list of paths an agent may read, so that my agent can work with a part of my Vault without seeing the rest.
5. As a vault owner, I want an explicit list of paths an agent may write, so that my agent can append and edit only where I allow it.
6. As a vault owner, I want a path on the write list to be implicitly readable, so that I never configure a write-only state which tools cannot use.
7. As a vault owner, I want listing and search results filtered to permitted paths, so that enumeration cannot leak the paths my fences exclude.
8. As a vault owner, I want an unset whitelist to mean unrestricted access, so that the fences are a deliberate narrowing and not a hidden default.
9. As an agent operator, I want `find_note` to match notes by a case-insensitive substring of their path, so that I can locate a note I only half-remember.
10. As an agent operator, I want `read_note` to return a note's content together with its revision, size, and modification time, so that I can reason about freshness and pass the revision back on an edit.
11. As an agent operator, I want `read_binary_file` to return any file as base64, so that I can handle attachments without a separate tool per file type.
12. As an agent operator, I want `append_note` to add content to the end of an existing note without modifying what is already there, so that journal-style writing never destroys prior content.
13. As an agent operator, I want `edit_note` to replace a note's content in one verified write, so that my edits reach my devices completely or not at all.
14. As an agent operator, I want `edit_note` to accept an optional expected revision, so that I can implement optimistic concurrency against a stale read.
15. As an agent operator, I want `edit_note` and `append_note` to refuse files which do not exist, so that a typo in a path never silently creates a note.
16. As an agent operator, I want `search_note_content` to grep note content for literal text within a directory I name, so that I can find where I wrote something without reading every note.
17. As an agent operator, I want `search_note_content` to be case-insensitive by default, so that ordinary searching behaves the way I expect.
18. As an agent operator, I want the search's per-file and total match caps to be optional parameters with sensible defaults, so that I can widen or narrow them per query without the surface imposing a hidden ceiling.
19. As an agent operator, I want `list_vault` to list every file under a directory I name, including binaries, so that I can orient myself in the Vault's structure.
20. As an agent operator, I want `recent_notes` to list the most recently modified notes, so that I can see what the user is actively working with.
21. As an agent operator, I want every read to be answered from the remote's current state, so that I never act on stale content.
22. As an agent operator, I want every write synchronised to the central remote and verified there before success is reported, so that my edits appear on my other devices.
23. As an agent operator, I want a write which races an upstream change to fail cleanly with the remote's state standing, so that I never create conflicts for the plug-in devices to resolve.
24. As an agent operator, I want the note tools to work only on text files identified by a known-extension list, so that tools named 'note' never return mojibake from binary content.
25. As an agent operator, I want search results to carry the path, the line number, and the matched line, so that I can quote and cite precisely.
26. As an agent operator, I want directory-scoped tools to refuse a directory outside my permissions with a clear error, so that an empty result never masquerades as a permission failure.
27. As a vault owner, I want whitelist entries normalised through the same path-identity rules the gateway uses, so that a differently-cased or differently-normalised path cannot slip past a fence.
28. As a vault owner, I want the MCP surface to work even for remote kinds which carry no bucket, so that agents are served wherever the S3 surface cannot be.
29. As a vault owner, I want the device's internal documents to stay invisible to every tool, so that chunks, device metadata, and settings never leak through the surface.
30. As a vault owner, I want deleted files to stay absent from every tool's view, so that agents never act on tombstoned content.
31. As a vault owner, I want write payloads capped by the same body-size limit the S3 surface uses, so that one configuration protects both surfaces.
32. As an integration developer, I want the MCP tools to compose the gateway's existing operations rather than duplicate their policy, so that the correctness guarantees have one tested implementation.
33. As a maintainer, I want the surface's policy — whitelists, text identification, caps, filtering — composed as pure functions, so that each is unit-testable without a wire or a remote.
34. As a maintainer, I want the MCP tool layer and the wire adapter to hold no policy, so that changes to semantics never require changes to wire plumbing.
35. As a maintainer, I want the content search to run inside the gateway's serial queue, so that a search can never interleave with a write within the device.

## Implementation Decisions

### The sixth gateway operation

- The gateway gains one operation, `searchContent`, amending PRD 002's 'five admitted operations' to six. The decision, its alternatives, and its consequences are recorded in the content-search decision record.
- One refresh per search, not per note: the gateway synchronises once, then scans document content locally inside the device.
- The operation accepts a caller-supplied `maxMatches` bound — exactly like the listing's max-keys — and stops scanning when it is reached. There is no hidden server-side ceiling; the caller chooses its own bound.
- The gateway stays extension-agnostic: it scans every non-tombstoned document's content, including binaries, and returns raw matches. The text-extension list and the result caps are MCP-surface policy and are applied downstream.
- No new core-port member is needed: after its refresh the operation composes the port's existing document-listing and content-fetch members.
- The failure taxonomy is unchanged: search reuses the existing typed reasons (`replication-failed`, `device-not-accepted`, `internal-error`); no new reasons are introduced.
- The operation runs in the gateway's existing serial queue, so a search cannot interleave with S3 or MCP operations within the device.

### The MCP surface

- Streamable HTTP only, at the reserved path `/mcp`, served inside the existing restapi process and sharing the gateway. No second process, database, or device identity; no stdio surface.
- The surface is always on: the frontend password is required at boot, so there is no missing-token state and no enable flag.
- Authentication is a bearer token equal to the existing frontend password (`LIVESYNC_RESTAPI_PASSWORD`), presented as `Authorization: Bearer`. One frontend secret, two wire surfaces; the backend credentials are never used. The bearer comparison is a security-relevant pure function, tested as such (precedent: signature verification).
- The raw secret travels on every request, so the surface requires TLS termination or a trusted network; this is an operational requirement, not a code feature.
- The surface has no bucket concept: every gateway call passes `undefined` as the bucket and is never bucket-checked, so the surface is served even for remote kinds which carry no bucket and cannot serve S3.
- The host's reserved-path routing gains `/mcp`. Known limitation, accepted: the reserved-path matcher defers to bucket interpretation when the first path segment equals the configured bucket name, so a bucket literally named `mcp` would swallow the MCP path. No special-casing is added for it.
- Gateway failures map onto MCP tool errors with the failure detail preserved; the mapping is straight-line wiring and adds no new failure reasons.

### The tools

Eight tools, and only these. Creating notes, moving, renaming, and deleting are deliberately absent (Out of Scope).

| Tool | Parameters | Behaviour |
|---|---|---|
| `find_note` | `query`, optional `maxResults` (default 50) | Case-insensitive substring match on the full Vault path; notes only; implemented at the MCP layer over the gateway's listing; results sorted by path |
| `read_note` | `path` | Text content plus revision, size, and modification time; notes only |
| `read_binary_file` | `path` | Any file, content returned as base64; not subject to the extension list |
| `append_note` | `path`, `content` | Appends the exact bytes given — no newline normalisation — to an existing note; refuses absent files |
| `edit_note` | `path`, `content`, optional `expectedRevision` | Full replacement of an existing note; refuses absent files; the expected revision is optional and the gateway's racing-write checks cover conflicts otherwise |
| `search_note_content` | `directory` (mandatory), `query`, optional `caseSensitive`, optional `maxMatchesPerNote` (default 20), optional `maxMatches` (default 200) | Literal substring search over note content; `/` searches the whole Vault; results are path, line number, and matched line, truncated when long |
| `list_vault` | `directory` (mandatory) | Recursive listing of every file under the directory, including binaries; `/` lists the whole Vault |
| `recent_notes` | optional `limit` (default 25) | Notes only, sorted by modification time descending |

- The refuse-absent rule for `append_note` and `edit_note` is enforced at the MCP layer by an existence check; a note tool never creates a file as a side effect.
- `append_note` requires write permission, which implicitly carries read permission, so read-then-append always works inside the fences.

### Notes and the known text-extension list

- A **note** is a text file of the Vault, identified by a hardcoded known-extension list in the MCP module. Extension matching is case-insensitive; a file with no extension is not a note.
- One list, one policy, governing every text-aware behaviour: the three note content tools, the search, `find_note`, and `recent_notes`. The list is not environment-configurable; extending it is a code change with a test.
- The extension list is MCP-surface policy. The gateway never filters by extension.

### The whitelists

- Two optional environment variables: `LIVESYNC_RESTAPI_MCP_WHITELIST_READ` and `LIVESYNC_RESTAPI_MCP_WHITELIST_WRITE`, each a semi-colon separated list of Vault-relative path entries. Environment-only, with no command-line flags.
- Entries may name a file or a folder and accept a leading slash, which is stripped. Matching is prefix matching on path segments: `/example` allows every file under the `example` directory and does not match `/example-old`.
- Entries are normalised through the gateway's existing path-identity mapping — never a second case or normalisation regime — so a differently-cased or differently-normalised path cannot slip past a fence.
- The write whitelist implicitly grants read: effective read permission is the union of the two lists. There is no write-only state and no use case for blind writes.
- Enforcement sits in the MCP layer, before every gateway call. Row-level tools (`list_vault`, `find_note`, `recent_notes`, `search_note_content`) filter disallowed paths out of their results; directory-scoped tools (`search_note_content`, `list_vault`) answer a clear permission refusal when the requested directory itself is outside effective read permission, because for these tools the directory is the operation's scope and an empty result would be misleading.
- Unset means unrestricted, consistent with the always-on decision: anyone holding the frontend password already has full Vault access through the S3 surface.

### Size limits

- No new size configuration. Write payloads for `edit_note` and `append_note` are capped by the existing `LIVESYNC_RESTAPI_MAX_BODY_SIZE` (default 256 MiB), the same variable and meaning as on the S3 surface.
- Reads are not separately capped: content must fit in device memory to pass through the gateway at all, and context overflow from a large read is the client's concern.
- The search is bounded by its caps and the gateway's `maxMatches` bound.

### Composition of new logic

- The policy pure functions are new code in the restapi workspace: whitelist parsing and matching, effective-permission composition, text-file identification, and the result-shaping rules (substring filtering, cap application, line truncation, modification-time sorting).
- The MCP tool layer holds the tool schemas and thin handlers: parameter validation, permission checks, gateway calls, result shaping. It contains no policy of its own beyond delegating to the pure functions.
- The MCP wire adapter mounts the SDK's Streamable HTTP transport at the reserved path and checks the bearer token. It is straight-line wiring and holds no policy; the one exception is the bearer comparison, carved out as a tested pure function.
- The Model Context Protocol SDK (`@modelcontextprotocol/sdk`) joins the restapi workspace's dependencies, declared explicitly rather than assumed transitively.
- The two whitelist variables join the existing configuration contract and the workspace's unit-test script.

## Public Interface

### Gateway (amendment)

```typescript
searchContent(params: SearchParams): Promise<GatewayResult<SearchOutput>>
```

- `SearchParams` carries the literal query, the case-sensitivity flag, and the required `maxMatches` bound. `SearchOutput` carries the raw matches (path, line number, matched line) in scan order, truncated at the bound.
- The operation composes the core port's existing members; the port is unchanged.

### MCP tools

The eight tools and their parameter shapes are as tabulated in 'The tools'. The tool schemas are the binding contract; parameter names follow snake_case.

### Configuration

- `LIVESYNC_RESTAPI_MCP_WHITELIST_READ` — optional, semi-colon separated, Vault-relative path entries.
- `LIVESYNC_RESTAPI_MCP_WHITELIST_WRITE` — optional, same format; implicitly grants read.
- No other new configuration; `LIVESYNC_RESTAPI_PASSWORD` and `LIVESYNC_RESTAPI_MAX_BODY_SIZE` are reused as documented above.

### Reserved paths

- `/mcp` joins the host's reserved paths. The groundwork's reserved paths (`/`, `/healthz`, `/_status`) are unaffected.

### Schema changes

None. No new document kinds are introduced; the search scans the existing document forms.

## Testing Decisions

- Policy in the common library and the gateway's existing five operations are assumed tested. What is tested is the genuinely new logic: the surface's policy pure functions and the sixth gateway operation.
- Good tests exercise external behaviour through a module's public surface or a pure function's signature, with no real database, no real remote, and no HTTP wire (London style, per the development guide).
- Whitelist policy worth pinning: entry parsing (semi-colon splitting, leading slashes, empty entries), segment-wise prefix matching including the near-miss case (`/example` against `example-old`), normalisation through the shared path mapping, and effective-permission composition (write implying read).
- Gateway search scenarios worth pinning: the single-refresh-per-search path, the `maxMatches` bound stopping the scan, binary content being scanned and returned raw, and the unchanged failure mapping.
- The bearer comparison is composed as a small, pure function and tested in the same style as the signature verification, because a token-comparison bug is a security bug.
- The new configuration variables' parsing joins the existing options spec; the `/mcp` routing joins the existing host spec.
- Deliberately not tested: the MCP tool layer's straight-line wiring and the SDK adapter plumbing, mirroring PRD 002's decision to leave the S3 adapter untested. Any policy which emerges from them is carved into a pure function and tested there.
- Prior art: the restapi workspace's colocated unit specifications — the gateway policy spec, the gateway spec with mocked collaborators, the signature verification spec, the options spec, and the host spec.
- Gates: the repository's check command (type-check, lint, Svelte) and the unit test command. Operational verification with a real MCP client is manual and is not a committed suite.

## Out of Scope

- Creating notes (`create_note`, `write_note`), moving, renaming, and deleting. The note tools refuse absent files; an agent cannot bootstrap a new note through this surface.
- Binary writes: `read_binary_file` is read-only.
- Regex or pattern search; only literal substring search is admitted, deferred to a later change.
- A stdio surface and any transport other than Streamable HTTP.
- A separate enable flag, a separate MCP credential, and a separate MCP body-size cap.
- A combined read-write whitelist and any write-only path state.
- Environment-configurable extension lists.
- Special-casing a bucket named `mcp` against the reserved path.
- Vault reflection to any file system, remote administration operations, and any change to the common library.

## Further Notes

- The search scans binary content as well, which is wasteful but harmless: binary matches are filtered out downstream by the MCP layer. Pushing the extension filter into the gateway was rejected precisely to keep the list MCP-surface policy.
- A search is serialised against all other gateway operations, so a large Vault scan blocks concurrent S3 and MCP operations for its duration; the caller-supplied bound limits the worst case.
- The throughput trade-off is inherited from PRD 002: every operation pays one synchronisation before it, and writes pay a verified synchronisation after. The search is the exception that made the sixth operation necessary — per-note reads would multiply that cost by the size of the Vault.
- The whitelists fence the MCP surface only. The S3 surface of PRD 002 remains all-or-nothing for whoever holds the frontend credential; an operator who wants fenced agent access without fenced S3 access should keep them in mind together, because both share the one password.
- The decision to amend the gateway's operation count, and the rejected alternatives (per-note read loops; an extension-filtered gateway operation), are recorded in the content-search decision record.
