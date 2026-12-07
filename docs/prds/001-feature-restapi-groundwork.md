# PRD 001: restapi — standalone host, set-up, and first synchronisation

This is one of three related PRDs:

- **PRD 001 (this document)** — the groundwork: a standalone application which hosts the synchronisation core as an autonomous, headless device with set-up, first synchronisation, reserved observability endpoints, and graceful shutdown. It intentionally ships no file-protocol surface.
- **PRD 002** — the S3-compatible file API attached to that host.
- **PRD 003** — the MCP server attached to the same host and gateway.

## Problem Statement

I share my Vault across several devices with LiveSync, end-to-end encrypted, over a central remote. I want integrations and automation — agent tools, back-up jobs, desktop search, pipelines — to work with my Vault's documents from a server where Obsidian does not run.

The plug-in needs the Obsidian application. The command-line application is built for hands-on control of a device I already own: it assumes a Vault on disk, interactive set-up, and a person at the console. What is missing is an appliance — something I can stand up with a database directory and a pinned device identity of its own, configure purely through the environment, set up on every boot from a set-up URI, verify against my remote before it serves anything, and supervise with ordinary process tooling. Nothing in the repository provides that groundwork yet.

## Solution

**restapi** — a standalone Node application, shipped from this repository as its own workspace, which hosts the synchronisation core as an autonomous device:

- It is database-only and ephemeral by construction: it keeps a disposable local database directory and never reads or writes any Vault file system. On every boot it discards the local database, journal checkpoints, runtime state, and settings, then reconstructs its cache from the central remote and its settings from the set-up URI.
- It is configured through environment variables (command-line flags override the environment for local runs). It requires a device name and a pinned node identity of my choosing, imports settings from a set-up URI on every boot, and refuses to serve when anything is missing or misconfigured.
- It performs start-up checks in order — database directory, local state reset, settings import, remote configuration, a connection probe, a first unattended synchronisation, and device acceptance — and serves nothing until they pass. Every start-up failure exits non-zero, so my orchestrator keeps restarting it until the configuration is fixed or the device is accepted.
- It exposes two unauthenticated endpoints which leak nothing: a liveness probe and a projection of the remote's status, so that I can watch the device from monitoring tooling without credentials.
- It shuts down gracefully on SIGINT and SIGTERM, draining in-flight work and unloading the core cleanly.

## User Stories

1. As a vault owner, I want a standalone application that synchronises with my Vault's central remote without a Vault checkout, so that I can run server-side integrations on machines where Obsidian is not installed.
2. As a vault owner, I want restapi to run as its own synchronising device with its own local database directory, so that my plug-in devices and their databases are never disturbed.
3. As a vault owner, I want restapi to read and write only its own database directory and never any Vault on disk, so that it cannot damage or reflect files.
4. As a vault owner, I want a distinct set-up workflow reused from the plug-in's set-up URI, so that I do not learn a new configuration format for the appliance.
5. As a vault owner, I want restapi to require a user-supplied device name at every boot, so that I can identify the instance among my devices.
6. As a vault owner, I want to configure restapi through environment variables, so that container images and orchestrators own the configuration.
7. As a vault owner, I want command-line flags to override the environment where they are given, so that I can run one-off local trials without editing my service definition.
8. As a vault owner, I want restapi to initialise its settings from a set-up URI on every boot, so that its discarded settings are reconstructed consistently and later boots do not depend on local state.
9. As a vault owner, I want restapi to refuse a set-up URI whose configuration demands a passphrase at every launch, so that unattended operation remains truthful.
10. As a vault owner, I want restapi to bind the service to all interfaces, so that I can expose the application on the network
11. As a vault owner, I want the boot sequence to run start-up checks — database directory, local state reset, settings import, remote configuration, connection probe, first synchronisation, acceptance state — so that missing pieces are found before serving.
12. As a vault owner, I want restapi to refuse to serve when the remote does not accept this device, with an actionable message, so that I know to accept the device on an existing set-up, use the first-boot auto-accept option, or resolve the remote's state.
13. As a vault owner, I want any start-up failure, including a failed first synchronisation, to exit non-zero, so that an orchestrator keeps restarting the container while the configuration needs attention.
14. As a vault owner, I want an unauthenticated liveness endpoint which depends on nothing and leaks nothing, so that container health checks are cheap and safe.
15. As a vault owner, I want an unauthenticated status endpoint that reports only a projection of the remote's state — whether it is locked, whether this device is accepted, the remote's estimated size, and coverage — so that I can verify the set-up without credentials and without exposing raw internals.
16. As a vault owner, I want the status projection to work the same over an object-storage central remote and a CouchDB-compatible central remote, so that monitoring is uniform across my set-ups.
17. As a vault owner with an end-to-end encrypted remote, I want the settings imported from the set-up URI to apply unchanged, so that the remote stays end-to-end encrypted.
18. As a vault owner, I want SIGINT and SIGTERM to drain in-flight work, unload the core cleanly, and exit zero, so that container stops never corrupt the local database.
19. As a maintainer, I want restapi to reuse the command-line application's headless host by direct source import, so that no edits to that host, the common library, or the plug-in are needed and upstream changes flow in.
20. As a maintainer, I want the configuration parser, the local state reset, the settings bootstrap, the start-up checks, and the status projection as small modules behind narrow ports, so that each is unit-testable against fakes without a database, a remote, or a network listener.
21. As a vault owner, I want a pinned node identity required at every boot, so that ephemeral boots keep the same remote device instead of creating a new one.
22. As a vault owner, I want restapi to be ephemeral by construction, so that the remote is the only source of truth and no stale local state can survive a restart.
23. As a vault owner, I want a first-boot-only auto-accept option, so that a locked remote can accept this device once without unlocking the remote.
24. As a vault owner, I want a set-up URI import on every boot, so that the discarded settings are reconstructed consistently.

