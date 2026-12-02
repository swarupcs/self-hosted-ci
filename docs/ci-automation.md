# CI automation

- [x] Validate GitHub merge queue candidates.
- [x] Deploy and expire trusted pull request previews.
- [x] Add budget-aware runner capacity scaling.
- [x] Plan test shards from historical durations.
- [x] Route grouped alerts to repository owners.

## Merge queue

Manager CI and distributed integration run on GitHub’s combined merge-group commit as well as on pushes and pull requests. Enable GitHub’s merge queue in the branch ruleset and select the checks your repository requires. These validations use GitHub-hosted runners.

## Test sharding

A workflow run’s **Test shards** tab uses JUnit durations from successful default-branch pushes of the same workflow over the prior 30 days. It estimates wall time for two to sixteen shards by putting longer tests into the least-loaded group. Download the plan and use it with `node scripts/select-test-shard.mjs plan.json inventory.json 1` in a CI matrix with the same number of shards. Generate `inventory.json` from the current test runner as an array of `{ "classname": "...", "name": "...", "selector": "..." }` entries. Use the raw JUnit class and test names and pass the resulting JSON selectors to the runner as separate arguments. Use a shared selector for cases that must run together, such as a file. Every current selector goes into exactly one shard. New tests use a median-duration estimate. Skip invoking the test runner for empty selector sets. The savings shown in the dashboard exclude startup and contention overhead.

## Runner autoscaling

Set `CI_AUTOSCALE` on the API to protected JSON such as `{"hourlyBudgetCents":80,"workerHourlyCents":{"11111111-1111-4111-8111-111111111111":40},"waitSeconds":120,"idleMinutes":20,"apply":false}`. Include hourly rates for enrolled workers in the same currency. The calculation covers listed workers, and only listed dedicated workers can be activated as spares. In automatic scheduling mode, open Planning to review the recommendation, pool cost and available CPU and memory forecasts. Set `apply` to true to enable changes. The controller can resume a healthy compatible spare for waiting work and park extras it activated after an idle period. A manual pause takes precedence until an operator resumes the worker. The budget covers configured schedulable and draining capacity. The VPS stays online and continues to incur its hosting cost while parked.

## Pull request previews

Give each allowlisted private repository its own Vercel project with password or team deployment protection enabled, an isolated preview environment and test data. Keep production credentials, production aliases and production data out of the preview project. Disable its independent GitHub automatic deployments so this control plane owns the lifecycle. Connect the repository to the project and give the control-plane API a Vercel token for that team using `VERCEL_PREVIEW_TOKEN`. Set protected `CI_PREVIEW` to JSON such as `{"teamId":"team_example","ttlHours":12,"repositories":{"123":{"name":"demo-preview","projectId":"prj_example"}}}`. Subscribe the GitHub App to pull request events with read access. The controller checks the Vercel project’s repository link and deployment protection before creating a preview.

Add the `ci-preview` label to an open, ready-for-review, same-repository pull request targeting the default branch and authored by a collaborator, member or owner. The repository Summary shows the build status and the link when ready. A new head replaces the deployment. Closing the pull request, removing the label or reaching the configured expiration deletes the deployment asynchronously. A closed or expired revision needs a new commit to deploy again. Keep the provider token available until managed previews have been cleaned up.

## Repository owner alerts

Set protected `CI_OWNER_ALERTS` on the API to a JSON map from numeric repository IDs to owning team, HTTPS webhook URL and signing secret. An entry has the form `{"123":{"team":"Platform","url":"https://alerts.example.com/ci","secret":"replace-with-at-least-32-random-characters"}}`.

Default-branch push failures on eligible private repositories open one alert per workflow and branch. Additional failures increase the count. A successful rerun or newer successful run sends a recovery with the accumulated failure count. Initial collection includes up to the previous hour, and subsequent collection uses a durable cursor. The receiver verifies `X-CI-Signature` against the raw body using HMAC SHA-256 over `<X-CI-Timestamp>.<body>`. Use the payload's stable `id` to deduplicate webhook retries. The repository Summary displays the owning team and incident history.

## Power enrolled Linode spares

Set `CI_LINODE_INSTANCES` to a JSON map of enrolled worker UUIDs to existing Linode instance IDs and `CI_LINODE_TOKEN` to a protected provider credential allowed to view and power those instances. Tag each intended Linode `ci-spare-<worker UUID>` as an independent identity check. Configure the worker as dedicated and include its rate in `CI_AUTOSCALE.workerHourlyCents`. Begin with advisory mode.

