# PRD 003: MCP server for Vault file operations

This PRD builds on the restapi groundwork in **PRD 001** and shares the gateway specified in **PRD 002** (the S3-compatible file API).

## Problem Statement

I share my Vault across my devices with LiveSync, end-to-end encrypted over a central remote. I want LLM agents and MCP-capable clients to work with my Vault's documents with the same guarantees the file API gives scripts (PRD 002): always-current reads, atomic verified writes, and revision-based concurrency.

Agents communicate over the Model Context Protocol (MCP). Without an MCP surface, every agent framework needs bespoke plumbing against S3 wire semantics and signature tooling, and every happy path I write by hand risks diverging — an agent that reads stale state, or worse, creates a conflict that my devices must resolve.

## Solution

An MCP server inside restapi (PRD 001), mounted at a dedicated endpoint path on the same HTTP server and port. It exposes the gateway's operations as MCP tools with the same credentials, the same strict policy, and the same serialisation guarantees — a thin, additive projection of the gateway (PRD 002): no new policy, no new process, no new port.

## User Stories

1. As an LLM agent author, I want to operate on my Vault through standard MCP tool calls, so that any MCP-capable client works without bespoke integration code.
2. As an LLM agent, I want a `get_file` tool that returns a document's current content, so that I never work from stale state.
3. As an LLM agent, I want a `put_file` tool that writes atomically and verifies the write upstream, so that I never create a conflict for other devices to resolve.
4. As an LLM agent, I want a `file_info` tool that returns a document's revision, size, and modification time, so that I can check freshness cheaply.
5. As an LLM agent, I want a `list_files` tool with prefix and pagination parameters, so that I can browse and enumerate the Vault.
6. As an LLM agent, I want a `delete_file` tool that tombstones the document, so that other devices see my deletions.
7. As an LLM agent, I want a `sync` tool that performs an explicit one-shot synchronisation, so that I can converge the device on demand.
8. As an LLM agent, I want a `resolve_conflict` tool that reports the conflict state and performs the gateway's rebuild-from-remote, so that divergence is healed inside the device.
9. As an LLM agent, I want a `remote_status` tool that returns the remote's state projection, so that I can check lock state, acceptance, and reachability without shell tooling.
10. As a vault owner, I want the MCP surface to inherit the file API's strict pipeline by construction, so that agent traffic and script traffic obey identical semantics.
11. As a vault owner, I want the MCP tools to return the gateway's typed results (content, revision, size, modification time, rows, replication outcome, status), so that clients can react to each failure reason programmatically.
12. As a vault owner, I want unauthenticated requests rejected at the protocol level, so that the endpoint is never usable without credentials.
13. As a vault owner, I want the MCP server to share the process, port, and credentials of the file API, so that deploying one appliance serves both surfaces.
14. As a vault owner, I want the MCP endpoint to reach the same central remote as the file API, so that agent-written documents arrive on my devices through the normal synchronisation path.
15. As a vault owner, I want the MCP server on a standard remote-capable transport (Streamable HTTP), so that remote MCP clients can use it.
16. As a vault owner, I want the MCP endpoint to authenticate with the same credentials as the upstream bucket, so that there is one credential set for both surfaces.
17. As a vault owner, I want the MCP server to expose no capability beyond the S3 API's file operations, so that the attack surface stays identical.
18. As a vault owner, I want the MCP tool names and input schemas to be self-describing, so that clients can discover the parameters.
19. As a maintainer, I want the MCP surface to be a thin mapping over the shared gateway, so that a policy change propagates to both surfaces automatically.
20. As a maintainer, I want the MCP surface to contain no policy logic, so that it remains straightforward and needs no dedicated tests.

## Implementation Decisions

### Application shape

