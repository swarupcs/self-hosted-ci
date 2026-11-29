# CI performance and failure intelligence

## What changed

The queue webhook, PostgreSQL wake-ups, long polling, immutable worker images, runtime admission, resource reservations and release upgrades already existed on `main` at `e3d7145`. Reusable Node, Express, Next.js, monorepo and Playwright workflows already cached pnpm downloads. Playwright used the bundled browser when its version matched. Existing access to workflow archives used GitHub-signed links. Runner diagnostics used short snapshots requested through authenticated worker commands.

The updated reusable workflows separate dependency caches by repository, architecture, OS, Node version and ABI, libc, package-manager version and an exact lockfile digest. They use the package-manager store, keep frozen installs and restrict cache access to the default branch in the reusable workflows. The Playwright workflow reuses downloads for the exact non-bundled Playwright version and still launches a sandboxed browser smoke test. The caching service is GitHub Actions. The worker gets neither a writable host mount nor storage credentials. In a repository’s **Caches** tab, the API can list cache keys, refs, sizes and last access times available from GitHub.

Scheduling gives precedence to an administrative job override, a job-name rule, a workflow-ID rule, a branch rule and the repository’s default, in that order. Priorities increase from low to critical. Each ten minutes of queued age adds one point. Aged jobs can outrank newly queued critical jobs. Repository fairness, repository and worker eligibility, runtime verification, and transactional capacity limits still apply. An override changes scheduling order within the eligible backlog.

On upgraded workers, one bounded Docker stats request per minute samples owned, running containers. The API accepts these measurements only from the runner’s worker, records sample counts, peak sampled memory, average sampled CPU and peak sampled CPU, and leaves old jobs without reports. The API uses these samples for an advisory warning when at least three samples include memory usage at 90% or more of the configured limit. It leaves allocation decisions to the operator.

The API retains the actual GitHub step timestamps it receives and summarizes checkout, dependency, validation, build, test and artifact timings. Classification by step name is approximate. The job detail shows the individual steps. A run view can compare its commit with a reviewed base SHA using GitHub’s comparison API and recommend workspace checks. It cannot skip jobs or update workflow files, and large comparisons can be incomplete.

## Diagnosis and security

Completed jobs appear in **Failure intelligence** after periodic indexing. Indexing processes a small batch every 30 seconds and attempts one recent eligible GitHub log fetch per pass. An administrator can request a fresh sanitized log excerpt on the job page. Provisioning snapshots are separately available through existing runner collection commands. GitHub logs in the page are completion-time snapshots.

The API scans at most 512 KiB from the head of a GitHub job log, stores up to 64 KiB of sanitized text, and sanitizes runner snapshots before ingestion and display. A large log may omit the failed step. Existing GitHub archive links remain available under GitHub’s access controls. Report downloads generate JSON or plain text on demand, so there is no stored report file to expire. Failure excerpts follow the log-retention setting. Failure records expire after 365 days and AI analysis history after 90 days.

The matcher prioritizes concrete error signatures. Unmatched failures remain unknown. Fingerprints combine the repository, workflow, job, step and normalized evidence. Job details show similar occurrences, recorded resolution details and a tentative flakiness signal when the same commit and job also succeeded. A single failure provides no flakiness evidence. A generated Codex prompt includes only sanitized evidence and requires review before running commands.

Automatic retries apply to runner provisioning. Definitive GitHub rejections and worker failures with a recorded error require operator review. A lost JIT response leaves the reservation held while reconciliation removes any uncertain GitHub registration. Attempts are bounded, delayed and audited. Finished GitHub jobs use the existing manual rerun controls.

AI is optional and disabled when `CI_FAILURE_AI` is absent. A confirmed manual request sends a fixed classification, allowlisted diagnostic codes and approved profile and architecture labels. The preview shows the record. The provider receives no log text, repository name, files, workflow names or credentials from the job. The backend sends the configured API key exclusively to the approved HTTPS endpoint, pins a checked public IPv4 result for the connection, and does not follow redirects. AI output is plain text for review. Provider failure leaves deterministic evidence available.

Pattern-based redaction cannot identify every arbitrary string a job prints. Keep credentials out of job output and review logs before sharing an export beyond the CI administrator boundary.

## Rollout

1. In Dokploy, build the reviewed API release. Apply `0004_failure_intelligence` and `0005_runner_resource_usage` after the queue migrations. Use the existing privileged migration role only for this step. With `AUTO_MIGRATE=true`, verify the startup log and `/health/ready`. For a manual migration in the reviewed API container, use the following commands.

   ```bash
   read -rs -p 'Migration database URL: ' MIGRATION_DATABASE_URL
   printf '\n'
   export MIGRATION_DATABASE_URL
   node packages/database/dist/migrate.js
   node packages/database/dist/migrate.js
   unset MIGRATION_DATABASE_URL
   ```

