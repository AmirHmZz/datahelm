import { useId, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, ChevronDown, Database, Search } from "lucide-react";
import { api, connectionPath, type Connection, type Metric } from "./api";
import type { components } from "./api-types";
import { Grid, Panel, Result } from "./ClickHouseUI";
import { Button } from "./components/ui/button";
import { Dialog } from "./components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "./components/ui/popover";
import { SelectControl } from "./components/ui/select";
import { Chart } from "./components/Telemetry";
import { dateValue, formatBytes, formatNumber } from "./lib/utils";
import { Empty, ErrorBox } from "./App";
import { EngineMark } from "./Engines";
import PostgresAccess from "./PostgresAccess";

type View = components["schemas"]["PgView"];
export type Change = components["schemas"]["PgChange"];
export type Row = Record<string, string | number | boolean | null>;
export type Scope = { id: string; database: string };
export type Apply = (change: Change) => Promise<void>;
function useRows(
  { id, database }: Scope,
  view: View,
  filter?: Record<string, string>,
  enabled = true,
) {
  const params = new URLSearchParams({
    view,
    ...(view === "databases" ? {} : { database }),
    ...filter,
  });
  return useQuery({
    queryKey: ["postgresql", id, params.toString()],
    queryFn: () => api<Row[]>(connectionPath(id, "postgresql?" + params)),
    enabled,
    retry: false,
    refetchInterval: [
      "activity",
      "status",
      "replication",
      "wal",
      "slots",
    ].includes(view)
      ? 5000
      : false,
  });
}
function cell(k: string, v: unknown) {
  if (v == null) return "—";
  if (k === "bytes") return formatBytes(v);
  if (k === "uptime_seconds")
    return (
      Math.floor(Number(v) / 3600) +
      "h " +
      Math.floor((Number(v) % 3600) / 60) +
      "m"
    );
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}
export function Table({
  scope,
  view,
  title,
  action,
  filter,
  buttons,
}: {
  scope: Scope;
  view: View;
  title: string;
  action?: (row: Row) => ReactNode;
  filter?: Record<string, string>;
  buttons?: ReactNode;
}) {
  const query = useRows(scope, view, filter);
  const [search, setSearch] = useState("");
  const canFilter = (query.data?.length ?? 0) > 6;
  return (
    <Panel
      title={title}
      action={
        (canFilter || buttons) && (
          <div className="pg-table-controls">
            {canFilter && (
              <div className="pg-table-filter">
                <Search size={14} aria-hidden="true" />
                <input
                  aria-label={"Filter " + title}
                  placeholder="Filter…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
            )}
            {buttons}
          </div>
        )
      }
    >
      <Result query={query}>
        {(rows) => {
          const keys = Object.keys(rows[0] ?? {}).filter(
            (k) => k !== "backend_start",
          );
          return (
            <Grid
              rows={rows.filter(
                (row) =>
                  !search ||
                  Object.values(row).some((v) =>
                    String(v).toLowerCase().includes(search.toLowerCase()),
                  ),
              )}
              columns={[
                ...keys.map((k) => ({
                  label:
                    k === "uptime_seconds" ? "Uptime" : k.replaceAll("_", " "),
                  render: (row: Row) => cell(k, row[k]),
                })),
                ...(action ? [{ label: "Actions", render: action }] : []),
              ]}
            />
          );
        }}
      </Result>
    </Panel>
  );
}
const postgresMetrics = [
  { value: "connections", label: "Connections" },
  { value: "transactions/s", label: "Transactions/s" },
  { value: "cache_hit", label: "Cache hit %" },
  { value: "locks", label: "Locks" },
  { value: "deadlocks", label: "Deadlocks" },
];
const postgresRanges = [
  { value: "1800000", label: "30 min" },
  { value: "21600000", label: "6 hr" },
  { value: "86400000", label: "24 hr" },
  { value: "604800000", label: "7 days" },
];
const historyDate = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
});
const historyHour = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
});
const sampleTime = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

