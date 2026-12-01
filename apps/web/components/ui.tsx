"use client";
import {
  useEffect,
  useLayoutEffect,
  useState,
  useId,
  type ReactNode,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Box } from "lucide-react";
import { updateViewParams, useViewParams } from "../lib/view-params";
import { fieldLabel, Fields } from "./fields";

/**
 * Passed to every dialog: clicking outside (or on a toast) must not discard what was typed.
 * Escape and the dialog's own Close or Cancel button still close it.
 */
export const keepOpen = (event: Event) => event.preventDefault();

export function Badge({ value, tone }: { value: unknown; tone?: string }) {
  const text =
    value === null || value === undefined || value === ""
      ? "unknown"
      : String(value);
  return (
    <span
      className={"badge " + (tone ?? text.toLowerCase().replaceAll(" ", "-"))}
    >
      {text.replaceAll("_", " ")}
    </span>
  );
}
export function timeAgo(value: unknown) {
  if (!value) return "Never";
  const ms = Date.now() - new Date(String(value)).getTime();
  if (Number.isNaN(ms)) return "Unknown";
  // Small clock differences between browser and server must not read as negative.
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
export function duration(seconds: unknown) {
  const n = Number(seconds);
  if (seconds === null || seconds === undefined || !Number.isFinite(n))
    return "No data";
  if (n < 60) return `${Math.round(n)}s`;
  if (n < 3600) return `${Math.floor(n / 60)}m ${Math.round(n % 60)}s`;
  return `${Math.floor(n / 3600)}h ${Math.round((n % 3600) / 60)}m`;
}
/** Unavailable values are shown as such, never as zero. */
export function value(v: unknown, suffix = "") {
  return v === null || v === undefined || Number.isNaN(v) ? (
    <span className="muted">No data</span>
  ) : (
    `${v}${suffix}`
  );
}
export function Stat({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <article>
      <span>{label}</span>
      <strong>{children}</strong>
      {hint && <small>{hint}</small>}
    </article>
  );
}
export function Empty({
  title = "No records yet",
  children,
}: {
  title?: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty">
      <Box />
      <h3>{title}</h3>
      <p>
        {children ??
          "Connected infrastructure and synchronized GitHub activity will appear here."}
      </p>
    </div>
  );
}
export function Failure({
  error,
  retry,
}: {
  error: Error;
  retry?: () => void;
}) {
  return (
    <div className="notice error" role="alert">
      <h3>Unable to load data</h3>
      <p>{error.message}</p>
      {retry && <button onClick={retry}>Retry</button>}
    </div>
  );
}
export function Loading({ label = "Loading records" }: { label?: string }) {
  return <div className="skeleton" aria-label={label} role="status" />;
}
const openDrafts = new Set<() => void>();
export function Disclosure({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  const [visited, setVisited] = useState(false);
  return (
    <details
      className="panel detail-disclosure"
      onToggle={(event) => {
        if (event.currentTarget.open) setVisited(true);
      }}
    >
      <summary>{title}</summary>
      {visited && <div className="disclosure-content">{children}</div>}
    </details>
  );
}

export function useSettingTarget(id?: string) {
  const target = useViewParams().get("setting");
  useEffect(() => {
    if (!id || target !== id) return;
    const control = document.getElementById(id);
    control?.focus({ preventScroll: true });
    control?.scrollIntoView({ block: "center" });
  }, [id, target]);
}

export function Tabs({
  tabs,
  label = "Sections",
  keepMounted = false,
  aliases,
}: {
  tabs: [string, ReactNode, string?][];
  label?: string;
  keepMounted?: boolean;
  aliases?: Record<string, string>;
}) {
  const params = useViewParams();
  const slugs = tabs.map(
    ([name, , slug]) =>
      slug ??
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/-$/, ""),
  );
  const tab = params.get("tab") ?? "";
  const requested = Math.max(0, slugs.indexOf(aliases?.[tab] ?? tab));
  const [selected, setSelected] = useState(requested);
  const selectedTab = slugs[selected] ?? null;
  useLayoutEffect(() => {
    if (requested === selected) return;
    if (
      openDrafts.size &&
      !window.confirm("Discard unsaved changes and switch tabs?")
    ) {
      updateViewParams({ tab: selectedTab }, true);
      return;
    }
    for (const discard of openDrafts) discard();
    setSelected(requested);
  }, [requested, selected, selectedTab]);
  const [visited, setVisited] = useState(() => new Set([selected]));
  if (keepMounted && !visited.has(selected))
    setVisited(new Set([...visited, selected]));
  const id = useId();
  const activate = (index: number) => {
    if (selected !== index)
      updateViewParams({ tab: slugs[index] ?? null, setting: null });
  };
  return (
    <div className="tabs">
      <div role="tablist" aria-label={label} className="tablist">
        {tabs.map(([name], index) => (
          <button
            type="button"
            key={name}
            role="tab"
            id={`${id}-tab-${index}`}
            aria-selected={selected === index}
            aria-controls={`${id}-panel-${index}`}
            tabIndex={selected === index ? 0 : -1}
            className={selected === index ? "selected" : ""}
            onClick={() => activate(index)}
            onKeyDown={(event) => {
              const keys: Record<string, number> = {
                ArrowRight: (index + 1) % tabs.length,
                ArrowLeft: (index - 1 + tabs.length) % tabs.length,
                Home: 0,
                End: tabs.length - 1,
              };
              const next = keys[event.key];
              if (next === undefined) return;
              event.preventDefault();
              activate(next);
              document.getElementById(`${id}-tab-${next}`)?.focus();
            }}
          >
            {name}
          </button>
        ))}
      </div>
      {tabs.map(([name, content], index) => (
        <div
          key={name}
          role="tabpanel"
          id={`${id}-panel-${index}`}
          aria-labelledby={`${id}-tab-${index}`}
          tabIndex={0}
          hidden={selected !== index}
        >
          {(selected === index || (keepMounted && visited.has(index))) &&
            content}
        </div>
      ))}
    </div>
  );
}
export function Confirm({
  label,
  detail,
  run,
  danger,
  confirmText,
  primary,
  children,
}: {
  label: string;
  detail: string;
  run: () => Promise<unknown>;
  danger?: boolean;
  primary?: boolean;
  /** When set, the administrator must type this exact text to confirm. */
  confirmText?: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [typed, setTyped] = useState(""),
    [error, setError] = useState("");
  const client = useQueryClient();
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        setTyped("");
        setError("");
      }}
    >
      <Dialog.Trigger asChild>
        <button className={danger ? "danger" : primary ? "primary" : undefined}>
          {label}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="dialog" onInteractOutside={keepOpen}>
          <Dialog.Title>{label}</Dialog.Title>
          <Dialog.Description>{detail}</Dialog.Description>
          {children}
          {confirmText && (
            <label>
              Type <code>{confirmText}</code> to confirm
              <input
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                aria-label="Confirmation text"
              />
            </label>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="actions">
            <Dialog.Close asChild>
              <button>Cancel</button>
            </Dialog.Close>
            <button
              className={danger ? "danger primary" : "primary"}
              disabled={busy || (!!confirmText && typed !== confirmText)}
              onClick={async () => {
                setError("");
                setBusy(true);
                try {
                  await run();
                  await client.invalidateQueries();
                  toast.success("Request accepted");
                  setOpen(false);
                } catch (e) {
                  setError((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? "Working…" : label}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function MoreActions({ children }: { children: ReactNode }) {
  return (
    <details className="more-actions">
      <summary>More actions</summary>
      <div className="actions">{children}</div>
    </details>
  );
}
export type Options = Record<string, { value: string; label: string }[]>;
type Change = { key: string; path: string[]; before: unknown; after: unknown };

function editChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  prefix: string[] = [],
): Change[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(
    (key) => {
      const previous = before[key],
        next = after[key];
      const path = [...prefix, key];
      if (JSON.stringify(previous) === JSON.stringify(next)) return [];
      if (
        previous &&
        next &&
        typeof previous === "object" &&
        typeof next === "object" &&
        !Array.isArray(previous) &&
        !Array.isArray(next)
      ) {
        return editChanges(
          previous as Record<string, unknown>,
          next as Record<string, unknown>,
          path,
        );
      }
      return [{ key, path, before: previous, after: next }];
    },
  );
}

function displayEditValue(
  value: unknown,
  options: Options[string] | undefined,
): string {
  if (Array.isArray(value))
    return value.length
      ? value.map((item) => displayEditValue(item, options)).join(", ")
      : "None";
  if (value == null || value === "") return "None";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return (
    options?.find((option) => option.value === value)?.label ??
    (typeof value === "object" ? JSON.stringify(value) : String(value))
  );
}
export function Editor({
  title,
  initial,
  submit,
  label = "Edit",
  options,
  description,
  onDone,
  primary,
  submitLabel = "Save changes",
  fieldLabels,
  numberFields,
  optionalGroups,
  optionalFields,
  jsonFileFields,
  controlId,
  reviewChanges = false,
}: {
  title: string;
  initial: Record<string, any>;
  submit: (v: any) => Promise<unknown>;
  label?: string;
  options?: Options;
  description?: string;
  onDone?: (result: unknown) => void;
  primary?: boolean;
  submitLabel?: string;
  fieldLabels?: Record<string, string>;
  numberFields?: string[];
  optionalGroups?: string[];
  optionalFields?: string[];
  jsonFileFields?: Record<string, "single" | "multiple">;
  controlId?: string;
  reviewChanges?: boolean;
}) {
  const [open, setOpen] = useState(false),
    [values, setValues] = useState(initial),
    [baseline, setBaseline] = useState(initial),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [reviewing, setReviewing] = useState(false),
    [discarding, setDiscarding] = useState(false);
  const client = useQueryClient();
  useSettingTarget(controlId);
  const changes = open ? editChanges(baseline, values) : [];
  const dirty = changes.length > 0;
  useEffect(() => {
    if (!dirty) return;
    const discard = () => setOpen(false);
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    openDrafts.add(discard);
    window.addEventListener("beforeunload", warn);
    return () => {
      openDrafts.delete(discard);
      window.removeEventListener("beforeunload", warn);
    };
  }, [dirty]);
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        if (!next && dirty) {
          setDiscarding(true);
          return;
        }
        setOpen(next);
        setError("");
        if (next) {
          setValues(initial);
          setBaseline(initial);
          setReviewing(false);
          setDiscarding(false);
        }
      }}
    >
      <Dialog.Trigger asChild>
        <button
          id={controlId}
          type="button"
          className={primary ? "primary" : undefined}
        >
          {label}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="dialog" onInteractOutside={keepOpen}>
          <Dialog.Title>{title}</Dialog.Title>
          <Dialog.Description>
            {description ??
              "Review the settings before saving. Safety limits are enforced by the API and worker."}
          </Dialog.Description>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (discarding || busy) return;
              setError("");
              if (reviewChanges && !reviewing) {
                if (dirty) setReviewing(true);
                return;
              }
              setBusy(true);
              try {
                const result = await submit(values);
                await client.invalidateQueries();
                toast.success("Saved");
                setOpen(false);
                onDone?.(result);
              } catch (error) {
                setError((error as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {reviewing ? (
              <section className="change-review" aria-label="Review changes">
                <h3>Review changes</h3>
                <dl className="kv">
                  {changes.map(({ key, path, before, after }) => (
                    <div key={path.join(".")}>
                      <dt>
                        {path
                          .map(
                            (part) => fieldLabels?.[part] ?? fieldLabel(part),
                          )
                          .join(" · ")}
                      </dt>
                      <dd>
                        {displayEditValue(before, options?.[key])} →{" "}
                        {displayEditValue(after, options?.[key])}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            ) : (
              <Fields
                value={values}
                onChange={setValues}
                options={options}
                labels={fieldLabels}
                numberFields={numberFields}
                optionalGroups={optionalGroups}
                optionalFields={optionalFields}
                jsonFileFields={jsonFileFields}
              />
            )}
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            {discarding ? (
              <div className="notice" role="alert">
                <p>Discard your unsaved changes?</p>
                <div className="actions">
                  <button type="button" onClick={() => setDiscarding(false)}>
                    Keep editing
                  </button>
                  <button
                    className="danger"
                    type="button"
                    onClick={() => {
                      setDiscarding(false);
                      setOpen(false);
                    }}
                  >
                    Discard changes
                  </button>
                </div>
              </div>
            ) : (
              <div className="actions">
                <Dialog.Close asChild>
                  <button type="button" disabled={busy}>
                    Cancel
                  </button>
                </Dialog.Close>
                {reviewing && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setReviewing(false)}
                  >
                    Back to edit
                  </button>
                )}
                <button
                  type="submit"
                  className="primary"
                  disabled={busy || (reviewChanges && !dirty)}
                >
                  {busy
                    ? "Working…"
                    : reviewChanges && !reviewing
                      ? "Review changes"
                      : submitLabel}
                </button>
              </div>
            )}
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function KeyValues({ entries }: { entries: [string, ReactNode][] }) {
  return (
    <dl className="kv">
      {entries.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>
            {v === null || v === undefined || v === "" ? (
              <span className="muted">—</span>
            ) : (
              v
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}
