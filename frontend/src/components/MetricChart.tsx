import { useId } from "react";
import {
  AreaChart,
  Area,
  CartesianGrid,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
} from "recharts";
import { formatNumber } from "../lib/utils";

const tick = { fill: "var(--muted-foreground)", fontSize: 11 };
const time = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});

export default function MetricChart({
  data,
  field,
  label = field.replaceAll("_", " "),
  color = "var(--primary)",
  format = formatNumber,
  formatTime = (value) => time.format(value),
  showPoints = false,
}: {
  data: { timestamp: number }[];
  field: string;
  label?: string;
  color?: string;
  format?: (value: unknown) => string;
  formatTime?: (timestamp: number) => string;
  showPoints?: boolean;
}) {
  const fill = useId();
  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data} accessibilityLayer aria-label={`${label} chart`}>
        <defs>
          <linearGradient id={fill} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity={0.22} />
            <stop offset="100%" stopColor={color} stopOpacity={0.01} />
          </linearGradient>
        </defs>
        <CartesianGrid
          vertical={false}
          stroke="var(--border)"
          strokeDasharray="3 5"
        />
        <XAxis
          dataKey="timestamp"
          tickFormatter={formatTime}
          tick={tick}
          axisLine={false}
          tickLine={false}
          tickMargin={10}
          minTickGap={40}
        />
        <YAxis
          tickFormatter={format}
          tick={tick}
          axisLine={false}
          tickLine={false}
          width="auto"
          tickMargin={8}
        />
        <Tooltip
          formatter={(value) => format(value)}
          labelFormatter={(value) => new Date(Number(value)).toLocaleString()}
          cursor={{ stroke: "var(--muted-foreground)", strokeDasharray: "4 4" }}
          contentStyle={{
            background: "var(--panel)",
            border: "1px solid var(--border)",
            borderRadius: 9,
            boxShadow: "var(--shadow)",
            fontSize: 12,
          }}
        />
        <Area
          name={label}
          type="monotone"
          dataKey={field}
          stroke={color}
          strokeWidth={2}
          fill={`url(#${fill})`}
          dot={showPoints && { r: 3, fill: color, strokeWidth: 0 }}
          connectNulls={false}
          isAnimationActive={false}
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}