function metricValue(sample: Metric | null | undefined, series: string) {
  if (!sample || sample.error) return null;
  if (series === "connections") return sample.connections;
  if (series === "transactions/s") return sample.ops_per_second;
  return (
    (sample.rates as Record<string, number | null> | null)?.[series] ?? null
  );
}

function metricLabel(series: string, value: unknown) {
  const formatted = formatNumber(value);
  return series === "cache_hit" && formatted !== "—"
    ? formatted + "%"
    : formatted;
}

function Overview({
  scope,
  monitoring,
}: {
  scope: Scope;
  monitoring: boolean;
}) {
  const [range, setRange] = useState(postgresRanges[0].value);
  const [series, setSeries] = useState(postgresMetrics[0].value);
  const status = useRows(scope, "status");
  const latest = useQuery({
    queryKey: ["postgresql", scope.id, "latest"],
    queryFn: () =>
      api<Metric | null>(connectionPath(scope.id, "metrics/latest")),
    retry: false,
    refetchInterval: monitoring ? 5000 : false,
  });
  const metrics = useQuery({
    queryKey: ["postgresql", scope.id, "metrics", range],
    queryFn: () => {
      const now = Date.now();
      return api<Metric[]>(
        connectionPath(
          scope.id,
          `metrics?from=${now - Number(range)}&to=${now}`,
        ),
      );
    },
    retry: false,
    refetchInterval: monitoring ? 5000 : false,
  });
  const database = status.data?.[0];
  const data = (metrics.data ?? []).map((sample) => ({
    timestamp: sample.timestamp,
    value: metricValue(sample, series),
  }));
  const points = data.filter((sample) => sample.value != null).length;
  const sample = latest.data;
  const stale = sample && Date.now() - sample.timestamp > 30000;
  const topology = database?.topology;
  const axisTime =
    range === "604800000"
      ? historyDate
      : range === "86400000"
        ? historyHour
        : undefined;
  return (
    <div className="pg-overview">
      <section
        className="card pg-overview-database"
        aria-labelledby="pg-overview-title"
      >
        <div className="pg-overview-identity">
          <div className="pg-overview-mark">
            <EngineMark engine="postgresql" size={27} />
          </div>
          <div className="min-w-0">
            <h2 id="pg-overview-title">Database overview</h2>
            <p className="pg-overview-name">
              {database?.database ?? scope.database}
            </p>
          </div>
          {topology && <span className="pg-overview-topology">{topology}</span>}
        </div>
        <ErrorBox error={status.error} />
        <dl className="pg-overview-facts" aria-busy={status.isPending}>
          <div>
            <dt>Database size</dt>
            <dd>{formatBytes(database?.bytes)}</dd>
          </div>
          <div>
            <dt>Server version</dt>
            <dd>{database?.server_version ?? "—"}</dd>
          </div>
          <div>
            <dt>Server uptime</dt>
            <dd>{cell("uptime_seconds", database?.uptime_seconds)}</dd>
          </div>
          <div>
            <dt>Max connections</dt>
            <dd>{formatNumber(database?.max_connections)}</dd>
          </div>
        </dl>
      </section>

      <section
        className="card pg-overview-monitor"
        aria-labelledby="pg-cluster-title"
      >
        <div className="card-heading">
          <h2 className="card-title" id="pg-cluster-title">
            <Activity size={17} aria-hidden="true" /> Cluster metrics
          </h2>
          <div className="history-controls pg-metric-controls">
            <SelectControl
              label="Metric"
              value={series}
              onValueChange={setSeries}
              options={postgresMetrics}
            />
            <SelectControl
              label="Time range"
              value={range}
              onValueChange={setRange}
              options={postgresRanges}
            />
          </div>
        </div>
        {!monitoring && (
          <p className="notice">
            Monitoring is disabled. New samples are paused.
          </p>
        )}
        <div className="pg-overview-monitor-grid">
          <div className="pg-overview-chart" aria-busy={metrics.isPending}>
            <ErrorBox error={metrics.error} />
            {points > 0 ? (
              <Chart
                data={data}
                field="value"
                label={
                  postgresMetrics.find((metric) => metric.value === series)
                    ?.label
                }
                color="var(--pg-metric)"
                format={(value) => metricLabel(series, value)}
                formatTime={axisTime?.format}
                showPoints={points <= 6}
              />
            ) : metrics.isPending ? (
              <div
                className="skeleton pg-overview-chart-loading"
                role="status"
                aria-label="Loading cluster history"
              />
            ) : (
              !metrics.error && (
                <Empty
                  title="No samples in this time range"
                  description="Choose another metric or time range to see available history."
                />
              )
            )}
          </div>
          <aside
            className="pg-overview-latest"
            aria-labelledby="pg-latest-title"
            aria-busy={latest.isPending}
          >
            <h3 id="pg-latest-title">Latest sample</h3>
            <ErrorBox error={latest.error || sample?.error} />
            {!latest.error && !sample?.error && (
              <p className="pg-overview-sample-time">
                {sample ? (
                  <>
                    <time
                      dateTime={new Date(sample.timestamp).toISOString()}
                      title={dateValue(sample.timestamp)}
                    >
                      {sampleTime.format(sample.timestamp)}
                    </time>
                    {stale && " · Stale"}
                  </>
                ) : latest.isPending ? (
                  "Loading…"
                ) : (
                  "No sample recorded"
                )}
              </p>
            )}
            <dl className="pg-overview-readings">
              {postgresMetrics.map(({ value, label }) => (
                <div key={value}>
                  <dt>{label}</dt>
                  <dd>{metricLabel(value, metricValue(sample, value))}</dd>
                </div>
              ))}
            </dl>
          </aside>
        </div>
      </section>
    </div>
  );
}
type DatabaseChange = Extract<
  Change,
  { action: "create_database" | "drop_database" | "change_database_owner" }
