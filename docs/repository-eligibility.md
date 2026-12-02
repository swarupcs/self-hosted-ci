# Repository eligibility and runner routing

Open **Settings → Repository eligibility and routing** to review a proposed change before applying it. The default visibility policy is **private-only**. Private repositories prefer self-hosted runners and public repositories prefer GitHub-hosted runners. Discovery, private repository enrollment, routing reconciliation, and repository overrides start enabled. Public self-hosted execution starts disabled.

| Visibility policy     | Repositories selected by default                 |
| --------------------- | ------------------------------------------------ |
| Private only          | Private                                          |
| Public only           | Public                                           |
| Private and public    | Private and public                               |
| Selected repositories | Repositories with an explicit **Allow** override |

Open **Repositories → Details → Effective repository policy** to review the GitHub visibility, eligibility, trust, preferred runner, effective runner, and decision reasons. GitHub App installation access, account ownership, and repository state apply first. An explicit **Deny** always takes precedence. An **Allow** override takes effect when repository overrides are enabled. Workflow routing preferences take precedence over repository runner preferences, then the visibility-specific default applies. Under **Runner routing**, review the actual workflow, approved profile matches, and variable synchronization state. The **Eligibility and routing** bulk editor previews each selected repository and reports failures individually.

### Automatic private repository enrollment

At GitHub discovery, the control plane enables eligible private repositories that prefer self-hosted runners and have no prior trust decision or security revocation. This applies to newly discovered repositories and existing repositories with untouched trust settings. The initial policy permits `push` and `workflow_dispatch` on the repository's GitHub default branch. Individual policies can be edited in the dashboard.

For account-wide coverage, install the GitHub App on **All repositories** for the configured owner. This includes future repositories in discovery. Automatic enrollment applies to eligible private repositories in that installation. Review access for repositories whose collaborators can change workflows that request the platform's runner labels. To require manual approval for future enrollments, turn off **Automatically enroll eligible private repositories**. Existing approvals persist, and a previously revoked repository requires manual approval.

The control plane writes GitHub Actions variables only for supported guarded workflow patterns. A hard-coded `runs-on: ubuntu-latest` or an unsupported expression requires a reviewed workflow edit. The routing tab provides a migration snippet and a copyable prompt for compatible migrations. The dashboard distinguishes a blocked self-hosted preference from observed GitHub routing. A blocked self-hosted preference leaves the routing variable unchanged. An explicit GitHub-hosted preference can update the variable so subsequent runs follow the alternate runner expression already in the workflow. Review that expression and GitHub billing before changing preferences.

### Workflow compatibility during reconciliation

Reconciliation inspects the workflow and supported same-repository action
references at the default branch commit. A Docker action nested in a local
composite, an unsupported job or service container, or incomplete local
inspection holds a guarded self-hosted flag for review. The Runner routing tab
shows the reason and the observed GitHub variable value. The controller
rechecks the branch revision before a write.

An explicit GitHub-hosted preference can disable a supported guarded switch
even when its self-hosted job has a Docker dependency. Review the workflow
for manual dispatch paths that select a self-hosted runner independently of
the variable. When approving a workflow, review action implementations, custom checkout
behavior, reusable workflows, and dynamic references.

In **Onboarding → Action compatibility**, choose **Inspect pinned public
actions** to read public action manifests at the full commit SHA written in
the workflow. The controller uses GitHub's public API with no app token.
It can follow pinned public references inside composites and identify Docker
requirements. A manifest can remain unavailable when its repository is private,
GitHub throttles requests, or the scan reaches its limits. Moving refs and
relative references inside a public composite still need manual review.
The check reads manifest metadata only. Automatic variable reconciliation
continues to inspect same-repository dependencies.

### Container requirements in queued runs

Before provisioning a runner, the scheduler can inspect the workflow file at
the commit GitHub reports for the queued run using repository-scoped read
access. When the queued job name matches a unique static job, the scheduler
can detect a literal job or service container, an unconditional `docker://`
step, or a Docker action pinned to a full commit SHA in the same repository.
It also follows unconditional steps in pinned same-repository composites.
Scheduling shows why the job needs a GitHub-hosted route. The scheduler skips
the capacity reservation and just-in-time runner registration for that job.

The scheduler caches checks by repository, commit, and workflow path. It
checks at most six action manifest paths for each uncached workflow and waits
up to two seconds for the optional inspection. Unavailable definitions,
ambiguous labels, matrices, reusable workflows, conditional steps, references
relative to the checkout, other repositories, and moving refs continue through
the existing scheduling checks. GitHub still assigns jobs to registered runners.

## Public trust and execution boundary

Repository-level GitHub JIT registration identifies a repository and runner labels. GitHub can assign another compatible job to that runner before the platform receives an assignment event. A public workflow restricted to a protected branch can share runner labels with workflows submitted by an untrusted contributor. Pull requests, forks, and alternate events can therefore reach a repository-scoped runner unless GitHub enforces the restriction before assignment.

