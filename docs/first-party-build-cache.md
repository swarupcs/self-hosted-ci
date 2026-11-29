# First-party build cache and isolated image builds

## Enable Turborepo remote caching

Apply PostgreSQL migration `0006_build_cache` with the existing [Dokploy migration procedure](dokploy-deployment.md). Deploy the API and web dashboard from the same reviewed release. Existing workers and workflow cache actions continue operating during rollout.

Prepare a dedicated directory for opaque artifact files. The stock API image runs as UID and GID 1000. On a Dokploy host using that image, prepare the directory and bind-mount it read/write in **only** the API service.

```bash
sudo install -d -o 1000 -g 1000 -m 0700 /var/lib/self-hosted-ci/build-cache
openssl rand -hex 32
```

Copy the random value to the protected `BUILD_CACHE_TOKEN_KEY` API variable. Mount `/var/lib/self-hosted-ci/build-cache` at the same path in the API container. All API replicas serving the cache need the same storage directory and token key. A deployment with separate per-replica disks should enable the cache on a single API instance. Keep this directory on a persistent filesystem with enough reserve beyond its configured cache quota.

Set the API environment and redeploy.

```dotenv
API_URL=https://ci.api.swarupdas.dev
BUILD_CACHE_DIRECTORY=/var/lib/self-hosted-ci/build-cache
BUILD_CACHE_TOKEN_KEY=<protected random hex value>
BUILD_CACHE_QUOTA_MB=4096
BUILD_CACHE_ARTIFACT_MB=64
```

Allow the API reverse proxy to stream request bodies at least as large as `BUILD_CACHE_ARTIFACT_MB` and forward `Authorization` and both `x-artifact-*` headers. Route `/v8/artifacts/*` and `/api/v1/build-cache/token` to the same API. Keep HTTPS verification enabled.

In **Repositories → repository → Caches → Remote cache policy**, enable the cache, enter a byte quota in MiB and retention in days, and decide whether the repository may write. Only eligible, enabled, trusted private repositories can use this service. The workflow ref must be protected in GitHub, allowed by the repository's CI policy, and triggered by an allowed push or manual dispatch event.

In the reviewed repository workflow, grant OIDC access and add the pinned action after checkout and dependency installation. Replace `REVIEWED_COMMIT` with the full release commit.

```yaml
permissions:
  contents: read
  id-token: write
steps:
  # Keep your existing checkout and frozen dependency install.
  - uses: swarupcs/self-hosted-ci/.github/actions/turbo-cache@REVIEWED_COMMIT
    with:
      api: https://ci.api.swarupdas.dev
  - run: pnpm exec turbo run build --cache=local:rw,remote:rw
```

For read-only clients use `--cache=local:rw,remote:r`. The action requests a GitHub-signed token with the exact cache token endpoint as its audience. The API checks the immutable GitHub repository ID and current CI policy before issuing a one-hour credential. All artifact access is scoped by that credential regardless of the Turborepo team parameter. Namespace and ref permissions are checked on every transfer. To opt into client signature validation, set `"remoteCache": {"signature": true}` in `turbo.json` and make `TURBO_REMOTE_CACHE_SIGNATURE_KEY` an Actions secret on trusted workflow steps. Keep secrets out of cached build outputs.

The API stores immutable SHA-256-verified objects. Identical content shares storage within one repository. Quota calculations include upload reservations and pending disk reclamation. PostgreSQL leases protect active restores and time out after two minutes. Edit retention and trigger eviction from the **Caches** tab. The background task removes expired idle entries. New writes evict idle least-recently-used entries as necessary within repository and deployment quotas. If quotas cannot be satisfied, the API returns an explicit refusal. An administrator can purge an old immutable key before replacing it. Retention and local storage limits do not control GitHub-managed Actions caches.

The first-party endpoint handles Turborepo build outputs. Existing download caches for pnpm, npm, browser binaries and other package ecosystems continue to use GitHub Actions caching.

## Set up isolated Docker image builds

