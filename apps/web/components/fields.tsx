"use client";
const labels: Record<string, string> = {
  memoryMb: "Memory (MB)",
  reserveMemoryMb: "Reserved memory (MB)",
  reserveCpu: "Reserved CPU",
  minimumFreeDiskGb: "Minimum free disk (GB)",
  diskGb: "Workspace reservation (GB)",
  timeoutMinutes: "Execution timeout (minutes)",
  maximum: "Maximum concurrency",
  serverId: "Preferred or dedicated server",
  serverIds: "Server pool",
  fallbackServerId: "Fallback server",
  assignment: "Server assignment",
  architectures: "Allowed architectures",
  events: "Allowed events",
  branches: "Allowed branches",
  maxCpuPercent: "Maximum CPU use (%)",
  maxMemoryPercent: "Maximum memory use (%)",
  trusted: "Trust this repository",
  enabled: "Enable",
  paused: "Paused",
  intervalHours: "Interval (hours)",
  ref: "Branch or tag",
  approved: "Approve reviewed image",
  image: "Immutable image digest",
  name: "Name",
  mode: "Mode",
  profile: "Runner profile",
  priority: "Priority (lower runs first)",
  provider: "Provider label",
  fallbackEnabled: "Enable automatic failover",
  defaultProfile: "Default onboarding profile",
  maxQueueAgeHours: "Ignore jobs queued longer than (hours)",
  drainTimeoutMinutes: "Drain timeout (minutes)",
  auditDays: "Audit retention (days)",
  eventDays: "Event retention (days)",
  metricDays: "Raw metric retention (days)",
  logDays: "Runner log retention (days)",
};
export function fieldLabel(key: string) {
  return (
    labels[key] ??
    key.replace(/([A-Z])/g, " $1").replace(/^./, (s) => s.toUpperCase())
  );
}
type Options = Record<string, { value: string; label: string }[]>;
const builtIn: Options = {
  architectures: [
    { value: "amd64", label: "amd64" },
    { value: "arm64", label: "arm64" },
  ],
  architecture: [
    { value: "amd64", label: "amd64" },
    { value: "arm64", label: "arm64" },
  ],
  events: [
    { value: "push", label: "push" },
    { value: "workflow_dispatch", label: "workflow_dispatch" },
  ],
  assignment: ["global", "preferred", "dedicated", "pool", "architecture"].map(
    (v) => ({ value: v, label: v }),
  ),
};
/** Accessible form controls generated from a typed value; arrays with options render as checkboxes. */
export function Fields({
  value,
  onChange,
  options = {},
  labels: fieldLabels = {},
  numberFields = [],
  optionalGroups = [],
  optionalFields = [],
  jsonFileFields = {},
}: {
  value: Record<string, any>;
  onChange: (next: Record<string, any>) => void;
  options?: Options;
  labels?: Record<string, string>;
  numberFields?: string[];
  optionalGroups?: string[];
  optionalFields?: string[];
  jsonFileFields?: Record<string, "single" | "multiple">;
}) {
  const all = { ...builtIn, ...options };
  return (
    <div className="form-fields">
      {Object.entries(value).map(([key, item]) => {
        const label = fieldLabels[key] ?? fieldLabel(key),
          set = (v: unknown) => onChange({ ...value, [key]: v });
        const choices = all[key];
        if (jsonFileFields[key])
          return (
            <label key={key}>
              {label}
              <input
                type="file"
                accept=".json,application/json"
                multiple={jsonFileFields[key] === "multiple"}
                onChange={(e) => set(Array.from(e.target.files ?? []))}
              />
            </label>
          );
        if (key === "inputs")
          return (
            <fieldset key={key}>
              <legend>Workflow inputs</legend>
              {Object.entries(item ?? {}).map(([name, v], i) => (
                <div className="actions" key={i}>
                  <input
                    aria-label={"Input name " + (i + 1)}
                    value={name}
                    onChange={(e) => {
                      const entries = Object.entries(item);
                      entries[i] = [e.target.value, v];
                      set(Object.fromEntries(entries));
                    }}
                  />
                  <input
                    aria-label={"Input value " + (i + 1)}
                    value={String(v)}
                    onChange={(e) => set({ ...item, [name]: e.target.value })}
                  />
                  <button
                    type="button"
                    onClick={() =>
                      set(
                        Object.fromEntries(
                          Object.entries(item).filter(([k]) => k !== name),
                        ),
                      )
                    }
                  >
                    Remove
                  </button>
                </div>
              ))}
              <button
                type="button"
                onClick={() =>
                  set({
                    ...item,
                    ["input" + (Object.keys(item ?? {}).length + 1)]: "",
                  })
                }
              >
                Add input
              </button>
            </fieldset>
          );
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const fields = (
            <Fields
              value={item}
              onChange={set}
              options={options}
              labels={fieldLabels}
              numberFields={numberFields}
              optionalGroups={optionalGroups}
              optionalFields={optionalFields}
            />
          );
          return optionalGroups.includes(key) ? (
            <details key={key} className="form-disclosure">
              <summary>{label}</summary>
              {fields}
            </details>
          ) : (
            <fieldset key={key}>
              <legend>{label}</legend>
              {fields}
            </fieldset>
          );
        }
        if (typeof item === "boolean")
          return (
            <label key={key} className="check-field">
              <input
                type="checkbox"
                checked={item}
                onChange={(e) => set(e.target.checked)}
              />
              {label}
            </label>
          );
        if (Array.isArray(item)) {
          return choices ? (
            <fieldset key={key}>
              <legend>{label}</legend>
              {choices.length === 0 && (
                <p className="muted">No options available.</p>
              )}
              {choices.map((option) => (
                <label className="check-field" key={option.value}>
                  <input
                    type="checkbox"
                    checked={item.includes(option.value)}
                    onChange={(e) =>
                      set(
                        e.target.checked
                          ? [...item, option.value]
                          : item.filter((v) => v !== option.value),
                      )
                    }
                  />
                  {option.label}
                </label>
              ))}
            </fieldset>
          ) : (
            <label key={key}>
              {label}
              <input
                value={item.join(", ")}
                onChange={(e) =>
                  set(
                    e.target.value
                      .split(",")
                      .map((v) => v.trim())
                      .filter(Boolean),
                  )
                }
              />
              <small>Separate values with commas.</small>
            </label>
          );
        }
        const legacy =
          key === "mode"
            ? ["shared", "dedicated"].includes(item)
              ? ["shared", "dedicated"]
              : ["single", "automatic", "repository"]
            : null;
        const select = choices ?? legacy?.map((v) => ({ value: v, label: v }));
        if (select) {
          const nullable =
            item === null ||
            [
              "serverId",
              "fallbackServerId",
              "profile",
              "repositoryId",
              "worker",
              "dedicatedProfile",
              "defaultProfile",
            ].includes(key);
          return (
            <label key={key}>
              {label}
              <select
                value={item ?? ""}
                onChange={(e) =>
                  set(e.target.value === "" && nullable ? null : e.target.value)
                }
              >
                {nullable && !select.some(({ value }) => value === "") && (
                  <option value="">None</option>
                )}
                {select.map((v) => (
                  <option key={v.value} value={v.value}>
                    {v.label}
                  </option>
                ))}
              </select>
            </label>
          );
        }
        const nullableNumber =
            key === "timeoutMinutes" || numberFields.includes(key),
          numeric = typeof item === "number" || nullableNumber;
        return (
          <label key={key}>
            {label}
            <input
              aria-label={label}
              type={
                numeric
                  ? "number"
                  : key === "from" || key === "to"
                    ? "datetime-local"
                    : "text"
              }
              step={
                numeric && (/cpu/i.test(key) || numberFields.includes(key))
                  ? "any"
                  : 1
              }
              min={numeric ? 0 : undefined}
              maxLength={numeric ? undefined : 2048}
              required={
                item !== null &&
                !nullableNumber &&
                !optionalFields.includes(key) &&
                !["serverId", "provider"].includes(key)
              }
              value={item ?? ""}
              placeholder={
                key === "image" ? "ghcr.io/owner/image@sha256:…" : undefined
              }
              onChange={(e) =>
                set(
                  numeric
                    ? e.target.value === "" && nullableNumber
                      ? null
                      : Number(e.target.value)
                    : item === null && !e.target.value
                      ? null
                      : e.target.value,
                )
              }
            />
          </label>
        );
      })}
    </div>
  );
}