- Same application, same process, same port: the MCP server is an additional endpoint path on the same bare Node HTTP server as the S3 file API. It shares one gateway instance and one operation serialiser. It is a second projection of the same protocol-adapter module, not a separate application.
- Transport: MCP Streamable HTTP (the official SDK's streamable HTTP transport), mounted at a fixed endpoint path. Session handling follows the SDK's semantics.
- Additive: no change to the S3 file API's behaviour; the MCP endpoint is purely additive.

### Tools

- Tools: put_file, get_file, file_info, list_files, delete_file, sync, resolve_conflict, remote_status.
- Tool inputs are validated by schema; outputs are structured results carrying the gateway's typed result (content, revision, size, modification time, list rows, replication outcome, remote status).
- Capability parity: the MCP surface exposes exactly the gateway's operations — no more. In particular: no raw document access, no settings changes, and no remote administration commands (lock, unlock, mark-resolved) in v1.

### Policy, authentication, and errors

- Same strict policy: every tool call goes through the gateway (pre-sync, conflict healing, conditional write, post-write conflict rejection, post-write synchronisation). No tool bypasses the gateway.
- Authentication: the same credentials as the S3 file API — the bucket's access key and secret key. The endpoint accepts a bearer form carrying both values or a valid Signature Version 4 signature; unauthenticated requests are rejected at the protocol level.
- Errors: the gateway's typed failures map to MCP tool errors with a machine-readable reason and a human-readable detail, so a client can distinguish conflict-rejected from replication-failed and react (re-read and retry, or surface the failure to the user).

### Composition and dependencies

- Thin mapping: the MCP surface contains no policy logic; all policy is in the gateway. It remains straightforward mapping code (tool schema, dispatch, result mapping) and is deliberately not unit-tested.
- Dependencies: the official MCP SDK (a new dependency; it brings schema validation and the transport).
- The SDK owns session semantics (session identifiers, server-sent events); the application owns only the endpoint path, authentication, and tool registration.

## Public Interface

- One fixed endpoint path on the existing HTTP server, distinct from the S3 surface's paths and the reserved endpoints of PRD 001; its exact segment is an implementation detail and is not part of the contract.
- Tools (names are the contract): `put_file`, `get_file`, `file_info`, `list_files`, `delete_file`, `sync`, `resolve_conflict`, `remote_status`.
- Tool results carry the gateway's typed result members (content, revision, size, modification time, list rows, replication outcome, status) with a machine-readable failure reason and a human-readable detail on error.
- Authentication contract: bearer form carrying the bucket's access key and secret key, or a valid Signature Version 4 signature; otherwise rejected at the protocol level.
- Schema changes: none — the MCP surface adds no document kinds and touches no persisted schema.

## Testing Decisions

- Same policy as PRD 002: everything in the common library is assumed tested; protocol handling (MCP dispatch, transport) is straightforward mapping and is deliberately not explicitly tested, to save integration test complexity.
- What is tested: only logic which is genuinely new. If any function beyond mapping emerges (for example, a shared gateway-result to structured-output mapper), it is composed as a small, pure, easily testable function and is tested in the same London style as the gateway's functions.
- Prior art: the gateway's unit tests from PRD 002 (the policy they exercise is identical) and the repository's London-style unit-test guidance in the development guide.
- Gates: the repository's check command (type-check and lint) and the unit test command. Operational verification with an MCP client is manual and is not a committed test suite.

## Out of Scope

- stdio transport (HTTP only, per the decision).
- MCP resources, prompts, sampling, and elicitation (tools only).
- MCP-native authentication (OAuth); same-credential authentication only.
- Remote administration operations (lock, unlock, mark-resolved) as tools.
- Streaming or partial content delivery.
- A second process or port for the MCP server.

## Further Notes

- The MCP surface and the S3 surface are two projections of one gateway; a policy fix in the gateway fixes both surfaces automatically.
- The tool names and input schemas are a stable interface for agents; changes require care.
- Because every tool call pays for a OneShot Sync (inherited from the gateway's policy), an agent workload which issues many small operations will be slower than a local file tool. This is the intended correctness trade-off: the agent never reads stale state and never creates a conflict which another synchronising device would have to resolve.
- The MCP server inherits the API device's pinned identity and acceptance state: the same startup checks (ephemeral local state reset, set-up URI import, configured central remote, connection probe, first synchronisation, and device acceptance on the central remote) apply to the whole process.
