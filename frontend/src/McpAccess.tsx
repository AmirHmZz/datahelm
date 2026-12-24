import { engines, EngineMark, type Engine } from "./Engines";
import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, KeyRound, Plus } from "lucide-react";
import { api, connectionPath, type Connection } from "./api";
import type { components } from "./api-types";
import { Button } from "./components/ui/button";
import { Dialog } from "./components/ui/dialog";
import { SelectControl } from "./components/ui/select";

type Token = components["schemas"]["Token"];
type IssuedToken = components["schemas"]["IssuedToken"];
type IssueToken = components["schemas"]["IssueToken"];
type MongoUser = { user: string; db: string };

export type TokenBinding = {
  instance_id: string;
  username: string;
  auth_database: string;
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
  const [issued, setIssued] = useState<IssuedToken>();
  const [revoke, setRevoke] = useState<Token>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState("");

  const endpoint = new URL("/mcp", window.location.origin).href;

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
          <p>
            Issue a token for a named recipient and the database account their
            client will use.
          </p>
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
      {(error || tokens.error) && (
        <p className="error" role="alert">
          {error || tokens.error?.message}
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
                  <th>Instance</th>
                  <th>Engine</th>
                  <th>Account</th>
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
                  return (
                    <tr key={token.id}>
                      <td>
                        <strong>{token.recipient}</strong>
                      </td>
                      <td>
                        {connections.find(
                          (connection) => connection.id === token.instance_id,
                        )?.config.name ?? "Removed instance"}
                      </td>
                      <td>{engines[token.engine as Engine]?.name}</td>
                      <td className="mono">
                        {token.username} @ {token.auth_database}
                      </td>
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
                        {status === "Active" && (
                          <Button
                            variant="outline"
                            size="sm"
                            aria-label={`Revoke token for ${token.recipient}`}
                            onClick={() => {
                              setError("");
                              setRevoke(token);
                            }}
                          >
                            Revoke
                          </Button>
                        )}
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
                ? "Select a database account to issue the first token."
                : "Add an instance to enable token issuance."}
            </p>
          </div>
        )}
      </div>
      {(create || draft) && (
        <IssueDialog
          connections={connections}
          binding={draft}
          onClose={closeIssue}
          onIssued={(token) => {
            closeIssue();
            setCopied("");
            setIssued(token);
            void cache.invalidateQueries({ queryKey: ["mcp-tokens"] });
          }}
        />
      )}
      <Dialog
        open={!!issued}
        onOpenChange={(open) => {
          if (!open) setIssued(undefined);
        }}
        title="MCP token issued"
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
        open={!!revoke}
        onOpenChange={(open) => {
          if (!open && !busy) setRevoke(undefined);
        }}
        title="Revoke MCP token?"
        description={`The token issued for ${revoke?.recipient ?? ""} will stop authenticating immediately.`}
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
            onClick={() => setRevoke(undefined)}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={async () => {
              if (!revoke) return;
              setBusy(true);
              setError("");
              try {
                await api(
                  `/mcp/tokens/${encodeURIComponent(revoke.id)}/revoke`,
                  "POST",
                );
                setRevoke(undefined);
                await cache.invalidateQueries({ queryKey: ["mcp-tokens"] });
              } catch (failure) {
                setError((failure as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            Revoke token
          </Button>
        </div>
      </Dialog>
    </section>
  );
}

function IssueDialog({
  binding,
  connections,
  onClose,
  onIssued,
}: {
  binding?: TokenBinding;
  connections: Connection[];
  onClose: () => void;
  onIssued: (token: IssuedToken) => void;
}) {
  const [instance, setInstance] = useState(binding?.instance_id ?? "");
  const [user, setUser] = useState(binding?.username ?? "");
  const [authDatabase, setAuthDatabase] = useState(
    binding?.auth_database ?? "admin",
  );
  const [recipient, setRecipient] = useState("");
  const [password, setPassword] = useState("");
  const [expiry, setExpiry] = useState("30");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const current = connections.find((c) => c.id === instance)?.config;
  const engine = current?.engine ?? "mongodb";
  const isMongo = engine === "mongodb";
  const accounts = useQuery({
    queryKey: ["mcp-user-options", instance],
    queryFn: async () => {
      if (isMongo)
        return api<{ users: MongoUser[] }>(connectionPath(instance, "users"));
      const rows = await api<{ name: string; login?: boolean }[]>(
        connectionPath(
          instance,
          engine === "postgresql"
            ? "postgresql?view=roles"
            : "clickhouse/users",
        ),
      );
      return {
        users: rows
          .filter((r) => r.login !== false)
          .map((r) => ({
            user: r.name,
            db:
              current?.postgresql?.database ??
              current?.clickhouse?.database ??
              "default",
          })),
      };
    },
    enabled: !!instance,
    retry: false,
  });
  const users = (accounts.data?.users ?? []).filter(
    (account) => account.db !== "$external",
  );
  const accountValue = JSON.stringify([user, authDatabase]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setBusy(true);
    const body: IssueToken = {
      instance_id: instance,
      username: user,
      auth_database: authDatabase,
      recipient,
      expires_at: Date.now() + Number(expiry) * 86_400_000,
      ...(password ? { password } : {}),
    };
    try {
      onIssued(await api<IssuedToken>("/mcp/tokens", "POST", body));
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title="Issue MCP token"
      description="The token inherits the selected database account’s grants, including any write or drop permissions."
    >
      <form className="mcp-issue-form" onSubmit={(event) => void submit(event)}>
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
        <div className="field">
          <span className="flex items-center gap-2">
            {instance && <EngineMark engine={engine} />}Database instance
          </span>
          <SelectControl
            label="Database instance"
            value={instance}
            onValueChange={(id) => {
              setInstance(id);
              setUser("");
              const c = connections.find((c) => c.id === id)?.config;
              setAuthDatabase(
                c?.postgresql?.database ?? c?.clickhouse?.database ?? "admin",
              );
              setPassword("");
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
                    account.user === user && account.db === authDatabase,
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
                const [name, database] = JSON.parse(value);
                setUser(name);
                setAuthDatabase(database);
                setPassword("");
              }}
            />
          </div>
        )}
        <div className="mcp-form-grid">
          <label className="field">
            <span>{engines[engine].name} username</span>
            <input
              required
              autoComplete="off"
              value={user}
              onChange={(event) => {
                setUser(event.target.value);
                setPassword("");
              }}
            />
          </label>
          <label className="field">
            <span>
              {isMongo ? "Authentication database" : "Default database"}
            </span>
            <input
              required
              value={authDatabase}
              onChange={(event) => {
                setAuthDatabase(event.target.value);
                setPassword("");
              }}
            />
          </label>
        </div>
        <label className="field">
          <span>{engines[engine].name} password</span>
          <input
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          <small>
            Leave blank to use the saved password. Enter the current password
            for a user who has not been enrolled.
          </small>
        </label>
        <label className="field">
          <span>Expires after (days)</span>
          <input
            type="number"
            min={1}
            max={3650}
            required
            value={expiry}
            onChange={(event) => setExpiry(event.target.value)}
          />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="form-footer">
          <Button
            variant="outline"
            type="button"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button disabled={busy || !instance}>
            {busy ? "Verifying account…" : "Issue token"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
