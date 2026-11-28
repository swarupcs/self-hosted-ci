# Installation

Use a dedicated Ubuntu 24.04 CI host. Bootstrap installs Docker's official packages; review conflicts with existing Docker/containerd before using a shared server. It does not change SSH authentication or remove an existing rootful daemon.

1. Create a private GitHub App as described in [App setup](github-app-setup.md), initially installed on selected test repositories.
2. Use the verified `v0.1.0` images pinned in the example configuration, or build a new set. For a new build, push this source to the management repository. Dispatch `Native runner images` with reviewed runner/Node versions, official architecture-specific SHA256 hashes and your projects' Playwright version. It builds on native AMD64/ARM64 hosts and publishes combined manifests. The build checks native runner, Node, pnpm and Chromium binaries. Leave `publish` off to verify a branch without uploading packages. Enable it with a reviewed release tag to publish the combined manifests and get immutable image references in the workflow summary.
3. Copy `config/config.example.yaml` to a secure path. Set the owner and installation ID. Update the pinned image digests when selecting a different build. The workflow publishes `ghcr.io/OWNER/REPO/node`, `/playwright`, `/monorepo`, and `/base`; example image names are customizable. Obtain manifest digests with `docker buildx imagetools inspect IMAGE:VERSION`.
4. Add exact repository names to `repositories.trusted` after reviewing every workflow and collaborator. Keep the management repository excluded. New repositories are discovered automatically but remain ineligible until opted in.
5. Add public production CIDRs and custom NAT64 prefixes to `/etc/self-hosted-ci/blocked-networks.txt`. Create the directory if necessary. Private, metadata, loopback, multicast and current host addresses are blocked automatically. Never give jobs proxy credentials capable of bypassing this policy.
6. Run bootstrap as shown in the README. `NODE_VERSION` and `NODE_SHA256` are needed if Node 24 is absent. Obtain official archive checksums through a trusted channel. Bootstrap and image builds verify supplied hashes. Review the pinned multi-architecture Ubuntu base digest when releasing images.
7. For private images, allow bootstrap to create `ci-runtime`, then authenticate its rootless daemon using a narrowly scoped registry credential with `docker login --password-stdin` as that user. Re-run bootstrap after images are accessible. Registry credentials stay in the runtime user's Docker config. Public packages avoid this step.
8. Bootstrap pulls and verifies the approved native profile images in the runtime daemon. Run `sudo -u ci-manager self-hosted-ci doctor`, check pause state, and `resume`. Trigger a trusted test workflow.

Run `sudo bash scripts/bootstrap.sh --check-only` for the non-mutating host preflight. Use `--config PATH` to supply the YAML and `--mode low-resource` to force single-runner scheduling. `--mode auto` restores hardware-based mode selection. Bootstrap checks GitHub App installation access before replacing configuration.

Installation creates separate `ci-manager` and `ci-runtime` users plus a socket group. Only the manager reads the App PEM. Source and config are root-owned. Services enable rootless runtime, cgroup delegation, boot network verification, the broker, manager and backup timer. Backups skip until `/etc/self-hosted-ci/backup.env` exists.

Install from a trusted local filesystem. Never copy node_modules across architectures. Reinstalling retains state; drain and stop manager/broker before reinstalling or editing profiles. Runtime Docker socket paths must use the actual runtime UID; bootstrap rewrites this field automatically.

## Native image builds

On a trusted native build machine, set `RUNNER_VERSION`, `RUNNER_SHA256`, `NODE_VERSION`, `NODE_SHA256`, `PLAYWRIGHT_VERSION` and optional `IMAGE_PREFIX`; run `bash scripts/build-images.sh`. It uses the default Docker builder to reuse local layers. Publish to a registry and pin immutable digests. For builds behind a TLS proxy, set `BUILD_CA_BUNDLE` to the trusted CA bundle on the build host. BuildKit mounts it during downloads. Bootstrap preloads approved profile images. For a digest change on an existing installation, preload the new image before restarting the services.

## Reboot and network changes

The network unit reapplies rules and probes real container cgroup limits plus public/blocked connectivity on boot. Failure prevents broker startup. After host IP, route, Docker, production CIDR or image changes: drain, stop manager/broker, restart `self-hosted-ci-network`, then start broker/manager and run doctor.

Configure journald retention for the host budget. Container logs are limited to two 10 MB files and removed with containers. Metrics retain one day, jobs 30 days and audit events 90 days. Runner-history rows remain until administrator archival.
