"use client";

import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, request } from "../../lib/api";
import { updateViewParams, useViewParams } from "../../lib/view-params";
import { Badge, Editor, Failure, Loading, timeAgo } from "../ui";

type Run = {
  id: string;
  attempt: number;
  branch: string;
  name: string;
  finished: string;
};
type Incident = {
  id: string;
  repositoryId: string;
  repository: string;
  team: string;
  count: number;
  open: boolean;
  acknowledgement: { at: string; note: string | null } | null;
  deliveries: Delivery[];
  first: Run;
  last: Run;
};
type Inbox = {
  total: number;
  page: number;
  pageSize: number;
  repositories: { id: string; name: string }[];
  items: Incident[];
};
const states = [
  ["active", "Active"],
  ["unacknowledged", "Needs acknowledgement"],
  ["acknowledged", "Acknowledged"],
  ["recovered", "Recovered"],
  ["all", "All statuses"],
] as const;

type Delivery = {
  event: "ci.failure.opened" | "ci.failure.recovered";
  state: "queued" | "retrying" | "delivered" | "exhausted";
  failures: number;
  deliveredAt: string | null;
  retryAt: string | null;
};
function WebhookDeliveries({ deliveries }: { deliveries: Delivery[] }) {
  return (
    <details>
      <summary>Webhook delivery</summary>
      {deliveries.length ? (
        <ul className="list">
          {deliveries.map((d) => (
            <li key={d.event}>
              {d.event === "ci.failure.opened"
                ? "Failure notification"
                : "Recovery notification"}{" "}
              <Badge value={d.state} />
              {d.failures > 0 && (
                <>
                  {" "}
                  · {d.failures} failed{" "}
                  {d.failures === 1 ? "attempt" : "attempts"}
                </>
              )}
              {d.deliveredAt && <> · delivered {timeAgo(d.deliveredAt)}</>}
              {d.retryAt &&
                (Date.parse(d.retryAt) > Date.now() ? (
                  <>
                    {" "}
                    · retry eligible at{" "}
                    <time dateTime={d.retryAt}>
                      {new Date(d.retryAt).toLocaleString()}
                    </time>
                  </>
                ) : (
                  <> · eligible to retry</>
                ))}
            </li>
          ))}
        </ul>
      ) : (
        <p>No delivery record is available for this occurrence.</p>
      )}
    </details>
  );
}
function Acknowledgement({ item }: { item: Incident }) {
  const client = useQueryClient();
  const path = `owner-alerts/inbox/${encodeURIComponent(item.id)}/acknowledgement`;
  const refresh = () =>
    client.invalidateQueries({ queryKey: ["owner-alert-inbox"] });
  const remove = useMutation({
    mutationFn: () => request(path, "DELETE"),
    onSuccess: refresh,
    onError: (error) => toast.error(error.message),
  });
  if (item.acknowledgement)
    return (
      <>
        <p>
          <Badge value="Acknowledged" /> · {timeAgo(item.acknowledgement.at)}
          {item.acknowledgement.note && <> · {item.acknowledgement.note}</>}
        </p>
        {item.open && (
          <button
            type="button"
            disabled={remove.isPending}
            onClick={() => remove.mutate()}
          >
            Remove acknowledgement
          </button>
        )}
      </>
    );
  if (!item.open) return null;
  return (
    <Editor
      title="Acknowledge owner alert"
      label="Acknowledge"
      submitLabel="Acknowledge alert"
      description="Administrators can see your optional handoff note of up to 500 characters."
      initial={{ note: "" }}
      optionalFields={["note"]}
      fieldLabels={{ note: "Handoff note" }}
      submit={({ note }) => request(path, "PUT", { note })}
    />
  );
}

