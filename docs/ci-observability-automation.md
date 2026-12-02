# Live CI observations and failure automation

Apply `0007_ci_observations` after the build-cache migration and deploy the API and dashboard together. Install the updated worker and broker to add runner I/O telemetry. The agent negotiates this payload separately so mixed versions continue reporting CPU and memory.

## Selected step output and JUnit

The run view uses a workflow action for live output. GitHub’s job log REST endpoint supplies the separate job archive download. [GitHub Actions job logs](https://docs.github.com/en/rest/actions/workflow-jobs#download-job-logs-for-a-workflow-run) The **Streamed step output and JUnit results** section in the run view follows output from selected workflow steps that adopt the observation action. GitHub retains those steps’ ordinary output as usual.

Set `CI_OBSERVATION_REPOS` to comma-separated GitHub repository IDs and `API_URL` to the public HTTPS API origin. Enable the repository’s CI policy and protect the relevant branch in GitHub. The API checks the signed repository ID, run ID, run attempt, branch and event before accepting observations. POST requests use GitHub OIDC with the exact API endpoint as the audience. The API reads observations using the existing administrator session.

After checkout and the frozen dependency installation, add a reviewed step to the repository’s protected workflow.

```yaml
permissions:
  contents: read
  id-token: write
steps:
  - uses: swarupcs/self-hosted-ci/.github/actions/publish-ci-observations@REVIEWED_COMMIT
    with:
      api: https://ci.api.swarupdas.dev
      source: unit-tests
      log-scope: job
      mask-values: |
        ${{ secrets.TEST_SERVICE_TOKEN }}
      script: pnpm test --reporter=junit --outputFile=reports/junit.xml
      junit: reports/junit.xml
```

Use the actual test runner’s JUnit options. Supply `junit` without `script` to publish a report from an earlier step. For matrix jobs, choose distinct stable source values for each shard. The action preserves the test command exit status. Streamed output is sampled and bounded. Wrap commands whose output is appropriate for the CI dashboard. The API sanitizes common secret formats, although arbitrary secret strings printed by a command cannot be reliably identified.

Set `log-scope: job` to see the excerpt under **Streamed job output**
on the job detail page. The API binds the GitHub-signed check-run ID to
the exact repository, run, current attempt, and private job. The job view
requires the administrator session and current repository access. The
publisher retries briefly while GitHub job inventory catches up. Deploy
the API and dashboard before pinning the updated observation action. The
default `log-scope: run` keeps excerpts in the run view, and JUnit reports
always remain in the run view. Use a separate source for each JUnit shard.

Run and job observations require current access to the reviewed private
repository and a permitted branch and event. A repository visibility or
trust change blocks reads until the controller verifies the repository again.
Data from runs before a trust reset stays out of the observation views,
same-commit comparisons, test shard samples, and CI health flake reports.
The dashboard clears the displayed observations when a refresh fails or the
section closes.

Use `mask-values` to supply explicit values before the command starts,
one value per line. The action removes this input from the child process
environment. For values generated inside the command, emit the `add-mask`
directive before any output that contains the value. The action combines
stdout and stderr in one pipe to preserve the order of registrations and
output, and masks registered values before sending each batch. It discards
pending output and stops the optional stream if an overlong or invalid
mask command is encountered or the 64-value budget is exhausted. This
limit includes workflow identity tokens. The wrapped command keeps its
exit status. For reliable masking, register every sensitive value up front
or before first use. The dashboard receives bounded excerpts from selected
steps, and GitHub applies its own masking to the complete job log.

JUnit accepts at most 350 KB of XML and 2,500 unique tests per report. The parser rejects external declarations and stores names, statuses and durations. Test output and XML failure bodies are discarded. The dashboard flags a failed test as suspected flaky when a distinct attempt of the same commit and source recorded that test as passing. A single failed observation is insufficient. Logs expire after seven days and reports after 90 days.

## Runner measurements

The broker reads Docker receive/transmit and block read/write counters for managed running containers. It reads CPU throttling counters when the kernel exposes the container’s exact cgroup v2 membership. Job details show the latest observed cumulative counters, while the existing CPU and memory statistics continue to show sampled values. Missing controllers leave the corresponding values unreported. Docker block counters describe storage I/O rather than the number of bytes currently occupied by a workspace.

## Automatic failure handling

Both allowlists default to empty. Use separate protected API settings to opt in a repository.

- `CI_AUTO_AI_REPOS` runs bounded deterministic-context analysis on recent classified job failures. It sends the same allowlisted diagnostic fields as manual analysis. `CI_FAILURE_AI_FALLBACK` accepts the same JSON as `CI_FAILURE_AI`, with a distinct provider name. Fallback is tried once after a provider error. The same per-provider budget, global concurrency limit and HTTPS egress checks apply.
- `CI_AUTO_RERUN_REPOS` enables one automatic rerun per workflow run after a self-hosted job records an approved transient infrastructure error. The run and its job must be completed, the worker must have recovered, reservations for that run must be clear, and the GitHub App must have **Actions: write**. A durable GitHub operation and audit entry are written before the API call. An ambiguous response stays pending for confirmation without a second automatic request.

Automatic actions require an eligible, trusted, enabled repository and a permitted branch and event. Existing manual retry and analysis actions remain available. Exercise the opt-in policies on a trusted staging repository before enabling them for a production repository.

## Rollout verification

Run a trusted test that streams output and creates a real JUnit report, then rerun the same commit and examine test-level evidence. Check the worker’s sampled I/O fields on its actual CPU and cgroup configuration. Verify the build-cache deployment and dedicated BuildKit smoke test separately. Warm registration remains optional. The existing scheduler continues using pre-pulled images and creating a fresh isolated container for each job.

## GitHub workflow step progress

The run's Jobs tab displays the current step when GitHub returns an in-progress step. The job page shows each reported step and when it last synchronized using the existing poll and webhook inventory. No repository workflow changes are needed for status. Live stdout remains available through the reviewed observation action, and complete log archives remain available through GitHub after job completion.

## Preview completed private job logs

Open a completed job and choose **Load log preview** to inspect the first
512 KiB of GitHub job output. Preview search is case-insensitive and stays in the browser. When the preview
is capped, open **Search archived log** to find sanitized matches within
the first 8 MiB or 100,000 lines, whichever comes first. Results include
archive line numbers and show up to 50 matching lines per page. Use the
download action for the full log.

The preview requires administrator access and a repository-scoped GitHub
App installation credential with **Actions: read**. The API verifies the
private repository, run, and exact completed job attempt, then checks local
access again before returning output. The API masks recognized credential
patterns and removes terminal controls, oversized lines, and a partial line
at the preview limit. Preview text is kept in the open job view, and the
audit entry records the attempt and truncation status. Archive searching
applies the same private repository and exact-attempt checks on every page.
The API masks recognized secrets before matching and omits key blocks,
incomplete lines and oversized lines. The search term and matched text stay
out of the audit log. GitHub supplies the
complete archive after the job ends. The observation action supplies opt-in
live excerpts for selected commands.
