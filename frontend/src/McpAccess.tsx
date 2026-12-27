import { engines, EngineMark, type Engine } from "./Engines";
import { useId, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Ban,
  Copy,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { api, connectionPath, type Connection } from "./api";
import type { components } from "./api-types";
import { Button } from "./components/ui/button";
import { Dialog } from "./components/ui/dialog";
import { SelectControl } from "./components/ui/select";

type Token = components["schemas"]["TokenView"];
type IssuedToken = components["schemas"]["IssuedToken"];
type IssueToken = components["schemas"]["IssueToken"];
type IssueTarget = components["schemas"]["IssueTarget"];
type MongoUser = { user: string; db: string };

export type TokenBinding = {
  instance_id: string;
  username: string;
  auth_database: string;
};

type DraftTarget = IssueTarget & { key: number };
type ConfirmAction = "delete" | "regenerate" | "revoke";

const actionLabels = {
  delete: "Delete",
  regenerate: "Regenerate",
  revoke: "Revoke",
};

export default function McpAccess({
  connections,
  draft,
  onCloseDraft,
}: {
  connections: Connection[];
  draft?: TokenBinding;
  onCloseDraft: () => void;
}) {
  const cache = useQueryClient();
  const tokens = useQuery({
    queryKey: ["mcp-tokens"],
    queryFn: () => api<Token[]>("/mcp/tokens"),
  });
  const [create, setCreate] = useState(false);
  const [issued, setIssued] = useState<
    IssuedToken & { regenerated?: boolean }
  >();
  const [editing, setEditing] = useState<Token>();
  const [confirmation, setConfirmation] = useState<{
    token: Token;
    action: ConfirmAction;
  }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState("");
  const endpoint = new URL("/mcp", window.location.origin).href;

  function confirm(token: Token, action: ConfirmAction) {
    setError("");
    setConfirmation({ token, action });
  }

  async function applyAction() {
    if (!confirmation || busy) return;
    const { token, action } = confirmation;
    const path = `/mcp/tokens/${encodeURIComponent(token.id)}`;
    setBusy(true);
    setError("");
    try {
      if (action === "regenerate") {
        const replacement = await api<IssuedToken>(
          `${path}/regenerate`,
          "POST",
        );
        setCopied("");
        setIssued({ ...replacement, regenerated: true });
      } else {
        await (action === "delete"
          ? api<void>(path, "DELETE")
          : api<void>(`${path}/revoke`, "POST"));
      }
      setConfirmation(undefined);
      await cache.invalidateQueries({ queryKey: ["mcp-tokens"] });
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function closeIssue() {
    setCreate(false);
    onCloseDraft();
  }

  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(`${label} copied`);
    } catch {
      setCopied("Copy unavailable. Select and copy the value manually.");
    }
  }

  return (
    <section aria-labelledby="mcp-access-title">
      <div className="page-heading fleet-heading">
        <div>
          <h1 id="mcp-access-title">MCP Access</h1>
          <p>Issue one token for several selected database targets.</p>
        </div>
        <Button disabled={!connections.length} onClick={() => setCreate(true)}>
          <Plus size={16} /> Issue token
        </Button>
      </div>
      <div className="card mcp-endpoint">
        <span className="fleet-stat-icon">
          <KeyRound size={18} />
        </span>
        <div>
          <h2>Streamable HTTP endpoint</h2>
          <code>{endpoint}</code>
        </div>
        <Button
          variant="outline"
          onClick={() => void copy(endpoint, "Endpoint")}
        >
          <Copy size={14} /> Copy endpoint
        </Button>
      </div>
      {!issued && (
        <p className="copy-feedback" role="status">
          {copied}
        </p>
      )}
      {tokens.error && (
        <p className="error" role="alert">
          {tokens.error.message}
        </p>
      )}
      <div className="card fleet-list">
        <header className="fleet-toolbar">
          <h2>
            Issued tokens <span>{tokens.data?.length ?? 0}</span>
          </h2>
        </header>
        {tokens.isPending ? (
          <p className="fleet-empty" role="status">
            Loading tokens…
          </p>
        ) : tokens.data?.length ? (
          <div className="table-wrap">
            <table className="fleet-table">
              <thead>
                <tr>
                  <th>Recipient</th>
                  <th>Targets</th>
                  <th>Engines</th>
                  <th>Status</th>
                  <th>Expires</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {tokens.data.map((token) => {
                  const status = token.revoked_at
                    ? "Revoked"
                    : token.expires_at <= Date.now()
                      ? "Expired"
                      : "Active";
                  const engineNames = [
                    ...new Set(
                      token.targets.map(
                        (target) =>
                          engines[target.engine as Engine]?.name ??
                          target.engine,
                      ),
                    ),
                  ];
                  return (
                    <tr key={token.id}>
                      <td>
                        <strong>{token.recipient}</strong>
                      </td>
                      <td>
                        <div>
                          {token.targets.length} database
                          {token.targets.length === 1 ? "" : "s"}
                        </div>
                        <ul className="text-xs">
                          {token.targets.map((target) => (
                            <li key={target.id}>
                              {connections.find(
                                (connection) =>
                                  connection.id === target.instance_id,
                              )?.config.name ?? "Removed instance"}{" "}
                              / {target.database} / {target.username}
                            </li>
                          ))}
                        </ul>
                      </td>
                      <td>{engineNames.join(", ")}</td>
                      <td>
                        <span className="instance-status">
                          <span
                            className={`status-dot ${status === "Active" ? "connected" : status === "Expired" ? "degraded" : "offline"}`}
                          />
                          {status}
                        </span>
                      </td>
                      <td>{new Date(token.expires_at).toLocaleString()}</td>
                      <td>
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="outline"
                            size="icon"
                            title="Edit database access"
                            aria-label={`Edit token for ${token.recipient}`}
                            onClick={() => setEditing(token)}
                          >
                            <Pencil size={16} aria-hidden="true" />
                          </Button>
                          <Button
                            variant="outline"
                            size="icon"
                            title="Regenerate token"
                            aria-label={`Regenerate token for ${token.recipient}`}
                            onClick={() => confirm(token, "regenerate")}
                          >
                            <RefreshCw size={16} aria-hidden="true" />
                          </Button>
                          {status === "Active" && (
                            <Button
                              variant="outline"
                              size="icon"
                              title="Revoke token"
                              aria-label={`Revoke token for ${token.recipient}`}
                              onClick={() => confirm(token, "revoke")}
                            >
                              <Ban size={16} aria-hidden="true" />
                            </Button>
                          )}
                          <Button
                            variant="destructive"
                            size="icon"
                            title="Delete token"
                            aria-label={`Delete token for ${token.recipient}`}
                            onClick={() => confirm(token, "delete")}
                          >
                            <Trash2 size={16} aria-hidden="true" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="fleet-empty">
            <KeyRound size={22} aria-hidden="true" />
            <h3>No MCP tokens yet</h3>
            <p>
              {connections.length
                ? "Select one or more database targets to issue a token."
                : "Add an instance to enable token issuance."}
            </p>
          </div>
        )}
      </div>
      {(create || draft) && (
        <TokenEditor
          connections={connections}
          binding={draft}
          onClose={closeIssue}
          onSaved={(token) => {
            closeIssue();
            setCopied("");
            setIssued(token);
            void cache.invalidateQueries({ queryKey: ["mcp-tokens"] });
          }}
        />
      )}
      {editing && (
        <TokenEditor
          token={editing}
          connections={connections}
          onClose={() => setEditing(undefined)}
          onSaved={() => {
            setEditing(undefined);
            void cache.invalidateQueries({ queryKey: ["mcp-tokens"] });
          }}
        />
      )}
      <Dialog
        open={!!issued}
        onOpenChange={(open) => {
          if (!open) setIssued(undefined);
        }}
        title={
          issued?.regenerated ? "MCP token regenerated" : "MCP token issued"
        }
        description="Copy this secret now. Datahelm only shows it once."
      >
        {issued && (
          <>
            <label className="field">
              <span>Token secret</span>
              <input
                readOnly
                value={issued.secret}
                onFocus={(event) => event.target.select()}
              />
            </label>
            <label className="field">
              <span>Streamable HTTP client configuration</span>
              <textarea
                className="mono"
                readOnly
                rows={8}
                value={JSON.stringify(
                  {
                    url: endpoint,
                    headers: { Authorization: `Bearer ${issued.secret}` },
                  },
                  null,
                  2,
                )}
              />
            </label>
            <p className="copy-feedback" role="status">
              {copied}
            </p>
            <div className="form-footer">
              <Button
                variant="outline"
                onClick={() => void copy(issued.secret, "Token")}
              >
                Copy token
              </Button>
              <Button
                variant="outline"
                onClick={() =>
                  void copy(
                    JSON.stringify(
                      {
                        url: endpoint,
                        headers: { Authorization: `Bearer ${issued.secret}` },
                      },
                      null,
                      2,
                    ),
                    "Configuration",
                  )
                }
              >
                Copy configuration
              </Button>
              <Button onClick={() => setIssued(undefined)}>Done</Button>
            </div>
          </>
        )}
      </Dialog>
      <Dialog
        open={!!confirmation}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmation(undefined);
        }}
        title={
          confirmation ? `${actionLabels[confirmation.action]} MCP token?` : ""
        }
        description={
          confirmation?.action === "regenerate"
            ? `Create a new secret for ${confirmation.token.recipient} with the same database targets. The old secret stops working immediately. A revoked or expired token becomes active again.`
            : confirmation?.action === "delete"
              ? `Permanently remove the token issued for ${confirmation.token.recipient} and end its access.`
              : `The token issued for ${confirmation?.token.recipient ?? ""} will stop authenticating immediately.`
        }
      >
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="form-footer">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => setConfirmation(undefined)}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => void applyAction()}
          >
            {confirmation && `${actionLabels[confirmation.action]} token`}
          </Button>
        </div>
      </Dialog>
    </section>
  );
}

function TokenEditor({
  binding,
  token,
  connections,
  onClose,
  onSaved,
}: {
  binding?: TokenBinding;
  token?: Token;
  connections: Connection[];
  onClose: () => void;
  onSaved: (token?: IssuedToken) => void;
}) {
  const initial: DraftTarget = {
    key: 0,
    instance_id: binding?.instance_id ?? "",
    database: "",
    username: binding?.username ?? "",
    auth_database: binding?.auth_database ?? "admin",
  };
  const nextKey = useRef(token?.targets.length || 1);
  const [targets, setTargets] = useState<DraftTarget[]>(() =>
    token?.targets.length
      ? token.targets.map((target, key) => ({ ...target, key }))
      : [initial],
  );
  const [recipient, setRecipient] = useState("");
  const [expiry, setExpiry] = useState("30");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function update(index: number, next: DraftTarget) {
    setTargets((current) =>
      current.map((target, targetIndex) =>
        targetIndex === index ? next : target,
      ),
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError("");
    setBusy(true);
    const selected = targets.map(
      ({ instance_id, database, auth_database, username, password }) => ({
        instance_id,
        database,
        auth_database,
        username,
        password,
      }),
    );
    try {
      if (token) {
        await api<Token>(`/mcp/tokens/${encodeURIComponent(token.id)}`, "PUT", {
          targets: selected,
        } satisfies components["schemas"]["EditToken"]);
        onSaved();
      } else {
        const body: IssueToken = {
          recipient,
          targets: selected,
          expires_at: Date.now() + Number(expiry) * 86_400_000,
        };
        onSaved(await api<IssuedToken>("/mcp/tokens", "POST", body));
      }
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      wide
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={token ? "Edit MCP token" : "Issue MCP token"}
      description={
        token
          ? `Choose which databases ${token.recipient} can access with this token.`
          : "Each target uses the database account and grants you assign."
      }
    >
      <form className="mcp-issue-form" onSubmit={(event) => void submit(event)}>
        {!token && (
          <label className="field">
            <span>Recipient</span>
            <input
              required
              autoComplete="off"
              maxLength={200}
              value={recipient}
              onChange={(event) => setRecipient(event.target.value)}
            />
          </label>
        )}
        {targets.map((target, index) => (
          <TargetEditor
            key={target.key}
            target={target}
            index={index}
            connections={connections}
            canRemove={targets.length > 1}
            busy={busy}
            onChange={update}
            onRemove={() =>
              setTargets((current) =>
                current.filter((item) => item.key !== target.key),
              )
            }
          />
        ))}
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => {
            const key = nextKey.current++;
            setTargets((current) => [
              ...current,
              {
                key,
                instance_id: "",
                database: "",
                username: "",
                auth_database: "admin",
              },
            ]);
          }}
        >
          <Plus size={16} /> Add database target
        </Button>
        {!token && (
          <label className="field">
            <span>Token lifetime</span>
            <SelectControl
              label="Token lifetime"
              value={expiry}
              onValueChange={setExpiry}
              options={[
                { value: "1", label: "1 day" },
                { value: "7", label: "7 days" },
                { value: "30", label: "30 days" },
                { value: "90", label: "90 days" },
                { value: "365", label: "1 year" },
              ]}
            />
          </label>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="form-footer">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={busy || targets.some((target) => !target.instance_id)}
          >
            {token
              ? busy
                ? "Saving…"
                : "Save changes"
              : busy
                ? "Issuing…"
                : "Issue token"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function TargetEditor({
  target,
  index,
  connections,
  canRemove,
  busy,
  onChange,
  onRemove,
}: {
  target: DraftTarget;
  index: number;
  connections: Connection[];
  canRemove: boolean;
  busy: boolean;
  onChange: (index: number, target: DraftTarget) => void;
  onRemove: () => void;
}) {
  const current = connections.find(
    (connection) => connection.id === target.instance_id,
  )?.config;
  const engine = current?.engine ?? "mongodb";
  const isMongo = engine === "mongodb";
  const databaseList = useId();
  const databases = useQuery({
    queryKey: ["mcp-database-options", target.instance_id],
    queryFn: async () => {
      if (isMongo)
        return api<string[]>(
          connectionPath(target.instance_id, "database-names"),
        );
      const rows = await api<{ name: string; database?: string }[]>(
        connectionPath(
          target.instance_id,
          engine === "postgresql"
            ? "postgresql?view=databases"
            : "clickhouse/databases",
        ),
      );
      return rows.map((row) => row.database ?? row.name);
    },
    enabled: !!target.instance_id,
    retry: false,
  });
  const accounts = useQuery({
    queryKey: ["mcp-user-options", target.instance_id],
    queryFn: async () => {
      if (isMongo)
        return api<{ users: MongoUser[] }>(
          connectionPath(target.instance_id, "users"),
        );
      const rows = await api<{ name: string; login?: boolean }[]>(
        connectionPath(
          target.instance_id,
          engine === "postgresql"
            ? "postgresql?view=roles"
            : "clickhouse/users",
        ),
      );
      return {
        users: rows
          .filter((row) => row.login !== false)
          .map((row) => ({
            user: row.name,
            db:
              current?.postgresql?.database ??
              current?.clickhouse?.database ??
              "default",
          })),
      };
    },
    enabled: !!target.instance_id,
    retry: false,
  });
  const users = (accounts.data?.users ?? []).filter(
    (account) => account.db !== "$external",
  );
  const accountValue = JSON.stringify([target.username, target.auth_database]);
  return (
    <fieldset className="card mcp-target-editor" disabled={busy}>
      <legend>Database target {index + 1}</legend>
      <div className="form-footer">
        {current && <EngineMark engine={engine} />}
        <strong>{current?.name ?? "Select an instance"}</strong>
        {canRemove && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={`Remove database target ${index + 1}`}
            onClick={onRemove}
          >
            <Trash2 size={15} />
          </Button>
        )}
      </div>
      <div className="field">
        <span>Database instance</span>
        <SelectControl
          label="Database instance"
          value={target.instance_id}
          onValueChange={(value) => {
            const config = connections.find(
              (connection) => connection.id === value,
            )?.config;
            const database =
              config?.postgresql?.database ??
              config?.clickhouse?.database ??
              "";
            onChange(index, {
              ...target,
              instance_id: value,
              username: "",
              database,
              auth_database: database || "admin",
              password: undefined,
            });
          }}
          options={[
            { value: "", label: "Select an instance", disabled: true },
            ...connections.map((connection) => ({
              value: connection.id,
              label: `${connection.config.name} · ${engines[connection.config.engine ?? "mongodb"].name}`,
            })),
          ]}
        />
      </div>
      {users.length > 0 && (
        <div className="field">
          <span>Browse database accounts</span>
          <SelectControl
            label="Browse database accounts"
            value={
              users.some(
                (account) =>
                  account.user === target.username &&
                  account.db === target.auth_database,
              )
                ? accountValue
                : ""
            }
            placeholder="Select a user"
            options={[
              { value: "", label: "Select a user", disabled: true },
              ...users.map((account) => ({
                value: JSON.stringify([account.user, account.db]),
                label: `${account.user} @ ${account.db}`,
              })),
            ]}
            onValueChange={(value) => {
              const [username, auth_database] = JSON.parse(value) as [
                string,
                string,
              ];
              onChange(index, {
                ...target,
                username,
                auth_database,
                database: target.database || (isMongo ? "" : auth_database),
                password: undefined,
              });
            }}
          />
        </div>
      )}
      <div className="mcp-form-grid">
        <label className="field">
          <span>Database name</span>
          <input
            required
            list={databaseList}
            value={target.database}
            onChange={(event) =>
              onChange(index, { ...target, database: event.target.value })
            }
          />
          <datalist id={databaseList}>
            {databases.data?.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <label className="field">
          <span>{engines[engine as Engine]?.name ?? "Database"} username</span>
          <input
            required
            autoComplete="off"
            value={target.username}
            onChange={(event) =>
              onChange(index, {
                ...target,
                username: event.target.value,
                password: undefined,
              })
            }
          />
        </label>
        {isMongo && (
          <label className="field">
            <span>Authentication database</span>
            <input
              required
              autoComplete="off"
              value={target.auth_database}
              onChange={(event) =>
                onChange(index, {
                  ...target,
                  auth_database: event.target.value,
                  password: undefined,
                })
              }
            />
          </label>
        )}
        <label className="field">
          <span>Current password</span>
          <input
            type="password"
            autoComplete="new-password"
            value={target.password ?? ""}
            onChange={(event) =>
              onChange(index, {
                ...target,
                password: event.target.value || undefined,
              })
            }
          />
          <small>Leave blank to reuse the saved password.</small>
        </label>
      </div>
    </fieldset>
  );
}