2. Deploy the dashboard in Vercel with the existing `NEXT_PUBLIC_API_URL=https://ci.api.swarupdas.dev`. GitHub App **Actions: read** allows viewing job logs and cache inventory. **Contents: read** is needed for the commit comparison. Continue using the signed `workflow_job` webhook from [Queue latency and rollout](queue-latency.md).
3. For resource measurement, upgrade the agent and broker via the [signed worker rollout](upgrades.md). Older agents continue scheduling and report resource measurements as unavailable. For a manual upgrade, drain the worker and verify that it has zero containers and reservations. Run the following from a reviewed checkout on the Linode VPS.

   ```bash
   read -r -p 'Reviewed full release commit: ' RELEASE_COMMIT
   if test "$(git -C /opt/self-hosted-ci-release rev-parse HEAD)" = "$RELEASE_COMMIT"; then
     sudo systemctl stop self-hosted-ci-agent.service &&
     sudo env RELEASE_DIRECTORY=/opt/self-hosted-ci-release RELEASE_COMMIT="$RELEASE_COMMIT" \
       bash /opt/self-hosted-ci-release/scripts/upgrade-agent.sh &&
     sudo systemctl is-active self-hosted-ci-agent.service self-hosted-ci-runtime.service &&
     sudo bash /opt/self-hosted-ci/scripts/check-network.sh --verify-only
   fi
   unset RELEASE_COMMIT
   ```

4. Verify the current approved images in **Servers → Health**. The existing pinned images and system packages work with these changes. The rollout needs no cache directory on the VPS, no additional storage service and no worker re-enrollment.
5. Optional. Set the following protected API environment value in Dokploy with a real credential. Providers must expose a public HTTPS OpenAI-compatible chat-completions endpoint. For Gemini, Groq, xAI or a custom service, use its compatible endpoint and model if supported. Use the **Failure intelligence** page to confirm provider status and count. Verify an outbound request through the preview and manual Analyze action on a failed test job.

   ```json
   {
     "name": "openai",
     "url": "https://api.openai.com/v1/chat/completions",
     "model": "gpt-4.1-mini",
     "key": "replace-with-provider-key",
     "monthlyRequests": 25,
     "timeoutMs": 12000,
     "outputTokens": 500
   }
   ```

6. Run a trusted workflow twice on its default branch, then rerun after reviewing a changed lockfile. Compare cache output and step timings. Exercise one deliberately failed test in a disposable repository to verify logs, reports and the Codex prompt. Verify that the next job waits until the previous runner has stopped and its reservation has cleared. This checks rollout behavior without modifying production workflows belonging to other repositories.

The updated reusable workflows take effect when callers adopt the reviewed revision. For other Linux package managers, the composite action `swarupcs/self-hosted-ci/.github/actions/dependency-cache@REVIEWED_COMMIT` accepts `ecosystem`, `toolchain` and `lockfiles` after checkout. Point the package manager’s download cache to its `path` output. For npm use `npm_config_cache`, Yarn Classic `YARN_CACHE_FOLDER`, pip `PIP_CACHE_DIR`, uv `UV_CACHE_DIR`, and Go `GOMODCACHE`. Continue to use the ecosystem’s frozen or checksum-verifying installation. Keep credentials outside the cache path. Tools that cannot isolate downloads from settings and credentials need a reviewed integration before adoption.

## Measurements and remaining coverage

A local benchmark used separate clean copies of the repository and the same pinned pnpm and lockfile. The first install with an empty store took **10.666 s**, and the second with the populated store and `--prefer-offline` took **1.675 s**. The store occupied **827 MiB** in the benchmark. This is a staging-machine measurement of dependency installation. It excludes transferring a cache archive and running production build and browser workloads. The earlier queue baseline and mocked-GitHub timings are in [Queue latency and rollout](queue-latency.md).

This delivery uses GitHub-managed cache storage and eviction. It does not implement a first-party cache with managed leases and quotas, a Turborepo remote service, Docker layer caching on the runner, or pre-registered warm runners. The runtime broker has no isolated BuildKit capability. Do not connect runner jobs to either host Docker daemon. True live GitHub step logs, JUnit ingestion, automatic reruns of completed workflows, provider fallback and automatic AI analysis are outside this delivery. The current resource samples do not measure workspace disk, network traffic or throttling. Production parallel throughput, browser-cache savings and the Oracle ARM VPS require deployment measurements.
