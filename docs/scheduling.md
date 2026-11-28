# Scheduling

PostgreSQL is the only scheduling authority. One API replica at a time holds the scheduler advisory lock; other replicas serve requests only. Workers never schedule; they re-verify capacity locally and may refuse.

## Modes

| Mode               | Behaviour                                                                                                                                                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `single` (default) | Every eligible job uses the active server. Repository assignments cannot override it. With failover enabled, the fallback server is used only while the active server is unhealthy.                                                                                                  |
| `automatic`        | Any healthy compatible server, ordered by priority (lower first) then current load. Repository `dedicated`/`pool` assignments narrow the set; `preferred` moves a server first.                                                                                                      |
| `repository`       | Each repository's assignment decides: `global` (active server), `preferred` (server, then active), `dedicated` (only that server), `pool` (listed servers by priority/load), `architecture` (any server matching allowed architectures). An optional `fallbackServerId` is appended. |

Automatic failover is off by default. If no server qualifies, the job stays queued and the reason is shown; work is never sent to GitHub-hosted runners.

## Precedence

1. Global pause stops all new provisioning.
2. Server health (fresh heartbeat within `AGENT_OFFLINE_THRESHOLD_SECONDS`, verified runtime, valid credential), state (`active`/`standby` only) and architecture gate every candidate.
3. Single-active mode uses only the active (or failover) server.
4. Repository assignment applies in `repository` and `automatic` modes.
5. Global, per-server and per-repository concurrency are checked inside one transaction.
6. The worker re-checks capacity and its local scheduling gate before starting a runner.

## Repository policy

```json
{
  "trusted": true,
  "enabled": true,
  "paused": false,
  "branches": ["main"],
  "events": ["push", "workflow_dispatch"],
  "assignment": "global",
  "serverId": null,
  "serverIds": [],
  "fallbackServerId": null,
  "architectures": ["amd64", "arm64"],
  "maximum": 1,
  "profile": null,
  "timeoutMinutes": null
}
```

A legacy policy with only `serverId` is treated as `dedicated`.

## Waiting reasons and fairness

Every queued job gets a recorded reason (paused, untrusted, branch/event not allowed, fork, no matching profile, no healthy server, capacity, backoff, fair share). Jobs with no approved profile for their labels, or queued longer than `maxQueueAgeHours`, are marked unschedulable. Repositories are served least-recently-served first, one runner per repository per tick while others wait.

GitHub assigns any queued compatible job to a JIT runner; the platform tracks the intended job and the actual assignment separately and reconciles them.