With apply enabled in automatic scheduling mode, sustained eligible demand can boot an enrolled offline spare under the existing capacity budget. The worker remains paused until a new verified heartbeat. After the autoscaler parks an idle spare, it can shut that instance down only after confirming the pause, lack of active runners or reservations, and absence of a switch. Active and failover targets are excluded. Pending power transitions block manual resume. The provider identity and actual status are checked before any command. Inspect the audit log for submitted power actions, provider acceptance, and confirmed state.

This feature manages the power of mapped instances. The optional managed lifecycle below handles creation and retirement for separately tracked instances. Linode may continue billing while an instance is powered off. The existing budget estimates schedulable capacity cost and does not cap the provider invoice.

## Create and retire managed Linode workers

Managed creation and retirement are opt-in. Use a dedicated Linode account
or an account and credential set isolated from existing workloads. Review a
private Linux image with SSH password login disabled and without CI secrets,
worker identity files, job data, or private SSH keys. Review the firewall
rules and outbound connectivity required by the worker before enabling them.
Use a Linode region and account that support legacy configuration interfaces
with encrypted disks. Disable account-wide automatic backups for this account
before using managed creation.

Set `CI_LINODE_PROVISION_TOKEN` as a protected API secret. The credential
needs access to read the designated account identity and settings, read the
reviewed image and firewall, and create, view, power and delete managed
Linodes. Use `account:read_only`, `images:read_only`,
`firewall:read_only` and `linodes:read_write` scopes and restrict grants to the
required resources where the provider supports it. Use a separate credential
for the existing spare power feature. Set `CI_LINODE_PROVISION` to one JSON
object with the following fields.

| Field                 | Value                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------- |
| `account`             | Linode account external UUID from the account API                                             |
| `region`, `type`      | Reviewed Linode region and instance type                                                      |
| `image`               | Reviewed private image ID in `private/123` form                                               |
| `firewall`            | Numeric ID of an enabled reviewed firewall with inbound policy `DROP`                         |
| `sshPublicKey`        | OpenSSH Ed25519 public key without a comment                                                  |
| `maximumWorkers`      | Maximum tracked instances and outstanding requests from 1 to 10                               |
| `maximumHourlyMicros` | Combined USD hourly compute ceiling in millionths of a dollar. Use `40000` for USD 0.04/hour. |

Add a new **dedicated** server entry. Open its **Configuration** tab, review
the plan, choose **Create Linode worker** and confirm the server name. The
controller commits an intent before requesting a billable offline VM, verifies
instance identity and the attached firewall, and boots the VM. The controller
uses the provider's advertised regional compute price and reserves an equal
share of the configured ceiling for each slot. This covers compute pricing
at admission. Provider invoices may also include traffic, storage, taxes, or
a later price change.

Once the provider reports **ready**, use a new one-time enrollment token
and the existing reviewed bootstrap command over a trusted SSH connection.
Confirm the host key through a trusted provider channel before connecting.
Review the worker readiness checklist before enabling scheduling. Enrollment
tokens, CI credentials and worker secrets stay outside provider metadata.
The provider requires a generated root password when creating from an image.
The controller discards it and grants SSH access through the reviewed public
key.

An unsubmitted request can be cancelled. If a create response is lost, the
controller searches for the exact operation label, verifies the ownership tag
and image, and never resubmits the create. If the controller cannot confirm
creation or deletion, the slot remains reserved. Investigate the instance
label and provider activity before reconciling that incident. The controller
does not adopt or delete arbitrary VM IDs. Keep operation labels and ownership
tags unchanged while the VM is controlled by the application.

To retire a managed VM, resolve active or fallback placement, drain the
worker and decommission its server entry. Choose **Retire Linode worker** and
confirm the name. The controller checks decommissioning, credentials,
switches, runner cleanup, reservations and instance ownership again. It
requests shutdown and deletes the VM and its disks only after the provider
reports it offline. Existing Linodes from the power-control configuration
are outside this lifecycle. Enrollment and direct lifecycle actions require administrator approval.
Verify this flow in a disposable provider account before production use.

## Provision a Linode from queue demand

Configure managed Linode creation and review a new dedicated server entry
before enabling demand-driven creation. Leave its enrollment token unused.
In the protected API environment, set `CI_LINODE_DEMAND` to a JSON object
with these fields.

