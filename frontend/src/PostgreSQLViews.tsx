import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { api, connectionPath, type Connection, type Metric } from "./api";
import type { components } from "./api-types";
import { Grid, Panel, Result } from "./ClickHouseUI";
import { Button } from "./components/ui/button";
import { Dialog } from "./components/ui/dialog";
import { SelectControl } from "./components/ui/select";
import { Chart } from "./components/Telemetry";
import { formatBytes } from "./lib/utils";
import { ErrorBox } from "./App";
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
) {
  const params = new URLSearchParams({
    view,
    ...(view === "databases" ? {} : { database }),
    ...filter,
  });
  return useQuery({
    queryKey: ["postgresql", id, params.toString()],
    queryFn: () => api<Row[]>(connectionPath(id, "postgresql?" + params)),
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
function Overview({
  scope,
  monitoring,
}: {
  scope: Scope;
  monitoring: boolean;
}) {
  const [range, setRange] = useState("1800000"),
    [series, setSeries] = useState("connections");
  const metrics = useQuery({
    queryKey: ["postgresql", scope.id, "metrics", range],
    queryFn: () =>
      api<Metric[]>(
        connectionPath(
          scope.id,
          `metrics?from=${Date.now() - Number(range)}&to=${Date.now()}`,
        ),
      ),
    refetchInterval: 5000,
  });
  const data =
    metrics.data?.map((m) => ({
      timestamp: m.timestamp,
      value: m.error
        ? null
        : series === "connections"
          ? m.connections
          : series === "transactions/s"
            ? m.ops_per_second
            : ((m.rates as Record<string, number | null>)?.[series] ?? null),
    })) ?? [];
  return (
    <>
      <Table scope={scope} view="status" title="Database overview" />
      <Panel
        title="Cluster metrics"
        action={
          <div className="history-controls pg-metric-controls">
            <SelectControl
              label="Metric"
              value={series}
              onValueChange={setSeries}
              options={[
                { value: "connections", label: "Connections" },
                { value: "transactions/s", label: "Transactions/s" },
                { value: "cache_hit", label: "Cache hit %" },
                { value: "locks", label: "Locks" },
                { value: "deadlocks", label: "Deadlocks" },
              ]}
            />
            <SelectControl
              label="Time range"
              value={range}
              onValueChange={setRange}
              options={[
                { value: "1800000", label: "30 min" },
                { value: "21600000", label: "6 hr" },
                { value: "86400000", label: "24 hr" },
                { value: "604800000", label: "7 days" },
              ]}
            />
          </div>
        }
      >
        <ErrorBox error={metrics.error} />
        {!monitoring && <p className="notice">Monitoring is disabled.</p>}
        {data.length ? (
          <Chart data={data} field="value" label={series} />
        ) : (
          <p className="notice">No samples in this time range.</p>
        )}
      </Panel>
    </>
  );
}
type DatabaseChange = Extract<
  Change,
  { action: "create_database" | "drop_database" }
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
  const valid = deleting ? input === change.name : !!input.trim();
  const label = deleting ? "Delete database" : "Create database";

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
          title={deleting ? `Delete database ${change.name}?` : label}
          description={
            deleting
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
                await apply(deleting ? change : { ...change, name: input });
                setChange(undefined);
              } catch (err) {
                setError((err as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <label>
              {deleting ? "Type the database name to confirm" : "Database name"}
              <input
                required
                autoComplete="off"
                disabled={busy}
                value={input}
                onChange={(event) => setInput(event.target.value)}
              />
            </label>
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
  const choices = useRows(scope, "databases");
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
            : "PostgreSQL change applied";
      notify(message);
    } catch (err) {
      setFailure((err as Error).message);
      throw err;
    }
  };
  return (
    <div className="pg-data" key={database}>
      <form
        className="pg-database-switcher mb-5"
        onSubmit={(event) => {
          event.preventDefault();
          const db = new FormData(event.currentTarget).get("database");
          if (db) switchDb(String(db));
        }}
      >
        <label htmlFor="pg-db">Database</label>
        <input
          id="pg-db"
          aria-label="Switch database"
          list="pg-databases"
          name="database"
          defaultValue={database}
          onFocus={(e) => e.target.select()}
          required
        />
        <datalist id="pg-databases">
          {choices.data
            ?.filter((d) => d.accessible)
            .map((d) => (
              <option key={String(d.name)} value={String(d.name)} />
            ))}
        </datalist>
        <Button size="sm" variant="outline" type="submit">
          Switch
        </Button>
      </form>
      <ErrorBox error={failure || choices.error} />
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
