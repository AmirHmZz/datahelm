import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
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
  return (
    <Panel
      title={title}
      action={
        <div className="toolbar">
          {(query.data?.length ?? 0) > 6 && (
            <input
              aria-label={"Filter " + title}
              placeholder="Filter…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          )}
          {buttons}
        </div>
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
          <div className="toolbar">
            <SelectControl
              label="Metric"
              value={series}
              onValueChange={setSeries}
              options={[
                "connections",
                "transactions/s",
                "cache_hit",
                "locks",
                "deadlocks",
              ].map((value) => ({
                value,
                label: value === "cache_hit" ? "Cache hit %" : value,
              }))}
            />
            <SelectControl
              label="Time range"
              value={range}
              onValueChange={setRange}
              options={[
                { value: "1800000", label: "30 minutes" },
                { value: "21600000", label: "6 hours" },
                { value: "86400000", label: "24 hours" },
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
function Catalog({
  scope,
  switchDb,
}: {
  scope: Scope;
  switchDb: (db: string) => void;
}) {
  const [table, setTable] = useState<Record<string, string>>();
  return (
    <>
      <Table
        scope={scope}
        view="databases"
        title="Databases"
        action={(r) => (
          <Button
            variant="outline"
            size="sm"
            disabled={!r.accessible || scope.database === r.name}
            onClick={() => switchDb(String(r.name))}
          >
            {scope.database === r.name ? "Selected" : "Open"}
          </Button>
        )}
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
      await cache.invalidateQueries({ queryKey: ["postgresql", id] });
      void cache.invalidateQueries({ queryKey: ["mcp-tokens"] });
      notify("PostgreSQL change applied");
    } catch (err) {
      setFailure((err as Error).message);
      throw err;
    }
  };
  return (
    <div className="pg-data" key={database}>
      <div className="toolbar mb-5">
        <label htmlFor="pg-db">Database</label>
        <form
          className="toolbar"
          onSubmit={(event) => {
            event.preventDefault();
            const db = new FormData(event.currentTarget).get("database");
            if (db) switchDb(String(db));
          }}
        >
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
          <Button variant="outline" type="submit">
            Switch
          </Button>
        </form>
      </div>
      <ErrorBox error={failure || choices.error} />
      {page === "overview" && (
        <Overview
          scope={scope}
          monitoring={connection.config.monitoring !== false}
        />
      )}
      {page === "databases" && <Catalog scope={scope} switchDb={switchDb} />}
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