type AlertActivity = {
  activity: { at: string | null; title: string; runId?: string }[];
  capped: boolean;
};
function IncidentActivity({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const path = `owner-alerts/inbox/${encodeURIComponent(id)}`;
  const q = useQuery<AlertActivity>({
    queryKey: ["owner-alert-inbox", id, "activity"],
    queryFn: () => request(path + "/activity"),
    enabled: open,
    refetchInterval: 30000,
  });
  const handoff = useMutation({
    mutationFn: async () => {
      const response = await fetch(api + "/api/v1/" + path + "/handoff.md", {
        credentials: "include",
        cache: "no-store",
      });
      if (!response.ok) throw new Error("Incident handoff download failed");
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `ci-owner-alert-${id.replaceAll(":", "-")}.md`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    onError: (error) => toast.error(error.message),
  });
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Incident activity</summary>
      {open && q.isLoading && <Loading />}
      {q.error && !q.data && (
        <Failure error={q.error} retry={() => q.refetch()} />
      )}
      {q.data && (
        <>
          {q.data.capped && (
            <p>Showing the latest 100 retained acknowledgement changes.</p>
          )}
          <ol className="list">
            {q.data.activity.map((entry, index) => (
              <li key={index}>
                {entry.at ? (
                  <time dateTime={entry.at}>
                    {new Date(entry.at).toLocaleString()}
                  </time>
                ) : (
                  "Time unavailable"
                )}
                {" · "}
                {entry.title}
                {entry.runId && (
                  <>
                    {" · "}
                    <Link href={`/runs/${entry.runId}`}>
                      Run #{entry.runId}
                    </Link>
                  </>
                )}
              </li>
            ))}
          </ol>
          <button
            type="button"
            disabled={handoff.isPending}
            onClick={() => handoff.mutate()}
          >
            Download handoff
          </button>
        </>
      )}
    </details>
  );
}

export function OwnerAlertInbox() {
  const params = useViewParams();
  const repository = params.get("repository") ?? "";
  const status =
    states.find(([key]) => key === params.get("status"))?.[0] ?? "active";
  const ageParam = params.get("minimumAge");
  const minimumAge =
    status !== "recovered" && (ageParam === "1h" || ageParam === "24h")
      ? ageParam
      : "";
  const requested = Number(params.get("page") ?? 0);
  const page =
    Number.isInteger(requested) && requested >= 0 && requested <= 10000
      ? requested
      : 0;
  const search = new URLSearchParams({ status, page: String(page) });
  if (minimumAge) search.set("minimumAge", minimumAge);
  if (/^[1-9]\d{0,17}$/.test(repository)) search.set("repository", repository);
  const q = useQuery<Inbox>({
    queryKey: ["owner-alert-inbox", search.toString()],
    queryFn: () => request(`owner-alerts/inbox?${search}`),
    refetchInterval: 30000,
  });
  return (
    <section className="panel">
      <h3>Owner alert inbox</h3>
      <div className="toolbar">
        <label>
          Repository{" "}
          <select
            aria-label="Filter by repository"
            value={repository}
            onChange={(e) =>
              updateViewParams({
                repository: e.target.value || null,
                page: null,
              })
            }
          >
            <option value="">All configured repositories</option>
            {q.data?.repositories.map((r) => (
              <option value={r.id} key={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Status{" "}
          <select
            aria-label="Filter by alert status"
            value={status}
            onChange={(e) =>
              updateViewParams({
                status: e.target.value,
                page: null,
                ...(e.target.value === "recovered" ? { minimumAge: null } : {}),
              })
            }
          >
            {states.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Open for{" "}
          <select
            aria-label="Filter by open duration"
            value={minimumAge}
            disabled={status === "recovered"}
            onChange={(e) =>
              updateViewParams({
                minimumAge: e.target.value || null,
                page: null,
              })
            }
          >
            <option value="">Any duration</option>
            <option value="1h">At least 1 hour</option>
            <option value="24h">At least 24 hours</option>
          </select>
        </label>
      </div>
      {q.isLoading && <Loading />}
      {q.error && !q.data && (
        <Failure error={q.error} retry={() => q.refetch()} />
      )}
      {q.data &&
        (q.data.items.length ? (
          <ul className="list">
            {q.data.items.map((item) => (
              <li key={item.id}>
                <h4>
                  {item.repository} · {item.last.name}
                </h4>
                <p>
                  {item.last.branch} · {item.team} ·{" "}
                  <Badge value={item.open ? "Active" : "Recovered"} /> ·{" "}
                  {item.count} failed{" "}
                  {item.count === 1 ? "attempt" : "attempts"}
                </p>
                <p>
                  Opened {timeAgo(item.first.finished)} · Updated{" "}
                  {timeAgo(item.last.finished)} ·{" "}
                  <Link href={`/runs/${item.last.id}`}>View latest run</Link>
                </p>
                <Acknowledgement item={item} />
                <WebhookDeliveries deliveries={item.deliveries} />
                <IncidentActivity id={item.id} />
              </li>
            ))}
          </ul>
        ) : (
          <p>
            {q.data.repositories.length
              ? "No alerts match these filters."
              : "No eligible private repositories have owner alerts configured."}
          </p>
        ))}
      {!!q.data && (q.data.total > q.data.pageSize || page > 0) && (
        <div className="toolbar">
          <button
            type="button"
            disabled={page === 0}
            onClick={() =>
              updateViewParams({ page: page > 1 ? String(page - 1) : null })
            }
          >
            Previous page
          </button>
          <span>Page {page + 1}</span>
          <button
            type="button"
            disabled={(page + 1) * q.data.pageSize >= q.data.total}
            onClick={() => updateViewParams({ page: String(page + 1) })}
          >
            Next page
          </button>
        </div>
      )}
    </section>
  );
}
