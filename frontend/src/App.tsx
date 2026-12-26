import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Database,
  Users,
  ListFilter,
  Network,
  Gauge,
  Plus,
  X,
  Moon,
  Sun,
  Monitor,
  Settings2,
  LogOut,
  Menu,
  RefreshCw,
  Trash2,
  Loader2,
  KeyRound,
  Plug,
  ArrowUpRight,
} from "lucide-react";
import {
  api,
  setCsrf,
  type Session,
  type Connection,
  connectionPath,
} from "./api";
import { Button } from "./components/ui/button";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "./components/ui/breadcrumb";
import { Dialog } from "./components/ui/dialog";
import { SelectControl } from "./components/ui/select";
import { version } from "../package.json";
import ConnectionEditor from "./ConnectionEditor";
import PasswordForm from "./PasswordForm";
import {
  Fleet,
  EngineIcon,
  InstanceStatus,
  StatusDot,
  endpointLabel,
  engineLabel,
  health,
} from "./Fleet";
import McpAccess, { type TokenBinding } from "./McpAccess";
import {
  Overview,
  Catalog,
  Operations,
  SlowQueries,
  Topology,
  Access,
} from "./Views";

const PostgreSQLViews = lazy(() => import("./PostgreSQLViews"));
const PostgresDatabaseSwitcher = lazy(() =>
  import("./PostgreSQLViews").then(({ PostgresDatabaseSwitcher }) => ({
    default: PostgresDatabaseSwitcher,
  })),
);
const ClickHouseViews = lazy(() => import("./ClickHouseViews"));

const pages = [
  ["overview", "Overview", Gauge],
  ["databases", "Databases", Database],
  ["access", "Users & roles", Users],
  ["operations", "Operations", Activity],
  ["queries", "Slow queries", ListFilter],
  ["topology", "Topology", Network],
] as const;
const themeOptions = [
  { value: "dark", label: "Dark", icon: Moon },
  { value: "light", label: "Light", icon: Sun },
  { value: "system", label: "System", icon: Monitor },
];
const fleetRoute = { page: "instances", selected: "" };
function currentRoute() {
  const [, section, instance, tab] = window.location.pathname.split("/");
  if (section === "mcp-access") return { page: "mcp-access", selected: "" };
  if (section === "instances" && instance) {
    return {
      selected: instance,
      page: pages.some(([key]) => key === tab) ? tab : "overview",
    };
  }
  return fleetRoute;
}
export function Brand() {
  return (
    <div className="brand">
      <img
        className="brand-logo brand-logo-dark"
        src="/graphics/logos/datahelm-dark.svg"
        alt="DataHelm."
        width="1259"
        height="312"
      />
      <img
        className="brand-logo brand-logo-light"
        src="/graphics/logos/datahelm-light.svg"
        alt="DataHelm."
        width="684"
        height="178"
      />
    </div>
  );
}
export function Empty({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Database size={24} />
      </span>
      <h3 className="text-foreground font-medium">{title}</h3>
      <p className="text-xs max-w-md leading-6">{description}</p>
      {children}
    </div>
  );
}
export function ErrorBox({ error }: { error: unknown }) {
  return error ? (
    <div className="error">{(error as Error).message || String(error)}</div>
  ) : null;
}
export function Loading() {
  return (
    <div className="grid gap-4">
      <div className="skeleton" />
      <div className="skeleton h-48" />
    </div>
  );
}

