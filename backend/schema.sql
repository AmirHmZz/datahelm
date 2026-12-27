CREATE TABLE IF NOT EXISTS admin (username TEXT PRIMARY KEY, password_hash TEXT NOT NULL, must_change_password INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, csrf TEXT NOT NULL, username TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS connections (id TEXT PRIMARY KEY, sealed BLOB NOT NULL, status TEXT NOT NULL DEFAULT 'unknown', last_check INTEGER, last_success INTEGER, latency_ms INTEGER, error TEXT);
CREATE TABLE IF NOT EXISTS metrics (connection_id TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL, FOREIGN KEY(connection_id) REFERENCES connections(id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS metrics_connection_time ON metrics(connection_id,timestamp);
CREATE INDEX IF NOT EXISTS metrics_time ON metrics(timestamp);
CREATE TABLE IF NOT EXISTS audit (timestamp INTEGER NOT NULL, action TEXT NOT NULL, connection_id TEXT NOT NULL, outcome TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS database_copies (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    destination_id TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    payload TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS database_copies_one_active ON database_copies((1)) WHERE status IN ('queued','running');
CREATE TABLE IF NOT EXISTS mcp_credentials (
    instance_id TEXT NOT NULL,
    auth_database TEXT NOT NULL,
    username TEXT NOT NULL,
    sealed BLOB NOT NULL,
    revision TEXT NOT NULL,
    PRIMARY KEY(instance_id, auth_database, username)
);
CREATE TABLE IF NOT EXISTS mcp_tokens (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    recipient TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS mcp_token_targets (
    id TEXT PRIMARY KEY,
    token_id TEXT NOT NULL,
    engine TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    database_name TEXT NOT NULL,
    auth_database TEXT NOT NULL,
    username TEXT NOT NULL,
    FOREIGN KEY(token_id) REFERENCES mcp_tokens(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mcp_token_targets_token ON mcp_token_targets(token_id);
CREATE INDEX IF NOT EXISTS mcp_token_targets_binding ON mcp_token_targets(instance_id, auth_database, username);
