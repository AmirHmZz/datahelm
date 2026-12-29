# DataHelm

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="frontend/public/graphics/logos/datahelm-dark.svg" />
  <img src="frontend/public/graphics/logos/datahelm-light.svg" alt="DataHelm." width="300" />
</picture>

A self-hosted MongoDB 8+, ClickHouse 26.8+ and PostgreSQL 16+ administration dashboard. Rust/Axum serves a React, shadcn/ui, and Tailwind frontend. Supports encrypted saved connections, TLS, SSH tunnels, database metadata, users and roles, active operations, topology, and seven days of metrics. All three engines support MCP access governed by native database grants. MongoDB also supports node-specific profiling and database copying with destination replacement.

## Start with Docker

Requires Docker Compose and an AMD64 Linux Docker host. The default setup pulls the public image from `ghcr.io/amirhmzz/datahelm:latest`; no registry login is required. Setup runs automatically inside the application at runtime; no Bun/Node.js or setup script is needed on the host.

```powershell
Copy-Item .env.example .env
# Edit DATAHELM_ORIGIN in .env to match your reverse proxy's browser URL.
docker compose up -d
docker compose logs datahelm
```

The first startup generates a random encryption key and temporary administrator password. The username (default `admin`) and temporary password appear once in the container logs when the account is created. Sign in with these credentials and set a new password before accessing the dashboard. Later password changes are available from the key icon beside the administrator account in the sidebar. Password changes require the current password and sign out other sessions. New passwords and encryption keys are never logged.

Compose publishes **no host ports**. Connect your reverse proxy to the application's Docker network and route it to `http://datahelm:8080`. Set `DATAHELM_ORIGIN` in `.env` to the exact browser URL, such as `https://datahelm.example.com`; HTTPS origins enable Secure session cookies. For local browser access, explicitly provide your own Compose override with a localhost port mapping.

Set `DATAHELM_IMAGE` in `.env` to select a specific release (for example `ghcr.io/amirhmzz/datahelm:0.1.0`), the development `:edge` tag, a `:sha-<full-commit-sha>` tag, or an immutable `@sha256:...` digest. `latest` follows stable releases; `edge` follows passing builds on `main`. Update the selected image without deleting volumes:

```powershell
docker compose pull
docker compose up -d
```

To build from your local source instead, use the explicit development override:

```powershell
docker compose -f compose.yaml -f compose.build.yaml up --build -d
```

SQLite lives in `datahelm_data`; the generated key lives in the separate `datahelm_secrets` volume at `/var/lib/datahelm/secrets/master_key` (directory mode 0700, key mode 0600). Only the password hash is persisted. Recreating containers reuses the key and account; it does not generate new credentials or print them again. Preserve both volumes.

The application runs as a non-root container user, stores SQLite in a named volume, and places uploaded TLS files only on a private tmpfs. Local development on Windows can use system-root TLS and SSH; uploaded TLS material requires the Linux container's memory-backed directory. MongoDB addresses must be reachable **from the backend**, including advertised replica-set members. In Docker, `localhost` refers to the application container; use `host.docker.internal` for a database on the Docker host.

For an existing deployment created using the former `setup.mjs`, import the **original** `secrets/master_key` into the new secrets volume before starting with this Compose file. The volume name is normally `<compose-project>_datahelm_secrets`. Keep the original key backup; do not generate a replacement for an existing database. Existing administrator credentials are preserved, and the administrator must complete the password-change screen once after this upgrade. External key/password files remain supported through the variables below.

## Configuration

