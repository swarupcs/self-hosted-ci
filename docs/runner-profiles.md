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

Replace the image placeholder with a real reviewed digest. The backend validates digest syntax. The worker must have the identical image/profile locally approved, and the broker verifies actual Linux/native architecture, user 1000:1000 and absence of image-declared volumes. Central configuration cannot replace broker enforcement. A profile update currently requires a reviewed local YAML change and controlled broker/agent upgrade; dashboard-to-broker configuration promotion is not yet implemented.

Workspaces retain the existing bounded tmpfs strategy. Workspace writes and browser downloads count toward memory. `diskGb` is a conservative scheduling reservation, not a writable overlay disk quota. `workspace_mb` must leave 25% of memory available. Do not create shared writable caches. Keep GitHub cache keys architecture-, runtime- and lockfile-aware.
