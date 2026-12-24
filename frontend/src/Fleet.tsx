import { engines, EngineMark } from "./Engines";
import { useState } from "react";
import { ArrowUpRight, Plus, Search, Server } from "lucide-react";
import type { Connection } from "./api";
import { Button } from "./components/ui/button";
import { SelectControl } from "./components/ui/select";

export function engineLabel(connection: Connection) {
  return engines[connection.config.engine ?? "mongodb"].name;
}

export function endpointLabel(connection: Connection) {
  const config = connection.config;
  if (config.postgresql)
    return `${config.postgresql.host}:${config.postgresql.port}`;
  return config.engine === "clickhouse"
    ? config.clickhouse?.endpoint
    : config.mode === "uri"
      ? "MongoDB URI"
      : config.hosts;
}

export function health(connection: Connection) {
  if (connection.config.monitoring === false) return "Unmonitored";
  if (connection.status === "connected") return "Connected";
  if (connection.status === "offline") return "Offline";
  if (connection.status === "degraded") return "Degraded";
  return "Awaiting first check";
}

export function EngineIcon({ connection }: { connection: Connection }) {
  return <EngineMark engine={connection.config.engine} />;
}

export function StatusDot({ connection }: { connection: Connection }) {
  return (
    <span
      className={`status-dot ${connection.config.monitoring === false ? "unknown" : connection.status}`}
      aria-hidden="true"
    />
  );
}

export function InstanceStatus({ connection }: { connection: Connection }) {
  return (
    <span className="instance-status">
      <StatusDot connection={connection} />
      {health(connection)}
    </span>
  );
}

export function Fleet({
  connections,
  pending,
  onAdd,
  onOpen,
}: {
  connections: Connection[];
  pending: boolean;
  onAdd: () => void;
  onOpen: (id: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [engine, setEngine] = useState("all");
  const [status, setStatus] = useState("all");
  const connected = connections.filter(
    (connection) => health(connection) === "Connected",
  ).length;
  const attention = connections.filter((connection) =>
    ["Offline", "Degraded"].includes(health(connection)),
  ).length;
  const total = connections.length;
  const stats = [
    { label: "Connected", value: connected, tone: "connected" },
    {
      label: "Needs attention",
      value: attention,
      tone: "degraded",
    },
    {
      label: "Unchecked",
      value: total - connected - attention,
      tone: "unknown",
    },
  ];
  const visible = connections.filter((connection) => {
    const searchable = `${connection.config.name} ${engineLabel(connection)} ${endpointLabel(connection) ?? ""}`;
    return (
      (engine === "all" || engineLabel(connection) === engine) &&
      (status === "all" || health(connection) === status) &&
      searchable.toLowerCase().includes(search.trim().toLowerCase())
    );
  });

  return (
    <section aria-labelledby="fleet-title">
      <div className="page-heading fleet-heading">
        <div>
          <h1 id="fleet-title">Database instances</h1>
          <p>
            Monitor and manage your MongoDB, ClickHouse and PostgreSQL
            instances.
          </p>
        </div>
        <Button onClick={onAdd}>
          <Plus size={16} /> Add instance
        </Button>
      </div>
      <div className="card fleet-stats">
        <div className="fleet-stat fleet-total">
          <span
            className="health-ring"
            aria-hidden="true"
            style={{
              background: total
                ? `conic-gradient(var(--success) 0 ${connected / total}turn,
                  var(--attention-text) 0 ${(connected + attention) / total}turn,
                  var(--muted-foreground) 0)`
                : "var(--border)",
            }}
          />
          <div>
            <span className="stat-label">Total instances</span>
            <strong>{pending ? "—" : total}</strong>
          </div>
        </div>
        {stats.map(({ label, value, tone }) => (
          <div className="fleet-stat" key={label}>
            <span
              className="stat-label"
              title={
                tone === "unknown"
                  ? "Unmonitored or awaiting first check"
                  : undefined
              }
            >
              <span className={`status-dot ${tone}`} />
              {label}
            </span>
            <strong>{pending ? "—" : value}</strong>
            {!!total && (
              <span className="stat-share">
                {Math.round((value / total) * 100)}%
              </span>
            )}
          </div>
        ))}
      </div>
      <div className="card fleet-list">
        <header className="fleet-toolbar">
          <h2>
            Instances <span>{pending ? "—" : visible.length}</span>
          </h2>
          <div className="fleet-filters">
            <label className="fleet-search">
              <Search size={16} aria-hidden="true" />
              <input
                aria-label="Search instances"
                placeholder="Search instances"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
            <SelectControl
              label="Filter by engine"
              value={engine}
              onValueChange={setEngine}
              options={[
                { value: "all", label: "All engines" },
                { value: "MongoDB", label: "MongoDB" },
                { value: "ClickHouse", label: "ClickHouse" },
                { value: "PostgreSQL", label: "PostgreSQL" },
              ]}
            />
            <SelectControl
              label="Filter by health"
              value={status}
              onValueChange={setStatus}
              options={[
                { value: "all", label: "All statuses" },
                ...[
                  "Connected",
                  "Offline",
                  "Degraded",
                  "Unmonitored",
                  "Awaiting first check",
                ].map((value) => ({ value, label: value })),
              ]}
            />
          </div>
        </header>
        {pending ? (
          <p className="fleet-empty" role="status">
            Loading instances…
          </p>
        ) : !visible.length ? (
          <div className="fleet-empty">
            <Server size={24} aria-hidden="true" />
            <h3>
              {connections.length
                ? "No matching instances"
                : "No instances yet"}
            </h3>
            <p>
              {connections.length
                ? "Try a different search or filter."
                : "Add a MongoDB, ClickHouse or PostgreSQL connection to get started."}
            </p>
            {connections.length > 0 && (
              <Button
                variant="outline"
                onClick={() => {
                  setSearch("");
                  setEngine("all");
                  setStatus("all");
                }}
              >
                Clear filters
              </Button>
            )}
          </div>
        ) : (
          <div className="table-wrap">
            <table className="fleet-table instance-table">
              <thead>
                <tr>
                  <th>Instance</th>
                  <th>Engine</th>
                  <th>Status</th>
                  <th>Latency</th>
                  <th>Last successful check</th>
                  <th>
                    <span className="sr-only">Open</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {visible.map((connection) => (
                  <tr key={connection.id}>
                    <td>
                      <button
                        className="fleet-instance"
                        onClick={() => onOpen(connection.id)}
                      >
                        <span className="fleet-instance-icon">
                          <EngineIcon connection={connection} />
                        </span>
                        <span
                          title={`${connection.config.name} · ${endpointLabel(connection) ?? engineLabel(connection)}`}
                        >
                          <strong>{connection.config.name}</strong>
                          <small>{endpointLabel(connection)}</small>
                        </span>
                      </button>
                    </td>
                    <td>{engineLabel(connection)}</td>
                    <td>
                      <InstanceStatus connection={connection} />
                    </td>
                    <td className="mono" data-label="Latency">
                      {connection.latency_ms != null
                        ? `${connection.latency_ms} ms`
                        : "—"}
                    </td>
                    <td data-label="Last success">
                      {connection.last_success
                        ? new Date(connection.last_success).toLocaleString()
                        : "—"}
                    </td>
                    <td>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Open ${connection.config.name}`}
                        onClick={() => onOpen(connection.id)}
                      >
                        <ArrowUpRight size={16} />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