| Variable                       | Default / purpose                                           |
| ------------------------------ | ----------------------------------------------------------- |
| `DATAHELM_IMAGE`               | Compose only: `ghcr.io/amirhmzz/datahelm:latest`             |
| `DATAHELM_BIND`                | `127.0.0.1:8080` outside Docker                             |
| `DATAHELM_ORIGIN`              | `http://localhost:8080`; exact browser origin               |
| `DATAHELM_DATABASE_URL`        | `sqlite://datahelm.db`; Docker uses `/data/datahelm.db`     |
| `DATAHELM_SECRETS_DIR`         | `secrets` outside Docker; `/var/lib/datahelm/secrets` in Docker |
| `DATAHELM_MASTER_KEY_FILE`     | Optional external base64-encoded 32-byte key; overrides automatic key storage |
| `DATAHELM_ADMIN_PASSWORD_FILE` | Optional initial password; otherwise generated automatically |
| `DATAHELM_ADMIN_USERNAME`      | `admin`; used on first boot                                 |
| `DATAHELM_RUNTIME_DIR`         | `/dev/shm/datahelm`; Docker uses `/run/datahelm` on tmpfs   |
| `DATAHELM_FRONTEND_DIR`        | `frontend/dist` relative to working directory               |

The secret variables also accept values without `_FILE` for environments with a secret injector. Explicitly configured unreadable files cause startup failure, without silently generating replacements. Administrator identity and password hash are persisted on first boot; changing bootstrap variables does not reset an existing account. Sessions expire after 12 hours. Login and password-change verification are each limited to five attempts per minute across the single administrator account. An incorrect master key fails startup rather than silently replacing saved records. Keep bootstrap logs private until the temporary password has been changed.

## Adding an instance

Choose **Add instance**, select an engine and enter the connection details. Expand **TLS / SSL** or **SSH tunnel** to configure transport. Use **Test connection** before saving to verify connectivity. Editing opens the configuration form directly. To change engines, create a new instance.

## PostgreSQL access and behavior

Use PostgreSQL 16 or newer. Enter the host, TCP port (default 5432), initial database (default `postgres`), login role and password. Enable TLS to verify the server hostname and trust chain, including over SSH. Upload a PEM CA for private certificates. The host must be reachable from the backend or SSH host.

The database selector changes the database for catalog views, privileges, operations and query statistics. The selected database is recorded in the page URL. The initial database remains the entry point for discovery and background monitoring. A role needs CONNECT and the appropriate schema and object permissions. The database server can impose additional connection restrictions.

