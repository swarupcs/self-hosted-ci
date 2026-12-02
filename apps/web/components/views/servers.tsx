"use client";
import { useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, request } from "../../lib/api";
import {
  Badge,
  Confirm,
  Editor,
  Empty,
  Failure,
  KeyValues,
  Loading,
  MoreActions,
  Stat,
  Tabs,
  keepOpen,
  timeAgo,
  useSettingTarget,
  value,
} from "../ui";

const Chart = dynamic(() => import("../chart"), {
  ssr: false,
  loading: () => <p className="muted">Loading chart…</p>,
});

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
const pressurePercent = (n?: number) => (n == null ? null : `${n.toFixed(2)}%`);

function HostResourceSummary({
  current,
}: {
  current?: {
    stale: boolean;
    sample: {
      sampledAt: number;
      bootTime?: number;
      logicalCpus: number;
      load: number[];
      ioWaitPercent?: number;
      memory: {
        total: number;
        available: number;
        cached: number;
        buffers: number;
        reclaimable: number;
      };
      swap: {
        total: number;
        free: number;
        inPagesPerSecond?: number;
        outPagesPerSecond?: number;
      };
      disk?: {
        total: number;
        available: number;
        inodes: number;
        freeInodes: number;
      };
      pressure: { cpu?: number; memory?: number; io?: number };
      network?: { receiveBytesPerSecond?: number; sendBytesPerSecond?: number };
      oomKills?: number;
    };
  };
}) {
  if (!current)
    return (
      <p className="muted">
        Host measurements are unavailable for this worker.
      </p>
    );
  const { sample, stale } = current;
  const { memory, swap, disk, network } = sample;
  const swapActivity =
    swap.inPagesPerSecond !== undefined && swap.outPagesPerSecond !== undefined
      ? `${swap.inPagesPerSecond.toFixed(1)} in / ${swap.outPagesPerSecond.toFixed(1)} out pages/s`
      : null;
  const net =
    network?.receiveBytesPerSecond !== undefined &&
    network.sendBytesPerSecond !== undefined
      ? `${Math.round(network.receiveBytesPerSecond / 1024)} received / ${Math.round(network.sendBytesPerSecond / 1024)} sent KiB/s`
      : null;
  return (
    <section>
      <h3>Host resources</h3>
      <p className="muted">
        {stale ? "Stale measurement" : "Last measured"} ·{" "}
        {new Date(sample.sampledAt).toLocaleString()}
      </p>
      <KeyValues
        entries={[
          ["Logical CPUs", sample.logicalCpus],
          [
            "Load averages (1, 5, 15 minutes)",
            sample.load.map((n) => n.toFixed(2)).join(" / "),
          ],
          ["CPU I/O wait", pressurePercent(sample.ioWaitPercent)],
          ["CPU pressure (10 seconds)", pressurePercent(sample.pressure.cpu)],
          [
            "Available physical memory",
            `${gib(memory.available)} of ${gib(memory.total)}`,
          ],
          [
            "Cached / buffers / reclaimable",
            [memory.cached, memory.buffers, memory.reclaimable]
              .map(gib)
              .join(" / "),
          ],
          [
            "Memory pressure (10 seconds)",
            pressurePercent(sample.pressure.memory),
          ],
          ["Swap used", `${gib(swap.total - swap.free)} of ${gib(swap.total)}`],
          ["Swap activity", swapActivity],
          [
            "Available on agent state filesystem",
            disk ? `${gib(disk.available)} of ${gib(disk.total)}` : null,
          ],
          [
            "Free inodes on agent state filesystem",
            disk?.inodes ? disk.freeInodes.toLocaleString() : null,
          ],
          ["I/O pressure (10 seconds)", pressurePercent(sample.pressure.io)],
          ["Network activity (excludes loopback)", net],
          ["OOM kills since boot", sample.oomKills],
          [
            "Last boot",
            sample.bootTime ? new Date(sample.bootTime).toLocaleString() : null,
          ],
        ]}
      />
    </section>
  );
}
const networkInputLabels = {
  firewall: "Firewall rules",
  routes: "Routes",
  addresses: "Addresses",
  dns: "DNS",
};

const hostEventNames = {
  "worker.host-reboot": "Worker reboot observed",
  "worker.host-oom": "Host OOM kill observed",
  "worker.host-disk-low": "Low space or inodes on the agent state filesystem",
  "worker.host-disk-recovered": "Agent state filesystem recovered",
};

function MaintenancePreview({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const preview = useQuery({
    queryKey: ["server-maintenance-preview", id],
    queryFn: () =>
      request<{
        diskConstrained: boolean | null;
        runtimeStorage?: {
          totalBytes: number;
          availableBytes: number;
          totalInodes: number;
          freeInodes: number;
          observedAt: number;
        } | null;
        managedRunners: {
          name: string;
          state: string;
          reserved: boolean;
          disk_gb: number;
        }[];
        hostEvents: {
          id: string;
          type: keyof typeof hostEventNames;
          created_at: string;
        }[];
      }>(`servers/${id}/maintenance-preview`),
    enabled: open,
    refetchInterval: open ? 30_000 : false,
  });
  const storage = useQuery({
    queryKey: ["build-cache-storage"],
    queryFn: () =>
      request<{
        configured: boolean;
        storedBytes: string;
        reservedBytes: string;
        quotaBytes: number;
        expiredEntries: string;
        filesystem: { availableBytes: string } | null;
      }>("build-cache/storage"),
    enabled: open,
  });
  const runtimeStorage = preview.data?.runtimeStorage;
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Maintenance preview</summary>
      {preview.isLoading && <Loading />}
      {preview.error && (
        <Failure error={preview.error} retry={() => preview.refetch()} />
      )}
      {preview.data && (
        <>
          <h3>Rootless runtime filesystem</h3>
          {runtimeStorage ? (
            <p>
              {gib(runtimeStorage.availableBytes)} of{" "}
              {gib(runtimeStorage.totalBytes)} available ·{" "}
              {runtimeStorage.freeInodes.toLocaleString()} free inodes ·
              observed{" "}
              {timeAgo(new Date(runtimeStorage.observedAt).toISOString())}
            </p>
          ) : (
            <p>Runtime filesystem measurements are unavailable.</p>
          )}
          {storage.data?.configured && (
            <>
              <h3>Control plane build cache</h3>
              <p>
                {gib(Number(storage.data.storedBytes))} stored ·{" "}
                {gib(Number(storage.data.reservedBytes))} reserved ·{" "}
                {gib(storage.data.quotaBytes)} quota
              </p>
              {storage.data.filesystem && (
                <p>
                  {gib(Number(storage.data.filesystem.availableBytes))}{" "}
                  available on the cache filesystem
                </p>
              )}
              <p>
                {storage.data.expiredEntries} expired entries without active
                transfers
              </p>
              <Confirm
                label="Trim expired build cache"
                detail="Evict up to 32 expired cache entries across repositories. Active transfers are preserved."
                run={async () => {
                  await request("build-cache/storage/trim", "POST", {
                    confirmed: true,
                  });
                  await storage.refetch();
                }}
              />
            </>
          )}
          <h3>Managed runner records</h3>
          <p className="muted">
            Reservations stay held until cleanup is confirmed locally and on
            GitHub. Disk values are requested allocations.
          </p>
          {preview.data.managedRunners.length ? (
            <ul className="list">
              {preview.data.managedRunners.map((runner) => (
                <li key={runner.name}>
                  <Link href={`/runners/${encodeURIComponent(runner.name)}`}>
                    {runner.name}
                  </Link>{" "}
                  <Badge value={runner.state} />
                  {" · "}
                  {runner.disk_gb} GiB requested
                  {runner.reserved ? " · reserved" : ""}
                </li>
              ))}
            </ul>
          ) : (
            <p>No unresolved managed runner records.</p>
          )}
          <h3>Host health history</h3>
          {preview.data.diskConstrained && (
            <p>The last reported state filesystem is constrained.</p>
          )}
          {preview.data.hostEvents.length ? (
            <ul className="list">
              {preview.data.hostEvents.map((event) => (
                <li key={event.id}>
                  {hostEventNames[event.type]} · {timeAgo(event.created_at)}
                </li>
              ))}
            </ul>
          ) : (
            <p>No health transitions recorded.</p>
          )}
        </>
      )}
    </details>
  );
}