| Field           | Value                                                                            |
| --------------- | -------------------------------------------------------------------------------- |
| `workerId`      | UUID of the newly added dedicated server entry                                   |
| `repositoryIds` | Allowlist of up to 20 immutable private GitHub repository IDs as decimal strings |
| `profile`       | Name of one reviewed, centrally approved runner profile                          |
| `architecture`  | Native architecture of the approved image, `amd64` or `arm64`                    |
| `image`         | Exact approved runner image digest installed on the private VM image             |

Include the worker UUID and its rate in `CI_AUTOSCALE.workerHourlyCents`.
The rate must cover the per-worker compute ceiling from the managed Linode
template, rounded up to whole cents. For example, a ceiling of 20,000
millionths of a dollar per worker requires a rate of at least 2 cents per
hour. Both the Linode slot ceiling and the autoscaler pool budget apply.

Start with `CI_AUTOSCALE.apply=false` and check **Planning → Runner
autoscaling** for a **Provision** recommendation. Setting `apply=true`
authorizes billing for the reviewed slot. The scheduler must be in automatic
mode with space under its global runner limit. The triggering job must be
past the existing waiting threshold, recently synchronized from GitHub,
eligible under the latest repository policy, unreserved, and compatible with both the reviewed profile and
worker assignment. Compatible existing capacity and affordable enrolled
spares take precedence. The controller does not open another automatic
slot while a managed VM is still being set up or awaiting enrollment.

Before submitting, the controller checks that the triggering job is still
eligible and that the advertised Linode plan fits the reviewed profile and
server reserves. A pause, GitHub backoff, closed job, policy change, or
changed template withholds new billing. Once a create is submitted, the
controller continues checking its provider outcome. Open the server's
**Configuration** tab to see the queue request and any blocker. Cancel a
request before submission to disarm that server entry. An existing or
cancelled lifecycle record cannot be automatically rearmed. Review a new
dedicated entry before authorizing another automatic creation.

When the VM is ready, complete the normal one-time bootstrap enrollment
and check worker readiness.

## Retire an idle queue-created Linode automatically

Set `CI_LINODE_RETIRE_IDLE_MINUTES` to an idle period from 30 to 10,080
minutes to authorize deletion of the reviewed, queue-created VM and its
disks. Leave it unset to use administrator-approved retirement. This
policy requires `CI_LINODE_DEMAND` to remain configured for the exact
worker and template and `CI_AUTOSCALE.apply=true`. Use it with disposable
workers whose disks hold only replaceable CI data.

The controller starts a drain only after the worker has served at least
one managed job, stayed idle for the configured period, and reported an
empty runner inventory. It requires automatic scheduling, fresh GitHub
inventory, an empty self-hosted queue for this installation, and no active
or fallback placement, switch, reservations, runners, or outstanding
provisioning and upgrade work on the worker. The controller then waits
for acknowledgement of its own drain command and a fresh heartbeat with
the local scheduling gate drained and no reported runners.

New queue work or a policy change before fencing cancels the automatic
drain. **Resume scheduling** also releases the application-owned drain.
Once fencing commits, the server is decommissioned and its credentials
are revoked. The controller rechecks provider ownership, shuts down the
VM, and deletes it after the provider reports it offline. If the policy or
scheduling is paused after fencing, the server stays decommissioned and
provider retirement waits. An administrator can restore the policy or
confirm **Retire Linode worker** to complete the operation. A slot remains
reserved when provider deletion cannot be confirmed.

The controller records deletion intent before sending the provider request.
If the reply is lost, it can release the slot once the reviewed Linode account
returns 404 for the exact VM and its Events API reports a completed
`linode_delete` event for the same ID and label after retirement intent.
The provisioning credential needs Events read access (`events:read_only`
for OAuth) for this recovery path. An accessible, matching completed event
is needed when a deletion reply is missing. The controller checks the
latest three pages of filtered events and records the matching event ID
in the audit log. Review the provider operation when those reads cannot
confirm the deletion.

## Enroll a managed Linode over SSH

