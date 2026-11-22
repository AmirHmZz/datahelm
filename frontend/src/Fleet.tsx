import { useState } from "react";
import {
  Activity,
  ArrowUpRight,
  CircleAlert,
  CirclePause,
  Plus,
  Search,
  Server,
} from "lucide-react";
import type { Connection } from "./api";
import { Button } from "./components/ui/button";
import { SelectControl } from "./components/ui/select";

export function engineLabel(connection: Connection) {
  return connection.config.engine === "clickhouse" ? "ClickHouse" : "MongoDB";
}

export function endpointLabel(connection: Connection) {
  const config = connection.config;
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

export function InstanceStatus({ connection }: { connection: Connection }) {
  const state = health(connection);
  return (
    <span className="instance-status">
      <span
        className={`status-dot ${state === "Unmonitored" ? "unknown" : connection.status}`}
      />
      {state}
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
  const stats = [
    {
      icon: Server,
      label: "Total instances",
      value: connections.length,
      tone: "neutral",
    },
    { icon: Activity, label: "Connected", value: connected, tone: "healthy" },
    {
      icon: CircleAlert,
      label: "Needs attention",
      value: attention,
      tone: "attention",
    },
    {
      icon: CirclePause,
      label: "Without a health check",
      value: connections.length - connected - attention,
      tone: "neutral",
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
          <p>Monitor and manage your MongoDB and ClickHouse instances.</p>
        </div>
        <Button onClick={onAdd}>
          <Plus size={16} /> Add instance
        </Button>
      </div>
      <div className="fleet-stats">
        {stats.map(({ icon: Icon, label, value, tone }) => (
          <div className="card fleet-stat" key={label} data-tone={tone}>
            <span className="fleet-stat-icon">
              <Icon size={17} />
            </span>
            <span className="fleet-stat-label">{label}</span>
            <strong>{pending ? "—" : value}</strong>
          </div>
        ))}
      </div>
      <div className="card fleet-list">
        <header className="fleet-toolbar">
          <h2>
            Instances <span>{visible.length}</span>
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
                : "Add a MongoDB or ClickHouse connection to get started."}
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
            <table className="fleet-table">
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
                          <DatabaseIcon connection={connection} />
                        </span>
                        <span>
                          <strong>{connection.config.name}</strong>
                          <small>{endpointLabel(connection)}</small>
                        </span>
                      </button>
                    </td>
                    <td>{engineLabel(connection)}</td>
                    <td>
                      <InstanceStatus connection={connection} />
                    </td>
                    <td className="mono">
                      {connection.latency_ms != null
                        ? `${connection.latency_ms} ms`
                        : "—"}
                    </td>
                    <td>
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

function DatabaseIcon({ connection }: { connection: Connection }) {
  return (
    <Server
      size={16}
      data-engine={engineLabel(connection)}
      aria-hidden="true"
    />
  );
}
