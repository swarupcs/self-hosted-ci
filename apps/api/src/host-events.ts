import type { HostResources } from "@self-hosted-ci/shared";

type Event =
  | "worker.host-reboot"
  | "worker.host-oom"
  | "worker.host-disk-low"
  | "worker.host-disk-recovered";
type HostHealth = {
  diskConstrained?: boolean;
  diskChangedAt?: number;
  lastOomAt?: number;
  lastRebootAt?: number;
};

export function hostTransitions(
  current: HostResources,
  previous: HostResources | undefined,
  last: HostHealth = {},
) {
  const events: Event[] = [];
  const state = { ...last };
  const rebooted =
    previous?.bootTime &&
    current.bootTime &&
    current.bootTime > previous.bootTime;
  if (rebooted && current.sampledAt - (last.lastRebootAt ?? 0) > 300_000) {
    state.lastRebootAt = current.sampledAt;
    events.push("worker.host-reboot");
  }
  if (
    previous?.bootTime &&
    previous.bootTime === current.bootTime &&
    current.oomKills != null &&
    previous.oomKills != null &&
    current.oomKills > previous.oomKills &&
    current.sampledAt - (last.lastOomAt ?? 0) > 300_000
  ) {
    state.lastOomAt = current.sampledAt;
    events.push("worker.host-oom");
  }
  const disk = current.disk;
  if (disk && current.sampledAt - (last.diskChangedAt ?? 0) > 300_000) {
    const blocks = disk.total ? disk.available / disk.total : 1;
    const inodes = disk.inodes ? disk.freeInodes / disk.inodes : 1;
    if (!last.diskConstrained && (blocks < 0.05 || inodes < 0.02)) {
      state.diskConstrained = true;
      state.diskChangedAt = current.sampledAt;
      events.push("worker.host-disk-low");
    } else if (last.diskConstrained && blocks >= 0.07 && inodes >= 0.03) {
      state.diskConstrained = false;
      state.diskChangedAt = current.sampledAt;
      events.push("worker.host-disk-recovered");
    }
  }
  return { events, state };
}