- **Overview** reports cluster counters across databases, with history retained for seven days. The current database size and server version are shown separately.
- **Databases** creates and deletes databases using the saved login role. PostgreSQL requires `CREATEDB` or superuser privileges for creation, and ownership or superuser privileges for deletion. Disconnect active sessions before deleting. To delete the instance's initial database, first edit the instance to use another database.
- **Change owner** transfers a database to an existing PostgreSQL role. PostgreSQL checks the saved login role's authority to transfer ownership. Tables and other existing objects retain their owners.
- **Users & roles** manages cluster roles, memberships and direct grants. Default privileges apply to future objects created by the connected account. PostgreSQL enforces role administration, ownership and grant options.
- **Operations** uses `pg_stat_activity`. Viewing other sessions' details can require `pg_read_all_stats`. Cancelling or terminating another user's session requires appropriate privileges such as `pg_signal_backend`. Review the target before confirming.
- **Query statistics** reads aggregates from [pg_stat_statements](https://www.postgresql.org/docs/16/pgstatstatements.html). An administrator must load it through `shared_preload_libraries` and install the extension in each database where statistics are needed. Datahelm does not install it.
- **Topology** shows WAL positions, streaming replication and replication slots. Empty results are normal on a standalone server.

## MongoDB access and behavior

- Use a dedicated MongoDB account. A `root` account enables all features for evaluation; choose narrower resource privileges for production. Monitoring commonly needs `clusterMonitor`, database statistics access, and read access to the relevant `system.profile` collections. User/role management needs the corresponding `viewUser`, `createUser`, `changePassword`, `grantRole`, `revokeRole`, `dropUser`, `viewRole`, `createRole`, and `dropRole` actions. Role updates also require the relevant grant/revoke actions. MongoDB always enforces the final resource-level authorization.
- Connection forms support SCRAM and X.509. `$external` users have roles but no stored MongoDB password. SRV/TXT records must resolve from the backend; SSH forwards database TCP connections and resolves member hostnames from the SSH host, but does not forward SRV DNS queries.
- SSH supports passwords and uploaded private keys with optional passphrases. Fetch and independently verify the SHA256 host fingerprint before trusting it. A changed fingerprint prevents authentication. Private keys take precedence when both a key and password are saved. Clearing or replacing a saved secret must be explicit; omission preserves it.
- Counts and sizes use metadata rather than document scans. Sharded sizes/counts aggregate member responses; logical index counts are not multiplied by shard count. Views display unavailable statistics. Time-series storage statistics count buckets, so DataHelm labels bucket counts separately and leaves measurement counts unavailable rather than reporting buckets as documents.
- Telemetry samples enabled connections every five seconds with bounded concurrency. Slow/unreachable servers may delay samples. History is retained for seven days; longer chart ranges use minute or fifteen-minute buckets. Missing fields, outages, counter resets, and source changes appear as gaps.
- Current operations are scoped to the connected node, including local router operations on `mongos`. Cancellation is manual, requires confirmation, and rechecks a short-lived encrypted operation reference on its original node. Internal and DataHelm operations are excluded from cancellation.
- Profiling is node-specific. To change a replica-set member's profiler, save a single-host connection with direct mode enabled. `mongos` cannot store profiler records; use its recent diagnostic slow log or a direct `mongod` connection. One-click enable uses level 1 and preserves sampling/filter settings. Changing `slowms` also affects that node's diagnostic slow logging. Query contents remain in MongoDB; DataHelm does not persist profile/log payloads.
- Database/collection browsing and built-in roles are read-only. The explicit database-copy action can replace a destination database. Administrative changes are recorded in `/api/v1/audit` without passwords or query bodies.

## MCP access

Open **MCP Access** and select a recipient, one or more database targets, and an expiry. One token can mix MongoDB, PostgreSQL, and ClickHouse targets, each with its own instance, database, and account. Tokens are shown once and expire after 30 days by default. The first startup with this token model deletes previously issued MCP tokens. Saved encrypted database credentials remain available for issuing new tokens.

Use Streamable HTTP with a client configuration like the following. Substitute the host and use the client's secret storage for the bearer token.

```json
{
  "url": "https://your-datahelm-host/mcp",
  "headers": { "Authorization": "Bearer <token>" }
}
```

Call `list-connections` to discover the token's targets. Include the returned `connectionId` in every database tool call, for example `list_tables` with `{"connectionId":"<target-id>"}`. The ID selects the connection database and credential. Native database grants govern what a statement or command can access, including any cross-database references the engine allows. Use accounts with grants limited to the intended resources.

Use the token row actions to edit database access, regenerate the secret, revoke access, or delete the token. Editing takes effect with the current secret and preserves the IDs of retained targets. Regenerating invalidates the previous secret and shows its replacement once. It reactivates revoked tokens and renews expired tokens for their original lifetime. Deleting a token removes it from the list and ends its access. Saved database credentials can still be reused.

### PostgreSQL and ClickHouse

Enroll a password-authenticated login on each selected instance. The database account determines access, including **writes and destructive statements**. Use a dedicated read-only account for clients that only need reads. Each database target supplies its own database and account. Every database tool call must include the target ID returned by `list-connections`. Each SQL call authenticates independently with the selected account and instance transport settings.

- Both engines expose `connect`, `disconnect`, `list_databases`, `list_tables`, `describe_table`, `list_roles`, `list_privileges`, `execute_sql`, `explain_query`, `server_status`, `active_queries`, `replication_status` and `export_sql`.
- PostgreSQL adds `list_schemas`, `list_indexes`, `list_functions` and `query_statistics`. PostgreSQL SQL results use text values and JSON nulls.
- ClickHouse adds `list_columns`, `list_users` and `query_history`. Omit explicit FORMAT clauses so Datahelm can decode JSON.
- Supply `table` and, for PostgreSQL, optional `schema` to describe a table. Supply `sql` for execution, explanations and exports. Results are limited to 1,000 rows and 1 MiB. Check the database before retrying a timed-out or oversized write. Exports expire after five minutes or at token expiry, whichever is earlier.
- Revocation disables the complete token and all its targets. Instance removal or retargeting and account deletion through the dashboard disable affected tokens. After an external credential change, enter the current password during token enrollment.

### MongoDB MCP access

Open **MCP Access** to issue a token for a named recipient. Add one or more database targets and select a saved MongoDB instance, database, and SCRAM user for each target. Datahelm encrypts passwords entered when creating or changing MongoDB users. For an existing user, enter their current password once during issuance. Datahelm reuses the instance's SSH, TLS, and topology settings and authenticates separately as the selected user.

Configure the client for **Streamable HTTP** at `https://your-datahelm-host/mcp` with the header `Authorization: Bearer <token>`. Use the same public host as `DATAHELM_ORIGIN`. Datahelm displays the secret once, and the admin can revoke it from MCP Access. Tokens default to 30 days. A token can exercise the privileges granted to each selected MongoDB user, including writes and destructive operations. Grant each MongoDB user only the permissions intended for its target.

The endpoint provides the [25 self-managed MongoDB database tools](https://github.com/mongodb-js/mongodb-mcp-server#mongodb-database-tools) together with the SQL tools for any PostgreSQL or ClickHouse targets in the token. Call `list-connections` to discover target IDs, then include one `connectionId` in every database operation. The selected target supplies the database and cannot be replaced by a free-form database argument. After calling `disconnect`, call `connect` with that target ID to resume operations. Query responses and exports are bounded. `export` returns a token-scoped resource that expires after five minutes or at token expiry, whichever is sooner. Instance removal or retargeting and managed user deletion disable affected access. A password change outside Datahelm requires entering the current password in MCP Access once the saved credential stops working.

MongoDB's `update-many` and `delete-many` tools require an explicit `filter`. An empty object matches the entire collection.

### Copy a MongoDB database

On **Databases**, select the source database and choose **Copy database**. Select a saved MongoDB destination connection, enter an existing or new destination database name, and type that name again to confirm. After read-only preflight checks, DataHelm drops the entire destination database and copies documents, indexes, collection settings, and views. Destination-only collections disappear. Saved TLS and SSH settings work on both connections; document contents stream as BSON through the backend and are not stored in SQLite or temporary dump files.

**Replacement is destructive.** There is no automatic backup, rollback, cancellation, retry, or resume. A failed copy can leave the destination empty or partially populated. A drop or insert timeout may mean the server applied the operation without acknowledging it. The status records whether replacement began. Source document writes may continue, but this is a best-effort logical copy, not a consistent snapshot or live synchronization. Avoid source schema changes and external destination writes until completion. Successful completion means the planned operations finished, not that the result represents one instant in the source.

Only one copy runs at a time. Closing the page does not stop it; progress and the latest 20 results appear on the Databases page for either connection. Editing or deleting either saved connection is blocked while its copy is active. An application restart marks unfinished copies interrupted; start a new copy explicitly after inspecting the destination.

Preflight checks include source metadata/index/read access, destination resource-level privileges, and collection UUID comparison to reject self-copy through separate saved connections or aliases. Unverifiable identity, missing sources, unsupported settings/indexes, encrypted collections, and the `admin`, `config`, and `local` databases are rejected before replacement. Collection and index metadata are each limited to 16 MiB; larger catalogs fail explicitly. MongoDB still enforces permissions and compatibility when commands execute, and later failures can occur after replacement starts.

Ordinary, empty, capped, clustered, and time-series collections are supported. Time-series measurements are copied logically and views are recreated; internal system collections, profiler/history data, collection UUIDs, database users/roles, and server/sharding configuration are excluded. Destination users and roles remain unchanged. A sharded source's logical data can be copied, but shard keys, chunks, and placement are not replicated. The source account needs `listCollections`, `listIndexes`, and `find` on the copied collections. Destination access needs `listCollections`, `dropDatabase`, `createCollection`, `insert`, `createIndex` where indexes are copied, and `bypassDocumentValidation` for collections with validators (including historical documents that no longer satisfy them). Destination preflight reads `connectionStatus` with privileges; no write probes or privilege elevation are performed.

Physical time-series buckets are regenerated. MongoDB 9's version-specific `fixedBucketing` flag is omitted on older destinations while portable time/meta fields, granularity, bucket span/rounding, and expiry settings are preserved. Copies to MongoDB 9 explicitly retain legacy bucketing behavior for older sources.

Copying views additionally requires database-wide `find` on the destination so their pipelines can read their referenced collections. Unknown permissions are rejected during preflight.

The authenticated API exposes `POST /api/v1/database-copies` (source/destination saved connection IDs, database names, and exact destination-name confirmation), returning HTTP 202 with a job; `GET /api/v1/database-copies` lists recent jobs and `GET /api/v1/database-copies/{id}` returns status. Mutations use the existing session, origin, and CSRF protections. Job records and audits contain metadata and sanitized errors, never document bodies or credentials.

## ClickHouse access and behavior

On **Databases**, use **Create database** to create an empty database. In **Users & roles**, choose **Full database access** when creating a user, or select an existing user and choose **Grant full database access**. The preset applies `GRANT ALL ON database.*` on self-managed ClickHouse, including permission to drop that database. A new user also gets the selected database as its default. ClickHouse Cloud rejects `GRANT ALL`.

Choose **ClickHouse** when adding a connection. Use an HTTP(S) endpoint such as `http://clickhouse:8123` or `https://clickhouse.example.com:8443`, a database (normally `default`), and a database username/password. Native TCP ports 9000/9440 are not HTTP endpoints. The backend must reach the endpoint; `localhost` inside Docker means the Datahelm container. Credentials belong in the dedicated fields, never in the endpoint URL. HTTPS verifies the original hostname, including over SSH; upload your CA for private certificates. SSH supports the same host fingerprint verification, passwords, keys, and passphrases as MongoDB. Client-certificate and external database authentication configuration are outside this release.

Existing connections without an engine field remain MongoDB connections. A saved connection's engine cannot change; create a new connection to use another engine. ClickHouse secrets share the existing encrypted vault and master key. Blank connection-password edits preserve the saved secret; use the explicit remove action to clear it. Changing a database user's password does not change saved connection credentials automatically.

Administration uses ClickHouse SQL access control against the **connected server**, with no `ON CLUSTER`. Replicated access storage may propagate changes according to the server's configuration. Use a dedicated SQL-managed account and grant only the privileges needed. Initial SQL administration must be enabled by the ClickHouse operator (for example, `access_management` for a configuration-backed bootstrap account); Datahelm never edits server configuration or elevates privileges. Monitoring reads `system.metrics` and `system.events`; catalog reads database/table/column metadata; replication reads `system.replicas`; active queries use `system.processes`; history reads `system.query_log`. User/role pages require the corresponding `SHOW ACCESS` privileges. Changes require `CREATE/ALTER/DROP USER`, `CREATE/DROP ROLE`, the privileges being granted with grant option, and the applicable role admin permissions. Cancellation requires ClickHouse's query-cancellation authorization. Capability checks are read-only; ClickHouse enforces final resource-level access.

The access editor supports SQL-managed users, bcrypt password resets, roles and role inheritance, default roles, direct privilege grants/revokes (including columns), grant/admin options, and explicit ANY/LOCAL/IP/CIDR network restrictions. New users start with **HOST ANY**, clearly shown during creation; replace their networks explicitly when needed. Bcrypt passwords are limited to **72 UTF-8 bytes** and are never truncated. Existing external/multiple authentication configurations are displayed without authentication material and cannot be replaced through the password editor. Configuration-backed entities are read-only; unknown access stores are treated conservatively. Existing hostname/regex host restrictions, authentication, grants, defaults, profiles, policies, and quotas remain untouched by unrelated actions. Replacing networks or default roles requires an explicit selection in the editor. Inherited grants and partial revokes are shown separately; they are not flattened into an assertion of effective session permissions.

Each access action is a separate server command. Earlier successful actions remain applied if a later action fails; Datahelm refreshes the actual state and never retries mutations automatically. A timeout can occur after the server applied a change. Audit entries contain action/outcome, without credentials, authentication material, or SQL bodies. Recent SELECT history is limited to 100 records from the last 24 hours and is not stored in SQLite. Non-SELECT active query text is redacted; internal and Datahelm queries are excluded from cancellation. Cancellation references expire after 30 seconds and are checked against the original query identity before use.

Monitoring runs every five seconds and retains seven days of samples. ClickHouse charts show memory tracking, active queries, server query rate, and file-descriptor disk read/write throughput; these counters include monitoring work. Unavailable values and counter resets appear as gaps. Catalog counts/sizes come from metadata and can be unavailable for some engines/views. Administrative responses are bounded to 1,000 rows and 4 MiB and fail explicitly rather than silently truncating access state. Row counts and sizes are transported as decimal strings to preserve integer precision.

Run the disposable ClickHouse API/TLS/SSH/restart suite, optionally with browser workflows:

```powershell
bun scripts/test-clickhouse.mjs --browser
# Reuse a freshly built datahelm:phase1 image:
bun scripts/test-clickhouse.mjs --skip-build --browser
```

The runner uses its own `datahelm-clickhouse-fixtures` Compose project, temporary SQLite/key volumes, test-only database credentials, and localhost ports 18082/28123. It refuses to overwrite existing fixture containers and removes only its own containers, volumes, and UUID temporary directory. Production Compose is unchanged. ClickHouse tests also run in CI alongside the MongoDB and startup/persistence suites.

## Development and checks

```powershell
bun install --cwd frontend
cargo test
bun scripts/generate-api.mjs
bun run --cwd frontend test
bun run --cwd frontend build
```

Rust requires a native linker/toolchain. For Windows GNU, add your MinGW `bin` directory to PATH; for MSVC use a Visual Studio Developer shell with the C++ build tools. Rust 1.98 and Bun 1.x are used by the container build.

For backend development, run `cargo run` from the repository root. The key is created under `secrets` and initial credentials appear in the terminal; external secret variables are optional. For frontend development run `bun run --cwd frontend dev`; Vite proxies `/api` to port 8080. Set `DATAHELM_ORIGIN=http://localhost:5173` when using that frontend URL. API types are generated from Rust's OpenAPI document into `frontend/src/api-types.ts`; regenerate after interface changes.

Run the complete Docker integration suite with one command:

```powershell
bun scripts/test-integration.mjs --browser
bun scripts/test-integration.mjs --skip-build --browser --topology-version=9
bun scripts/test-startup.mjs
```

This builds the app and runs Rust tests, starts isolated MongoDB 8/9, replica-set, sharded, TLS, and SSH fixtures plus a separate DataHelm instance on port 18080, then applies changes **through DataHelm's HTTP API**. It checks user/role CRUD, effective permissions, catalog statistics, profiling, operation cancellation, SSH key/password authentication, host-key rejection, X.509/TLS, primary failover, tunnel recovery, and persisted monitoring. Frontend component tests run too; `--browser` adds the principal workflows and administrator password changes in installed Chrome (or Edge with `DATAHELM_E2E_BROWSER=msedge`). Omit `--browser` for API-only execution. Use `--skip-build` to reuse a previously built `datahelm:phase1` image. The runner refuses to overwrite existing fixture containers and removes its containers, volumes, and temporary test secrets afterward. Deployment data and runtime remain separate from these fixtures.

The first command uses MongoDB 8 for replica-set, sharding, and TLS fixtures; `--topology-version=9` runs those fixtures on MongoDB 9. Both standalone versions run in every suite. The runner completes the disposable administrator's first-login password change before exercising database administration. `test-startup.mjs` tests the production Compose configuration with fresh disposable volumes and a test-only localhost port override (18081), then recreates the container to verify key/account/connection persistence and one-time credential logging. It removes its own volumes afterward.

Rust integration tests can also run against **disposable** authenticated MongoDB servers:

```powershell
$env:DATAHELM_TEST_URIS = 'mongodb://admin:datahelm-test-only@localhost:28018/?authSource=admin;mongodb://admin:datahelm-test-only@localhost:28019/?authSource=admin'
cargo test mongo_administration_end_to_end -- --ignored --nocapture
```

These tests create uniquely named databases, users, and roles and remove them on successful completion. Never point them at production. Browser tests use `DATAHELM_E2E_URL` and `DATAHELM_E2E_PASSWORD_FILE`, with a locally configured test instance.

Run `bun scripts/test-sql.mjs --browser` with a freshly built `datahelm:phase1` Docker image for disposable PostgreSQL and ClickHouse dashboard and MCP checks. Set `PG_VERSION=17` to exercise PostgreSQL 17 in place of 16. The runner uses localhost ports 18084, 28124 and 28432.

To exercise all MongoDB MCP tools and check permission isolation, set `DATAHELM_MCP_TEST_URIS` to two disposable authenticated MongoDB fixture URIs separated by a semicolon, then run `cargo test mcp_tools_and_permissions_end_to_end -- --ignored`.

Container checks use the same Linux environment as deployment:

```powershell
docker build --target test -t datahelm:test .
docker build -t datahelm:phase1 .
bun scripts/generate-api.mjs --docker
```

For isolated SSH, replica-set, sharding, and TLS fixtures:

```powershell
docker compose -p datahelm-fixtures -f compose.tests.yaml up --build -d
bun scripts/init-fixtures.mjs
```

The fixture services deliberately use test credentials and are separate from deployment. The standalone fixtures expose only localhost ports 28018/28019; SSH uses localhost port 2223. `scripts/validate-fixtures.mjs`, `validate-tls.mjs`, `validate-recovery.mjs`, and `validate-administration.mjs` exercise the corresponding workflows against a local test app; the runner configures their environment automatically. For separate browser checks, set `DATAHELM_E2E_URL`, `DATAHELM_E2E_PASSWORD_FILE`, and `DATAHELM_E2E_MONGO_URI` to your test app and run `bun run --cwd frontend e2e`. Tracing is disabled so test traces do not retain login passwords.

Remove manually started fixtures afterward with `docker compose -p datahelm-fixtures -f compose.tests.yaml --profile integration down -v`. Never reuse these test credentials for deployment.

## CI and Docker releases

GitHub Actions validates pull requests, pushes to `main`, and `v*` tags. It scans the full checked-out Git history for credentials, runs Rust tests and frontend component tests/builds, checks generated API contracts, and validates the runtime image against MongoDB 8/9, browser workflows, and startup/recreation persistence. Release tags must be stable `vX.Y.Z`, match both package versions, and point to a commit on `main`.

Only successful push runs publish images. Pull requests have read-only repository permissions and never receive publishing credentials. A separate publishing job downloads the tested image artifact and pushes it to GHCR with the built-in `GITHUB_TOKEN`; it does not rebuild the image or require a personal access token. The image artifact expires after one day. Workflow actions are pinned to commit SHAs.

| Trigger | Published image tags |
| ------- | -------------------- |
| Push to `main` | `edge`, `sha-<full-commit-sha>` |
| Stable tag such as `v0.1.0` | `0.1.0`, `0.1`, `latest` |

To release, update the version in `backend/Cargo.toml` and `frontend/package.json`, regenerate API contracts if necessary, and merge to `main`. After its CI passes, tag that commit and push the tag:

```powershell
git switch main
git pull --ff-only
git tag v0.1.0
git push origin v0.1.0
```

The repository uses manual version tags. There is no automatic release PR or server deployment. GHCR package visibility is configured separately from repository visibility: after the first publication, set the `datahelm` container package to Public in GitHub package settings and verify an anonymous pull. Published images declare their source repository, commit, version, and MIT license in OCI labels. Production installation requires no Bun or Rust toolchain.

## Backup and restore

Stop DataHelm, back up the SQLite volume and secrets volume separately, then restart. Preserve the entire SQLite database; if copying while the app is stopped, include any remaining `-wal`/`-shm` files. The administrator password is represented only by its hash in SQLite. If you use an externally supplied master key instead of the generated volume key, back up that file separately.

Restore the database volume and the **matching** master key to a new deployment before starting. Losing the key makes connection credentials unrecoverable. Moving only the database is insufficient. Key rotation requires a deliberate decrypt/re-encrypt maintenance procedure; replacing the key file alone is not rotation.

## License

DataHelm is licensed under the [MIT License](LICENSE).