The reusable [isolated image-build workflow](../.github/workflows/isolated-image-build.yml) connects to a dedicated rootless BuildKit instance with mutual TLS. Provision that builder on a separate Linux VM for one trusted repository. Keep the API, runner, existing Dokploy host and rootful Docker out of the builder trust boundary. Use a dedicated CA and firewall allowlist for the CI egress IP. Trust the builder because it receives the committed repository context and may request scoped GHCR authentication from the client. Do not share builder credentials across repositories.

On the dedicated builder VM, install a reviewed version of BuildKit, RootlessKit, slirp4netns and runc. Use a dedicated non-root account with subordinate UID and GID ranges and user namespaces enabled. Run the following as that account after placing the runner's trusted CA and the server certificate and key at `/srv/ci-buildkit/tls`. The server certificate must match the public builder hostname supplied to the workflow. Restrict its private key to the builder account and keep the CA signing key off the server.

```bash
getsubids "$(id -un)"
getsubids -g "$(id -un)"
rootlesskit --state-dir /srv/ci-buildkit/rootless \
  --net=slirp4netns --disable-host-loopback \
  --port-driver=builtin -p 0.0.0.0:1234:1234/tcp \
  buildkitd --rootless --root /srv/ci-buildkit/state \
  --oci-worker=true --containerd-worker=false \
  --addr tcp://0.0.0.0:1234 \
  --tlscacert /srv/ci-buildkit/tls/ca.pem \
  --tlscert /srv/ci-buildkit/tls/server.pem \
  --tlskey /srv/ci-buildkit/tls/server.key
```

Keep BuildKit's process sandbox enabled. Leave insecure entitlements disabled. Set VM resource and filesystem limits and configure BuildKit garbage collection for the state directory before enabling publishing. The workflow verifies one OCI worker with an enabled process sandbox, verifies its advertised platform and passes the same platform to the build. It checks the client archive against the SHA supplied by the caller and sends only tracked files from the committed tree. Repositories using LFS assets or Git submodules in image contexts need an explicitly reviewed context integration.

Configure the calling repository with the builder endpoint, its architecture, the release version and SHA-256 values for the runner architectures allowed to invoke the workflow. Store the CA, client certificate and key as protected repository or environment secrets. The workflow uses the calling repository's GitHub token for GHCR. Give it write access to the repository's image and `buildkit-cache` packages, set their visibility appropriately and manage GHCR retention separately.

```yaml
permissions:
  contents: read
  packages: write
jobs:
  image:
    uses: swarupcs/self-hosted-ci/.github/workflows/isolated-image-build.yml@REVIEWED_COMMIT
    with:
      builder: ${{ vars.CI_BUILDKIT_ENDPOINT }}
      architecture: amd64
      buildkit-version: ${{ vars.CI_BUILDKIT_VERSION }}
      buildkit-client-sha256-amd64: ${{ vars.CI_BUILDKIT_CLIENT_AMD64_SHA256 }}
      buildkit-client-sha256-arm64: ${{ vars.CI_BUILDKIT_CLIENT_ARM64_SHA256 }}
    secrets:
      builder-ca: ${{ secrets.CI_BUILDKIT_CA }}
      builder-client-cert: ${{ secrets.CI_BUILDKIT_CLIENT_CERT }}
      builder-client-key: ${{ secrets.CI_BUILDKIT_CLIENT_KEY }}
```

Configured workflows publish images under `ghcr.io/OWNER/REPO:COMMIT-ARCH` and share registry layers through `ghcr.io/OWNER/REPO/buildkit-cache:ARCH`. Enable the reviewed workflow on a protected default branch and verify a first build and a second build that reuses layers. Confirm that an unauthenticated connection to the builder is refused. Keep the runner free of host Docker socket mounts.

## Validation and deployment limits

A local test with Turborepo 2.11.13 and PostgreSQL 17 uploaded one signed artifact, deleted the local build output, and restored it on the next run. The API recorded one miss, one hit and one stored object. The example task took 175 ms on the miss and 20 ms on the hit. This timing covers a small local fixture.

The BuildKit 0.35.1 Linux amd64 client matched its release archive digest. The development account had no subordinate UID/GID ranges, so RootlessKit refused to start a daemon there. Live image publication and layer reuse require verification on the dedicated builder. Enable the optional workflow after those checks on the provisioned VM.