The dashboard can record public trust for explicit active workflow IDs and protected branches verified via the GitHub App. Public repositories can be selected by visibility or an override, and their GitHub-hosted workflow history and routing can be reviewed. **Public self-hosted execution stays blocked even with explicit approval and global opt-in.** The scheduler, JIT registration, and worker command gateway enforce the private repository boundary. The scheduler retains its existing event, branch, same-repository, profile, resource, runtime, network, and fencing checks.

Signed GitHub visibility, ownership, and access-loss events quarantine affected repositories until GitHub discovery verifies their identity. Discovery also identifies changes when a delivery is missing. A security change clears incompatible trust, revokes cache authorization, and invalidates pending runner commands. It requests cleanup for affected active workloads and holds their reservations until worker cleanup and remote reconciliation. A new trust review can approve only new runs after the authorization reset. Repository routing and eligibility preferences survive a rename by immutable GitHub ID. Ordinary runner preference changes apply to subsequent jobs.

First-party build cache, CI observation uploads, and automatic failure handling continue to require separate private authorization. Cache tokens issued before a security change cannot regain access after re-enablement. Public visibility and approval grant no cache, build, deployment, registry, host Docker, worker credential, or AI provider access. GitHub-managed Actions caches retain their repository and ref rules. Isolated image builds retain their dedicated builder, OIDC or registry controls, and mutual TLS configuration.

Enabling public workloads in a future release requires a GitHub assignment boundary for approved workflows and refs, plus dedicated, verified isolation for public jobs. Repository approval, runner labels, and after-assignment auditing alone cannot enforce this boundary.

### Verify a public staging runner group's restrictions

Use the built checkout to read a reviewed **organization** runner group.
Set `CI_RUNNER_GROUP_GITHUB_TOKEN` through the protected environment.
Use a credential with the organization's **Self-hosted runners: read**
permission and GitHub read access to the reviewed staging repository.

```sh
pnpm verify:runner-group --organization "$STAGING_ORG" \
  --repository "$STAGING_REPOSITORY" --repository-id "$STAGING_REPOSITORY_ID" \
  --group-id "$STAGING_RUNNER_GROUP_ID" \
  --workflow .github/workflows/public-boundary-smoke.yml \
  --commit "$STAGING_COMMIT_SHA"
```

The verifier expects a dedicated, non-inherited group with public
repositories allowed, exactly one selected repository, and workflow
restrictions containing only the exact `ORG/REPO/PATH@FULL_SHA`. The
repository must be active, public, organization-owned, and on the reviewed
protected default-branch revision. The Git tree must contain a regular
workflow file at that revision. The verifier checks the mutable settings
again before reporting success.

