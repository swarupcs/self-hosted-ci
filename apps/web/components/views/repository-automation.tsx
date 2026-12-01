"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { Badge, Failure } from "../ui";

type Preview = {
  pull: number;
  head: string;
  state: string;
  expiresAt: string;
  url?: string;
};
type Incident = {
  open: boolean;
  count: number;
  last: { id: string; name: string; branch: string };
};
export function RepositoryPreviews({ id }: { id: string }) {
  const q = useQuery<{ configured: boolean; previews: Preview[] }>({
    queryKey: ["previews", id],
    queryFn: () => request(`repositories/${id}/previews`),
    refetchInterval: 30000,
  });
  if (q.error) return <Failure error={q.error} retry={() => q.refetch()} />;
  if (!q.data?.configured) return null;
  return (
    <section className="panel">
      <h3>Pull request previews</h3>
      {q.data.previews.length ? (
        <ul className="list">
          {q.data.previews.map((p) => (
            <li key={p.pull}>
              PR #{p.pull} · <code>{p.head.slice(0, 7)}</code> ·{" "}
              <Badge value={p.state} />
              {p.url && (
                <>
                  {" "}
                  ·{" "}
                  <a href={p.url} rel="noreferrer" target="_blank">
                    Open preview
                  </a>{" "}
                  · Expires {new Date(p.expiresAt).toLocaleString()}
                </>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p>
          Add the ci-preview label to an eligible pull request to start a
          preview.
        </p>
      )}
    </section>
  );
}
export function RepositoryOwnerAlerts({ id }: { id: string }) {
  const q = useQuery<{ team: string | null; incidents: Incident[] }>({
    queryKey: ["owner-alerts", id],
    queryFn: () => request(`repositories/${id}/owner-alerts`),
    refetchInterval: 30000,
  });
  if (q.error) return <Failure error={q.error} retry={() => q.refetch()} />;
  if (!q.data?.team) return null;
  return (
    <section className="panel">
      <h3>Owner alerts</h3>
      <p>Failure and recovery alerts are routed to {q.data.team}.</p>
      <Link href={`/incidents?tab=owner-alerts&repository=${id}`}>
        Open owner alert inbox
      </Link>
      {q.data.incidents.length ? (
        <ul className="list">
          {q.data.incidents.map((item) => (
            <li key={item.last.id}>
              {item.last.name} · {item.last.branch} ·{" "}
              <Badge value={item.open ? "open" : "recovered"} /> · {item.count}{" "}
              failed {item.count === 1 ? "attempt" : "attempts"}
            </li>
          ))}
        </ul>
      ) : (
        <p>No failure groups to show.</p>
      )}
    </section>
  );
}
