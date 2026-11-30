"use client";
import { useState, useId, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Box } from "lucide-react";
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
export function Tabs({ tabs }: { tabs: [string, ReactNode][] }) {
  const [selected, setSelected] = useState(0),
    id = useId();
  return (
    <div className="tabs">
      <div role="tablist" aria-label="Sections" className="tablist">
        {tabs.map(([label], i) => (
          <button
            key={label}
            role="tab"
            id={`${id}-tab-${i}`}
            aria-selected={selected === i}
            aria-controls={`${id}-panel-${i}`}
            tabIndex={selected === i ? 0 : -1}
            className={selected === i ? "selected" : ""}
            onClick={() => setSelected(i)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight")
                setSelected((selected + 1) % tabs.length);
              if (e.key === "ArrowLeft")
                setSelected((selected - 1 + tabs.length) % tabs.length);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`${id}-panel-${selected}`}
        aria-labelledby={`${id}-tab-${selected}`}
      >
        {tabs[selected]?.[1]}
      </div>
    </div>
  );
}
export function Confirm({
  label,
  detail,
  run,
  danger,
  confirmText,
  children,
}: {
  label: string;
  detail: string;
  run: () => Promise<unknown>;
  danger?: boolean;
  /** When set, the administrator must type this exact text to confirm. */
  confirmText?: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [typed, setTyped] = useState("");
  const client = useQueryClient();
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        setTyped("");
      }}
    >
      <Dialog.Trigger asChild>
        <button className={danger ? "danger" : undefined}>{label}</button>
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
          <div className="actions">
            <Dialog.Close asChild>
              <button>Cancel</button>
            </Dialog.Close>
            <button
              className={danger ? "danger primary" : "primary"}
              disabled={busy || (!!confirmText && typed !== confirmText)}
              onClick={async () => {
                setBusy(true);
                try {
                  await run();
                  await client.invalidateQueries();
                  toast.success("Request accepted");
                  setOpen(false);
                } catch (e) {
                  toast.error((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Confirm
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export type Options = Record<string, { value: string; label: string }[]>;
export function Editor({
  title,
  initial,
  submit,
  label = "Edit",
  options,
  description,
  onDone,
  jsonFields = [],
}: {
  title: string;
  initial: Record<string, any>;
  submit: (v: any) => Promise<unknown>;
  label?: string;
  options?: Options;
  description?: string;
  onDone?: (result: unknown) => void;
  jsonFields?: string[];
}) {
  const [open, setOpen] = useState(false),
    [values, setValues] = useState(initial),
    [busy, setBusy] = useState(false);
  const client = useQueryClient();
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next)
          setValues({
            ...initial,
            ...Object.fromEntries(
              jsonFields.map((key) => [
                key,
                JSON.stringify(initial[key], null, 2),
              ]),
            ),
          });
      }}
    >
      <Dialog.Trigger asChild>
        <button>{label}</button>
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
              setBusy(true);
              try {
                const parsed = { ...values };
                for (const key of jsonFields) {
                  try {
                    parsed[key] = JSON.parse(values[key]);
                  } catch {
                    throw new Error(
                      `${fieldLabel(key)} must contain valid JSON`,
                    );
                  }
                }
                const result = await submit(parsed);
                await client.invalidateQueries();
                toast.success("Saved");
                setOpen(false);
                onDone?.(result);
              } catch (error) {
                toast.error((error as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <Fields
              value={values}
              onChange={setValues}
              options={options}
              jsonFields={jsonFields}
            />
            <div className="actions">
              <Dialog.Close asChild>
                <button type="button">Cancel</button>
              </Dialog.Close>
              <button type="submit" className="primary" disabled={busy}>
                Save changes
              </button>
            </div>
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