## Implementation Decisions

### Identity and packaging

- The canonical name of the application is **restapi**. It lives in its own workspace and ships as the package `self-hosted-livesync-restapi`; its version carries the workspace's automatic suffix, derived by the existing version-regeneration tooling from the directory name.
- The host identifies itself with a distinct application identity (an override of the headless host's application identifier), so that remotes and diagnostics record restapi as its own application family rather than as the command-line application.
- The node identity is required, supplied through `LIVESYNC_RESTAPI_NODE_ID` or `--node-id`, and must be unique per device. It is written into the existing `_local/obsydian_livesync_nodeinfo` document before the replicator reads it, so that a fresh database keeps the same remote identity across boots.
- The device name remains a human-readable label for diagnostics and the remote's connected-device list. It does not determine the node identity.
- Changing the node identity makes the remote see a new device. A locked remote must accept that new identity again, unless the first-boot auto-accept option is used.
- Workspace wiring is updated: the root manifest's workspace list, the version-suffix regeneration list, and the check and test scripts must all cover the new workspace. Dependencies are declared explicitly, never assumed transitively.

### Host strategy — reuse by direct source import

- The host reuses the command-line application's headless host pieces by direct source import: the headless service context and hub, their service-module initialiser, and the Node database composition. This follows a precedent the command-line application itself sets by importing plug-in source across the application boundary. No wrapper packages, and no edits to the command-line application, the common library, or the plug-in.
- Headless mode is database-only. No Vault file system is provided, no watcher runs, and the database directory doubles as the module base path. Replication results are consumed without reflecting them to any file system: the suppression is applied unconditionally, following the existing non-reflecting precedent of the command-line application's own headless handling.
- Standard input and output use the standard node console implementation, created exactly as the command-line application creates it (default process streams; no bespoke standard input handler for restapi).
- Data locations follow the command-line application's conventions: the device database lives under the database directory, and the settings file lives at `.livesync/settings.json` within it.

### Configuration

- Configuration is primary through the environment, with flags overriding. The documented environment names are restapi-prefixed (database path, settings path, host, port, log level, set-up URI, set-up URI passphrase, device name, node identity, and first-boot auto-accept); matching flags exist for local runs, and flags win where both are given. The set-up URI passphrase is the one deliberate exception: it exists only as an environment variable, so that secrets never reach the command line.
- The first-boot auto-accept switch is `LIVESYNC_RESTAPI_FIRST_BOOT_AUTO_ACCEPT_DEVICE` or `--first-boot-auto-accept-device`. It is consulted only when the first unattended synchronisation reports `node-locked`; it accepts this node without unlocking the remote. It is intended to be supplied on the first boot only, and the operator removes it after the first successful boot.
- Defaults: 0.0.0.0 host, port 30012, log level `notice`, and the settings path next to the database directory. A database path, a device name, and a node identity are always required.
- The parser is a pure function: arguments and environment in, typed options or an actionable failure out. It performs no side effects and no process exit of its own.
- Nothing interactive is supported: any configuration that would require a prompt is refused at start-up.

### Settings bootstrap

- The local state reset runs before settings initialisation and discards the local database, journal checkpoints, runtime state, and settings file on every boot. The set-up URI is therefore required on every boot, and its configuration is imported through the existing set-up flow. There is no settings-present path to skip.
- A set-up URI whose configuration requires a passphrase to be asked at every launch is refused, because such a configuration can never boot unattended.
- Decoding any set-up URI requires the generating passphrase, so the set-up URI passphrase is provided through `LIVESYNC_RESTAPI_SETUP_PASSPHRASE`. It is consulted on every boot, and a missing or wrong passphrase fails the import with an actionable message instead of prompting interactively.
- Because the set-up URI is required on every boot, a time-bound URI eventually expires. Use a compatible URI without a time limit, or generate a fresh one, for unattended operation.
- The device name is operator configuration required at every boot. An absent device name aborts start-up with an actionable message — this matters because, by the plug-in's convention, an empty device name disables the synchronisation feature. The node identity is required separately, as described under identity and packaging.

### Start-up checks

- Checked in order: the database directory is usable; the local state reset discards the disposable local state; settings are imported from the set-up URI; a remote is configured; the remote is reachable (connection probe); a first unattended synchronisation completes on the core's unattended replication path (daemon trigger, no interaction); and the remote's acceptance state for this device is sane.
- The local state reset removes the local database directories, the journal checkpoint store, the runtime state, and the settings file. It preserves unrelated files in the database directory. The database directory itself remains the operator's dedicated location.
- When the first unattended synchronisation reports `node-locked` and the first-boot auto-accept option is present, restapi calls the core's existing mark-resolved action for this node and retries the synchronisation once. The action adds this node to the accepted set and does not unlock the remote.
- The first-boot auto-accept option is a one-time switch. Once the node is accepted, it has no further effect; the operator removes it after the first successful boot.
- When the remote reports `node-cleaned`, the first-boot auto-accept option does not apply. Start-up refuses and requires a fresh set-up or rebuild.
- Acceptance classification reuses the core's existing refusal states: when the remote does not accept this device, start-up refuses with an actionable message rather than serving.
- Every start-up failure exits non-zero after printing an actionable message. Orchestrated restarts are the intended recovery; there is no retry loop inside the process.

### Server groundwork

- One bare Node HTTP server is created, without a framework. In this PRD it holds only the reserved, non-S3 paths: a liveness endpoint and a status endpoint (contracts below).
- The router's ordering rule is fixed now, so that later surfaces cannot break it: reserved non-S3 paths are matched before anything interprets the first path segment as a bucket name, with the one explicit exception that a request whose first segment is the configured bucket name is never treated as reserved.
- The status projection is built by a pure function over a narrow status port on the core. It deliberately performs no raw passthrough: the core's status type is open-ended, so only a selected set of fields is exposed — the lock and acceptance classifications, the remote's estimated size, and coverage derived from the last replication attempt. Neither endpoint carries secrets, credentials, passphrases, or document content.
- Per the bounded remote activity decision, a headless host may omit the interactive remote-activity runner; the status projection is the visibility surface that this PRD provides instead.

### Lifecycle

- The host exposes start and stop. Stop drains in-flight work, stops the server, closes replication, and unloads the core. SIGINT and SIGTERM trigger the graceful path; a clean stop exits zero.
- There is no background replication in this PRD. After the first unattended synchronisation, replication happens only when later operations (arriving with PRD 002) trigger it.

## Public Interface

### Configuration contract

| Environment name | Flag | Default | Meaning |
| --- | --- | --- | --- |
| `LIVESYNC_RESTAPI_DATABASE` | `--database` | (required) | Device database directory; also the module base path |
| `LIVESYNC_RESTAPI_SETTINGS` | `--settings` | `<database>/.livesync/settings.json` | Settings file location |
| `LIVESYNC_RESTAPI_HOST` | `--host` | `0.0.0.0` | Bind address |
| `LIVESYNC_RESTAPI_PORT` | `--port` | `30012` | Listen port |
| `LIVESYNC_RESTAPI_LOG_LEVEL` | `--log-level` | `notice` | Log level |
| `LIVESYNC_RESTAPI_SETUP_URI` | `--setup-uri` | (required) | Set-up URI, required on every boot because settings are discarded before import |
| `LIVESYNC_RESTAPI_SETUP_PASSPHRASE` | (none) | (required) | Passphrase for decoding the set-up URI on every boot; environment-only so secrets stay off the command line, and never logged or exposed |
| `LIVESYNC_RESTAPI_DEVICE_NAME` | `--device-name` | (required) | Human-readable device name for this restapi instance |
| `LIVESYNC_RESTAPI_NODE_ID` | `--node-id` | (required) | Stable node identity, unique per device; written into the existing node-info document before replication starts |
| `LIVESYNC_RESTAPI_FIRST_BOOT_AUTO_ACCEPT_DEVICE` | `--first-boot-auto-accept-device` | (none) | First-boot-only opt-in which accepts this node on a locked remote without unlocking the remote; remove it after the first successful boot |

The node identity is not the same as the application identity or the device name. The device name is a human-readable label; the application identity distinguishes restapi from other hosts; the node identity is the stable identity that the remote records and accepts.

### Components

```typescript
parseRestApiOptions(arguments: string[], environment: Record<string, string>): RestApiOptions | ConfigurationFailure
resetLocalState(port: LocalStateResetPort): Promise<LocalStateResetOutcome>
seedNodeIdentity(database: NodeIdentityDatabase, nodeId: string): Promise<boolean>
initialiseSettingsIfMissing(port: SettingsBootstrapPort): Promise<SettingsBootstrapOutcome>
runStartupChecks(port: StartupPort): Promise<StartupOutcome>
buildStatusProjection(port: StatusPort): StatusProjection
createRestApiHost(options: RestApiOptions, ports: HostPorts): RestApiHost
```

- `RestApiHost`
  - `start(): Promise<void>`
  - `stop(): Promise<void>`

The narrow ports (`LocalStateResetPort`, `NodeIdentityDatabase`, `SettingsBootstrapPort`, `StartupPort`, `StatusPort`) carry, respectively: removal of the known local-state artifacts; the node-info document read and write; settings file persistence and set-up-URI import; the ordered check sequence's collaborators (connection probe, first unattended synchronisation, acceptance classification); and the core's status surface used for the projection.

### API contracts

- `GET /healthz` — unauthenticated; returns 200 with an empty body when the process is alive. Performs no dependency checks and reveals nothing.
- `GET /_status` — unauthenticated; returns 200 with a JSON projection containing: whether the remote is locked, whether this device is accepted, the remote's estimated size, and coverage. Coverage means how current this device is against the remote: the classification of the last replication attempt and a derived boolean of whether the device is up to date. No secrets, no credentials, no raw passthrough of the core's status object.

### Schema changes

None. The settings file reuses the existing device settings format and the local database reuses the existing device database format. restapi writes the existing `_local/obsydian_livesync_nodeinfo` document to pin the node identity; no new document kinds are introduced.

## Testing Decisions

- A good test exercises a module's external behaviour through its public port with fakes — no real database, no real remote, no network socket, no snapshots of internals (London style, per the development guide).
- Tested modules:
  - The options parser: environment and flag precedence, defaults, the required database path, device name, and node identity, the first-boot auto-accept switch, and every refusal case.
  - The local state reset: removal of the known database, checkpoint, runtime, and settings artifacts, preservation of unrelated files, and refusal to operate on an unsafe path.
  - The node identity seeding: insertion, update of a mismatched identity, no-op when it matches, and failure when the document cannot be written.
  - The settings bootstrap: every-boot import, the refusal of launch-time passphrase configurations, and an expired time-bound URI.
  - The start-up checks: ordering and short-circuiting, the local state reset step, the connection-probe failure path, the first-boot auto-accept retry, the cleaned-remote refusal, the acceptance refusals, and the non-zero exit classification.
  - The status projection: the selected fields, their shapes, and the absence of secrets.
- Deliberately not tested: the host's wiring (a straight-line composition) and the HTTP wire layer (routing). Both are verified by operational runs against a scratch set-up, not by committed suites.
- Prior art: the command-line application's colocated `*.unit.spec.ts` files with mocked collaborators; the repository's unit-test runner picks these up automatically by its existing include patterns.
- Gates: the repository's check command (type-check, lint, Svelte) and the unit test command. Operational verification is manual.

## Out of Scope

- The S3-compatible file API (PRD 002) and the MCP server (PRD 003).
- Continuous, periodic, or background replication; only the first unattended synchronisation happens at start-up.
- P2P replication and anything it drags in.
- Any Vault file system interaction, including reflection, marshalling, or watchers.
- An administration surface (remote lock, unlock, mark-resolved, or device administration commands over the network). The only remote lock-related action is the explicit first-boot auto-accept of this device.
- Interactive prompts of any kind.
- Authentication on the reserved endpoints; they are deliberately secret-free.

## Further Notes

- This PRD intentionally ships no file-protocol surface: the process is fully operable (start-up, first synchronisation, status, shutdown) but serves no documents. The gateway arrives with PRD 002; the MCP surface with PRD 003.
- Every boot starts from a fresh local database. The remote is the source of truth, and the local database is only a disposable cache. The set-up URI and the pinned node identity reconstruct the device.
- On an unlocked remote, the pinned device self-registers on the first boot. On a locked remote, this node must already be accepted; otherwise start-up refuses unless `--first-boot-auto-accept-device` is supplied. That option accepts this node without unlocking the remote, and the operator removes it after the first successful boot.
- A cleaned remote is not auto-accepted. It requires a fresh set-up or rebuild.
- Because there is no local cache between boots, restapi cannot serve while the remote is unreachable or the first synchronisation cannot complete.
- Because the set-up URI is needed on every boot, a time-bound URI eventually prevents unattended start-up. Use a compatible URI without a time limit, or generate a fresh one.
- The node identity is pinned, so healing in PRD 002 reuses the same identity instead of regenerating it; see PRD 002 for the documented consequences.
- The status projection deliberately avoids raw passthrough so that the public shape stays stable while the core's internals evolve.
- restapi contains no document policy of its own; all document policy arrives with the gateway in PRD 002.