>;

function DatabaseList({
  scope,
  initialDatabase,
  switchDb,
  apply,
}: {
  scope: Scope;
  initialDatabase: string;
  switchDb: (db: string) => void;
  apply: Apply;
}) {
  const [change, setChange] = useState<DatabaseChange>();
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const deleting = change?.action === "drop_database";
  const changingOwner = change?.action === "change_database_owner";
  const roles = useRows(
    { id: scope.id, database: initialDatabase },
    "roles",
    undefined,
    changingOwner,
  );
  const valid = changingOwner
    ? roles.isSuccess &&
      input !== change.owner &&
      roles.data.some((r) => r.name === input)
    : deleting
      ? input === change.name
      : !!input.trim();
  const label = changingOwner
    ? "Change owner"
    : deleting
      ? "Delete database"
      : "Create database";

  function open(next: DatabaseChange) {
    setInput("");
    setError("");
    setChange(next);
  }

  return (
    <>
      <Table
        scope={scope}
        view="databases"
        title="Databases"
        buttons={
          <Button
            size="sm"
            onClick={() => open({ action: "create_database", name: "" })}
          >
            Create database
          </Button>
        }
        action={(row) => {
          const name = String(row.name);
          const selected = scope.database === name;
          return (
            <div className="toolbar">
              <Button
                variant="outline"
                size="sm"
                disabled={!row.accessible || selected}
                onClick={() => switchDb(name)}
              >
                {selected ? "Selected" : "Open"}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                aria-label={`Change owner of ${name}`}
                onClick={() =>
                  open({
                    action: "change_database_owner",
                    name,
                    owner: String(row.owner),
                  })
                }
              >
                Change owner
              </Button>
              {name === initialDatabase ? (
                <span className="text-xs text-muted-foreground">
                  Initial database
                </span>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Delete database ${name}`}
                  onClick={() => open({ action: "drop_database", name })}
                >
                  Delete
                </Button>
              )}
            </div>
          );
        }}
      />
      {change && (
        <Dialog
          open
          onOpenChange={(value) => !value && !busy && setChange(undefined)}
          title={
            changingOwner
              ? `Change owner of ${change.name}`
              : deleting
                ? `Delete database ${change.name}?`
                : label
          }
          description={
            changingOwner
              ? `Current owner is ${change.owner}. Existing objects keep their owners.`
              : deleting
                ? "This permanently deletes the database and all its data. Close any active connections before deleting."
                : "Enter a name for the new PostgreSQL database."
          }
        >
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              if (!valid || busy) return;
              setBusy(true);
              setError("");
              try {
                await apply(
                  changingOwner
                    ? { ...change, owner: input }
                    : deleting
                      ? change
                      : { ...change, name: input },
                );
                setChange(undefined);
              } catch (err) {
                setError((err as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {changingOwner ? (
              <>
                <label>
                  New owner
                  <SelectControl
                    label="New owner"
                    value={input}
                    onValueChange={setInput}
                    disabled={busy || !roles.isSuccess}
                    options={[
                      {
                        value: "",
                        label: roles.isPending
                          ? "Loading roles…"
                          : "Select a role",
                        disabled: true,
                      },
                      ...(roles.data ?? [])
                        .filter((role) => role.name !== change.owner)
                        .map((role) => ({
                          value: String(role.name),
                          label: String(role.name),
                        })),
                    ]}
                  />
                </label>
                <ErrorBox error={roles.error} />
              </>
            ) : (
              <label>
                {deleting
                  ? "Type the database name to confirm"
                  : "Database name"}
                <input
                  required
                  autoComplete="off"
                  disabled={busy}
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                />
              </label>
            )}
            <ErrorBox error={error} />
            <div className="form-footer">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setChange(undefined)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant={deleting ? "destructive" : "default"}
                disabled={!valid || busy}
              >
                {label}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}

function Catalog({
  scope,
  initialDatabase,
  switchDb,
  apply,
}: {
  scope: Scope;
  initialDatabase: string;
  switchDb: (db: string) => void;
  apply: Apply;
}) {
  const [table, setTable] = useState<Record<string, string>>();
  return (
    <>
      <DatabaseList
        scope={scope}
        initialDatabase={initialDatabase}
        switchDb={switchDb}
        apply={apply}
      />
      <Table scope={scope} view="schemas" title="Schemas" />
      <Table
        scope={scope}
        view="tables"
        title="Tables, views and sequences"
        action={(r) => (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              setTable({ schema: String(r.schema), table: String(r.name) })
            }
          >
            Inspect
          </Button>
        )}
      />
      <Table scope={scope} view="functions" title="Routines" />
      {table && (
        <Dialog
          wide
          open
          onOpenChange={(v) => !v && setTable(undefined)}
          title={table.schema + "." + table.table}
          description={scope.database}
        >
          <Table scope={scope} filter={table} view="columns" title="Columns" />
          <Table scope={scope} filter={table} view="indexes" title="Indexes" />
          <Table
            scope={scope}
            filter={table}
            view="constraints"
            title="Constraints"
          />
        </Dialog>
      )}
    </>
  );
}
function Operations({ scope, apply }: { scope: Scope; apply: Apply }) {
  return (
    <Table
      scope={scope}
      view="activity"
      title="Client sessions"
      action={(r) => (
        <div className="toolbar">
          {[false, true].map((terminate) => {
            const label = terminate ? "Terminate session" : "Cancel query";
            return (
              <Button
                size="sm"
                key={label}
                disabled={
                  !r.backend_start || (!terminate && r.state !== "active")
                }
                variant={terminate ? "destructive" : "outline"}
                onClick={() => {
                  if (
                    window.confirm(
                      label +
                        " for PID " +
                        r.pid +
                        " in " +
                        scope.database +
                        "?",
                    )
                  )
                    void apply({
                      action: "signal",
                      pid: Number(r.pid),
                      backend_start: String(r.backend_start),
                      query_start: r.query_start ? String(r.query_start) : null,
                      terminate,
                    }).catch(() => {});
                }}
              >
                {label}
              </Button>
            );
          })}
        </div>
      )}
    />
  );
}
export function PostgresDatabaseSwitcher({
  scope,
  switchDb,
}: {
  scope: Scope;
  switchDb: (db: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const choices = useRows(scope, "databases");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant="outline"
          className="h-7 min-w-0 max-w-60 gap-1.5 px-2"
          aria-label={`Switch database, current database ${scope.database}`}
          title={scope.database}
        >
          <Database size={13} className="shrink-0 text-muted-foreground" />
          <span className="truncate">{scope.database}</span>
          <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="pg-database-popover"
        aria-label="Switch database"
      >
        <form
          key={scope.database}
          className="pg-database-switcher"
          onSubmit={(event) => {
            event.preventDefault();
            const database = new FormData(event.currentTarget).get("database");
            if (typeof database === "string" && database.trim()) {
              setOpen(false);
              switchDb(database);
            }
          }}
        >
          <label htmlFor={`${listId}-database`} className="col-span-full">
            Database name
          </label>
          <input
            id={`${listId}-database`}
            list={listId}
            name="database"
            defaultValue={scope.database}
            onFocus={(event) => event.target.select()}
            required
          />
          <datalist id={listId}>
            {choices.data
              ?.filter((row) => row.accessible)
              .map((row) => (
                <option key={String(row.name)} value={String(row.name)} />
              ))}
          </datalist>
          <Button size="sm" type="submit">
            Switch
          </Button>
        </form>
        <ErrorBox error={choices.error} />
      </PopoverContent>
    </Popover>
  );
}

export default function PostgreSQLViews({
  connection,
  page,
  database,
  switchDb,
  notify,
}: {
  connection: Connection;
  page: string;
  database: string;
  switchDb: (db: string) => void;
  notify: (msg: string) => void;
}) {
  const id = connection.id,
    scope = { id, database };
  const initialDatabase = connection.config.postgresql?.database ?? database;
  const cache = useQueryClient();
  const [failure, setFailure] = useState("");
  const apply: Apply = async (change) => {
    setFailure("");
    try {
      await api(
        connectionPath(id, "postgresql?" + new URLSearchParams({ database })),
        "POST",
        change,
      );
      if (change.action === "drop_database" && change.name === database) {
        switchDb(initialDatabase);
      }
      await cache.invalidateQueries({ queryKey: ["postgresql", id] });
      void cache.invalidateQueries({ queryKey: ["mcp-tokens"] });
      const message =
        change.action === "create_database"
          ? "Database created"
          : change.action === "drop_database"
            ? "Database deleted"
            : change.action === "change_database_owner"
              ? "Database owner changed"
              : "PostgreSQL change applied";
      notify(message);
    } catch (err) {
      setFailure((err as Error).message);
      throw err;
    }
  };
  return (
    <div className="pg-data" key={database}>
      <ErrorBox error={failure} />
      {page === "overview" && (
        <Overview
          scope={scope}
          monitoring={connection.config.monitoring !== false}
        />
      )}
      {page === "databases" && (
        <Catalog
          scope={scope}
          initialDatabase={initialDatabase}
          switchDb={switchDb}
          apply={apply}
        />
      )}
      {page === "access" && <PostgresAccess scope={scope} apply={apply} />}
      {page === "operations" && <Operations scope={scope} apply={apply} />}
      {page === "queries" && (
        <Table
          scope={scope}
          view="statistics"
          title="Query statistics · by total execution time"
        />
      )}
      {page === "topology" && (
        <>
          <Table scope={scope} view="wal" title="Write-ahead log" />
          <Table scope={scope} view="replication" title="Replication senders" />
          <Table scope={scope} view="slots" title="Replication slots" />
        </>
      )}
    </div>
  );
}
