"use client";
import { SavedRuns } from "./views/run-investigation";
import {
  Fragment,
  useId,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  useReactTable,
  getCoreRowModel,
  getSortedRowModel,
  flexRender,
  type ColumnDef,
  type SortingState,
} from "@tanstack/react-table";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import * as Dialog from "@radix-ui/react-dialog";
import {
  type LucideIcon,
  Activity,
  Server,
  GitBranch,
  LayoutDashboard,
  Shield,
  Settings as SettingsIcon,
  Menu,
  Sun,
  Moon,
  LogOut,
  Search,
  RefreshCw,
  Terminal,
  Database,
  X,
  Bell,
  Workflow,
  History,
  ListChecks,
  Boxes,
  CalendarClock,
  SlidersHorizontal,
  Layers,
  Gauge,
  ScrollText,
  BarChart3,
  ClipboardList,
  ChevronDown,
  Plus,
} from "lucide-react";
import { toast, Toaster } from "sonner";
import { findSettings } from "../lib/settings-search";
import { updateViewParams, useViewParams } from "../lib/view-params";
import { api, ApiError, onReauthenticate, request, setCsrf } from "../lib/api";
import {
  Badge,
  Confirm,
  Editor,
  Empty,
  Failure,
  Loading,
  Tabs,
  keepOpen,
  timeAgo,
} from "./ui";
import { explainWait } from "./job-waiting";
import { OwnerAlertInbox } from "./views/owner-alert-inbox";
import { Incidents, IncidentTimeline } from "./views/github-insights";
import { Overview } from "./views/overview";
import { AddServer, ServerDetail } from "./views/servers";
import {
  BulkRepositories,
  RepositoryActions,
  RepositoryDetail,
} from "./views/repositories";
import {
  JobDetail,
  RunActions,
  RunDetail,
  WorkflowActions,
  WorkflowDetail,
} from "./views/actions";
import { RunnerActions, RunnerDetail } from "./views/runners";
import { Scheduling } from "./views/scheduling";
import { Planning } from "./views/planning";
import { ServiceTargets } from "./views/service-targets";
import { SchedulerPolicy } from "./views/scheduler-policy";
import { DriftInbox } from "./views/drift-review";
import { OperatorConsole, Operators } from "./views/operators";
import { FailureIntelligence } from "./views/failures";
import { Analytics, Metrics, Security } from "./views/insights";
import { Backups, Settings } from "./views/settings";

