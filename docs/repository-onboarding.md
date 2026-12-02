# Repository onboarding and routing

The distributed API discovers repositories from the GitHub App installation.
It inventories workflow files and reconciles runner selection on the next
repository poll. A signed installation or repository webhook requests fresh
discovery. Polling also works without webhooks.

The platform defaults to self-hosted routing for eligible private repositories
and GitHub-hosted routing for public repositories. By default, discovery
enables self-hosted CI for eligible private repositories with untouched trust
settings. Review collaborators and workflows that can request matching runner
labels before giving the GitHub App access to a repository. An approved runner
profile must match the selected workflow labels, architecture and repository
policy. See [automatic enrollment](repository-eligibility.md#automatic-private-repository-enrollment)
for eligibility and settings.

## Review action compatibility

In **Onboarding → Action compatibility**, inspect manifests from the
reviewed default-branch commit. The report follows local composite action
references, checks same-repository actions pinned to a full commit SHA,
and records each job that depends on a Docker action. Docker findings
remove that job's self-hosted readiness and migration suggestion from the
onboarding report.

Pull-request preflight also checks action references used by changed
workflows that can target a self-hosted runner. It reads local action
manifests at the pull request's head commit and marks the scan incomplete
if a reference cannot be inspected.

Review external actions, incomplete results, and any workflow that
checks out action code from another repository, commit or directory.
Manifest inspection is static and bounded. It does not execute action
code, verify shell behavior or replace reusable workflow review.

## Switch or repair routing

1. Open **Repositories → repository → Runner routing**. Workflow details
   also have a **Runner routing** tab.
2. Choose **Change runner routing** to set a repository or workflow override,
   or return to the default. Workflow overrides take precedence. Public
   repositories always use the GitHub-hosted platform policy. A repository
   returning to private visibility needs fresh trust approval.
3. Choose **Reconcile routing** to queue a fresh check. The report shows
   desired and observed routing, label requirements, synchronization errors,
   and the last check time. Check the next push to verify the effective route.

Supported workflows use either a matched pair of Ubuntu and self-hosted push
jobs guarded by a boolean repository variable, or a guarded `runs-on`
expression selecting between supported Linux labels and an Ubuntu label. Push
routing is restricted to the repository's default branch. The platform
creates or repairs a supported flag for an approved self-hosted route and
sets it to false when GitHub-hosted routing is selected. An explicit false
value also prevents an inherited variable from selecting self-hosted runners.
It leaves shared variables alone when the referencing workflows cannot be
fully inspected, use an unrecognized reference, or request conflicting
routes. The report describes the managed push route. Other events retain the
behavior defined by the workflow.

The platform does not rewrite workflow files. For eligible static Ubuntu
jobs, use **Prepare a reviewed workflow change** to copy the suggested
`runs-on` replacement into a branch and review it in a pull request. The
suggestion changes only runner selection, preserves GitHub-hosted behavior
outside the default-branch push, and becomes manageable after merge.
Reusable workflows, other legacy selectors, unsupported platforms, container jobs,
and security-sensitive triggers require separate review. Existing runs keep
the routing GitHub selected when queuing them.

## Existing repositories

- **RoleTending.** The default-branch push in `ci.yml` uses
  `ROLETENDING_SELF_HOSTED_CI`. With the App permissions below and an approved,
  enabled repository policy, reconciliation sets the flag automatically. Its
  required labels are `[self-hosted, linux, personal-ci, monorepo]`. Check that
  the matching approved `monorepo` profile's pinned image is verified on the
  eligible worker. Pull requests retain their hosted job, and manual dispatch
  retains its explicit self-hosted branch. The separate hosted integration
  workflow needs its own review.
- **Spendly.** Its primary CI's `CI_RUNNER` expression selects the legacy
  `vps-linux` label. Use a reviewed workflow PR to replace that expression
  with the platform-label selector shown in the routing report before enabling
  that route. Its ephemeral
  reusable workflow pilot needs a separate review.

## Deployment and permissions

Deploy the updated distributed backend and dashboard. Routing preferences
are stored in the existing repository policy JSON and observed state in
GitHub synchronization state. The change uses the existing database schema
and worker protocol.

Add **Contents: read** for workflow inspection and **Variables: read and
write** for repository routing flags to the distributed GitHub App. Keep
**Metadata: read**, **Actions: read** for inventory and monitoring, and
**Administration: read and write** for JIT runner registration. Actions
write is needed only for optional workflow dispatch, rerun or cancel.
Enable `workflow_job`, repository and installation-related webhook events
when using signed webhooks. No Contents write, Workflows write or Pull
requests write grant is needed for the reviewed migration path.

The scheduler still checks same-repository source, allowed branches and
events, trust, verified profiles and capacity before JIT registration.
GitHub can assign an online repository runner to any matching job, so review
every workflow sharing those labels. VPS availability never changes the
routing flag. A compatible self-hosted job waits for a worker when no eligible
worker is available.
