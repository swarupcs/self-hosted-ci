"use client";
import Link from "next/link";
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { Badge, Confirm, Failure, KeyValues, Loading, timeAgo } from "../ui";

export function RunnerActions({ row }: { row: any }) {
  return (
    <div className="actions">
      {!["destroyed", "failed"].includes(row.state) && (
        <Confirm
          danger
          label="Terminate"
          detail="This stops the managed runner and any job it is running. Cleanup stays tracked until the worker and GitHub confirm it. Requires recent authentication."
          run={() =>
            request(
              `runners/${encodeURIComponent(row.name)}/terminate`,
              "POST",
              {},
            )
          }
        />
      )}
      <Link href={`/runners/${encodeURIComponent(row.name)}`}>Timeline</Link>
    </div>
  );
}
/** Lifecycle timeline. JIT configuration and command payloads are never shown. */
export function RunnerDetail({ name }: { name: string }) {
  const q = useQuery({
    queryKey: ["runner", name],
    queryFn: () => request(`runners/${encodeURIComponent(name)}/timeline`),
    refetchInterval: 5000,
  });
  if (q.isLoading) return <Loading />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const { runner: r, events, commands } = q.data;
  return (
    <>
      <p>
        <Link href="/runners">← All runners</Link>
      </p>
      <div className="page-subheading">
        <h2>
          <code>{r.name}</code>
        </h2>
        <p>
          <Badge value={r.state} />{" "}
          <span className="muted">
            {r.profile} · {r.architecture} · {timeAgo(r.created_at)}
          </span>
        </p>
      </div>
      <RunnerActions row={r} />
      <KeyValues
        entries={[
          [
            "Repository",
            <Link key="r" href={`/repositories/${r.repo_id}`}>
              {r.repository}
            </Link>,
          ],
          [
            "Server",
            <Link key="s" href={`/servers/${r.server_id}`}>
              {r.server_name}
            </Link>,
          ],
          [
            "Intended job",
            <Link key="i" href={`/jobs/${r.job_id}`}>
              {r.job_id}
            </Link>,
          ],
          [
            "Actual assigned job",
            r.actual_job_id ? (
              <Link key="a" href={`/jobs/${r.actual_job_id}`}>
                {r.actual_job_id}
              </Link>
            ) : (
              "Not assigned yet"
            ),
          ],
          [
            "Resources",
            `${r.cpu} CPU · ${r.memory_mb} MB · ${r.disk_gb} GB workspace`,
          ],
          ["GitHub runner ID", r.github_id],
          [
            "Started",
            r.started_at ? new Date(r.started_at).toLocaleString() : null,
          ],
          [
            "Completed",
            r.completed_at ? new Date(r.completed_at).toLocaleString() : null,
          ],
          ["Failure reason", r.failure_reason],
        ]}
      />
      <h3>Lifecycle</h3>
      <ol className="timeline">
        {events.map((e: any, i: number) => (
          <li key={i}>
            <Badge value={e.state} />{" "}
            <span className="muted">
              {new Date(e.created_at).toLocaleString()}
            </span>
          </li>
        ))}
      </ol>
      <h3>Worker commands</h3>
      <ul className="list">
        {commands.map((c: any) => (
          <li key={c.id}>
            <code>{c.type}</code> <Badge value={c.state} />{" "}
            <span className="muted">
              {c.attempts} deliveries · created {timeAgo(c.created_at)}
            </span>
          </li>
        ))}
      </ul>
      <RunnerLogs row={r} />
    </>
  );
}
export function RunnerLogs({ row }: { row: any }) {
  const name = encodeURIComponent(row.name),
    active = ["online", "busy"].includes(row.state);
  const q = useQuery({
    queryKey: ["runner-logs", row.name],
    queryFn: () => request(`runners/${name}/logs`),
    refetchInterval: 5000,
  });
  useEffect(() => {
    if (!active) return;
    const collect = () =>
      void request(`runners/${name}/logs`, "POST", {}).catch(() => {});
    collect();
    const timer = setInterval(collect, 15000);
    return () => clearInterval(timer);
  }, [name, active]);
  return (
    <section>
      <h3>Runner log snapshots</h3>
      <p className="muted">
        Active runners provide bounded, redacted log snapshots every 15 seconds
        while this view is open.
      </p>
      <pre aria-live="polite">
        {q.data?.items?.map((p: any) => p.text).join("\n") ||
          "No log snapshots recorded."}
      </pre>
    </section>
  );
}
