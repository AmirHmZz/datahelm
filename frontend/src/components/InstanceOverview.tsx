import { useId, type ReactNode } from "react";
import { Activity, type LucideIcon } from "lucide-react";
import { EngineMark, type Engine } from "../Engines";
import { SelectControl, type SelectOption } from "./ui/select";

type Reading = {
  label: string;
  value: ReactNode;
};

type SummaryMetric = Reading & {
  icon: LucideIcon;
  description?: string;
};

const timeRanges = [
  { value: "1800000", label: "Last 30 minutes" },
  { value: "21600000", label: "Last 6 hours" },
  { value: "86400000", label: "Last 24 hours" },
  { value: "604800000", label: "Last 7 days" },
];

export function OverviewSummary({
  engine,
  database,
  topology,
  monitoring,
  metrics,
  busy,
  message,
}: {
  engine: Engine;
  database?: ReactNode;
  topology?: ReactNode;
  monitoring: boolean;
  metrics: SummaryMetric[];
  busy?: boolean;
  message?: ReactNode;
}) {
  const heading = useId();
  return (
    <section className="card overview-summary" aria-labelledby={heading}>
      <header className="overview-identity">
        <span className="overview-engine-mark">
          <EngineMark engine={engine} size={25} />
        </span>
        <div className="min-w-0">
          <h2 id={heading}>
            {database == null ? "Instance overview" : "Database overview"}
          </h2>
          {(database != null || topology) && (
            <div className="overview-database">
              <span>{database}</span>
              {topology && (
                <span className="overview-topology">{topology}</span>
              )}
            </div>
          )}
        </div>
        <span className="overview-monitoring" data-active={monitoring}>
          <span aria-hidden="true" />
          {monitoring ? "Live telemetry" : "Monitoring paused"}
        </span>
      </header>
      {message && <div className="overview-summary-message">{message}</div>}
      <dl className="overview-metrics" aria-busy={busy}>
        {metrics.map(({ icon: Icon, label, value, description }) => (
          <div className="overview-metric" key={label}>
            <dt>
              <Icon size={15} aria-hidden="true" />
              {label}
            </dt>
            <dd>{value}</dd>
            {description && (
              <dd className="overview-metric-note">{description}</dd>
            )}
          </div>
        ))}
      </dl>
    </section>
  );
}

export function OverviewPanel({
  title,
  icon: Icon,
  description,
  controls,
  children,
}: {
  title: string;
  icon: LucideIcon;
  description?: string;
  controls?: ReactNode;
  children: ReactNode;
}) {
  const heading = useId();
  return (
    <section className="card overview-panel" aria-labelledby={heading}>
      <header className="card-heading overview-panel-heading">
        <div className="overview-panel-title">
          <span className="overview-panel-icon">
            <Icon size={17} aria-hidden="true" />
          </span>
          <div>
            <h2 className="card-title" id={heading}>
              {title}
            </h2>
            {description && <p className="card-description">{description}</p>}
          </div>
        </div>
        {controls}
      </header>
      {children}
    </section>
  );
}

export function OverviewHistory({
  title,
  description,
  range,
  onRangeChange,
  rangeLabel = "Time range",
  metric,
  busy,
  children,
  details,
}: {
  title: string;
  description?: string;
  range: string | number;
  onRangeChange: (value: string) => void;
  rangeLabel?: string;
  metric?: {
    value: string;
    onChange: (value: string) => void;
    options: SelectOption[];
  };
  busy?: boolean;
  children: ReactNode;
  details: ReactNode;
}) {
  return (
    <OverviewPanel
      title={title}
      description={description}
      icon={Activity}
      controls={
        <div className="overview-controls" data-has-metric={!!metric}>
          {metric && (
            <SelectControl
              label="Metric"
              value={metric.value}
              onValueChange={metric.onChange}
              options={metric.options}
            />
          )}
          <SelectControl
            label={rangeLabel}
            value={range}
            onValueChange={onRangeChange}
            options={timeRanges}
          />
        </div>
      }
    >
      <div className="overview-history">
        <div className="overview-plot" aria-busy={busy}>
          {children}
        </div>
        {details}
      </div>
    </OverviewPanel>
  );
}

export function OverviewDetails({
  title,
  summary,
  readings,
  busy,
}: {
  title: string;
  summary?: ReactNode;
  readings: Reading[];
  busy?: boolean;
}) {
  const heading = useId();
  return (
    <aside
      className="overview-details"
      aria-labelledby={heading}
      aria-busy={busy}
    >
      <h3 id={heading}>{title}</h3>
      {summary && <div className="overview-details-summary">{summary}</div>}
      <dl>
        {readings.map(({ label, value }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </aside>
  );
}
