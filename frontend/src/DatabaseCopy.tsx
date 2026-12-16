import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Loader2 } from "lucide-react";
import { api, type Connection } from "./api";
import type { components } from "./api-types";
import { Button } from "./components/ui/button";
import { Dialog } from "./components/ui/dialog";
import { SelectControl } from "./components/ui/select";

type CopyJob = components["schemas"]["CopyJob"];
const active = (job: CopyJob) =>
  job.status === "queued" || job.status === "running";
const protectedDatabase = (db: string) =>
  ["admin", "config", "local"].includes(db.toLowerCase());

export default function DatabaseCopy({
  id,
  database,
}: {
  id: string;
  database: string;
}) {
  const cache = useQueryClient();
  const [open, setOpen] = useState(false);
  const [destinationId, setDestinationId] = useState("");
  const [destinationDatabase, setDestinationDatabase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const observed = useRef(new Map<string, string>());
  const connections = useQuery({
    queryKey: ["connections"],
    queryFn: () => api<Connection[]>("/connections"),
  });
  const jobs = useQuery({
    queryKey: ["database-copies"],
    queryFn: () => api<CopyJob[]>("/database-copies"),
    refetchInterval: 3000,
  });
  const mongo =
    connections.data?.filter(
      (c) => (c.config.engine ?? "mongodb") === "mongodb",
    ) || [];
  const source = mongo.find((c) => c.id === id);
  const destination = mongo.find((c) => c.id === destinationId);
  const busy = jobs.data?.some(active);
  const relevant =
    jobs.data?.filter(
      (j) =>
        j.source_connection_id === id || j.destination_connection_id === id,
    ) || [];
  useEffect(() => {
    for (const job of jobs.data || []) {
      if (
        !active(job) &&
        job.destination_drop_started &&
        observed.current.get(job.id) !== job.status
      ) {
        for (const key of [
          "databases",
          "collections",
          "database-names",
          "collection-names",
        ]) {
          void cache.invalidateQueries({
            queryKey: [key, job.destination_connection_id],
          });
        }
      }
      observed.current.set(job.id, job.status);
    }
  }, [jobs.data, cache]);

  async function start() {
    setPending(true);
    setError("");
    try {
      const job = await api<CopyJob>("/database-copies", "POST", {
        source_connection_id: id,
        source_database: database,
        destination_connection_id: destinationId,
        destination_database: destinationDatabase,
        confirmation,
      });
      cache.setQueryData<CopyJob[]>(["database-copies"], (old) =>
        [job, ...(old || [])].slice(0, 20),
      );
      setOpen(false);
      void cache.invalidateQueries({ queryKey: ["database-copies"] });
    } catch (e) {
      setError((e as Error).message);
      // A lost response can occur after acceptance. Refresh status without retrying POST.
      void cache.invalidateQueries({ queryKey: ["database-copies"] });
    } finally {
      setPending(false);
    }
  }
  const valid =
    !!destination &&
    !!database &&
    !!destinationDatabase &&
    !protectedDatabase(database) &&
    !protectedDatabase(destinationDatabase) &&
    confirmation === destinationDatabase &&
    !(
      id === destinationId &&
      database.toLowerCase() === destinationDatabase.toLowerCase()
    );
  return (
    <section className="card mb-4 p-4" aria-label="Database copies">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h3 className="font-medium">Copy database</h3>
          <p className="text-xs text-muted-foreground mt-1">
            Copy data and structure to another MongoDB database, replacing its
            contents.
          </p>
        </div>
        <Button
          variant="outline"
          disabled={
            !database ||
            protectedDatabase(database) ||
            !!busy ||
            !jobs.isSuccess ||
            !source
          }
          onClick={() => {
            setDestinationId("");
            setDestinationDatabase(database);
            setConfirmation("");
            setError("");
            setOpen(true);
          }}
        >
          <Copy size={14} /> Copy database
        </Button>
      </div>
      {busy && (
        <p role="status" className="text-xs mt-3">
          A database copy is active. Another copy can start when it finishes.
        </p>
      )}
      {(jobs.error || connections.error) && (
        <p className="error">{(jobs.error || connections.error)?.message}</p>
      )}
      {relevant.length > 0 && (
        <div className="mt-4 grid gap-3" aria-label="Recent database copies">
          {relevant.map((job) => (
            <div
              key={job.id}
              className="rounded-md border border-border p-3 text-xs"
              role={active(job) ? "status" : undefined}
            >
              <div className="flex justify-between gap-4">
                <span>
                  {job.source_connection_name} / {job.source_database} →{" "}
                  {job.destination_connection_name} / {job.destination_database}
                </span>
                <strong>{job.status}</strong>
              </div>
              <p className="text-muted-foreground mt-2">
                {job.phase.replaceAll("_", " ")}
                {job.current_collection
                  ? ` · ${job.current_collection}`
                  : ""} · {job.documents_copied} documents acknowledged ·{" "}
                {job.collections_completed}/{job.collections_total}{" "}
                collections/views
              </p>
              <p className="text-muted-foreground mt-1">
                {new Date(job.created_at).toLocaleString()} ·{" "}
                {job.destination_drop_started
                  ? "Destination replacement began; its contents may be incomplete if the copy did not succeed."
                  : "Destination replacement has not begun."}
              </p>
              {job.error && <p className="error mt-2">{job.error}</p>}
              {job.status === "succeeded" && (
                <p className="text-muted-foreground mt-1">
                  Best-effort copy completed. Live source writes mean this is
                  not a consistent snapshot.
                </p>
              )}
            </div>
          ))}
        </div>
      )}
      <Dialog
        open={open}
        onOpenChange={(value) => !pending && setOpen(value)}
        title="Copy database"
        description="The destination database will be dropped before copying. This cannot be undone."
      >
        <div className="grid gap-4 p-5">
          <p className="text-sm">
            Source:{" "}
            <strong>
              {source?.config.name} / {database}
            </strong>
          </p>
          <label className="grid gap-2 text-xs">
            Destination connection
            <SelectControl
              label="Destination connection"
              value={destinationId}
              onValueChange={(value) => {
                setDestinationId(value);
                setConfirmation("");
              }}
              options={[
                { value: "", label: "Choose a MongoDB connection" },
                ...mongo.map((c) => ({ value: c.id, label: c.config.name })),
              ]}
              disabled={pending}
            />
          </label>
          <label className="grid gap-2 text-xs">
            Destination database
            <input
              value={destinationDatabase}
              onChange={(e) => {
                setDestinationDatabase(e.target.value);
                setConfirmation("");
              }}
              disabled={pending}
              maxLength={63}
            />
          </label>
          <p className="text-sm">
            Replace:{" "}
            <strong>
              {destination?.config.name || "Choose a connection"} /{" "}
              {destinationDatabase || "Choose a database name"}
            </strong>
          </p>
          <p className="text-xs text-muted-foreground">
            Includes documents, indexes, collection settings, and views. Users
            and roles are unchanged. Source writes may continue, so results can
            mix source states. Avoid source schema changes and destination
            writes until completion.
          </p>
          <p className="text-xs text-muted-foreground">
            The copy continues when you close this page. Failures can leave the
            destination empty or partially copied. There is no backup, rollback,
            cancellation, or automatic restart.
          </p>
          <label className="grid gap-2 text-xs">
            Type the destination database name to confirm
            <input
              autoComplete="off"
              value={confirmation}
              onChange={(e) => setConfirmation(e.target.value)}
              disabled={pending}
            />
          </label>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="form-footer">
          <Button
            variant="outline"
            disabled={pending}
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={!valid || pending || !!busy || !jobs.isSuccess}
            onClick={start}
          >
            {pending && <Loader2 size={14} className="animate-spin" />}Drop
            destination and copy
          </Button>
        </div>
      </Dialog>
    </section>
  );
}