function networkInputNames(inputs: string[]) {
  return Object.entries(networkInputLabels)
    .filter(([input]) => inputs.includes(input))
    .map(([, label]) => label)
    .join(", ");
}

const lifecycle: [string, string, string, boolean?][] = [
  [
    "pause",
    "Pause scheduling",
    "Stop new runners on this server. Running jobs continue.",
  ],
  ["resume", "Resume", "Allow this server to receive new runners again."],
  [
    "drain",
    "Drain",
    "Stop new work, let running jobs finish and reconcile idle runners.",
  ],
  [
    "maintenance",
    "Maintenance mode",
    "Stop new work for maintenance. Running jobs continue.",
  ],
  ["leave-maintenance", "Leave maintenance", "Return the server to service."],
  [
    "diagnostics",
    "Run diagnostics",
    "Ask the worker to run runtime and isolation diagnostics.",
  ],
  [
    "verify-images",
    "Verify images",
    "Ask the worker to verify approved runner images.",
  ],
  [
    "reconcile",
    "Reconcile",
    "Ask the worker to reconcile local runners with the control plane.",
  ],
  [
    "rotate-credentials",
    "Rotate credentials",
    "The worker rotates its credential on its next heartbeat. Requires recent authentication.",
    true,
  ],
  [
    "revoke",
    "Revoke access",
    "Immediately invalidate this worker's credentials. Running jobs are not stopped by revocation; reconcile them separately.",
    true,
  ],
  [
    "decommission",
    "Decommission",
    "Retire this server permanently after cleanup has been confirmed.",
    true,
  ],
];
const allowed: Record<string, string[]> = {
  active: ["pause", "drain", "maintenance"],
  standby: ["pause", "drain", "maintenance", "decommission"],
  paused: ["resume", "drain", "maintenance", "decommission"],
  draining: ["resume", "maintenance"],
  maintenance: ["leave-maintenance", "decommission"],
  revoked: ["decommission"],
};
function ServerActions({ server }: { server: any }) {
  const actions = lifecycle.filter(([key]) => {
    if (["revoked", "decommissioned"].includes(server.state))
      return key === "decommission" && server.state === "revoked";
    if (["diagnostics", "verify-images", "reconcile"].includes(key))
      return !!server.credential_expires_at;
    if (key === "rotate-credentials" || key === "revoke")
      return !!server.credential_expires_at;
    return allowed[server.state]?.includes(key);
  });
  const common = new Set([
    "pause",
    "resume",
    "drain",
    "maintenance",
    "leave-maintenance",
  ]);
  const actionButton = ([
    key,
    label,
    detail,
    danger,
  ]: (typeof lifecycle)[number]) => (
    <Confirm
      key={key}
      label={label}
      detail={detail}
      danger={danger}
      confirmText={
        key === "decommission" || key === "revoke" ? server.name : undefined
      }
      run={() =>
        request(`servers/${server.id}/action`, "POST", { action: key })
      }
    />
  );
  const more = actions.filter(([key]) => !common.has(key));
  return (
    <>
      <div className="actions">
        {server.state !== "active" &&
          !["revoked", "decommissioned"].includes(server.state) &&
          server.credential_expires_at && <SwitchDialog server={server} />}
        <Editor
          label="Edit server"
          reviewChanges
          title="Server configuration"
          initial={{
            name: server.name,
            provider: server.provider ?? null,
            priority: server.priority ?? 100,
            configuration: server.configuration,
          }}
          submit={(v) => request(`servers/${server.id}`, "PATCH", v)}
        />
        {actions.filter(([key]) => common.has(key)).map(actionButton)}
        {!server.credential_expires_at &&
          !["revoked", "decommissioned"].includes(server.state) && (
            <RenewEnrollment server={server} />
          )}
      </div>
      {!!more.length && (
        <details className="secondary-actions">
          <summary>More server actions</summary>
          <div className="actions">{more.map(actionButton)}</div>
        </details>
      )}
    </>
  );
}
type WorkerEnrollment = { enrollmentToken: string; command?: string };