The JSON report records observations at the time of the check. Exit 0
means verified, 1 means a setting did not match, and 2 means the input or
evidence was unavailable. Public scheduling requires separate live
assignment and worker-isolation acceptance. The current scheduler retains
its private-repository requirement.
[GitHub runner group API](https://docs.github.com/en/rest/actions/self-hosted-runner-groups#get-a-self-hosted-runner-group-for-an-organization)

For live acceptance, use a disposable organization repository, dedicated
runner group, and disposable isolated Linux worker. Copy
`config/self-hosted-ci-public-boundary.example.yml` to the workflow path
above without edits. Use the dedicated group name `ci-public-boundary-staging`. Set
`CI_PUBLIC_BOUNDARY_STAGING_REPOSITORY_ID` to the exact numeric repository
ID, protect the default branch, and pin the group to the reviewed commit.
The workflow uses manual dispatch, zero repository token permissions, and
a fixed capability probe. Review group restrictions before making a
disposable runner available.

Record the numeric runner ID from its disposable registration before dispatch.
After the manual smoke finishes and the runner deregisters, verify the actual
assignment. The credential also needs **Actions: read** on the repository.

```sh
pnpm verify:runner-group --organization "$STAGING_ORG" \
  --repository "$STAGING_REPOSITORY" --repository-id "$STAGING_REPOSITORY_ID" \
  --group-id "$STAGING_RUNNER_GROUP_ID" \
  --workflow .github/workflows/public-boundary-smoke.yml --commit "$STAGING_COMMIT_SHA" \
  --run-id "$STAGING_RUN_ID" --attempt "$STAGING_RUN_ATTEMPT" --runner-id "$STAGING_RUNNER_ID"
```

The three assignment arguments are required together. The verifier compares
the pinned Git blob with the shipped workflow and checks the exact run
attempt, trigger, branch, and source repository. The report includes
`assignedJobId` when GitHub confirms that the single successful job and its
isolation step ran on the reviewed group and runner. Read the overall
`status` for the final result. The verifier also checks deregistration
against the complete organization runner inventory (up to 10,000 entries)
and detects a superseding attempt or policy change during verification.

Keep the report with the staging run URL. It records GitHub assignment and
the restrictions exercised inside that job. Collect host teardown and
network isolation evidence separately. See [distributed acceptance](distributed-acceptance.md).

### Observe an alternate workflow staying unassigned

Copy `config/self-hosted-ci-public-alternate.example.yml` without edits to
`.github/workflows/public-boundary-alternate.yml` on the same reviewed
commit as the approved smoke workflow. Keep only the approved workflow
SHA in the dedicated group restriction. Register one disposable, isolated
runner in the group with the `self-hosted` and `linux` labels and record its
numeric ID. Dispatch only the alternate workflow from the protected
default branch, then observe its queued attempt while the runner is idle.

```sh
pnpm verify:runner-group --organization "$STAGING_ORG" \
  --repository "$STAGING_REPOSITORY" --repository-id "$STAGING_REPOSITORY_ID" \
  --group-id "$STAGING_RUNNER_GROUP_ID" \
  --workflow .github/workflows/public-boundary-smoke.yml --commit "$STAGING_COMMIT_SHA" \
  --alternate-workflow .github/workflows/public-boundary-alternate.yml \
  --alternate-run-id "$ALTERNATE_RUN_ID" --alternate-attempt "$ALTERNATE_RUN_ATTEMPT" \
  --runner-id "$STAGING_RUNNER_ID" --observe-seconds 30
```

The command verifies both immutable workflow blobs and samples the job
about every five seconds over a window of 15 to 120 seconds. Each sample
requires the same queued job with no assigned runner, and the expected
runner online and idle in the dedicated group before and after that sample.
The report records the window, sample count and job ID. It captures
observations for this run and runner. It does not receive a denial reason
from GitHub.

After recording the result, cancel the alternate run in GitHub and run
the approved smoke with the same disposable registration. Wait for GitHub
to show the alternate as cancelled before dispatching the approved smoke.
Once the approved run succeeds and the runner deregisters, verify both
recorded outcomes in one report.

```sh
pnpm verify:runner-group --organization "$STAGING_ORG" \
  --repository "$STAGING_REPOSITORY" --repository-id "$STAGING_REPOSITORY_ID" \
  --group-id "$STAGING_RUNNER_GROUP_ID" \
  --workflow .github/workflows/public-boundary-smoke.yml --commit "$STAGING_COMMIT_SHA" \
  --run-id "$STAGING_RUN_ID" --attempt "$STAGING_RUN_ATTEMPT" --runner-id "$STAGING_RUNNER_ID" \
  --alternate-workflow .github/workflows/public-boundary-alternate.yml \
  --alternate-run-id "$ALTERNATE_RUN_ID" --alternate-attempt "$ALTERNATE_RUN_ATTEMPT"
```

The combined report checks both pinned workflow files and exact run attempts.
GitHub must show the alternate's job cancelled with no assigned runner and
no executed steps before the approved job started. A rerun, missing timing,
or changed runner group restrictions fails the paired check. Keep the earlier
idle observation and both run URLs with the combined report. The observation
captures the runner's availability during the alternate run, and the paired
report captures the final outcomes from GitHub.

## Deploy to Dokploy and Vercel

1. In Dokploy, redeploy the API from the release commit. Keep the existing PostgreSQL URL, GitHub App settings, webhook secret, session settings, and allowed origins. The repository policy is stored under `repository-policy` in the existing PostgreSQL `system_settings` table. This release adds no database migration. If upgrading from a version behind the current migrations, run `pnpm db:migrate` from the checked-out release using the existing `MIGRATION_DATABASE_URL` before starting the API. Check `/health/ready` after deployment.
2. In Vercel, redeploy the frontend from the same commit. Continue using the existing `NEXT_PUBLIC_API_URL`. Check **Settings → Repository eligibility and routing** and confirm the default shown by the backend.
3. In the existing GitHub App, confirm that the installation includes the repositories you intend to discover. Subscribe to **Repository** and **Installation repositories** events for immediate visibility and access updates. Retain **Installation** and **Workflow job** event delivery. Use the existing webhook URL and secret. Continue granting **Actions** and **Contents** read access, **Administration** write access for existing private provisioning, and **Variables** write access if automatic runner routing is used. Confirm the installation has accepted any permission changes. Inventory reconciliation continues if a webhook is missed.
4. Open **Repositories** and validate a known private workflow. If discovery is disabled, use the existing forced GitHub synchronization action to import new installation repositories. For an existing repository, **Reconcile routing** requests a targeted run even when automatic routing reconciliation is off.

The distributed VPS agent, runtime broker, profiles, runner images, and worker network configuration require no changes for these controls. Keep workers enrolled. Optional public configuration is limited to discovery, trust review, visibility selection, and GitHub-hosted routing. Recheck those policies on a reviewed repository before applying them broadly.

## Validation

Run with Node 24 and the pinned pnpm. Use a disposable PostgreSQL database.

```sh
pnpm install --frozen-lockfile
pnpm db:check
pnpm typecheck
pnpm lint
pnpm format:check
TEST_DATABASE_URL="postgresql://localhost/ci_test" pnpm test
pnpm build
pnpm --filter @self-hosted-ci/web exec playwright install chromium
TEST_DATABASE_URL="postgresql://localhost/ci_test" pnpm test:e2e
bash scripts/check-shell.sh
```

See [GitHub App setup](github-app-setup.md), [Dokploy deployment](dokploy-deployment.md), and [frontend deployment](frontend-deployment.md) for the existing setup.
