# MCP token with multiple database credentials

This plan describes how DataHelm uses one MCP token to reach several database targets while keeping each target's stored credential and database permissions explicit.

## In scope

- Define how a single MCP token selects among multiple database credentials and database instances.
- Preserve per credential database permissions and revoke behavior.
- Decide the user-facing token issuance and MCP request contract.
- Attach an explicit selected set of database accounts to each token.

## Previous behavior

- `mcp_tokens` stores one `instance_id`, `auth_database`, and `username` per token.
- `mcp_credentials` stores encrypted passwords per `(instance_id, auth_database, username)` binding.
- The MCP endpoint authenticates one bearer secret, then every tool call uses that token's one binding. `connectionId` is currently limited to `preconfigured`.
- SQL tools already accept a database argument, so one account can reach multiple databases on the same saved instance when its grants allow it. Different credentials or instances require a token bundle with several bindings.

## Settled direction

- Each token will access an administrator-selected set of database accounts. The set may contain different saved instances, authentication databases, usernames, and encrypted passwords.
- Each selected database is a separate target, even when two targets share an instance or credential. The target record will identify the saved instance, database name, authentication database, and username.
- Every database operation will include its target ID. The client will discover valid target IDs from the token's connection list; there will be no implicit active target.
- Expiry and revocation apply to the whole token, so one action disables every target in its set.
- A token may include targets from different database engines. The MCP server will resolve the target first, then validate and dispatch the tool for that target's engine.

## Technical design

- Keep one bearer token hash in `mcp_tokens` with the recipient and lifecycle fields.
- Add a token-target table keyed by an opaque target ID. Each row stores the token ID, saved instance ID, target database name, authentication database, username, and engine.
- Reuse `mcp_credentials` for encrypted passwords keyed by `(instance_id, auth_database, username)`. Multiple targets may point to the same credential binding.
- Change token issuance to accept a non-empty target list. Validate every target, enroll supplied passwords once per credential binding, test each target, and create the token and target rows in one guarded operation.
- Return target summaries from token listing and issuance. Never return passwords or credential material.
- Make `list-connections` return the token's target IDs with instance, engine, database, username, and state. Require the target ID in every database tool call and reject IDs outside the authenticated token.
- Publish the tools for the engines in the token. Use `export` for MongoDB and `export_sql` for PostgreSQL and ClickHouse. Resolve the target before validating arguments, then dispatch using that target's database and credential. The database account's native grants govern permissions within SQL and MongoDB commands.
- Remove the ability for targets to switch databases through a free-form database argument. The selected target supplies the database.
- Keep expiry and revoke actions token-wide. Instance deletion, account deletion, and credential invalidation must revoke or invalidate every token target that refers to the affected binding.
- Preserve export ownership by token and include the selected target in audit context so cross-target activity remains attributable.

## Token reset

- Do not migrate existing MCP tokens into the new model.
- On the first startup that encounters the old token table, replace it transactionally with the new token and target tables. Existing token secrets stop authenticating. New tokens persist across later restarts.
- Keep `mcp_credentials` and their encrypted passwords so the administrator can issue new targets without re-enrolling unchanged database accounts.

## Implementation plan

1. **Storage and token reset**. Add the token-target schema, indexes, one-time reset, and queries that load targets by token. Verify that an existing token database is cleared once, credentials remain, and later restarts preserve new tokens.
2. **MCP authorization and dispatch**. Replace the single binding lookup with target resolution, mixed-engine tool discovery, target-aware validation, credential lookup, connection pooling, disconnect state, and audit context. Verify allowed targets, rejected targets, mixed engines, expiry, and whole-token revocation.
3. **Administration API**. Change issue and list responses to carry target sets while preserving the one-time secret response and existing revoke endpoint. Regenerate OpenAPI and frontend types.
4. **MCP Access UI**. Add multi-target selection with one database target per row, enroll or reuse credentials safely, show target summaries, and keep revoke token-wide. Verify desktop and mobile issuance, target display, and one-time secret handling.
5. **Regression coverage and documentation**. Extend backend protocol tests, integration fixtures, browser coverage, and README contract examples for target discovery and per-call selection.

## Verification

- A client can authenticate once and perform an allowed operation against each selected target.
- A request cannot use a target outside the token's scope.
- Each target uses its own encrypted credential and database grants.
- Revoking the token stops all target access immediately.
- Existing token secrets no longer authenticate after the one-time reset, while newly issued tokens persist across restart.
- Mixed-engine targets expose the correct tool behavior and never use another target's credential.
