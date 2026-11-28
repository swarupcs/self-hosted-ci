"use client";
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Legend,
} from "recharts";
export interface Series {
  key: string;
  name: string;
  color: string;
}
const tick = (v: unknown) => {
  const d = new Date(String(v));
  return Number.isNaN(d.getTime())
    ? String(v)
    : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit" });
};
/** Bar or line chart over recorded data only; gaps are left empty rather than drawn as zero. */
export default function Chart({
  data,
  series,
  kind = "bar",
  x = "time",
  label,
  unit,
  stacked,
}: {
  data: Record<string, unknown>[];
  series: Series[];
  kind?: "bar" | "line";
  x?: string;
  label: string;
  unit?: string;
  stacked?: boolean;
}) {
  return (
    <div className="chart" role="img" aria-label={label}>
      <ResponsiveContainer width="100%" height={260}>
        {kind === "bar" ? (
          <BarChart data={data}>
            <CartesianGrid vertical={false} />
            <XAxis dataKey={x} tickFormatter={tick} />
            <YAxis allowDecimals={false} unit={unit} />
            <Tooltip
              labelFormatter={(v) => new Date(String(v)).toLocaleString()}
            />
            <Legend iconType="circle" iconSize={8} />
            {series.map((s) => (
              <Bar
                key={s.key}
                dataKey={s.key}
                name={s.name}
                fill={s.color}
                stackId={stacked ? "a" : undefined}
                radius={stacked ? 0 : [5, 5, 0, 0]}
                maxBarSize={34}
              />
            ))}
          </BarChart>
        ) : (
          <LineChart data={data}>
            <CartesianGrid vertical={false} />
            <XAxis dataKey={x} tickFormatter={tick} />
            <YAxis unit={unit} />
            <Tooltip
              labelFormatter={(v) => new Date(String(v)).toLocaleString()}
            />
            <Legend iconType="circle" iconSize={8} />
            {series.map((s) => (
              <Line
                key={s.key}
                dataKey={s.key}
                name={s.name}
                stroke={s.color}
                strokeWidth={2}
                dot={false}
                type="monotone"
                connectNulls={false}
              />
            ))}
          </LineChart>
        )}
      </ResponsiveContainer>
    </div>
  );
}