This optional path uses the same scoped, 15-minute one-time enrollment
token as the interactive bootstrap. A worker must be dedicated, previously
unenrolled and recorded as ready under the current managed Linode template.
Prepare a disposable worker image specifically for this path before enabling
it. Generate unique Ed25519 SSH host keys on first boot. You can pin the key
for an individual Linode or configure an independently managed SSH host
certificate authority (CA). For a per-VM pin, obtain the key through a
trusted provider console or provisioning process. An unauthenticated
`ssh-keyscan` result provides no evidence of host identity.

On the **reviewed image**, prepare the following files as root. Use a
dedicated Ed25519 enrollment key, separate from the operator key configured
in `CI_LINODE_PROVISION.sshPublicKey`. Give its public key only the following
restricted entry in root's `authorized_keys`, and restrict ingress to the
control plane in the reviewed firewall.

```text
restrict,command="/usr/local/sbin/self-hosted-ci-managed-enroll" ssh-ed25519 ENROLLMENT_PUBLIC_KEY_BASE64
```

Install `scripts/enroll-managed-worker.sh` as the root-owned executable at
`/usr/local/sbin/self-hosted-ci-managed-enroll`. Prepare the root-owned
`/etc/self-hosted-ci-managed-enrollment` directory with mode `0700` and these
regular files with mode `0600`.

| File            | Contents                                                              |
| --------------- | --------------------------------------------------------------------- |
| `api-origin`    | Reviewed HTTPS origin of the control plane                            |
| `install-mode`  | `reuse-existing-runtime` or `fresh-install` for a fresh host          |
| `config.yaml`   | Reviewed dedicated worker configuration and immutable runner profiles |
| `source.tar.gz` | Reviewed repository source archive with one top-level directory       |
| `source.sha256` | Independently verified SHA-256 of that archive, in lowercase hex      |

The forced command verifies the archive before passing the token to the
existing installer. Prepare the image without an enrolled identity, shared
SSH host keys, or CI credentials. Keep the wrapper, source archive and
configuration under root ownership and outside runner mounts.

The API Dockerfile and default Dokploy Nixpacks build include OpenSSH.
On the **control plane**, mount the enrollment private key read-only, owned by
the API process and readable only by that account. Set
`CI_LINODE_ENROLLMENT_SSH` to a protected JSON object with these values.

| Field          | Contents                                                       |
| -------------- | -------------------------------------------------------------- |
| `workerId`     | Exact dedicated server UUID in the control plane               |
| `instanceId`   | Numeric Linode ID from the managed worker record               |
| `address`      | Reviewed public IPv4 address currently assigned to that Linode |
| `hostKey`      | Exact independently verified `ssh-ed25519 BASE64` host key     |
| `publicKey`    | Separate `ssh-ed25519 BASE64` enrollment public key            |
| `identityFile` | Absolute path to the mounted enrollment private key            |

### Use a host certificate authority

Keep `workerId`, `publicKey` and `identityFile`, and replace `hostKey` with
`hostCaKey`, the issuer's `ssh-ed25519 BASE64` public key. Keep the CA signing
key with the issuer and separate from both SSH login keys. In this mode,
`instanceId` and `address` are optional restrictions. The controller uses
the current managed instance ID and requires exactly one public IPv4
address unless you specify an address assigned to the instance.

The issuer must authenticate the instance and its unique host public key
before signing a short-lived Ed25519 **host** certificate. Configure sshd
to serve the certificate using `HostCertificate`. Its only principal must
be `ci-linode-<lowercase-worker-uuid>-<numeric-instance-id>`. Certificate
issuance and delivery are the responsibility of the trusted provisioning
system. The Linode API checks establish provider ownership and address
assignment. The signed certificate establishes SSH host identity.

Use a reviewed worker image containing the current forced command. The
controller checks certificate trust and runs the archive-validation command
without a token. It waits for that check to succeed before replacing any
existing token or recording a submission. Every subsequent enrollment SSH
connection independently verifies the certificate, including its exact
principal.

After the configuration is present, the controller verifies the current
provider account, instance ownership, public address and firewall. It
replaces any earlier unused enrollment tokens, commits a single attempt,
and sends the new token only on SSH stdin after strict host-key verification.
A running worker heartbeat confirms completion. Inspect **Servers →
Configuration → Managed enrollment** for the result. A failed or interrupted
attempt is kept on record and the controller never submits another attempt
for that worker. Inspect the worker before using the existing manual
enrollment flow. If the token was redeemed before the installer stopped,
repair the existing identity and services instead of re-enrolling. This
feature requires a live staging trial of the reviewed image and the host
identity verification process.
