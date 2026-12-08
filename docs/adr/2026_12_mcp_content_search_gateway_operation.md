---
date: 2026-12-08
commonlib-version: "0.1.42"
self-hosted-livesync-version: "1.0.37"
status: accepted
---

# Sixth gateway operation: content search for the MCP surface

## Status

Accepted on 2026-12-08 during the PRD 003 (MCP surface) design session. The
feature is unreleased.

## Context

PRD 002 defines the gateway as the single policy-bearing module of restapi
with exactly five admitted operations — `putObject`, `getObject`,
`headObject`, `deleteObject`, `listObjects` — and both wire surfaces call the
gateway and nothing else. PRD 003 adds the MCP surface with a grep-style
content-search tool (`search_note_content`).

The gateway has no content-search operation, and the MCP-layer alternative is
broken: `getObject` performs a full one-shot replication refresh per call, so
searching N notes through per-note reads would mean N synchronisation
round-trips. The MCP layer must also not touch the document model directly.

At the same time, the known text-file extension list is MCP-surface policy,
not gateway policy: the MCP context explicitly avoids extension filtering
inside the gateway. A search operation which took an extension filter would
contradict that boundary.

## Decision

Add a sixth gateway operation, `searchContent`:

1. One refresh per search, not per note. The gateway refreshes once, then
   scans document content locally inside the device and returns raw matches
   as `{path, line, text}`. The operation runs in the gateway's existing
   serial queue, so searches cannot interleave with S3 or MCP writes.
2. The gateway stays extension-agnostic: it scans every non-tombstoned
   document's content, including binaries, and returns raw matches. The MCP
   layer applies the known text-extension list, the path restrictions, and
   the result caps before answering.
3. Semantics: literal substring, case-insensitive by default, with an
   optional `caseSensitive` flag. The operation accepts a caller-supplied
   `maxMatches` bound, exactly like `ListParams.maxKeys`, and stops scanning
   when it is reached; there is no hidden server-side ceiling. The MCP tool
   exposes the per-file and total match caps as optional schema parameters
   with defaults of 20 per note and 200 total, passing the requested total
   as the gateway bound. Long matched lines are truncated. The tool's
   `directory` scope parameter is mandatory (`/` searches the whole Vault)
   and is applied at the MCP layer. Regex is deferred to a later change.
4. The failure taxonomy is unchanged: search reuses the existing typed
   reasons (`replication-failed`, `device-not-accepted`, `internal-error`).

## Alternatives considered

- **MCP-layer loop over `getObject`:** rejected because every per-note read
  triggers a full replication refresh, making a search over a populated Vault
  a synchronisation storm.
- **Gateway operation taking an extension filter:** rejected because the
  text-extension list is MCP-surface policy; pushing it into the gateway
  would give the gateway a second, wire-specific policy.
- **Regex search:** deferred. Literal substring covers the agent use case;
  regex adds pattern-length and performance policy which can be specified and
  tested separately.

## Consequences

- PRD 002's 'five admitted operations' becomes six with PRD 003; the gateway
  contract amendment is recorded here.
- The search scans binary content as well, which is wasteful but harmless:
  binary matches are filtered out downstream by the MCP layer.
- A search is serialised against all other gateway operations, so a large
  Vault scan blocks concurrent S3 and MCP operations for its duration; the
  caller-supplied `maxMatches` bound limits the worst case.
