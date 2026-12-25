# syntax=docker/dockerfile:1
#
# Self-hosted LiveSync restapi — Docker image
#
# The restapi hosts the LiveSync core as an autonomous synchronising device and
# serves the home page, the S3-compatible file API, and the MCP surface from a
# single process. It is configured entirely through environment variables, so
# the container image and the orchestrator own the configuration; see
# src/apps/restapi/restApiOptions.ts for the full list.
#
# Build (from the repository root):
#   docker build -f src/apps/restapi/Dockerfile -t livesync-restapi .
#
# Run:
#   docker run --rm -p 30012:30012 -v /path/to/restapi-data:/data \
#     -e LIVESYNC_RESTAPI_DEVICE_NAME=my-device \
#     -e LIVESYNC_RESTAPI_NODE_ID=my-unique-node-id \
#     -e LIVESYNC_RESTAPI_USERNAME=my-s3-access-key \
#     -e LIVESYNC_RESTAPI_PASSWORD=my-s3-secret-key \
#     -e LIVESYNC_RESTAPI_SETUP_URI='obsidian://setuplivesync?settings=...' \
#     -e LIVESYNC_RESTAPI_SETUP_PASSPHRASE='my-setup-passphrase' \
#     livesync-restapi
#
# Notes:
# - The database directory defaults to /data, the image's VOLUME. The remote
#   is the source of truth: the local database is a disposable cache which
#   restapi can discard and rebuild, so an ephemeral mount also works.
# - The first boot imports the set-up URI, probes the remote, runs the first
#   unattended synchronisation, and only then starts listening on the port.
#   The container exits when a start-up check fails, so the orchestrator
#   should restart it.
# - The S3 frontend credential pair is required at boot. The password is
#   accepted only through the environment, never as a command-line flag.
# - /healthz answers 200 once the host is serving; use it for container and
#   orchestrator health checks.

# ─────────────────────────────────────────────────────────────────────────────
#  Stage 1 — builder
#  Full Node.js environment to install dependencies and bundle the restapi.
# ─────────────────────────────────────────────────────────────────────────────
FROM node:22-slim AS builder

# Build tools required by native Node.js addons (mainly leveldown)
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build

# Install workspace dependencies first (layer-cache friendly). The workspace
# manifests are copied alongside the root manifest so that npm resolves the
# complete workspace tree, including the restapi's own dependencies.
COPY package.json package-lock.json ./
COPY src/apps/cli/package.json src/apps/cli/
COPY src/apps/restapi/package.json src/apps/restapi/
COPY src/apps/webapp/package.json src/apps/webapp/
COPY src/apps/webpeer/package.json src/apps/webpeer/
RUN npm install

# Copy the full source tree and build the restapi bundle
COPY . .
RUN cd src/apps/restapi && npm run build

# ─────────────────────────────────────────────────────────────────────────────
#  Stage 2 — runtime-deps
#  Install only the external (unbundled) packages that the restapi requires at
#  runtime. Native addons are compiled here against the same base image that
#  the final runtime stage uses.
# ─────────────────────────────────────────────────────────────────────────────
FROM node:22-slim AS runtime-deps

# Build tools required to compile native addons
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /deps

# Remove build-only dependencies before resolving the standalone runtime tree.
# npm --omit=dev omits them from disk, but still resolves their peer graph.
COPY src/apps/restapi/package.json ./package.json
RUN npm pkg delete devDependencies \
    && npm install --omit=dev

# ─────────────────────────────────────────────────────────────────────────────
#  Stage 3 — runtime
#  Minimal image: the restapi bundle plus its external node_modules.
#  No build tools are included, keeping the image small.
# ─────────────────────────────────────────────────────────────────────────────
FROM node:22-slim

WORKDIR /app

# Copy pre-compiled external node_modules from the runtime-deps stage
COPY --from=runtime-deps /deps/node_modules ./node_modules

# Copy the built restapi bundle from the builder stage
COPY --from=builder /build/src/apps/restapi/dist ./dist

# The database directory defaults to the /data mount point; every other
# setting is provided by the orchestrator through the environment.
ENV LIVESYNC_RESTAPI_DATABASE=/data

# Mount the local database directory here
VOLUME ["/data"]

EXPOSE 30012

ENTRYPOINT ["node", "/app/dist/index.cjs"]