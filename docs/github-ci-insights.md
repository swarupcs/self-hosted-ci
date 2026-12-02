# GitHub CI insights

- [x] Surface blocked jobs in GitHub Checks.
- [x] Inspect proposed workflow changes before merging.
- [x] Compare run timings, cache outcomes, and workflow steps with `main`.
- [x] Correlate job, worker, and configuration events in an incident timeline.
- [x] Verify signed release artifact evidence before promotion.
- [x] Add automated coverage for the five features. See [PR #21](https://github.com/swarupcs/self-hosted-ci/pull/21/checks) for validation status.

## Blocked job checks

Set `BLOCKED_CHECKS_REPOS` to the numeric IDs of the private repositories that should publish queue updates. Set `APP_URL` and grant the GitHub App **Checks write**. The manager reconciles checks every minute. Checks are informational and use a neutral conclusion. They contain a short reason and a link to the job. They omit worker names and raw scheduler records.

## Workflow preflight

Open a repository’s **Runner routing** tab and enter a PR number. For automatic reports, subscribe the GitHub App to `pull_request` events and set `WORKFLOW_PREFLIGHT_REPOS` to an allowlist of private repository IDs. The App needs Pull requests read and Contents read. Preflight reads the changed workflow YAML at the pinned head commit and compares runner labels, images, and routing against current inventory. Fork commits that the installation cannot read and reports that hit a scan limit appear as partial. The scanner inspects up to 100 changed paths and 12 workflow files. The results are advisory.

## Regression reports

Open a workflow run’s **Regression report** tab. It compares the latest attempt to up to ten successful push runs of the same workflow on `main` from the preceding 30 days. Build wall time spans the first observed start and last completion. The report identifies slower steps with unambiguous job and step names. Cache collection scans a sample of GitHub Actions job logs using Actions read permission. Log-reported hit rates include sample coverage and can be unavailable when cache markers or logs are missing.

## Incident timelines

Open **Incident timeline** from a job or select a recent failure under **Monitoring → Incidents**. The timeline combines the job attempt, its runner lifecycle, related worker telemetry, and relevant configuration changes in chronological order. It shows up to 250 retained events in a window of up to 72 hours. A nearby event provides context and does not establish cause.

## Release verification

Set `RELEASE_ATTESTATION_PUBLIC_KEY_FILE` to the absolute path of a trusted Ed25519 public key in PEM format. Keep the signing key in the release signing environment. The GitHub App needs Actions read and repository access. A candidate must be the latest successful attempt from the repository’s default branch in a trusted, enabled private repository. Collect its build provenance on a completed job before opening **Release verification** on the run.

Sign the exact UTF-8 JSON array displayed by the dashboard, with no trailing newline. It contains the format identifier, repository ID, run ID, attempt number, source SHA, artifact ID, and archive SHA-256. Send the Ed25519 signature as unpadded base64url. For example, save the exact array as `statement.json` and sign it outside the manager.

```sh
openssl pkeyutl -sign -rawin -inkey release-private.pem -in statement.json |
  openssl base64 -A | tr '+/' '-_' | tr -d '='
```

Verification checks the signature, the current GitHub artifact metadata, and the SHA-256 of the downloaded archive. Downloads are capped at 256 MiB. Promotion requires recent administrator authentication and rechecks the artifact, key, and run attempt. The recorded promotion is an audited decision inside Self-Hosted CI. Creating a GitHub draft release remains a separate step.

## Upload a promoted archive to a GitHub draft release

Enable `RELEASE_PUBLISH_REPOS` with a comma-separated list of private repository IDs and grant the GitHub App repository Contents write access. In GitHub, create the version tag directly at the verified source commit and create a draft release targeting that exact commit and tag. In **Release verification**, record promotion, then enter the numeric release ID through **Upload to draft release**. The API rechecks the signature, trusted run, repository, reference, and download digest before uploading. Uploads are limited to 64 MiB. A matching existing asset can be accepted on retry and a conflicting digest blocks replacement. Review the draft assets before publication.

## Publish a reviewed GitHub release

Set `RELEASE_FINALIZE_REPOS` to the private repository IDs where administrators may publish directly from CI. The same IDs must also appear in `RELEASE_PUBLISH_REPOS`. Open **Review draft release**, enter the release ID, and review its tag, commit, notes, prerelease status, and asset digests. Type the exact version tag to confirm publication.

Every attached asset must have been uploaded and promoted from the same workflow attempt. The API rejects extra assets, moved tags, changed notes or release content, and proofs signed with an inactive key. It records the reviewed intent before calling GitHub. Retrying the same review can confirm publication if GitHub accepted the request before the response was lost. Protect release tags and limit concurrent GitHub release editors during publication. GitHub-side editors can still change a draft independently.

## Publish to a private OCI registry

Using a trusted HTTPS registry that supports OCI Distribution uploads by digest, configure:

- `RELEASE_REGISTRY_REPOS` with the private repository IDs allowed to publish.
- `RELEASE_REGISTRY_ORIGIN` with the exact registry origin, such as `https://registry.example.com`.
- `RELEASE_REGISTRY_NAMESPACE` with a dedicated namespace, such as `ci-artifacts`.
- `RELEASE_REGISTRY_AUTHORIZATION` with a protected namespace-scoped `Basic` or pre-issued `Bearer` authorization value. Use a registry that accepts this credential directly.

After recording promotion, choose **Publish to OCI registry**. The controller downloads and verifies the archive again and publishes the ZIP as an OCI artifact without extracting it. It returns an immutable OCI reference under the configured namespace and repository ID. The registry must confirm each stored digest. Retrying the upload for the same archive and commit returns the same manifest digest. The upload limit is 64 MiB.
