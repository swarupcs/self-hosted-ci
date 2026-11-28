# Installation

Review [GitHub App setup](github-app-setup.md) and [security](security.md). Use a trusted checkout of this repository. Changes to installation files, runner policy and service units require root. The runtime and manager use separate unprivileged identities. The manager starts paused.

## Existing Ubuntu VPS

Run inspection before touching services. Both modes below are read-only and can inspect the existing rootful daemon, Swarm and Dokploy without changing them.

```bash
sudo bash scripts/bootstrap.sh --check-only
sudo bash scripts/bootstrap.sh --reuse-existing-runtime --dry-run
```

Reuse mode prepares the dedicated `ci-manager` and `ci-runtime` accounts, the `ci-broker` group, subordinate IDs, permissions and service units. It keeps a compatible running rootless daemon in place or starts a dedicated user service when needed. Missing allowlisted packages are installed only after APT simulation confirms no upgrades, removals, unrelated dependencies or pending configuration of existing packages. Docker rootless extras must match the installed Docker CE version. If APT cannot produce a safe plan, bootstrap prints the offending package and exits before installing packages. An existing rootful daemon, Swarm, Dokploy and a legacy GitHub runner can continue running.

If `/etc/self-hosted-ci/config.yaml` already exists, inspect it before passing it to bootstrap. For a new configuration, build the CLI from this checkout and generate a conservative shared-host template. Replace `APP_INSTALLATION_ID` with the positive numeric installation ID from the existing configuration.

```bash
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js --config ./worker-ci.yaml config init \
  --owner your-github-username --installation-id APP_INSTALLATION_ID --preset shared
node dist/cli.js --config ./worker-ci.yaml config check
sudo bash scripts/bootstrap.sh --reuse-existing-runtime --config ./worker-ci.yaml
sudo bash /opt/self-hosted-ci/scripts/acceptance-test.sh
sudo bash /opt/self-hosted-ci/scripts/acceptance-test.sh --online
```

If an existing manager is active, drain it, stop only `self-hosted-ci.service` and `self-hosted-ci-runtime.service`, then run the installer. Bootstrap reuses the root-owned `/etc/self-hosted-ci/manager.env` and the existing key. The key must remain readable to `ci-manager` and inaccessible to `ci-runtime` and the legacy `github-runner` identity. The bootstrap validates those boundaries. It backs up changed configuration beside the original with mode 0600.

## Fresh Ubuntu VPS

On a fresh dedicated Ubuntu 24.04 AMD64 or ARM64 VPS, use `--fresh-install` explicitly. It installs prerequisites and refuses a detected running or socket-activated rootful Docker setup. Copy `config/config.example.yaml` to `/secure/config.yaml`, replace the GitHub installation ID, and use the low-resource values from [configuration](configuration.md) if appropriate. Bootstrap uses a compatible system Node.js 24 or installs the pinned release with an architecture-specific checksum. The managed Node.js and pnpm files live under `/opt/self-hosted-ci-tools`. A custom Node.js release requires both `NODE_VERSION` and `NODE_SHA256`.

```bash
sudo env \
  GITHUB_APP_ID=APP_ID \
  GITHUB_KEY_FILE=/secure/github-app.pem \
  bash scripts/bootstrap.sh --fresh-install --config /secure/config.yaml
sudo bash /opt/self-hosted-ci/scripts/acceptance-test.sh --online
```

Both modes default to the pinned `v0.1.0` Node image for the probe. Use `PROBE_IMAGE` with an approved immutable digest when testing a newer release. Registry access is needed only on the runtime host, with credentials kept outside job containers. The [published native images](https://github.com/swarupcs/self-hosted-ci/actions/runs/46122897136) include both architectures. Use the native build workflow with `publish` off to verify a candidate, then explicitly enable publication for a reviewed tag.

## First job

Copy [the Node smoke workflow](examples/node-smoke.yml) into a disposable private repository installed on the App. Enable Actions there and review every workflow with matching labels. Keep production applications and their existing runners in service throughout the pilot.

```bash
sudo -u ci-manager self-hosted-ci repos list
sudo -u ci-manager self-hosted-ci repos trust DISPOSABLE_REPOSITORY_NAME
sudo -u ci-manager self-hosted-ci images verify
sudo -u ci-manager self-hosted-ci resume
```

Allow initial discovery to finish before approving the repository. Dispatch the smoke workflow from the trusted branch. See [validation](validation.md) for cleanup checks, the [Playwright example](examples/playwright-smoke.yml), and the [monorepo example](examples/monorepo-smoke.yml). Replace the example reusable workflow refs with a reviewed commit and set the application workspace and scripts before using them.

After changing host routes, addresses, or the blocked networks file, drain the manager and restart only the CI network verification unit. If the runtime reports an unhealthy policy, inspect its journal and run the acceptance checks before resuming.

```bash
sudo journalctl -u self-hosted-ci-network.service -u self-hosted-ci-network-check.service -u self-hosted-ci-runtime.service -u self-hosted-ci.service
sudo systemctl restart self-hosted-ci-network.service
sudo bash /opt/self-hosted-ci/scripts/acceptance-test.sh --online
```
