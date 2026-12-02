# Runner profiles

Existing light, Node, Express, Next.js, Playwright and monorepo profiles remain available through reviewed worker YAML. Add one central profile for each supported architecture, using the same label name. Example through Runner profiles → Add profile:

```json
{
  "name": "node",
  "architecture": "arm64",
  "image": "ghcr.io/OWNER/runner@sha256:REVIEWED_64_HEX_DIGEST",
  "cpu": 1.5,
  "memoryMb": 2048,
  "diskGb": 8,
  "timeoutMinutes": 30,
  "approved": true
}
```

Replace the image placeholder with a real reviewed digest. The backend validates digest syntax. The worker must have the identical image/profile locally approved, and the broker verifies actual Linux/native architecture, user 1000:1000 and absence of image-declared volumes. Central configuration cannot replace broker enforcement. The signed configuration action can deploy reviewed centrally approved profiles to configured workers. The broker rejects changes beyond its root-approved local safety envelope.

Workspaces retain the existing bounded tmpfs strategy. Workspace writes and browser downloads count toward memory. `diskGb` is a conservative scheduling reservation, not a writable overlay disk quota. `workspace_mb` must leave 25% of memory available. Do not create shared writable caches. Keep GitHub cache keys architecture-, runtime- and lockfile-aware.

## Seeding the reviewed AMD64 profiles

The scheduler only uses profiles stored in the database. A worker can verify an image locally while the switch preview still reports "No approved runner profiles", because the two lists are separate. `pnpm seed:profiles` adds the reviewed AMD64 profiles from `config/config.example.yaml` (`monorepo`, `node`, `playwright`, and `light`, `express`, `nextjs` when the worker approves them). It reads `DATABASE_URL` from `apps/api/.env`.

Open **Servers → worker → Health** for the readiness checklist. It shows worker health, the active-server assignment, the global pause, and each approved native profile's exact image match against the worker's latest report. When a reviewed AMD64 seed profile is missing from the database and its image is verified, the checklist links to the seed dry run. That dry run checks local profile settings as well as the verified image. Scheduling still checks repository policy, job labels, and available capacity.

1. Copy only the `profiles:` block from the worker's `/etc/self-hosted-ci/config.yaml` into a local file outside the repository.
2. Dry run (writes nothing):

   ```bash
   pnpm seed:profiles --worker-config /path/to/worker-profiles.yaml --server <enrolled server name>
   ```

3. Apply with `--apply` added. Applying requires both options.

A profile is inserted, approved, only when the worker's local profile has the same image, memory and disk, and CPU and timeout at or above the seed values, and when the named server reports the image as verified. Existing rows are never changed: a matching row is preserved, and a row that differs in image, resources, timeout or approval is reported as a conflict for review. Inserts run in one transaction and are audited as `profile.seeded`; reruns insert nothing. The command exits with status 2 when a required profile is skipped or conflicted.

## Import profiles from an enrolled worker

Deploy the new API and then upgrade the agent. An updated agent negotiates the report before sending profiles from its own broker. Open **Servers → worker → Health** to review names, CPU, memory, disk, timeouts, architecture, and immutable image digests. Approve missing profiles individually. The API requires current verification and recent administrator authentication, rechecks the reviewed snapshot, and reports existing differences for review. Approval adds a central row and preserves existing rows and the broker's local policy. Admission still enforces placement, resource, and isolation limits. Use **Configuration → Deploy signed policy** on a drained worker with the existing policy signing and trust configured. Changes outside the broker’s root-approved envelope require a reviewed worker configuration change.
