# Self-hosted LiveSync restapi

Standalone Node.js version of Self-hosted LiveSync which hosts the LiveSync core as an autonomous synchronising device. The restapi keeps its own local database directory, never reflects files to a Vault on disk, and serves three wire surfaces from one process:

- the home page at `/`, with the device status projection at `/_status` and the health endpoint at `/healthz`,
- the S3-compatible file API (PutObject, GetObject, HeadObject, DeleteObject, ListObjectsV2) behind Signature Version 4 authentication, and
- the MCP surface at `/mcp` (Streamable HTTP), authenticated with the same password as a bearer token.

The first boot imports a set-up URI, probes the remote, runs the first unattended synchronisation, and only then starts listening. The container or pod exits when a start-up check fails, so the orchestrator should restart it.

## Requirements

The restapi requires Node.js 22 or later. The Docker image includes its own Node.js runtime.

## Configuration

The restapi is configured through environment variables, with command-line flags overriding them for local runs. The container image and the orchestrator own the configuration.

| Environment variable | Flag | Required | Default |
|---|---|---|---|
| `LIVESYNC_RESTAPI_DATABASE` | `--database` | yes | `/data` in the Docker image |
| `LIVESYNC_RESTAPI_DEVICE_NAME` | `--device-name` | yes | — |
| `LIVESYNC_RESTAPI_NODE_ID` | `--node-id` | yes | — |
| `LIVESYNC_RESTAPI_USERNAME` | `--username` | yes | — |
| `LIVESYNC_RESTAPI_PASSWORD` | *(environment only)* | yes | — |
| `LIVESYNC_RESTAPI_SETUP_URI` | `--setup-uri` | until a settings file exists | — |
| `LIVESYNC_RESTAPI_SETUP_PASSPHRASE` | *(environment only)* | with a set-up URI | — |
| `LIVESYNC_RESTAPI_SETTINGS` | `--settings` | no | `<database>/.livesync/settings.json` |
| `LIVESYNC_RESTAPI_HOST` | `--host` | no | `0.0.0.0` |
| `LIVESYNC_RESTAPI_PORT` | `--port` | no | `30012` |
| `LIVESYNC_RESTAPI_LOG_LEVEL` | `--log-level` | no | `notice` (one of `debug`, `verbose`, `info`, `notice`, `urgent`) |
| `LIVESYNC_RESTAPI_FIRST_BOOT_AUTO_ACCEPT_DEVICE` | `--first-boot-auto-accept-device` | no | `false` |
| `LIVESYNC_RESTAPI_MAX_BODY_SIZE` | `--max-body-size` | no | 256 MiB in bytes |
| `LIVESYNC_RESTAPI_MCP_WHITELIST_READ` | *(environment only)* | no | unrestricted |
| `LIVESYNC_RESTAPI_MCP_WHITELIST_WRITE` | *(environment only)* | no | unrestricted |

Notes:

- The S3 frontend credential pair (`LIVESYNC_RESTAPI_USERNAME` and `LIVESYNC_RESTAPI_PASSWORD`) is required at boot. The password and the set-up URI passphrase are accepted only through the environment, so that they never appear in process listings or shell histories.
- `LIVESYNC_RESTAPI_NODE_ID` pins the remote device identity: keep it stable for the lifetime of an instance and unique across devices, so that an ephemeral boot keeps the same remote device.
- The set-up URI and its passphrase are consumed while the settings file is absent. Keep them supplied so that a discarded local state can re-join the remote.

## Docker

Build from the repository root:

```bash
docker build -f src/apps/restapi/Dockerfile -t livesync-restapi .
```

Run with a persistent database directory:

```bash
docker run -d --name livesync-restapi -p 30012:30012 \
    -v /path/to/restapi-data:/data \
    -e LIVESYNC_RESTAPI_DEVICE_NAME=my-device \
    -e LIVESYNC_RESTAPI_NODE_ID=my-unique-node-id \
    -e LIVESYNC_RESTAPI_USERNAME=my-s3-access-key \
    -e LIVESYNC_RESTAPI_PASSWORD=my-s3-secret-key \
    -e LIVESYNC_RESTAPI_SETUP_URI='obsidian://setuplivesync?settings=...' \
    -e LIVESYNC_RESTAPI_SETUP_PASSPHRASE='my-setup-passphrase' \
    livesync-restapi
```

The remote is the source of truth: the local database is a disposable cache which the restapi can discard and rebuild, so an ephemeral mount (for example a `tmpfs` or an empty volume) also works. The database directory only avoids re-downloading the whole Vault after a restart.

The first boot runs the start-up checks before the port opens; give the restart policy (`--restart unless-stopped`) room to retry a failed check. `/healthz` answers `200` once the host is serving.

## Kubernetes

The manifests live in [kubernetes/](kubernetes/):

- `secret.example.yaml` — the S3 frontend credential pair and the set-up configuration. Copy it, fill in the real values, and never commit the result.
- `pvc.yaml` — the local database directory. Replace it with an `emptyDir` volume when an ephemeral cache is preferred.
- `deployment.yaml` — a single-replica Deployment with the `Recreate` strategy, because the local database is a single-writer leveldb directory. The startup, readiness, and liveness probes all use `/healthz`.
- `service.yaml` — the in-cluster Service on port `30012`.

```bash
cd src/apps/restapi/kubernetes
cp secret.example.yaml secret.yaml   # then edit secret.yaml
kubectl apply -f secret.yaml
kubectl apply -f pvc.yaml
kubectl apply -f deployment.yaml
kubectl apply -f service.yaml
```

To expose the service beyond the cluster, front it with an Ingress or a LoadBalancer over TLS. Raise the proxy's request body limit when the S3 file API serves large objects: the default cap of the restapi is 256 MiB, configurable with `LIVESYNC_RESTAPI_MAX_BODY_SIZE`.

## Continuous integration

[`.github/workflows/restapi-docker.yml`](../../../.github/workflows/restapi-docker.yml) builds the image and publishes it to GitHub Container Registry as `ghcr.io/<owner>/livesync-restapi`. Pushes to `main` publish the `edge` tag, and `*.*.*-restapi` release tags publish the version, major-minor, and `latest` tags. The workflow builds only and does not run the container: the remote is supplied by the operator at run time through `LIVESYNC_RESTAPI_SETUP_URI`.