export default function App() {
  const query = useQueryClient();
  const session = useQuery({
    queryKey: ["session"],
    queryFn: () => api<Session>("/auth/session"),
    staleTime: Infinity,
  });
  const [{ page, selected }, setRoute] = useState(currentRoute);
  const [tokenDraft, setTokenDraft] = useState<TokenBinding>();
  const [editor, setEditor] = useState<Connection | null | undefined>();
  const [deleteTarget, setDeleteTarget] = useState<Connection>();
  const [passwordEditor, setPasswordEditor] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [mobile, setMobile] = useState(false);
  const mobileToggle = useRef<HTMLButtonElement>(null);
  const mobileClose = useRef<HTMLButtonElement>(null);
  const [theme, setTheme] = useState(
    () => localStorage.getItem("datahelm-theme") || "dark",
  );
  const connections = useQuery({
    queryKey: ["connections"],
    queryFn: () => api<Connection[]>("/connections"),
    enabled: !!session.data && !session.data.must_change_password,
    refetchInterval: 5000,
  });
  const current = connections.data?.find((c) => c.id === selected);
  const postgresDatabase = current?.config.postgresql
    ? new URLSearchParams(location.search).get("database") ||
      current.config.postgresql.database
    : "";
  const capabilities = useQuery({
    queryKey: ["capabilities", selected],
    queryFn: () => api(connectionPath(selected, "capabilities")),
    enabled: !!session.data && !session.data.must_change_password && !!current,
    staleTime: 60000,
    retry: false,
  });
  useEffect(() => {
    if (session.data) setCsrf(session.data.csrf_token);
  }, [session.data]);
  useEffect(() => {
    const expired = () => {
      setCsrf("");
      query.setQueryData(["session"], null);
      query.removeQueries({ predicate: (q) => q.queryKey[0] !== "session" });
    };
    window.addEventListener("session-expired", expired);
    return () => window.removeEventListener("session-expired", expired);
  }, [query]);
  useEffect(() => {
    const back = () => {
      setRoute(currentRoute());
      setTokenDraft(undefined);
      setMobile(false);
    };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const apply = () =>
      document.documentElement.classList.toggle(
        "light",
        theme === "light" || (theme === "system" && !media.matches),
      );
    apply();
    media.addEventListener("change", apply);
    localStorage.setItem("datahelm-theme", theme);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 4000);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobile(false);
    };
    const compact = matchMedia("(max-width: 800px)");
    const onResize = (event: MediaQueryListEvent) => {
      if (!event.matches) setMobile(false);
    };
    window.addEventListener("keydown", escape);
    compact.addEventListener("change", onResize);
    return () => {
      window.removeEventListener("keydown", escape);
      compact.removeEventListener("change", onResize);
    };
  }, []);
  useEffect(() => {
    if (!mobile) return;
    mobileClose.current?.focus();
    return () => mobileToggle.current?.focus();
  }, [mobile]);
  function navigate(
    page: string,
    selected = "",
    database = selected && selected === current?.id && current.config.postgresql
      ? new URLSearchParams(location.search).get("database")
      : null,
  ) {
    const path = selected
      ? `/instances/${encodeURIComponent(selected)}/${page}${database ? "?database=" + encodeURIComponent(database) : ""}`
      : page === "mcp-access"
        ? "/mcp-access"
        : "/";
    if (window.location.pathname + window.location.search !== path) {
      window.history.pushState(null, "", path);
      document.documentElement.scrollTop = 0;
    }
    setRoute({ page, selected });
    setTokenDraft(undefined);
    setMobile(false);
  }
  async function connectionSaved(id: string) {
    setEditor(undefined);
    try {
      await query.cancelQueries({ queryKey: ["connections"] });
      await query.fetchQuery({
        queryKey: ["connections"],
        queryFn: () => api<Connection[]>("/connections"),
        staleTime: 0,
      });
      navigate("overview", id, null);
      query.removeQueries({ queryKey: ["postgresql", id] });
      void query.invalidateQueries({ queryKey: ["capabilities", id] });
      setToast("Connection saved");
    } catch (e) {
      setError(
        `Connection saved; refreshing the connection list failed: ${(e as Error).message}`,
      );
    }
  }
  async function remove() {
    if (!deleteTarget) return;
    try {
      await api(`/connections/${deleteTarget.id}`, "DELETE");
      if (selected === deleteTarget.id) navigate("instances");
      setDeleteTarget(undefined);
      await query.invalidateQueries({ queryKey: ["connections"] });
      setToast("Connection removed");
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function logout() {
    try {
      await api("/auth/logout", "POST");
      setCsrf("");
      query.setQueryData(["session"], null);
      query.removeQueries({ predicate: (q) => q.queryKey[0] !== "session" });
      navigate("instances");
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function passwordChanged(next: Session) {
    setCsrf(next.csrf_token);
    query.setQueryData(["session"], next);
    const protectedQueries = {
      predicate: (q: { queryKey: readonly unknown[] }) =>
        q.queryKey[0] !== "session",
    };
    void query
      .cancelQueries(protectedQueries)
      .then(() => query.invalidateQueries(protectedQueries));
    setPasswordEditor(false);
    setToast("Password changed. Other sessions have been signed out.");
  }
  if (session.isPending)
    return (
      <div className="login">
        <Loader2 className="animate-spin text-primary" />
      </div>
    );
  if (!session.data)
    return (
      <LoginForm
        onLogin={(s) => {
          setCsrf(s.csrf_token);
          query.setQueryData(["session"], s);
        }}
      />
    );
  if (session.data.must_change_password)
    return (
      <div className="login">
        <div className="card login-card password-setup">
          <Brand />
          <h1>Set your password</h1>
          <p className="text-sm text-muted-foreground mt-3 mb-6 leading-6">
            Choose a new password for {session.data.username} to finish setting
            up your workspace.
          </p>
          <PasswordForm firstLogin onChanged={passwordChanged} />
          <Button
            variant="ghost"
            className="mt-4 w-full"
            onClick={() => void logout()}
          >
            Sign out
          </Button>
          <ErrorBox error={error} />
        </div>
      </div>
    );
  const ThemeIcon =
    themeOptions.find((option) => option.value === theme)?.icon ?? Moon;
  const refresh = () => {
    void query.invalidateQueries({
      predicate: (q) =>
        q.queryKey[1] === selected || q.queryKey[0] === "connections",
    });
  };
  return (
    <div className="layout">
      <aside
        id="connections-navigation"
        className={`sidebar ${mobile ? "open" : ""}`}
      >
        <Brand />
        <Button
          ref={mobileClose}
          className="mobile-toggle absolute right-3 top-4"
          size="icon"
          variant="ghost"
          aria-label="Close navigation"
          onClick={() => setMobile(false)}
        >
          <X size={17} />
        </Button>
        <div className="sidebar-section">WORKSPACE</div>
        <button
          className={`connection-item ${page === "instances" ? "active" : ""}`}
          aria-current={page === "instances" ? "page" : undefined}
          onClick={() => navigate("instances")}
        >
          <Gauge size={16} />
          <span>Database instances</span>
          <span className="connection-count">
            {connections.data?.length ?? "—"}
          </span>
        </button>
        <button
          className={`connection-item ${page === "mcp-access" ? "active" : ""}`}
          aria-current={page === "mcp-access" ? "page" : undefined}
          onClick={() => navigate("mcp-access")}
        >
          <Plug size={16} />
          <span>MCP Access</span>
        </button>
        <div className="sidebar-section">SAVED CONNECTIONS</div>
        <div className="saved-connections">
          {connections.data?.map((c) => (
            <button
              className={`connection-item ${selected === c.id ? "active" : ""}`}
              key={c.id}
              aria-current={selected === c.id ? "page" : undefined}
              title={`${c.config.name} · ${endpointLabel(c) ?? engineLabel(c)}`}
              onClick={() => navigate("overview", c.id)}
            >
              <EngineIcon connection={c} />
              <span className="truncate flex-1">{c.config.name}</span>
              <span className="sr-only">
                {engineLabel(c)} · {health(c)}
              </span>
              <StatusDot connection={c} />
            </button>
          ))}
          {!connections.data?.length && (
            <p className="text-xs text-muted-foreground px-3 leading-6">
              Your saved instances will appear here.
            </p>
          )}
        </div>
        <Button
          variant="outline"
          className="my-4 w-full shrink-0"
          onClick={() => setEditor(null)}
        >
          <Plus size={14} />
          Add connection
        </Button>
        <div className="sidebar-footer">
          <div className="flex items-center gap-3">
            <span className="avatar" aria-hidden="true">
              {session.data.username.slice(0, 1).toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <p
                className="truncate text-sm font-medium"
                title={session.data.username}
              >
                {session.data.username}
              </p>
              <p className="text-[11px] text-muted-foreground">Administrator</p>
            </div>
            <div className="flex items-center gap-1">
              <Button
                size="icon"
                variant="ghost"
                aria-label="Change password"
                title="Change password"
                onClick={() => setPasswordEditor(true)}
              >
                <KeyRound size={15} />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                aria-label="Sign out"
                title="Sign out"
                onClick={() => void logout()}
              >
                <LogOut size={15} />
              </Button>
            </div>
          </div>
        </div>
      </aside>
      {mobile && (
        <button
          className="navigation-scrim mobile-toggle"
          tabIndex={-1}
          aria-label="Close navigation overlay"
          onClick={() => setMobile(false)}
        />
      )}
      <main className="dashboard-main" inert={mobile}>
        <header className="topbar">
          <div className="topbar-leading">
            <Button
              ref={mobileToggle}
              size="icon"
              variant="ghost"
              className="mobile-toggle"
              onClick={() => setMobile(!mobile)}
              aria-label="Toggle navigation"
              aria-expanded={mobile}
              aria-controls="connections-navigation"
            >
              <Menu size={17} />
            </Button>
            <Breadcrumb className="topbar-breadcrumb">
              <BreadcrumbList>
                <BreadcrumbItem>
                  <BreadcrumbLink asChild>
                    <button type="button" onClick={() => navigate("instances")}>
                      Fleet
                    </button>
                  </BreadcrumbLink>
                </BreadcrumbItem>
                <BreadcrumbSeparator />
                <BreadcrumbItem>
                  {current ? (
                    <BreadcrumbLink asChild>
                      <button
                        type="button"
                        onClick={() => navigate("instances")}
                      >
                        {engineLabel(current)}
                      </button>
                    </BreadcrumbLink>
                  ) : (
                    <BreadcrumbPage>
                      {page === "mcp-access"
                        ? "MCP Access"
                        : "Database instances"}
                    </BreadcrumbPage>
                  )}
                </BreadcrumbItem>
                {current && (
                  <>
                    <BreadcrumbSeparator />
                    <BreadcrumbItem className="breadcrumb-current">
                      <BreadcrumbPage title={current.config.name}>
                        {current.config.name}
                      </BreadcrumbPage>
                    </BreadcrumbItem>
                  </>
                )}
              </BreadcrumbList>
            </Breadcrumb>
          </div>
          <div className="theme-selector">
            <ThemeIcon size={15} aria-hidden="true" />
            <SelectControl
              label="Theme"
              value={theme}
              onValueChange={setTheme}
              options={themeOptions}
            />
          </div>
        </header>
        <div className="workspace">
          <ErrorBox error={error || connections.error} />
          {current ? (
            <>
              <div className="page-heading instance-heading">
                <div>
                  <h1>{current.config.name}</h1>
                  <div className="instance-meta mt-[7px] text-muted-foreground">
                    <InstanceStatus connection={current} />
                    <span className="instance-engine">
                      <EngineIcon connection={current} /> {engineLabel(current)}
                    </span>
                    <span className="mono text-xs">
                      {endpointLabel(current)}
                    </span>
                    {current.config.postgresql && (
                      <Suspense fallback={null}>
                        <PostgresDatabaseSwitcher
                          key={current.id}
                          scope={{ id: current.id, database: postgresDatabase }}
                          switchDb={(db) => navigate(page, current.id, db)}
                        />
                      </Suspense>
                    )}
                  </div>
                </div>
                <div className="toolbar">
                  <div className="instance-switcher">
                    <SelectControl
                      label="Switch instance"
                      value={current.id}
                      onValueChange={(id) => navigate("overview", id)}
                      options={(connections.data ?? []).map((connection) => ({
                        value: connection.id,
                        label: connection.config.name,
                      }))}
                    />
                  </div>
                  <Button variant="outline" onClick={refresh}>
                    <RefreshCw size={13} />
                    Refresh
                  </Button>
                  <Button
                    variant="outline"
                    size="icon"
                    aria-label="Edit connection"
                    title="Edit connection"
                    onClick={() => setEditor(current)}
                  >
                    <Settings2 size={15} />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Delete connection"
                    title="Delete connection"
                    className="hover:text-destructive"
                    onClick={() => setDeleteTarget(current)}
                  >
                    <Trash2 size={14} />
                  </Button>
                </div>
              </div>
              <nav className="tabs" aria-label="Connection pages">
                {pages.map(([key, label, Icon]) => (
                  <button
                    key={key}
                    onClick={() => navigate(key, current.id)}
                    className={`tab ${page === key ? "active" : ""}`}
                    aria-current={page === key ? "page" : undefined}
                  >
                    <Icon size={14} />
                    {current.config.postgresql && key === "queries"
                      ? "Query statistics"
                      : current.config.engine === "clickhouse" &&
                          key === "queries"
                        ? "Query history"
                        : label}
                  </button>
                ))}
              </nav>
              {current.error && <ErrorBox error={current.error} />}
              <div key={current.id}>
                {current.config.postgresql ? (
                  <Suspense fallback={<Loading />}>
                    <PostgreSQLViews
                      connection={current}
                      page={page}
                      database={postgresDatabase}
                      switchDb={(db) => navigate(page, current.id, db)}
                      notify={setToast}
                    />
                  </Suspense>
                ) : current.config.engine === "clickhouse" ? (
                  <Suspense fallback={<Loading />}>
                    <ClickHouseViews
                      connection={current}
                      page={page}
                      capabilities={capabilities.data}
                      notify={setToast}
                    />
                  </Suspense>
                ) : (
                  <>
                    {page === "overview" && (
                      <Overview
                        connection={current}
                        capabilities={capabilities.data}
                      />
                    )}{" "}
                    {page === "databases" && <Catalog id={current.id} />}{" "}
                    {page === "access" && (
                      <Access
                        id={current.id}
                        notify={setToast}
                        onIssueToken={(user, database) => {
                          navigate("mcp-access");
                          setTokenDraft({
                            instance_id: current.id,
                            username: user,
                            auth_database: database,
                          });
                        }}
                      />
                    )}{" "}
                    {page === "operations" && (
                      <Operations id={current.id} notify={setToast} />
                    )}{" "}
                    {page === "queries" && (
                      <SlowQueries
                        id={current.id}
                        capabilities={capabilities.data}
                        notify={setToast}
                      />
                    )}{" "}
                    {page === "topology" && <Topology id={current.id} />}
                  </>
                )}
              </div>
              <footer className="content-footer">
                <span>Metrics collected every 5 seconds · 7-day retention</span>
                <span>
                  {current.last_check
                    ? `Last check ${new Date(current.last_check).toLocaleTimeString()}`
                    : "No status recorded"}
                  {current.last_success && current.status !== "connected"
                    ? ` · Last success ${new Date(current.last_success).toLocaleString()}`
                    : ""}
                </span>
              </footer>
            </>
          ) : page === "mcp-access" ? (
            <McpAccess
              connections={connections.data ?? []}
              draft={tokenDraft}
              onCloseDraft={() => setTokenDraft(undefined)}
            />
          ) : (
            <>
              {selected && !connections.isPending && !connections.error && (
                <p className="error" role="status">
                  This instance is no longer available.
                </p>
              )}
              <Fleet
                connections={connections.data ?? []}
                pending={connections.isPending}
                onAdd={() => setEditor(null)}
                onOpen={(id) => navigate("overview", id)}
              />
            </>
          )}
        </div>
        <footer className="app-footer" aria-label="Application version">
          <span>
            DataHelm <span className="mono">v{version}</span>
          </span>
        </footer>
      </main>
      {editor !== undefined && (
        <ConnectionEditor
          connection={editor || undefined}
          onClose={() => setEditor(undefined)}
          onSaved={(id) => void connectionSaved(id)}
        />
      )}
      <Dialog
        open={passwordEditor}
        onOpenChange={setPasswordEditor}
        title="Change password"
        description="Update your administrator password. Your current session will stay signed in."
      >
        <PasswordForm
          onChanged={passwordChanged}
          onCancel={() => setPasswordEditor(false)}
        />
      </Dialog>
      <Dialog
        open={!!deleteTarget}
        onOpenChange={(open) => !open && setDeleteTarget(undefined)}
        title="Remove saved connection?"
        description={`This removes ${deleteTarget?.config.name} and its metrics history from DataHelm and revokes any MCP tokens issued for the instance.`}
      >
        <div className="form-footer">
          <Button variant="outline" onClick={() => setDeleteTarget(undefined)}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={() => void remove()}>
            Remove connection
          </Button>
        </div>
      </Dialog>
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}
function LoginForm({ onLogin }: { onLogin: (s: Session) => void }) {
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <div className="login">
      <form
        className="card login-card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          try {
            onLogin(await api("/auth/login", "POST", { username, password }));
            setPassword("");
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Brand />
        <h1>Sign in to DataHelm</h1>
        <label>
          Username
          <input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            required
          />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
          />
        </label>
        {error && <div className="error mt-4">{error}</div>}
        <Button type="submit" disabled={busy}>
          {busy ? <Loader2 size={16} className="animate-spin" /> : null}Sign in
          <ArrowUpRight size={15} />
        </Button>
      </form>
    </div>
  );
}