function RenewEnrollment({ server }: { server: any }) {
  const [enrollment, setEnrollment] = useState<WorkerEnrollment | null>(null);
  return (
    <>
      <Confirm
        label="New enrollment token"
        detail="Invalidate any previous token and create a new 15-minute single-use token."
        run={async () =>
          setEnrollment(
            await request(`servers/${server.id}/enrollment`, "POST", {}),
          )
        }
      />
      {enrollment && (
        <EnrollmentNotice
          enrollment={enrollment}
          onDismiss={() => setEnrollment(null)}
        />
      )}
    </>
  );
}
export function EnrollmentNotice({
  enrollment,
  onDismiss,
}: {
  enrollment: WorkerEnrollment;
  onDismiss: () => void;
}) {
  const token = enrollment.enrollmentToken;
  const command =
    enrollment.command ??
    `sudo bash scripts/install-agent.sh --api-url ${api} --config /root/worker.yaml --reuse-existing-runtime`;
  return (
    <div className="notice">
      <h3>Enrollment token — shown once</h3>
      <p>
        Expires in 15 minutes and works once. Store it in a private file on the
        VPS; never pass it as a command argument.
      </p>
      <code className="secret">{token}</code>
      <button
        onClick={() =>
          void navigator.clipboard
            ?.writeText(token)
            .then(() => toast.success("Token copied"))
        }
      >
        Copy token
      </button>
      <pre>{command}</pre>
      <button
        onClick={() =>
          void navigator.clipboard
            ?.writeText(command)
            .then(() => toast.success("Command copied"))
        }
      >
        Copy installation command
      </button>
      <p className="muted">
        {enrollment.command
          ? "The command verifies the pinned source archive and asks for the token in a hidden prompt."
          : "Run from a reviewed, checksum-verified release after preparing the worker configuration."}
      </p>
      <button onClick={onDismiss}>Dismiss token</button>
    </div>
  );
}
export function AddServer() {
  const [result, setResult] = useState<any>(null);
  return (
    <>
      <Editor
        title="Add server"
        primary
        label="Add server"
        description="Shared mode reserves capacity for production workloads on the same host. Dedicated mode is for CI-only servers."
        initial={{ name: "", mode: "shared", provider: null, priority: 100 }}
        submit={async (v) => {
          const r = await request("servers", "POST", v);
          setResult(r);
          return r;
        }}
      />
      {result && (
        <EnrollmentNotice
          enrollment={result}
          onDismiss={() => setResult(null)}
        />
      )}
    </>
  );
}
/** Switch preview, confirmation and drain progress for moving the active execution server. */
export function SwitchDialog({ server }: { server: any }) {
  const [open, setOpen] = useState(false),
    [accepted, setAccepted] = useState(false),
    [timeout, setTimeoutMinutes] = useState(30),
    [busy, setBusy] = useState(false),
    [operation, setOperation] = useState<string | null>(null);
  const client = useQueryClient();
  const preview = useQuery({
    queryKey: ["switch-preview", server.id],
    queryFn: () => request(`servers/${server.id}/switch-preview`),
    enabled: open && !operation,
  });
  const p = preview.data;
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (!v) setOperation(null);
      }}
    >
      <Dialog.Trigger asChild>
        <button className="primary">Switch active VPS</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="dialog wide" onInteractOutside={keepOpen}>
          <Dialog.Title>Switch active VPS to {server.name}</Dialog.Title>
          <Dialog.Description>
            New work moves to the target after the current server drains.
            Running jobs are never migrated.
          </Dialog.Description>
          {(operation || !preview.data) && (
            <Dialog.Close asChild>
              <button type="button">Close</button>
            </Dialog.Close>
          )}
          {operation ? (
            <SwitchProgress id={operation} />
          ) : preview.isLoading || (!preview.data && !preview.error) ? (
            <Loading label="Analyzing switch" />
          ) : preview.error ? (
            <Failure error={preview.error} retry={() => preview.refetch()} />
          ) : (
            <>
              <KeyValues
                entries={[
                  ["Current active", p.source ? p.source.name : "None"],
                  [
                    "Target",
                    `${p.target.name} (${p.target.capabilities?.architecture ?? "unknown"})`,
                  ],
                  [
                    "Source workload",
                    p.sourceWorkload
                      ? `${p.sourceWorkload.running} running · ${p.sourceWorkload.idle} idle · ${p.sourceWorkload.provisioning} provisioning · ${p.sourceWorkload.cleanup} cleaning up`
                      : "None",
                  ],
                  [
                    "Source reachable",
                    p.sourceReachable
                      ? "Yes"
                      : "No — cleanup cannot be confirmed",
                  ],
                  [
                    "Approved target profiles",
                    p.profiles.map((x: any) => x.name).join(", ") || "None",
                  ],
                ]}
              />
              {p.blockers.length > 0 && (
                <div className="notice error">
                  <strong>Target is not ready</strong>
                  <ul>
                    {p.blockers.map((b: string) => (
                      <li key={b}>{b}</li>
                    ))}
                  </ul>
                </div>
              )}
              {p.incompatibleJobs.length > 0 && (
                <div className="notice">
                  <p>
                    {p.incompatibleJobs.length} queued job(s) cannot run on this
                    target:
                  </p>
                  <ul>
                    {p.incompatibleJobs.slice(0, 20).map((j: any) => (
                      <li key={j.id}>
                        {j.repository}: {j.reason}
                      </li>
                    ))}
                  </ul>
                  <label className="check-field">
                    <input
                      type="checkbox"
                      checked={accepted}
                      onChange={(e) => setAccepted(e.target.checked)}
                    />
                    Leave incompatible jobs queued
                  </label>
                </div>
              )}
              <p className="muted">{p.warning}</p>
              <label>
                Drain timeout (minutes)
                <input
                  type="number"
                  min={5}
                  max={720}
                  value={timeout}
                  onChange={(e) => setTimeoutMinutes(Number(e.target.value))}
                />
              </label>
              <div className="actions">
                <Dialog.Close asChild>
                  <button>Cancel</button>
                </Dialog.Close>
                <button
                  className="primary"
                  disabled={
                    busy ||
                    !p.canActivate ||
                    (p.incompatibleJobs.length > 0 && !accepted)
                  }
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const r = await request(
                        `servers/${server.id}/switch`,
                        "POST",
                        {
                          acceptIncompatibleJobs: accepted,
                          drainTimeoutMinutes: timeout,
                        },
                      );
                      setOperation(r.id);
                      await client.invalidateQueries();
                      toast.success("Switch requested");
                    } catch (e) {
                      toast.error((e as Error).message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Confirm switch
                </button>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
const steps = [
  "requested",
  "validating",
  "draining",
  "waiting_for_cleanup",
  "activating",
  "completed",
];
export function SwitchProgress({ id }: { id: string }) {
  const q = useQuery({
    queryKey: ["switch", id],
    queryFn: () => request(`switches/${id}`),
    refetchInterval: 3000,
  });
  if (!q.data) return <Loading label="Loading switch" />;
  const op = q.data,
    index = steps.indexOf(op.state);
  return (
    <div className="switch-progress">
      <ol className="steps">
        {steps.map((s, i) => (
          <li
            key={s}
            className={
              i < index || op.state === "completed"
                ? "done"
                : i === index
                  ? "current"
                  : ""
            }
          >
            {s.replaceAll("_", " ")}
          </li>
        ))}
      </ol>
      <p>
        <Badge value={op.state} /> {op.reason}
      </p>
      <SwitchControls op={op} />
    </div>
  );
}
export function SwitchControls({ op }: { op: any }) {
  const cancellable = [
    "requested",
    "validating",
    "draining",
    "waiting_for_cleanup",
    "blocked",
  ].includes(op.state);
  return (
    <div className="actions">
      {cancellable && (
        <Confirm
          label="Cancel switch"
          detail="Restore scheduling on the previous server. Runners already cleaned up stay cleaned up."
          run={() => request(`switches/${op.id}/cancel`, "POST", {})}
        />
      )}
      {["failed", "blocked"].includes(op.state) && (
        <Confirm
          label="Retry"
          detail="Retry the switch with a new drain deadline."
          run={() => request(`switches/${op.id}/retry`, "POST", {})}
        />
      )}
      {(cancellable || op.state === "failed" || op.state === "completed") && (
        <Confirm
          label="Roll back"
          detail={
            op.state === "completed"
              ? "Start a new drained switch back to the previous server."
              : "Restore the previous verified scheduling policy and resume the previous server."
          }
          run={() => request(`switches/${op.id}/rollback`, "POST", {})}
        />
      )}
      {["draining", "waiting_for_cleanup", "blocked"].includes(op.state) &&
        op.source_name && <ForceSwitch op={op} />}
    </div>
  );
}
function ForceSwitch({ op }: { op: any }) {
  const [evidence, setEvidence] = useState("");
  return (
    <Confirm
      danger
      label="Forced cutover"
      confirmText={op.source_name}
      detail="Only for a source server that is unreachable or destroyed. The source is fenced with a new generation and placed in maintenance; its runners become orphaned and stay tracked. Jobs still running there are not stopped or migrated. Requires recent authentication."
      run={() =>
        request(`switches/${op.id}/force`, "POST", {
          confirm: op.source_name,
          evidence,
        })
      }
    >
      <label>
        Evidence the source is fenced (for example: provider console shows the
        VM stopped)
        <textarea
          value={evidence}
          minLength={20}
          onChange={(e) => setEvidence(e.target.value)}
        />
      </label>
    </Confirm>
  );
}
async function readSignedManifests(files: File[], maximum: 1 | 2) {
  if (
    !files.length ||
    files.length > maximum ||
    files.some((file) => file.size > 16_384)
  )
    throw new Error(
      maximum === 1
        ? "Select a signed manifest file up to 16 KB."
        : "Select one or two signed manifest files up to 16 KB each.",
    );
  return Promise.all(
    files.map(async (file) => {
      try {
        return JSON.parse(await file.text()) as unknown;
      } catch {
        throw new Error(
          "Each selected file must contain a signed JSON manifest.",
        );
      }
    }),
  );
}

export function WorkerRollout() {
  useSettingTarget("worker-rollout");
  const { data } = useQuery({
    queryKey: ["worker-rollout"],
    queryFn: () => request("worker-rollout"),
    refetchInterval: 5000,
  });
  const catalog = useQuery({
    queryKey: ["worker-release-catalog"],
    queryFn: () =>
      request<{
        items: {
          id: string;
          version: string;
          architecture: string;
          sequence: number;
        }[];
      }>("worker-rollout/releases"),
  });
  const workers = useQuery({
    queryKey: ["servers", "rollback"],
    queryFn: () => request("servers?size=200"),
  });
  const canApprove = !data?.current && data?.status !== "running";
  const promoteApproval =
    canApprove &&
    !(data?.status === "paused" && (!data.failure || data.failedWorker));
  const approveRelease = (
    <Editor
      title="Approve signed worker release"
      label="Approve release"
      primary={promoteApproval}
      description="Select one or two signed manifest files and enter worker IDs in rollout order. The first worker is the canary."
      initial={{
        signedManifests: [],
        workers: [],
        drainMinutes: 30,
        concurrency: 1,
        windowStartUtc: "",
        windowEndUtc: "",
      }}
      jsonFileFields={{ signedManifests: "multiple" }}
      fieldLabels={{ signedManifests: "Signed manifest files" }}
      optionalFields={["windowStartUtc", "windowEndUtc"]}
      submit={async ({
        signedManifests,
        workers,
        drainMinutes,
        concurrency,
        windowStartUtc,
        windowEndUtc,
      }) => {
        const manifests = await readSignedManifests(signedManifests, 2);
        return request("worker-rollout/approve", "POST", {
          manifests,
          workers,
          drainMinutes,
          concurrency,
          ...(windowStartUtc || windowEndUtc
            ? { window: { start: windowStartUtc, end: windowEndUtc } }
            : {}),
        });
      }}
    />
  );
  return (
    <section id="worker-rollout" tabIndex={-1}>
      <h3>Worker release rollout</h3>
      {data && (
        <KeyValues
          entries={[
            ["Status", <Badge key="status" value={data.status} />],
            ["Release", data.manifests[0].document.version],
            [
              "Commit",
              <code key="commit">
                {data.manifests[0].document.build.commit}
              </code>,
            ],
            [
              "Architectures",
              data.manifests
                .map((manifest: any) => manifest.document.architecture)
                .join(", "),
            ],
            [
              "Workers upgraded",
              `${data.finished.length} / ${data.workers.length}`,
            ],
            ["Operation", data.rollbackFrom ? "Rollback" : "Upgrade"],
            ["Concurrent workers", data.concurrency],
            [
              "Daily maintenance window",
              data.window
                ? `${data.window.start}–${data.window.end} UTC`
                : "Any time",
            ],
            [
              "Current workers",
              [data.current, ...(data.parallel ?? [])]
                .filter(Boolean)
                .map((worker) => worker.id)
                .join(", "),
            ],
            ["Failure", data.failure],
          ]}
        />
      )}
      <div className="actions">
        {promoteApproval && approveRelease}
        {data?.status === "paused" && !data.failure && (
          <Confirm
            label="Start or resume rollout"
            primary
            detail="Drain and verify the canary first, then apply the configured concurrency and maintenance window."
            run={() =>
              request("worker-rollout", "PATCH", { status: "running" })
            }
          />
        )}
        {data?.status === "paused" && data.failedWorker && (
          <Confirm
            label="Retry failed worker"
            primary
            detail="Issue a new command after the prior authorization expires. The worker stays drained during retry."
            run={() => request("worker-rollout", "PATCH", { status: "retry" })}
          />
        )}
        {data?.status === "running" && (
          <Confirm
            label="Pause rollout"
            primary
            detail="Pause further installation commands. An installation already authorized may finish."
            run={() => request("worker-rollout", "PATCH", { status: "paused" })}
          />
        )}
        {(canApprove || (data && data.status !== "revoked")) && (
          <MoreActions>
            {canApprove && !promoteApproval && approveRelease}
            {canApprove && (
              <Editor
                title="Roll back a worker"
                label="Roll back worker"
                description="Choose an enrolled worker and a previously approved older release for its architecture. The worker drains before installation."
                initial={{
                  worker: "",
                  releaseId: "",
                  windowStartUtc: "",
                  windowEndUtc: "",
                }}
                optionalFields={["windowStartUtc", "windowEndUtc"]}
                options={{
                  worker: [
                    { value: "", label: "Choose a worker" },
                    ...(workers.data?.items ?? []).map(
                      (worker: { id: string; name: string }) => ({
                        value: worker.id,
                        label: worker.name,
                      }),
                    ),
                  ],
                  releaseId: [
                    { value: "", label: "Choose a release" },
                    ...(catalog.data?.items ?? []).map((release) => ({
                      value: release.id,
                      label: `${release.version} · ${release.architecture} · #${release.sequence}`,
                    })),
                  ],
                }}
                submit={({
                  worker,
                  releaseId,
                  windowStartUtc,
                  windowEndUtc,
                }) => {
                  if (!worker || !releaseId)
                    throw new Error("Choose a worker and release.");
                  return request("worker-rollout/rollback", "POST", {
                    worker,
                    releaseId,
                    ...(windowStartUtc || windowEndUtc
                      ? { window: { start: windowStartUtc, end: windowEndUtc } }
                      : {}),
                  });
                }}
              />
            )}
            {data && data.status !== "revoked" && (
              <Confirm
                danger
                label="Revoke release"
                detail="Deny new installations of these signed manifests."
                run={() =>
                  request("worker-rollout", "PATCH", { status: "revoked" })
                }
              />
            )}
            {["running", "paused"].includes(data?.status) && (
              <Confirm
                label="Cancel rollout"
                danger
                detail="Cancel remaining upgrades. Check scheduling on any worker already draining."
                run={() =>
                  request("worker-rollout", "PATCH", { status: "cancelled" })
                }
              />
            )}
          </MoreActions>
        )}
      </div>
    </section>
  );
}
export function SwitchOperations() {
  const q = useQuery({
    queryKey: ["switches"],
    queryFn: () => request("switches"),
    refetchInterval: 5000,
  });
  if (!q.data) return null;
  return (
    <section>
      <h3>Server switches</h3>
      {q.data.items.length === 0 && (
        <p className="muted">No switch operations recorded.</p>
      )}
      {q.data.items.slice(0, 10).map((s: any) => (
        <div className="notice" key={s.id}>
          <p>
            <Badge value={s.state} /> {s.source_name ?? "None"} →{" "}
            <strong>{s.target_name}</strong> · {timeAgo(s.created_at)}
            {s.forced && <Badge value="forced" tone="revoked" />}
          </p>
          {s.reason && <p className="muted">{s.reason}</p>}
          <SwitchControls op={s} />
        </div>
      ))}
    </section>
  );
}
type Readiness = {
  workerIssues: string[];
  scheduling: {
    paused: boolean;
    mode: "single" | "automatic" | "repository";
    activeServerId: string | null;
  };
  architecture: string | null;
  approvedProfiles: {
    id: string;
    name: string;
    image: string;
    status: "verified" | "unverified" | "missing";
  }[];
  seedCandidates: string[];
};

type WorkerProfile = {
  name: string;
  image: string;
  cpu: number;
  memoryMb: number;
  diskGb: number;
  timeoutMinutes: number;
  architecture: string;
};
type ProfileImport = {
  fingerprint?: string;
  outcomes: {
    kind: "insert" | "match" | "skip" | "conflict";
    profile: WorkerProfile;
    reasons?: string[];
    differences?: string[];
  }[];
};

function WorkerProfileImport({ id }: { id: string }) {
  const endpoint = `servers/${id}/profile-import`;
  const q = useQuery({
    queryKey: ["worker-profile-import", id],
    queryFn: () => request<ProfileImport>(endpoint),
  });
  if (q.error) return <Failure error={q.error} retry={() => q.refetch()} />;
  const snapshot = q.data;
  if (!snapshot?.fingerprint) return null;
  return (
    <section aria-label="Profiles reported by this worker">
      <h4>Profiles reported by this worker</h4>
      <ul className="list">
        {snapshot.outcomes.map(({ kind, profile, differences, reasons }) => (
          <li key={profile.name}>
            <strong>{profile.name}</strong>{" "}
            <Badge
              value={
                kind === "insert"
                  ? "ready for review"
                  : kind === "match"
                    ? "approved"
                    : kind
              }
            />
            <p>
              {profile.architecture} · {profile.cpu} CPU · {profile.memoryMb} MB
              · {profile.diskGb} GB · {profile.timeoutMinutes} min
            </p>
            <code>{profile.image}</code>
            {(differences ?? reasons)?.map((reason) => (
              <p key={reason}>{reason}</p>
            ))}
            {kind === "insert" && (
              <Confirm
                label={`Approve ${profile.name}`}
                detail="Review the image and worker limits before adding this profile to central scheduling."
                run={async () => {
                  const result = await request<ProfileImport>(
                    endpoint,
                    "POST",
                    {
                      fingerprint: snapshot.fingerprint,
                      names: [profile.name],
                    },
                  );
                  const outcome = result.outcomes[0];
                  if (
                    !outcome ||
                    outcome.kind === "conflict" ||
                    outcome.kind === "skip"
                  )
                    throw new Error(
                      outcome?.differences?.join(", ") ??
                        outcome?.reasons?.join(", ") ??
                        "The profile changed. Refresh the report.",
                    );
                }}
              />
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function WorkerReadiness({
  id,
  readiness,
}: {
  id: string;
  readiness: Readiness;
}) {
  const {
    workerIssues,
    scheduling,
    architecture,
    approvedProfiles,
    seedCandidates,
  } = readiness;
  const verified = approvedProfiles.filter(
    (profile) => profile.status === "verified",
  ).length;
  const total = approvedProfiles.length;
  const active = scheduling.activeServerId === id;
  return (
    <section className="panel" aria-labelledby="worker-readiness">
      <h3 id="worker-readiness">Worker readiness</h3>
      <KeyValues
        entries={[
          [
            "Worker health",
            <Badge
              key="health"
              value={workerIssues.length ? "Attention" : "Healthy"}
            />,
          ],
          [
            "Active server",
            <Link key="active" href="/scheduling">
              {active
                ? "This worker"
                : scheduling.activeServerId
                  ? "Another worker"
                  : "None selected"}
              {" · "}
              {scheduling.mode} mode
            </Link>,
          ],
          [
            "Global scheduling",
            <Link key="pause" href="/scheduling">
              <Badge value={scheduling.paused ? "Paused" : "Enabled"} />
            </Link>,
          ],
          [
            "Approved database profiles",
            !architecture
              ? "Waiting for worker capabilities"
              : total
                ? `${verified} of ${total} verified on ${architecture}`
                : `No approved profiles for ${architecture}`,
          ],
        ]}
      />
      {workerIssues.length > 0 && (
        <ul className="list" aria-label="Worker health blockers">
          {workerIssues.map((issue) => (
            <li key={issue}>{issue}</li>
          ))}
        </ul>
      )}
      {total > 0 && (
        <ul className="list" aria-label="Approved runner profiles">
          {approvedProfiles.map(({ id, name, image, status }) => (
            <li key={id}>
              <strong>{name}</strong>{" "}
              <Badge
                value={status === "missing" ? "Digest missing" : status}
                tone={status === "verified" ? "verified" : "unverified"}
              />
              {status !== "verified" && (
                <>
                  {" "}
                  <code>{image}</code>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {architecture && (
        <p>
          <Link href="/profiles">Review runner profiles</Link>
        </p>
      )}
      <WorkerProfileImport id={id} />
      {seedCandidates.length > 0 && (
        <p className="muted">
          The worker verified images for{" "}
          <strong>{seedCandidates.join(", ")}</strong>. Their reviewed AMD64
          profiles are missing from the database. Use the{" "}
          <a href="https://github.com/swarupcs/self-hosted-ci/blob/main/docs/runner-profiles.md#seeding-the-reviewed-amd64-profiles">
            profile seed dry run
          </a>{" "}
          to check the worker configuration.
        </p>
      )}
    </section>
  );
}

const recoveryLabels: Record<string, string> = {
  recovering: "Verification in progress",
  backoff: "Waiting to retry verification",
  exhausted: "Recovery failed. Administrator review required.",
  recovered: "Recovered",
};

const recoveryReasons: Record<string, string> = {
  NETWORK_FINGERPRINT_CHANGED: "The host network state changed.",
  NETWORK_FINGERPRINT_FAILED: "The checker could not read the network state.",
  VERIFICATION_RECORD_MISSING: "The runtime has no verification record.",
  VERIFICATION_RECORD_INVALID: "The verification record is invalid.",
  VERIFICATION_SCHEMA_UNSUPPORTED:
    "The verification record needs to be regenerated.",
  VERIFICATION_RECORD_EXPIRED: "The last fingerprint check is too old.",
  VERIFICATION_IN_PROGRESS:
    "The verification service holds the admission lock.",
  ROOTLESS_DOCKER_UNAVAILABLE:
    "The restricted runtime cannot reach rootless Docker.",
  ROOTLESS_DOCKER_UNSUPPORTED:
    "Rootless Docker with systemd cgroup v2 is required.",
  RUNTIME_BROKER_UNAVAILABLE: "The agent cannot reach the broker.",
  RUNTIME_SOCKET_PERMISSION_DENIED:
    "The agent cannot access the restricted broker socket.",
  RUNTIME_PROTOCOL_ERROR: "The broker returned an unexpected response.",
  RUNTIME_OPERATION_REJECTED: "The broker rejected an operation.",
  AGENT_RECONCILIATION_FAILED: "The agent has not reconciled local runners.",
  ISOLATION_QUARANTINE_FAILED: "The CI egress guard could not be updated.",
  RUNNER_CONTAINMENT_FAILED:
    "The recovery service could not confirm that managed runners stopped.",
  SECURITY_POLICY_FAILED: "The CI firewall policy could not be applied.",
  SECURITY_VERIFICATION_FAILED:
    "A full runtime or network isolation probe failed.",
};

function runtimeTime(epoch?: number | null) {
  return epoch
    ? new Date(epoch * 1000)
        .toISOString()
        .replace("T", " ")
        .replace(".000Z", " UTC")
    : null;
}

function RuntimeRecovery({
  runtime,
  verified,
}: {
  runtime: {
    brokerResponsive: boolean;
    issue?: string;
    verifiedAt?: number;
    checkedAt?: number;
    recovery?: {
      phase: string;
      code: string;
      attempt: number;
      lastAttemptAt: number;
      nextAttemptAt: number | null;
      lastVerifiedAt: number | null;
      lastCheckedAt: number | null;
    };
  };
  verified: boolean;
}) {
  const recovery = runtime.recovery;
  const code =
    recovery && recovery.phase !== "recovered" ? recovery.code : runtime.issue;
  return (
    <section className="panel" aria-labelledby="runtime-recovery">
      <h3 id="runtime-recovery">Runtime recovery</h3>
      <KeyValues
        entries={[
          [
            "Broker connection",
            runtime.brokerResponsive ? "Responsive" : "Unavailable",
          ],
          [
            "Runner admission",
            verified ? "Security verification passed" : "Blocked",
          ],
          [
            "Last full verification",
            runtimeTime(runtime.verifiedAt ?? recovery?.lastVerifiedAt),
          ],
          [
            "Last successful fingerprint check",
            runtimeTime(runtime.checkedAt ?? recovery?.lastCheckedAt),
          ],
          [
            "Recovery status",
            recovery ? recoveryLabels[recovery.phase] : "No recovery reported",
          ],
          ["Last recovery attempt", runtimeTime(recovery?.lastAttemptAt)],
          ["Attempt", recovery?.attempt],
          ["Next eligible retry", runtimeTime(recovery?.nextAttemptAt)],
        ]}
      />
      {code && (
        <p>
          {recoveryReasons[code]} <code>{code}</code>
        </p>
      )}
      {recovery?.phase === "exhausted" && !verified && (
        <p className="muted">
          Review the worker journal and correct the failure. Retry on the worker
          with{" "}
          <code>
            sudo systemctl start self-hosted-ci-network-recover.service
          </code>
          .
        </p>
      )}
    </section>
  );
}
export function ServerDetail({ id }: { id: string }) {
  const q = useQuery({
    queryKey: ["server", id],
    queryFn: () => request(`servers/${id}`),
    refetchInterval: 10000,
  });
  const [hours, setHours] = useState(24);
  const resourcePolicy = useQuery({
    queryKey: ["server-resource-policy", id],
    queryFn: () => request(`servers/${id}/resource-policy`),
  });
  const metrics = useQuery({
    queryKey: ["metric-history", id, hours],
    queryFn: () => request(`servers/${id}/metrics?hours=${hours}`),
    refetchInterval: 30000,
  });
  if (q.isLoading) return <Loading />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const s = q.data,
    cap = s.capabilities ?? {};
  const verificationFailure = cap.runtimeVerificationFailure;
  return (
    <>
      <p>
        <Link href="/servers">← All servers</Link>
      </p>
      <div className="page-subheading">
        <h2>
          {s.name} {s.active && <Badge value="active" />}
        </h2>
        <p>
          <Badge value={s.state} /> <Badge value={s.connection} />{" "}
          {cap.architecture && (
            <Badge value={cap.architecture} tone="neutral" />
          )}{" "}
          <span className="muted">Heartbeat {timeAgo(s.heartbeat_at)}</span>
        </p>
      </div>
      <ServerActions server={s} />
      <div className="stats">
        <Stat
          label="CPU"
          hint={
            cap.cpuPercent !== undefined
              ? `${Number(cap.cpuPercent).toFixed(0)}% used`
              : undefined
          }
        >
          {value(cap.cpu)}
        </Stat>
        <Stat
          label="Memory"
          hint={
            cap.memoryPercent !== undefined
              ? `${Number(cap.memoryPercent).toFixed(0)}% used`
              : undefined
          }
        >
          {cap.memoryMb
            ? `${(cap.memoryMb / 1024).toFixed(1)} GB`
            : value(null)}
        </Stat>
        <Stat label="Free disk">
          {cap.diskGb !== undefined
            ? `${Number(cap.diskGb).toFixed(0)} GB`
            : value(null)}
        </Stat>
        <Stat
          label="Runners"
          hint={s.capacity ? `${s.capacity.runners} slots free` : undefined}
        >
          {s.reserved.count}
        </Stat>
      </div>
      <Tabs
        tabs={[
          [
            "Overview",
            <KeyValues
              key="o"
              entries={[
                ["Server ID", <code key="i">{s.id}</code>],
                ["Mode", s.mode],
                ["Provider", s.provider],
                ["Priority", s.priority],
                [
                  "Operating system",
                  cap.system ? `${cap.system.os} ${cap.system.release}` : null,
                ],
                [
                  "Uptime",
                  cap.system
                    ? `${Math.round(cap.system.uptimeSeconds / 3600)} h`
                    : null,
                ],
                ["Agent version", cap.system?.agentVersion],
                ["Runtime", cap.system?.runtimeVersion],
                ["Agent scheduling gate", s.agent_state?.scheduling],
                [
                  "Staged upgrade",
                  s.agent_state?.upgrade
                    ? `${s.agent_state.upgrade.version} (${s.agent_state.upgrade.state})`
                    : null,
                ],
                [
                  "Installed worker release",
                  s.agent_state?.installedRelease?.pending
                    ? "Validating"
                    : s.agent_state?.installedRelease?.version,
                ],
                [
                  "Installed worker commit",
                  s.agent_state?.installedRelease?.pending
                    ? null
                    : s.agent_state?.installedRelease?.commit,
                ],
                ["Fencing generation", s.generation],
                [
                  "Credential expires",
                  s.credential_expires_at
                    ? new Date(s.credential_expires_at).toLocaleDateString()
                    : null,
                ],
                [
                  "Reserved",
                  `${s.reserved.cpu} CPU · ${s.reserved.memory_mb} MB`,
                ],
                [
                  "Available",
                  s.capacity
                    ? `${s.capacity.cpu.toFixed(2)} CPU · ${s.capacity.memoryMb} MB`
                    : null,
                ],
              ]}
            />,
          ],
          [
            "Metrics",
            <section key="m">
              <HostResourceSummary current={s.hostResources} />
              {resourcePolicy.data && (
                <Editor
                  title="Resource admission policy"
                  label="Edit resource policy"
                  description="Fixed mode retains configured concurrency. Adaptive mode also checks recent host pressure. Active jobs continue when available capacity drops."
                  initial={resourcePolicy.data}
                  submit={async (value) => {
                    const result = await request(
                      `servers/${id}/resource-policy`,
                      "PUT",
                      value,
                    );
                    await resourcePolicy.refetch();
                    return result;
                  }}
                />
              )}
              <label>
                Range
                <select
                  value={hours}
                  onChange={(e) => setHours(Number(e.target.value))}
                >
                  <option value={0.25}>Last 15 minutes</option>
                  <option value={1}>Last hour</option>
                  <option value={24}>Last 24 hours</option>
                  <option value={168}>Last 7 days</option>
                  <option value={720}>Last 30 days</option>
                </select>
              </label>
              {metrics.data?.items?.length ? (
                <Chart
                  kind="line"
                  unit="%"
                  label="CPU and memory utilization"
                  data={metrics.data.items}
                  series={[
                    { key: "cpu", name: "CPU", color: "var(--chart-1)" },
                    { key: "memory", name: "Memory", color: "var(--chart-2)" },
                  ]}
                />
              ) : (
                <p className="muted">No telemetry recorded for this range.</p>
              )}
            </section>,
          ],
          [
            "Runners",
            s.runners.length ? (
              <ul className="list" key="r">
                {s.runners.map((r: any) => (
                  <li key={r.name}>
                    <Link href={`/runners/${encodeURIComponent(r.name)}`}>
                      {r.name}
                    </Link>{" "}
                    <Badge value={r.state} />{" "}
                    <span className="muted">{timeAgo(r.created_at)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty key="r" title="No runners">
                This server has not run any managed runners.
              </Empty>
            ),
          ],
          [
            "Health",
            <section key="h">
              <MaintenancePreview id={id} />
              {s.readiness && (
                <WorkerReadiness id={id} readiness={s.readiness} />
              )}
              {cap.runtimeStatus && (
                <RuntimeRecovery
                  runtime={cap.runtimeStatus}
                  verified={cap.verified}
                />
              )}
              <KeyValues
                entries={[
                  [
                    "Runtime and isolation verified",
                    cap.verified ? "Yes" : "No",
                  ],
                  [
                    "Linux / cgroup v2",
                    `${cap.linux ? "Yes" : "No"} / ${cap.cgroupV2 ? "Yes" : "No"}`,
                  ],
                  [
                    "Resource pressure",
                    cap.pressure ? "Reported — scheduling suspended" : "None",
                  ],
                  [
                    "Approved images verified",
                    `${(cap.images ?? []).filter((i: any) => i.verified).length} of ${(cap.images ?? []).length}`,
                  ],
                ]}
              />
              {verificationFailure && (
                <>
                  <KeyValues
                    entries={[
                      [
                        "Last network verification invalidation",
                        <time
                          dateTime={verificationFailure.invalidatedAt}
                          key="invalidated"
                        >
                          {new Date(
                            verificationFailure.invalidatedAt,
                          ).toLocaleString("en-GB", {
                            dateStyle: "medium",
                            timeStyle: "medium",
                            timeZone: "UTC",
                          })}{" "}
                          UTC
                        </time>,
                      ],
                      [
                        "Changed inputs",
                        networkInputNames(verificationFailure.changedInputs) ||
                          (verificationFailure.unreadableInputs.length
                            ? "None identified among readable inputs"
                            : "Unavailable for this invalidation"),
                      ],
                      [
                        "Inputs that could not be checked",
                        networkInputNames(
                          verificationFailure.unreadableInputs,
                        ) || "None reported",
                      ],
                    ]}
                  />
                  {!cap.verified && !cap.runtimeStatus && (
                    <p className="muted">
                      Review the affected inputs on the worker. After draining
                      CI work, reverify with{" "}
                      <code>
                        sudo systemctl restart self-hosted-ci-network.service
                      </code>
                      . Provisioning stays blocked until verification passes.
                    </p>
                  )}
                </>
              )}
              <ul className="list">
                {(cap.images ?? []).map((i: any) => (
                  <li key={i.image}>
                    <code>{i.image}</code>{" "}
                    <Badge value={i.verified ? "verified" : "unverified"} />
                  </li>
                ))}
              </ul>
            </section>,
          ],
          [
            "Configuration",
            <section key="c">
              <KeyValues
                entries={[
                  ["Maximum runners", s.configuration?.maximum],
                  ["Reserved CPU", s.configuration?.reserveCpu],
                  ["Reserved memory (MB)", s.configuration?.reserveMemoryMb],
                  [
                    "Minimum free disk (GB)",
                    s.configuration?.minimumFreeDiskGb,
                  ],
                  ["Maximum CPU use (%)", s.configuration?.maxCpuPercent],
                  ["Maximum memory use (%)", s.configuration?.maxMemoryPercent],
                ]}
              />
              <CloudWorker server={s} />
              <div className="actions">
                <Confirm
                  label="Deploy signed policy"
                  detail="Deliver a signed native profile policy. The server must be paused or on standby and fully drained. The broker keeps root-approved safety limits."
                  run={() => request(`servers/${s.id}/configure`, "POST", {})}
                />
                <Editor
                  title="Preload approved image"
                  label="Preload image"
                  initial={{ image: "" }}
                  submit={(v) => request(`servers/${s.id}/preload`, "POST", v)}
                />
                <UpgradeAgent server={s} />
              </div>
            </section>,
          ],
          [
            "Logs",
            s.events.length ? (
              <ul className="list" key="l">
                {s.events.map((e: any) => (
                  <li key={e.id}>
                    <code>{e.type}</code>{" "}
                    {e.runner_name && (
                      <span className="muted">{e.runner_name}</span>
                    )}{" "}
                    {e.detail && <span>{e.detail.slice(0, 200)}</span>}{" "}
                    <span className="muted">{timeAgo(e.created_at)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty key="l" title="No worker events" />
            ),
          ],
          [
            "Switches",
            s.switches.length ? (
              <ul className="list" key="s">
                {s.switches.map((o: any) => (
                  <li key={o.id}>
                    <Badge value={o.state} />{" "}
                    {o.source_id === s.id ? "Source" : "Target"} ·{" "}
                    {timeAgo(o.created_at)}{" "}
                    {o.reason && <span className="muted">{o.reason}</span>}
                  </li>
                ))}
              </ul>
            ) : (
              <Empty key="s" title="No switches" />
            ),
          ],
          ["Audit", <AuditFor key="a" target={s.id} />],
        ]}
      />
    </>
  );
}
function CloudWorker({
  server,
}: {
  server: { id: string; name: string; state: string };
}) {
  const path = `servers/${server.id}/cloud-worker`;
  type Plan = {
    region: string;
    type: string;
    image: string;
    firewall: number;
    hourlyLimit: number;
  };
  type Operation = Plan & {
    state: string;
    label: string;
    instanceId?: number;
    issue?: string;
    triggeredByQueue?: boolean;
    automaticRetirement?: boolean;
  };
  const q = useQuery({
    queryKey: ["cloud-worker", server.id],
    queryFn: () =>
      request<{
        enabled: boolean;
        eligible: boolean;
        planHash?: string;
        plan: Plan | null;
        operation: Operation | null;
        enrollment: string | null;
      }>(path),
    refetchInterval: (query) => (query.state.data?.enabled ? 5000 : false),
  });
  if (q.isError) return <Failure error={q.error} retry={() => q.refetch()} />;
  const controls = q.data;
  if (!controls?.enabled && !controls?.operation) return null;
  const op = controls.operation;
  const plan = op ?? controls.plan;
  if (!plan) return null;
  const action = (name: string) =>
    request(path, "POST", {
      action: name,
      confirmation: server.name,
      ...(name === "create" && { planHash: controls.planHash }),
    });
  const canCreate =
    controls.enabled && controls.eligible && (!op || op.state === "cancelled");
  if (!canCreate && !op) return null;
  return (
    <section>
      <h3>Managed Linode worker</h3>
      <KeyValues
        entries={[
          ["Status", op?.state],
          ["Managed enrollment", controls.enrollment],
          ["Retirement", op?.automaticRetirement ? "Automatic" : null],
          [
            "Requested by",
            op
              ? op.triggeredByQueue
                ? "Queue demand"
                : "Administrator"
              : null,
          ],
          ["Provider label", op?.label],
          ["Instance ID", op?.instanceId],
          ["Region and plan", `${plan.region} · ${plan.type}`],
          ["Image", plan.image],
          ["Firewall ID", plan.firewall],
          [
            "Hourly compute limit (USD)",
            (plan.hourlyLimit / 1_000_000).toFixed(6),
          ],
        ]}
      />
      {op?.issue && <p role="status">{op.issue}</p>}
      {op?.state === "ready" &&
        controls.eligible &&
        !["submitted", "awaiting-heartbeat"].includes(
          controls.enrollment ?? "",
        ) && (
          <p>
            Use the reviewed enrollment command and a fresh one-time token to
            enroll this VM.
          </p>
        )}
      <div className="actions">
        {canCreate && (
          <Confirm
            label="Create Linode worker"
            confirmText={server.name}
            detail="Create a billable VM from the reviewed template shown here. After it boots, use the secure enrollment command."
            run={() => action("create")}
          />
        )}
        {controls.enabled && op?.state === "requested" && (
          <Confirm
            label="Cancel cloud request"
            confirmText={server.name}
            detail="Cancel before the creation request is sent. A submitted request stays tracked for reconciliation."
            run={() => action("cancel")}
          />
        )}
        {controls.enabled &&
          server.state === "decommissioned" &&
          (op?.state === "ready" ||
            op?.state === "booting" ||
            (op?.state === "retiring" && op.automaticRetirement)) && (
            <Confirm
              danger
              label="Retire Linode worker"
              confirmText={server.name}
              detail="Shut down and permanently delete the recorded VM and its disks after runner and reservation cleanup is confirmed."
              run={() => action("retire")}
            />
          )}
      </div>
    </section>
  );
}

function UpgradeAgent({ server }: { server: { id: string } }) {
  return (
    <>
      <CatalogUpgrade workerId={server.id} />
      <Editor
        title="Stage a signed manifest file"
        label="Stage manifest file"
        description="Use a reviewed signed manifest for a release outside the catalog. The worker must be paused or drained and verifies the manifest with its own trust key."
        initial={{ signedManifests: [] }}
        fieldLabels={{ signedManifests: "Signed manifest file" }}
        jsonFileFields={{ signedManifests: "single" }}
        submitLabel="Stage upgrade"
        submit={async ({ signedManifests }) => {
          const [release] = await readSignedManifests(signedManifests, 1);
          return request(`servers/${server.id}/upgrade`, "POST", { release });
        }}
      />
    </>
  );
}

function CatalogUpgrade({ workerId }: { workerId: string }) {
  const releases = useQuery({
    queryKey: ["server-upgrade-releases", workerId],
    queryFn: () =>
      request<{
        enabled: boolean;
        items: {
          id: string;
          version: string;
          sequence: number;
          commit?: string;
        }[];
      }>(`servers/${workerId}/upgrade-releases`),
  });
  if (releases.isPending)
    return <p className="muted">Checking approved releases…</p>;
  if (releases.isError)
    return <Failure error={releases.error} retry={() => releases.refetch()} />;
  if (!releases.data.enabled)
    return (
      <p className="muted">
        Configure the worker release public key to stage approved releases.
      </p>
    );
  if (!releases.data.items.length)
    return (
      <p className="muted">
        No newer approved release for this worker. Manage approvals in{" "}
        <Link href="/scheduling?tab=worker-upgrades&setting=worker-rollout">
          Scheduling
        </Link>
        .
      </p>
    );
  return (
    <Editor
      title="Stage worker upgrade"
      label="Upgrade agent"
      description="Choose an approved release for this worker. Pause or drain the worker and wait for runner cleanup before staging. The worker verifies the release again."
      initial={{ releaseId: "" }}
      fieldLabels={{ releaseId: "Approved release" }}
      options={{
        releaseId: [
          { value: "", label: "Choose a release" },
          ...releases.data.items.map(({ id, version, sequence, commit }) => ({
            value: id,
            label: `${version} · #${sequence}${commit ? " · " + commit.slice(0, 12) : ""}`,
          })),
        ],
      }}
      submitLabel="Stage upgrade"
      submit={({ releaseId }) => {
        if (!releaseId) throw new Error("Choose an approved release.");
        return request(`servers/${workerId}/upgrade`, "POST", { releaseId });
      }}
    />
  );
}
export function AuditFor({ target }: { target: string }) {
  const q = useQuery({
    queryKey: ["audit-for", target],
    queryFn: () => request(`audit?q=${encodeURIComponent(target)}`),
  });
  if (!q.data) return <Loading />;
  return q.data.items.length ? (
    <ul className="list">
      {q.data.items.map((a: any) => (
        <li key={a.id}>
          <code>{a.action}</code>{" "}
          <span className="muted">
            {a.actor} · {timeAgo(a.created_at)}
          </span>
        </li>
      ))}
    </ul>
  ) : (
    <Empty title="No audit records" />
  );
}