type NavigationGroup = { label: string; items: [string, string, LucideIcon][] };
const groups: NavigationGroup[] = [
  { label: "Workspace", items: [["overview", "Overview", LayoutDashboard]] },
  {
    label: "CI activity",
    items: [
      ["repositories", "Repositories", GitBranch],
      ["runs", "Workflow runs", History],
      ["jobs", "Jobs", ListChecks],
      ["failures", "Failure intelligence", Activity],
    ],
  },
  {
    label: "Workers",
    items: [
      ["servers", "Servers", Server],
      ["scheduling", "Scheduling", Gauge],
      ["planning", "Planning", CalendarClock],
    ],
  },
];
const toolGroups: NavigationGroup[] = [
  {
    label: "GitHub",
    items: [
      ["workflows", "Workflows", Workflow],
      ["workflow-drift", "Workflow drift", ClipboardList],
    ],
  },
  {
    label: "Runner setup",
    items: [
      ["runners", "Runners", Boxes],
      ["profiles", "Runner profiles", SlidersHorizontal],
      ["images", "Runner images", Layers],
    ],
  },
  {
    label: "Monitoring",
    items: [
      ["activity", "Live activity", Activity],
      ["metrics", "Metrics", Gauge],
      ["logs", "Logs", ScrollText],
      ["analytics", "Analytics", BarChart3],
      ["incidents", "Incidents", Activity],
    ],
  },
  {
    label: "Administration",
    items: [
      ["security", "Security", Shield],
      ["operators", "Operators", Shield],
      ["audit", "Audit logs", ClipboardList],
      ["backups", "Backups", Database],
      ["settings", "Settings", SettingsIcon],
    ],
  },
];
const pages = [...groups, ...toolGroups].flatMap((group) => group.items);
const primaryPages = new Set(
  groups.flatMap((group) => group.items.map(([key]) => key)),
);
const descriptions: Record<string, string> = {
  overview: "Check CI health, queued work, and available runner capacity.",
  repositories: "Manage access and runner routing for GitHub repositories.",
  runs: "See the status and results of GitHub Actions runs.",
  jobs: "Find a job and see where it ran or why it is waiting.",
  servers: "Connect workers, check their health, and manage capacity.",
  scheduling: "See how queued jobs are assigned to workers.",
  planning:
    "Compare scheduling scenarios, set latency targets, and review policy changes.",
  profiles: "Configure the image and resources each runner profile uses.",
  images: "See which runner images are verified on your workers.",
  failures: "Find failing jobs and inspect the available diagnostics.",
};
/** Status filters offered per list; values match the API's filter expression. */
const filters: Record<string, string[]> = {
  repositories: [
    "needs-review",
    "trusted",
    "enabled",
    "ineligible",
    "visibility:private",
    "visibility:public",
    "visibility:internal",
    "visibility:unknown",
  ],
  workflows: ["active", "disabled_manually", "disabled_inactivity"],
  runs: ["queued", "in_progress", "completed"],
  jobs: ["queued", "in_progress", "completed"],
  servers: [
    "active",
    "standby",
    "paused",
    "draining",
    "maintenance",
    "revoked",
    "decommissioned",
  ],
  runners: [
    "provisioning",
    "online",
    "busy",
    "terminating",
    "cleanup_pending",
    "orphaned",
    "destroyed",
    "failed",
  ],
  profiles: ["amd64", "arm64"],
  images: ["amd64", "arm64"],
  switches: [
    "draining",
    "waiting_for_cleanup",
    "blocked",
    "completed",
    "failed",
    "cancelled",
  ],
};
const loginSchema = z.object({ email: z.email(), password: z.string().min(1) });
const loginErrors: Record<string, string> = {
  denied: "This GitHub account is not allowed to administer this platform.",
  invalid: "GitHub sign-in could not be verified. Try again.",
  expired: "GitHub sign-in expired. Try again.",
  rejected: "GitHub rejected the sign-in.",
  uninitialized:
    "Initialize the administrator account with the setup CLI first.",
  unavailable: "GitHub sign-in is not configured.",
};
function Login({ onLogin }: { onLogin: () => void }) {
  const form = useForm<z.infer<typeof loginSchema>>({
    resolver: zodResolver(loginSchema),
  });
  const providers = useQuery({
    queryKey: ["providers"],
    queryFn: () => request("auth/providers"),
    retry: false,
  });
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const passkeyLogin = async () => {
    setPasskeyBusy(true);
    setError(null);
    try {
      const { startAuthentication } = await import("@simplewebauthn/browser");
      const optionsJSON = await request("auth/passkey/options", "POST", {});
      const assertion = await startAuthentication({ optionsJSON });
      const result = await request("auth/passkey/verify", "POST", assertion);
      setCsrf(result.csrf);
      onLogin();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setPasskeyBusy(false);
    }
  };
  const [error, setError] = useState<string | null>(null);
  // Set when the password was accepted and an authenticator code is still needed.
  const [challenge, setChallenge] = useState<string | null>(null),
    [code, setCode] = useState(""),
    [verifying, setVerifying] = useState(false);
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get("login");
    if (code) setError(loginErrors[code] ?? "Sign-in failed.");
  }, []);
  return (
    <main className="login">
      <section className="login-art">
        <div className="brand">
          <span className="brand-icon">
            <Terminal size={20} />
          </span>
          Self-Hosted CI
        </div>
        <div>
          <h1>Self-hosted GitHub Actions</h1>
          <p>Manage your repositories, workflow runs, and workers.</p>
        </div>
      </section>
      <div className="login-panel">
        {challenge ? (
          <div className="login-card">
            <h2>Two-step sign-in</h2>
            <p className="muted">
              Enter the 6-digit code from your authenticator app, or one of your
              recovery codes.
            </p>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setVerifying(true);
                try {
                  const v = await request("auth/login/second-factor", "POST", {
                    challenge,
                    code,
                  });
                  setCsrf(v.csrf);
                  onLogin();
                } catch (e) {
                  const message = (e as Error).message;
                  toast.error(message);
                  setCode("");
                  if (/expired/i.test(message)) setChallenge(null);
                } finally {
                  setVerifying(false);
                }
              }}
            >
              <label>
                Authentication code
                <input
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  autoComplete="one-time-code"
                  autoFocus
                  spellCheck={false}
                  maxLength={32}
                  required
                />
              </label>
              <button className="primary" disabled={verifying}>
                Verify
              </button>
            </form>
            <button
              type="button"
              onClick={() => {
                setChallenge(null);
                setCode("");
              }}
            >
              Back to password
            </button>
            <p className="muted">
              Lost your authenticator and recovery codes? Run{" "}
              <code>pnpm reset-admin-two-step</code> on the server.
            </p>
          </div>
        ) : (
          <div className="login-card">
            <h2>Welcome back</h2>
            <p className="muted">Sign in to manage private CI workloads.</p>
            {error && (
              <p className="notice error" role="alert">
                {error}
              </p>
            )}
            <form
              onSubmit={form.handleSubmit(async (values) => {
                try {
                  const v = await request("auth/login", "POST", values);
                  if (v.mfaRequired) {
                    setChallenge(v.challenge);
                    return;
                  }
                  setCsrf(v.csrf);
                  onLogin();
                } catch (e) {
                  toast.error((e as Error).message);
                }
              })}
            >
              <label>
                Email
                <input
                  type="email"
                  autoComplete="username"
                  {...form.register("email")}
                  required
                />
              </label>
              <label>
                Password
                <input
                  type="password"
                  autoComplete="current-password"
                  {...form.register("password")}
                  required
                />
              </label>
              <button
                className="primary"
                disabled={form.formState.isSubmitting}
              >
                Sign in
              </button>
            </form>
            {providers.data?.passkey && (
              <button
                disabled={passkeyBusy}
                onClick={() => void passkeyLogin()}
              >
                Sign in with a passkey
              </button>
            )}
            {providers.data?.github && (
              <a className="button" href={api + "/api/v1/auth/github/start"}>
                Sign in with GitHub
              </a>
            )}
            <p className="muted">
              Accounts are initialized with the administrator setup CLI. Public
              registration is disabled.
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
/** Confirms identity before sensitive operations, then retries the original request. */
function Reauthenticate({
  method,
  twoStep,
  passkey,
}: {
  method: string;
  twoStep: boolean;
  passkey: boolean;
}) {
  const [open, setOpen] = useState(false),
    [password, setPassword] = useState(""),
    [code, setCode] = useState(""),
    [busy, setBusy] = useState(false),
    // Also true when the server asks for a code, for example after setup in this session.
    [needsCode, setNeedsCode] = useState(twoStep);
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  useEffect(() => {
    onReauthenticate(
      () =>
        new Promise<boolean>((resolve) => {
          resolver.current = resolve;
          setPassword("");
          setCode("");
          setOpen(true);
        }),
    );
    return () => onReauthenticate(null);
  }, []);
  const finish = (ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setOpen(false);
  };
  const confirmWithPasskey = async () => {
    setBusy(true);
    try {
      const { startAuthentication } = await import("@simplewebauthn/browser");
      const optionsJSON = await request(
        "auth/passkey/reauthenticate/options",
        "POST",
        {},
      );
      await request(
        "auth/passkey/reauthenticate",
        "POST",
        await startAuthentication({ optionsJSON }),
      );
      finish(true);
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog.Root open={open} onOpenChange={(v) => !v && finish(false)}>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="dialog" onInteractOutside={keepOpen}>
          <Dialog.Title>Confirm your identity</Dialog.Title>
          <Dialog.Description>
            Confirm your identity to continue with this operation.
          </Dialog.Description>
          {passkey && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void confirmWithPasskey()}
            >
              Confirm with passkey
            </button>
          )}
          {method === "github" ? (
            <p>
              You signed in with GitHub.{" "}
              <a href={api + "/api/v1/auth/github/start"}>
                Sign in again with GitHub
              </a>
              , then retry the operation.
            </p>
          ) : (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                try {
                  await request(
                    "auth/reauthenticate",
                    "POST",
                    needsCode || twoStep ? { password, code } : { password },
                  );
                  finish(true);
                } catch (error) {
                  if ((error as ApiError).body?.secondFactor)
                    setNeedsCode(true);
                  toast.error((error as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label>
                Password
                <input
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </label>
              {(needsCode || twoStep) && (
                <label>
                  Authentication code
                  <input
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    autoComplete="one-time-code"
                    spellCheck={false}
                    maxLength={32}
                    required
                  />
                </label>
              )}
              <div className="actions">
                <button type="button" onClick={() => finish(false)}>
                  Cancel
                </button>
                <button className="primary" disabled={busy}>
                  Confirm
                </button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
function identity(section: string, r: any) {
  if (section === "audit") return r.action;
  if (section === "activity" || section === "logs") return r.type;
  if (section === "jobs" || section === "runs")
    return `${r.repository ?? ""} · ${r.name ?? r.id}`;
  if (section === "workflows") return `${r.repository} · ${r.name}`;
  return String(r.name ?? r.id ?? r.key);
}
function stateOf(section: string, r: any) {
  if (section === "repositories")
    return !r.eligible
      ? "ineligible"
      : r.policy?.trusted
        ? r.policy?.enabled
          ? r.policy?.paused
            ? "paused"
            : "enabled"
          : "trusted"
        : "needs review";
  if (section === "images") return r.approved ? "approved" : "unapproved";
  if (section === "profiles") return r.approved ? "approved" : "unapproved";
  if (section === "servers") return r.state;
  return r.conclusion ?? r.state ?? r.status ?? "recorded";
}
function detail(section: string, r: any) {
  switch (section) {
    case "repositories":
      return (
        <span className="muted">
          {r.effectivePolicy?.visibility ?? r.metadata?.visibility ?? "unknown"}{" "}
          · {r.effectivePolicy?.trusted ? "approved" : "review required"} ·{" "}
          {r.effectivePolicy?.effectiveRunner ?? "unknown"} ·{" "}
          {r.effectivePolicy?.override ?? "inherit"} ·{" "}
          {r.policy?.assignment ??
            (r.policy?.serverId ? "dedicated" : "global")}{" "}
          {r.latest_conclusion && (
            <>
              · last <Badge value={r.latest_conclusion} />
            </>
          )}
        </span>
      );
    case "servers":
      return (
        <span className="muted">
          <Badge value={r.connection} />{" "}
          {r.capabilities?.architecture ?? "unknown"} ·{" "}
          {r.capabilities?.cpu ?? "?"} CPU ·{" "}
          {r.capabilities?.memoryMb
            ? (r.capabilities.memoryMb / 1024).toFixed(0) + " GB"
            : "?"}{" "}
          · {r.reserved} runners · heartbeat {timeAgo(r.heartbeat_at)}{" "}
          {r.capabilities?.system?.agentVersion &&
            `· agent ${r.capabilities.system.agentVersion}`}
        </span>
      );
    case "jobs":
      return (
        <span className="muted">
          {r.server_name
            ? `on ${r.server_name}`
            : r.waiting_reason
              ? explainWait(r.waiting_reason).text
              : JSON.stringify(r.labels)}{" "}
          · {timeAgo(r.updated_at)}
        </span>
      );
    case "runs":
      return (
        <span className="muted">
          {r.branch} · {r.event} · attempt {r.attempt} · {timeAgo(r.updated_at)}
        </span>
      );
    case "runners":
      return (
        <span className="muted">
          {r.repository} · {r.server_name} · {r.profile}/{r.architecture} ·{" "}
          {timeAgo(r.created_at)} {r.failure_reason && `· ${r.failure_reason}`}
        </span>
      );
    case "workflows":
      return <code>{r.path}</code>;
    case "profiles":
      return (
        <span className="muted">
          {r.architecture} · {r.cpu} CPU · {r.memory_mb} MB · {r.disk_gb} GB ·{" "}
          {r.timeout_minutes} min
        </span>
      );
    case "images":
      return (
        <span className="muted">
          <code>{r.image}</code> · {r.architecture} · verified on{" "}
          {r.verified_servers} server(s)
        </span>
      );
    case "audit":
      return (
        <span className="muted">
          {r.actor} · {r.target ?? ""} · {timeAgo(r.created_at)}
        </span>
      );
    case "logs":
      return (
        <span className="muted">
          {r.server_name} · {String(r.detail ?? "").slice(0, 160)} ·{" "}
          {timeAgo(r.created_at)}
        </span>
      );
    case "activity":
      return (
        <span className="muted">
          {r.detail?.target ?? ""} · {timeAgo(r.created_at)}
        </span>
      );
    default:
      return null;
  }
}
function RowActions({ section, row }: { section: string; row: any }) {
  if (section === "repositories") return <RepositoryActions row={row} />;
  if (section === "servers")
    return <Link href={`/servers/${row.id}`}>Manage server</Link>;
  if (section === "workflows") return <WorkflowActions row={row} />;
  if (section === "runs") return <RunActions row={row} />;
  if (section === "jobs") return <Link href={`/jobs/${row.id}`}>Details</Link>;
  if (section === "runners") return <RunnerActions row={row} />;
  if (section === "profiles" || section === "images")
    return <ProfileActions row={row} />;
  return null;
}
function ProfileActions({ row }: { row: any }) {
  const versions = useQuery({
    queryKey: ["profile-versions", row.id],
    queryFn: () => request(`profiles/${row.id}/versions`),
  });
  return (
    <div className="actions">
      <Editor
        title={`Profile ${row.name} (${row.architecture})`}
        description="Only immutable digests are accepted. Approval does not deploy the image; deploy a signed policy to each server."
        initial={{
          name: row.name,
          architecture: row.architecture,
          image: row.image,
          cpu: row.cpu ?? 1.5,
          memoryMb: row.memory_mb ?? 4096,
          diskGb: row.disk_gb ?? 8,
          timeoutMinutes: row.timeout_minutes ?? 60,
          approved: row.approved,
        }}
        submit={(v) => request("profiles", "POST", v)}
      />
      {versions.data?.items?.[0] && (
        <Confirm
          label="Roll back"
          detail={`Restore the previously approved configuration (image ${String(versions.data.items[0].config.image).slice(-20)}).`}
          run={() =>
            request(`profiles/${row.id}/rollback`, "POST", {
              versionId: versions.data.items[0].id,
            })
          }
        />
      )}
    </div>
  );
}
interface SelectionMeta {
  items: any[];
  selected?: Set<string>;
  onSelect?: (ids: Set<string>) => void;
}
function Table({
  section,
  items,
  selected,
  onSelect,
}: {
  section: string;
  items: any[];
  selected?: Set<string>;
  onSelect?: (ids: Set<string>) => void;
}) {
  const [sorting, setSorting] = useState<SortingState>([]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const tableId = useId();
  // Column definitions must keep their identity across refreshes. New cell functions would
  // remount every cell, closing any dialog opened from a row. Changing values go through meta.
  const selectable = section === "repositories";
  const columns = useMemo<ColumnDef<any>[]>(() => {
    const base: ColumnDef<any>[] = [
      {
        id: "identity",
        accessorFn: (r) => identity(section, r),
        header: "Name",
        cell: (i) => {
          const record = i.row.original;
          return (
            <div className="record-name">
              <strong>{String(i.getValue())}</strong>
              {section === "repositories" && (
                <small className="muted">
                  {record.queued} queued · {record.running} running
                </small>
              )}
            </div>
          );
        },
      },
      {
        id: "state",
        accessorFn: (r) => stateOf(section, r),
        header: "Status",
        cell: (i) => <Badge value={i.getValue()} />,
      },
      {
        id: "actions",
        header: "Next action",
        enableSorting: false,
        cell: ({ row }) => <RowActions section={section} row={row.original} />,
      },
    ];
    if (!selectable) return base;
    return [
      {
        id: "select",
        enableSorting: false,
        header: ({ table }) => {
          const m = table.options.meta as SelectionMeta;
          return (
            <input
              type="checkbox"
              aria-label="Select all on this page"
              disabled={!m.onSelect}
              checked={
                m.items.length > 0 &&
                m.items.every((r) => m.selected?.has(String(r.id)))
              }
              onChange={(e) =>
                m.onSelect?.(
                  new Set(
                    e.target.checked ? m.items.map((r) => String(r.id)) : [],
                  ),
                )
              }
            />
          );
        },
        cell: ({ row, table }) => {
          const m = table.options.meta as SelectionMeta;
          return (
            <input
              type="checkbox"
              aria-label={"Select " + row.original.name}
              disabled={!m.onSelect}
              checked={!!m.selected?.has(String(row.original.id))}
              onChange={(e) => {
                const next = new Set(m.selected);
                if (e.target.checked) next.add(String(row.original.id));
                else next.delete(String(row.original.id));
                m.onSelect?.(next);
              }}
            />
          );
        },
      },
      ...base,
    ];
  }, [section, selectable]);
  const table = useReactTable({
    data: items,
    columns,
    meta: { items, selected, onSelect } satisfies SelectionMeta,
    // Rows follow their record, not their position, when a refresh reorders them.
    getRowId: (r, index) => String(r.id ?? r.name ?? r.key ?? index),
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });
  return (
    <div className="table-wrap records-table">
      <table>
        <thead>
          {table.getHeaderGroups().map((g) => (
            <tr key={g.id}>
              {g.headers.map((h) => (
                <th
                  key={h.id}
                  aria-sort={
                    h.column.getIsSorted() === "asc"
                      ? "ascending"
                      : h.column.getIsSorted() === "desc"
                        ? "descending"
                        : undefined
                  }
                >
                  {h.column.getCanSort() ? (
                    <button onClick={h.column.getToggleSortingHandler()}>
                      {flexRender(h.column.columnDef.header, h.getContext())}
                      {h.column.getIsSorted()
                        ? h.column.getIsSorted() === "asc"
                          ? " ↑"
                          : " ↓"
                        : ""}
                    </button>
                  ) : (
                    flexRender(h.column.columnDef.header, h.getContext())
                  )}
                </th>
              ))}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => {
            const id = `${tableId}-${encodeURIComponent(row.id)}`;
            const open = !!expanded[row.id];
            return (
              <Fragment key={row.id}>
                <tr>
                  {row.getVisibleCells().map((cell) => (
                    <td key={cell.id}>
                      {flexRender(
                        cell.column.columnDef.cell,
                        cell.getContext(),
                      )}
                      {cell.column.id === "actions" && (
                        <button
                          className="record-details"
                          type="button"
                          aria-expanded={open}
                          aria-controls={id}
                          aria-label={`${open ? "Hide" : "Show"} details for ${identity(section, row.original)}`}
                          onClick={() =>
                            setExpanded((previous) => ({
                              ...previous,
                              [row.id]: !open,
                            }))
                          }
                        >
                          {open ? "Hide details" : "Details"}
                        </button>
                      )}
                    </td>
                  ))}
                </tr>
                <tr id={id} hidden={!open} className="record-details-row">
                  <td colSpan={row.getVisibleCells().length}>
                    {open && (
                      <div>
                        {detail(section, row.original)}
                        {row.original.id != null && (
                          <p className="muted">
                            ID <code>{row.original.id}</code>
                          </p>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
const emptyListHints: Record<string, string> = {
  repositories: "Use Sync GitHub to discover your repositories.",
  servers: "Use Add server to connect your first worker.",
  workflows:
    "Add a GitHub Actions workflow to a connected repository, then sync GitHub.",
  runs: "Run a workflow on GitHub. Its results appear after synchronization.",
  jobs: "Job status appears after a workflow starts on GitHub.",
  runners: "Runner records appear when a self-hosted job is scheduled.",
  profiles: "Use Add profile to configure a runner image and resource limits.",
  images:
    "Add a runner profile to see its image and which workers have verified it.",
  logs: "Worker events appear when an enrolled worker reports activity.",
  activity: "Recent CI and worker activity appears here.",
  audit: "Administrative changes appear here after they are recorded.",
};

function List({ section }: { section: string }) {
  const params = useViewParams();
  const rawPage = Number(params.get("page") ?? 0);
  const page =
    Number.isInteger(rawPage) && rawPage > 0 && rawPage <= 100000 ? rawPage : 0;
  const input = (params.get("q") ?? "").slice(0, 100);
  const activeFilter = params.get("filter") ?? "";
  const filter = filters[section]?.includes(activeFilter) ? activeFilter : "";
  const [query, setQuery] = useState(input);
  const [searchField, setSearchField] = useState(input);
  const [selection, setSelection] = useState<{
    key: string;
    ids: Set<string>;
  }>();
  const selectionKey = JSON.stringify([page, input, filter]);
  if (selection && selection.key !== selectionKey) setSelection(undefined);
  const selected =
    selection?.key === selectionKey ? selection.ids : new Set<string>();
  const setSelected = (ids: Set<string>) =>
    setSelection({ key: selectionKey, ids });
  useEffect(() => {
    setSearchField(
      (new URLSearchParams(window.location.search).get("q") ?? "").slice(
        0,
        100,
      ),
    );
    const t = setTimeout(() => setQuery(input), 300);
    return () => clearTimeout(t);
  }, [input]);
  const q = useQuery({
    queryKey: [section, page, query, filter],
    queryFn: () =>
      request(
        `${section}?page=${page}&q=${encodeURIComponent(query)}&filter=${encodeURIComponent(filter)}`,
      ),
    refetchInterval: 15000,
    placeholderData: (previous) => previous,
  });
  return (
    <>
      <div className="toolbar">
        <label className="search">
          <Search size={17} />
          <input
            aria-label="Search all records"
            placeholder={`Search ${pages.find(([key]) => key === section)?.[1].toLowerCase() ?? "records"}…`}
            value={searchField}
            maxLength={100}
            onChange={(e) => {
              setSearchField(e.target.value);
              updateViewParams({ q: e.target.value, page: null }, true);
            }}
          />
        </label>
        {filters[section] && (
          <label>
            <span className="sr-only">Filter by state</span>
            <select
              aria-label="Filter by state"
              value={filter}
              onChange={(e) =>
                updateViewParams({ filter: e.target.value, page: null })
              }
            >
              <option value="">
                {["profiles", "images"].includes(section)
                  ? "All architectures"
                  : "All states"}
              </option>
              {filters[section]!.map((f) => (
                <option key={f} value={f}>
                  {f.startsWith("visibility:")
                    ? `${f.slice(11).replace(/^./, (letter) => letter.toUpperCase())} visibility`
                    : f
                        .replaceAll("_", " ")
                        .replaceAll("-", " ")
                        .replace(/^./, (letter) => letter.toUpperCase())}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="actions">
          {section === "servers" && <AddServer />}
          {section === "repositories" && (
            <Confirm
              label="Sync GitHub"
              primary
              detail="Discover repositories and refresh workflow activity using the configured GitHub App."
              run={() => request("github/sync", "POST", {})}
            />
          )}
          {section === "profiles" && (
            <Editor
              primary
              title="Add approved profile"
              label="Add profile"
              initial={{
                name: "node",
                architecture: "amd64",
                image: "",
                cpu: 1.5,
                memoryMb: 4096,
                diskGb: 8,
                timeoutMinutes: 60,
                approved: false,
              }}
              submit={(v) => request("profiles", "POST", v)}
            />
          )}
          {section === "logs" && (
            <button
              onClick={async () => {
                const response = await fetch(
                  api + "/api/v1/logs/export?q=" + encodeURIComponent(query),
                  { credentials: "include" },
                );
                if (!response.ok) return void toast.error("Log export failed");
                const url = URL.createObjectURL(await response.blob()),
                  link = document.createElement("a");
                link.href = url;
                link.download = "ci-events.ndjson";
                link.click();
                URL.revokeObjectURL(url);
              }}
            >
              Export filtered logs
            </button>
          )}
          <button aria-label="Refresh records" onClick={() => q.refetch()}>
            <RefreshCw size={16} aria-hidden /> Refresh
          </button>
        </div>
      </div>
      {section === "activity" && (
        <p className="muted">
          Operational events stream live over an authenticated event stream.
        </p>
      )}
      {section === "logs" && (
        <p className="muted">
          Worker operational events. GitHub job logs are downloaded from each
          run or job; runner log snapshots are on each runner.
        </p>
      )}
      {section === "repositories" && (
        <BulkRepositories
          ids={[...selected]}
          clear={() => setSelected(new Set())}
        />
      )}
      {q.isLoading ? (
        <Loading />
      ) : q.error && !q.data ? (
        <Failure error={q.error} retry={() => q.refetch()} />
      ) : (
        <>
          {q.data.items?.length ? (
            <Table
              section={section}
              items={q.data.items ?? []}
              selected={section === "repositories" ? selected : undefined}
              onSelect={
                section === "repositories" &&
                !q.isPlaceholderData &&
                input === query
                  ? setSelected
                  : undefined
              }
            />
          ) : (
            <div className="records-empty">
              <Empty
                title={
                  query || filter ? "No matching records" : "No records yet"
                }
              >
                {query || filter
                  ? "Try a different search or clear the current filters."
                  : (emptyListHints[section] ??
                    "Records appear here after activity is recorded.")}
              </Empty>
              {(query || filter) && (
                <button
                  type="button"
                  onClick={() =>
                    updateViewParams({ q: null, filter: null, page: null })
                  }
                >
                  Clear filters
                </button>
              )}
            </div>
          )}
          {(page > 0 || q.data.hasMore) && (
            <div className="pagination">
              <button
                disabled={page === 0}
                onClick={() =>
                  updateViewParams({ page: page > 1 ? String(page - 1) : null })
                }
              >
                Previous
              </button>
              <span>Page {page + 1}</span>
              <button
                disabled={!q.data.hasMore || page === 100000}
                onClick={() => updateViewParams({ page: String(page + 1) })}
              >
                Next
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}
function Content({ section, id }: { section: string; id?: string }) {
  if (id) {
    const detailViews: Record<string, React.ReactNode> = {
      servers: <ServerDetail id={id} />,
      repositories: <RepositoryDetail id={id} />,
      workflows: <WorkflowDetail id={id} />,
      runs: <RunDetail id={id} />,
      jobs: <JobDetail id={id} />,
      incidents: <IncidentTimeline id={id} />,
      runners: <RunnerDetail name={decodeURIComponent(id)} />,
    };
    return detailViews[section] ?? <Link href={"/" + section}>Back</Link>;
  }
  switch (section) {
    case "overview":
      return <Overview />;
    case "planning":
      return (
        <Tabs
          label="Planning tools"
          keepMounted
          tabs={[
            ["Replay and cost", <Planning key="replay" />],
            ["Latency targets", <ServiceTargets key="targets" />],
            ["Policy reviews", <SchedulerPolicy key="policy" />],
          ]}
        />
      );
    case "scheduling":
      return <Scheduling />;
    case "runs":
      return (
        <>
          <SavedRuns />
          <List section={section} />
        </>
      );
    case "failures":
      return <FailureIntelligence />;
    case "analytics":
      return <Analytics />;
    case "incidents":
      return (
        <Tabs
          label="Incident reports"
          tabs={[
            ["Recent job failures", <Incidents />],
            ["Owner alerts", <OwnerAlertInbox />],
          ]}
        />
      );
    case "security":
      return <Security />;
    case "settings":
      return <Settings />;
    case "backups":
      return <Backups />;
    case "operators":
      return <Operators />;
    case "workflow-drift":
      return <DriftInbox />;
    case "metrics":
      return <Metrics />;
    default:
      return <List section={section} />;
  }
}
function CommandPalette() {
  const [open, setOpen] = useState(false),
    [input, setInput] = useState(""),
    [term, setTerm] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setTerm(input), 250);
    return () => clearTimeout(t);
  }, [input]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const q = useQuery({
    queryKey: ["global-search", term],
    queryFn: () => request("search?q=" + encodeURIComponent(term)),
    enabled: open && term.length >= 2,
  });
  const settings = findSettings(input);
  const href = (r: any) => `/${r.kind}/${encodeURIComponent(r.id)}`;
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button
          aria-label="Search platform"
          title="Search pages, settings, and records"
        >
          <Search size={16} />
          <span className="header-action-label">Search</span> <kbd>Ctrl K</kbd>
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="dialog" onInteractOutside={keepOpen}>
          <Dialog.Title>Search your CI platform</Dialog.Title>
          <Dialog.Description>
            Find a repository, workflow, worker, page, or setting.
          </Dialog.Description>
          <input
            aria-label="Search platform records"
            autoFocus
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Repository, server, or setting…"
            maxLength={100}
          />
          {!!settings.length && (
            <nav aria-label="Matching settings" className="settings-results">
              <h3>Settings</h3>
              {settings.map(([label, href, location]) => (
                <Dialog.Close asChild key={label}>
                  <Link className="search-result" href={href}>
                    <span>{label}</span>
                    <small>{location}</small>
                  </Link>
                </Dialog.Close>
              ))}
            </nav>
          )}
          <nav className="palette-results" aria-label="Pages">
            {(input.trim()
              ? pages
              : pages.filter(([key]) => primaryPages.has(key))
            )
              .filter((i) => i[1].toLowerCase().includes(input.toLowerCase()))
              .map((i) => (
                <Dialog.Close asChild key={i[0]}>
                  <Link href={"/" + i[0]}>{i[1]}</Link>
                </Dialog.Close>
              ))}
          </nav>
          {q.error && <p role="alert">{q.error.message}</p>}
          {q.data?.items?.map((r: any) => (
            <Dialog.Close asChild key={r.kind + r.id}>
              <Link className="search-result" href={href(r)}>
                <span>{r.name}</span>
                <small>{r.kind}</small>
              </Link>
            </Dialog.Close>
          ))}
          {term.length >= 2 &&
            !settings.length &&
            !q.isFetching &&
            q.data?.items?.length === 0 && <p>No matching records.</p>}
          <Dialog.Close asChild>
            <button>Close</button>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
function Notifications() {
  const [open, setOpen] = useState(false),
    client = useQueryClient(),
    q = useQuery({
      queryKey: ["notifications"],
      queryFn: () => request("notifications"),
      refetchInterval: 30000,
    });
  const unread = q.data?.items?.filter((n: any) => !n.read_at).length ?? 0;
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button aria-label="Notifications" title="Notifications">
          <Bell size={16} />
          <span className="header-action-label">Alerts</span>
          {unread > 0 && <span className="badge">{unread}</span>}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="dialog" onInteractOutside={keepOpen}>
          <Dialog.Title>Notifications</Dialog.Title>
          <Dialog.Description>
            In-app alerts for the events selected in Settings.
          </Dialog.Description>
          <button
            onClick={async () => {
              await request("notifications/read", "POST", {});
              await client.invalidateQueries({ queryKey: ["notifications"] });
            }}
          >
            Mark all read
          </button>
          {q.data?.items?.length ? (
            q.data.items.map((n: any) => (
              <article className="notice" key={n.id}>
                <strong>{n.event}</strong>
                <p>{n.target}</p>
                <small>{new Date(n.created_at).toLocaleString()}</small>
              </article>
            ))
          ) : (
            <p>No notifications recorded.</p>
          )}
          <Dialog.Close asChild>
            <button>Close</button>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
function NavigationLinks({
  groups,
  section,
  onNavigate,
}: {
  groups: NavigationGroup[];
  section: string;
  onNavigate: () => void;
}) {
  return groups.map((group) => (
    <div className="nav-group" key={group.label}>
      {group.label !== "Workspace" && <p>{group.label}</p>}
      {group.items.map(([key, label, Icon]) => (
        <Link
          key={key}
          href={"/" + key}
          aria-current={section === key ? "page" : undefined}
          className={section === key ? "selected" : ""}
          onClick={onNavigate}
        >
          <Icon size={17} aria-hidden />
          {label}
        </Link>
      ))}
    </div>
  ));
}
function Shell({ section, id }: { section: string; id?: string }) {
  const [session, setSession] = useState<any | null | false>(null),
    [menu, setMenu] = useState(false),
    [toolsOverride, setToolsOverride] = useState<{
      section: string;
      open: boolean;
    }>(),
    [dark, setDark] = useState<boolean | null>(null),
    [live, setLive] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const toolsOpen =
    toolsOverride?.section === section
      ? toolsOverride.open
      : !primaryPages.has(section);
  const closeMenu = () => setMenu(false);
  useEffect(() => {
    if (!menu) return;
    document
      .querySelector<HTMLElement>(
        "#sidebar [aria-current=page], #sidebar .brand",
      )
      ?.focus();
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setMenu(false);
      menuButton.current?.focus();
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [menu]);
  const client = useQueryClient();
  useEffect(() => {
    const expire = () => {
      setSession(false);
      client.clear();
      setCsrf("");
      toast.error("Session expired. Sign in again.");
    };
    window.addEventListener("ci-session-expired", expire);
    return () => window.removeEventListener("ci-session-expired", expire);
  }, [client]);
  const load = () =>
    request("auth/session")
      .catch(() => request("operator/session"))
      .then((v) => {
        setCsrf(v.csrf);
        setSession(v);
      })
      .catch(() => setSession(false));
  useEffect(() => {
    void load();
    let theme: string | null = null;
    try {
      theme = localStorage.getItem("ci-theme");
    } catch {
      /* storage may be unavailable */
    }
    setDark(theme === "dark");
  }, []);
  useEffect(() => {
    if (dark === null) return;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    try {
      localStorage.setItem("ci-theme", dark ? "dark" : "light");
    } catch {
      /* storage may be unavailable */
    }
  }, [dark]);
  // Warn before the 12-hour session expires so unsaved work is not lost.
  useEffect(() => {
    if (!session?.expiresAt) return;
    const remaining = new Date(session.expiresAt).getTime() - Date.now();
    const warn = setTimeout(
      () => toast.warning("Your session expires in 10 minutes."),
      Math.max(0, remaining - 600000),
    );
    return () => clearTimeout(warn);
  }, [session]);
  useEffect(() => {
    if (!session || session.role === "operator") return;
    const events = new EventSource(api + "/api/v1/events", {
      withCredentials: true,
    });
    let pending: ReturnType<typeof setTimeout> | null = null;
    events.onopen = () => setLive(true);
    events.onerror = () => setLive(false);
    events.addEventListener("operational", () => {
      // Coalesce bursts of events into one refresh.
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        void client.invalidateQueries();
      }, 1000);
    });
    return () => {
      if (pending) clearTimeout(pending);
      events.close();
    };
  }, [session, client]);
  const current = pages.find((i) => i[0] === section);
  if (session === null)
    return (
      <main className="session-check">
        <p>Checking session…</p>
      </main>
    );
  if (session === false)
    return (
      <Login
        onLogin={() => {
          void load();
          void client.invalidateQueries();
        }}
      />
    );
  if (session.role === "operator")
    return (
      <OperatorConsole
        logout={async () => {
          await request("operator/logout", "POST", {});
          client.clear();
          setCsrf("");
          setSession(false);
        }}
      />
    );
  return (
    <div className="shell">
      <a className="skip" href="#content">
        Skip to content
      </a>
      {menu && <div className="nav-backdrop" aria-hidden onClick={closeMenu} />}
      <aside className={menu ? "open" : ""} id="sidebar">
        <Link href="/" className="brand" onClick={closeMenu}>
          <span className="brand-icon">
            <Terminal size={20} aria-hidden />
          </span>
          Self-Hosted CI
        </Link>
        <nav aria-label="Main navigation" className="main-navigation">
          <NavigationLinks
            groups={groups}
            section={section}
            onNavigate={closeMenu}
          />
          <button
            type="button"
            className="nav-disclosure"
            aria-expanded={toolsOpen}
            aria-controls="advanced-navigation"
            onClick={() => setToolsOverride({ section, open: !toolsOpen })}
          >
            <Plus size={17} aria-hidden /> More tools{" "}
            <ChevronDown size={16} aria-hidden />
          </button>
          <div id="advanced-navigation" hidden={!toolsOpen}>
            <NavigationLinks
              groups={toolGroups}
              section={section}
              onNavigate={closeMenu}
            />
          </div>
        </nav>
      </aside>
      <div className="main">
        <header>
          <div className="actions">
            <button
              ref={menuButton}
              className="mobile"
              aria-label="Toggle navigation"
              aria-expanded={menu}
              aria-controls="sidebar"
              onClick={() => setMenu(!menu)}
            >
              {menu ? <X /> : <Menu />}
            </button>
            <nav aria-label="Breadcrumb" className="breadcrumbs">
              {id && <Link href="/">Home</Link>}
              {id && <span aria-hidden>/</span>}
              {id ? (
                <Link href={"/" + section}>{current?.[1]}</Link>
              ) : (
                <strong>{current?.[1] ?? "Unknown page"}</strong>
              )}
              {id && (
                <>
                  <span>/</span>
                  <strong>{decodeURIComponent(id).slice(0, 40)}</strong>
                </>
              )}
            </nav>
          </div>
          <div className="actions">
            <span
              className={"live " + (live ? "on" : "")}
              title={
                live ? "Live updates connected" : "Live updates reconnecting"
              }
              aria-label={
                live ? "Live updates connected" : "Live updates reconnecting"
              }
            />
            <CommandPalette />
            <Notifications />
            <button
              aria-label="Toggle theme"
              title={dark ? "Use light theme" : "Use dark theme"}
              onClick={() => setDark(!dark)}
            >
              {dark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
            <button
              aria-label="Sign out"
              title="Sign out"
              onClick={async () => {
                await request("auth/logout", "POST", {});
                client.clear();
                setSession(false);
              }}
            >
              <LogOut size={18} />
            </button>
          </div>
        </header>
        <main className="content" id="content">
          <div className="page-heading">
            <div>
              <h1>{current?.[1] ?? "Page not found"}</h1>
              {!id && descriptions[section] && (
                <p className="muted">{descriptions[section]}</p>
              )}
            </div>
          </div>
          {current ? (
            <Suspense fallback={<Loading />}>
              <Content key={section + (id ?? "")} section={section} id={id} />
            </Suspense>
          ) : (
            <Link href="/">Return to overview</Link>
          )}
        </main>
      </div>
      <Reauthenticate
        method={session.method}
        twoStep={!!session.twoStep}
        passkey={!!session.passkey}
      />
    </div>
  );
}
/**
 * Mounted once by the root layout, so the session, cached data, live connection and sidebar
 * survive navigation. Only the content area changes with the path.
 */
export function Dashboard() {
  const [first, second] = usePathname().split("/").filter(Boolean);
  const section = first ?? "overview",
    id = second;
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: 1, staleTime: 10000, refetchOnWindowFocus: true },
        },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <Shell section={section} id={id} />
      <Toaster position="bottom-right" />
    </QueryClientProvider>
  );
}
