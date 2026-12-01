"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { updateViewParams, useViewParams } from "../../lib/view-params";
import { Badge, Failure, Loading, timeAgo } from "../ui";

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
  ["recovered", "Recovered"],
  ["all", "All statuses"],
] as const;

export function OwnerAlertInbox() {
  const params = useViewParams();
  const repository = params.get("repository") ?? "";
  const status =
    states.find(([key]) => key === params.get("status"))?.[0] ?? "active";
  const requested = Number(params.get("page") ?? 0);
  const page =
    Number.isInteger(requested) && requested >= 0 && requested <= 10000
      ? requested
      : 0;
  const search = new URLSearchParams({ status, page: String(page) });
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
            value={status}
            onChange={(e) =>
              updateViewParams({ status: e.target.value, page: null })
            }
          >
            {states.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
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
