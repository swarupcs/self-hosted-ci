# GitHub App setup

Create a private App owned by your personal account. The standalone manager uses REST polling. For the distributed API, enable signed workflow job webhooks as described in [Queue latency and rollout](queue-latency.md). Grant repository **Metadata: read**, **Actions: read**, and **Administration: read and write**. Contents, Secrets, Deployments, Pull requests and Workflows permissions are unnecessary for the standalone manager.

Administration write is required by repository JIT registration and is broad. Start with selected private test repositories. Record App ID and installation ID. Keep the PEM outside the checkout; installation gives it mode 0400 owned by ci-manager. Never commit or deliver it to jobs.

Octokit handles installation authentication and token renewal. Requests paginate and share a safety reserve of 100 calls, honoring reset/retry headers when GitHub reports throttling. Bootstrap and doctor check the installation owner, suspension status and required Actions and Administration grants. Scans never overlap. Installation tokens carry permissions granted to the App; per-repository token scoping remains a future tightening.

Standalone manager eligibility requires owner match, private visibility, active/nonfork status, include/exclude match and an exact trusted name. Numeric repository IDs survive renames. Review trusted names after renaming.

Demand comes only from push/workflow_dispatch on configured branches from the same repository. These filters cannot restrict GitHub assignment to an online runner. Every workflow that requests matching labels must be trusted. Do not expose matching labels to pull_request/pull_request_target workflows or permit untrusted workflow changes on trusted branches.

References: [runner API](https://docs.github.com/en/rest/actions/self-hosted-runners), [Actions security](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions).

# Distributed deployment note

For the distributed API, put `GITHUB_APP_ID`, the installation owner/ID YAML and the App PEM only in protected backend deployment configuration. Workers do not need the PEM or installation tokens. Existing repository discovery, owner validation, JIT and rate-limit logic is reused. Workflow dispatch/cancel/rerun additionally require Actions write permission; monitoring can use Actions read. Adjust App permissions manually and review installation access; the application never changes them automatically. Workflow compatibility inspection requires Contents read. See [Dokploy deployment](dokploy-deployment.md), [onboarding](repository-onboarding.md) and [authentication](authentication.md).

To cover current and future private repositories owned by the configured
account, grant the installation access to **All repositories**. The distributed
control plane enrolls eligible private repositories by default. Use the
[repository eligibility settings](repository-eligibility.md#automatic-private-repository-enrollment)
to control automatic enrollment.

For automatic runner routing in the distributed deployment, add repository
**Contents: read** and **Variables: read and write**, then approve the new
permissions on the installation. See [repository onboarding](repository-onboarding.md)
for the supported workflow contracts and reviewed migration procedure.

For repository visibility and routing settings, see [Repository eligibility and runner routing](repository-eligibility.md).

Runner registration and cleanup use short-lived GitHub App credentials scoped to the immutable repository ID and the required Administration permission. Discovery and inventory retain installation-level access. Configure the App installation with Administration write for private runner lifecycle operations.
