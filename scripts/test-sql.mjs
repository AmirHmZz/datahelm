import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
const native = process.argv.includes("--native");
const withTransport=!native||process.argv.includes("--transport");
const base = "http://127.0.0.1:18084";
const project = "datahelm-sql-" + randomUUID();
mkdirSync("data", { recursive: true });
const dir = mkdtempSync(resolve("data", "sql-"));
const compose = (...args) =>
  execFileSync(
    "docker",
    [
      "compose",
      "-p",
      project,
      "-f",
      "compose.sql-tests.yaml",
      ...(native ? [] : ["--profile", "container"]),
      ...(withTransport?["--profile","transport"]:[]),
      ...args,
    ],
    { stdio: "inherit" },
  );
const password = "datahelm-test-only",
  initial = "sql-fixture-admin-password",
  admin = randomUUID();
let app, cookie, csrf;
const targetIds = new Map();
async function api(path, method = "GET", body, status = 200) {
  const result = await fetch(base + "/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Origin: base,
      ...(cookie ? { Cookie: cookie, "X-CSRF-Token": csrf } : {}),
    },
    body: JSON.stringify(body),
  });
  const value = result.status === 204 ? {} : await result.json();
  assert.equal(
    result.status,
    status,
    path + " " + (value?.message ?? result.status),
  );
  if (path.startsWith("/auth/")) {
    cookie = result.headers.get("set-cookie").split(";")[0];
    csrf = value.csrf_token;
  }
  return value;
}
async function rpc(secret, method, params = {}, status = 200) {
  const response = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + secret,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(response.status, status, method);
  if (status === 401) return;
  return await response.json();
}
async function call(secret, name, args = {}, fail = false) {
  const target = targetIds.get(secret);
  const argumentsForTool = target && name !== "list-connections"
    ? { connectionId: target, ...args }
    : args;
  const response = await rpc(secret, "tools/call", { name, arguments: argumentsForTool });
  assert(!response.error, JSON.stringify(response.error));
  assert.equal(
    !!response.result.isError,
    fail,
    name + " " + JSON.stringify(response.result.content)?.slice(0, 200),
  );
  return response.result.structuredContent;
}
const pgHost = native ? "127.0.0.1" : "pg",
  port = native ? 28432 : 5432;
async function transport(config){
 // Install a fixture-only certificate in the running PostgreSQL container.
 const exec=(service,cmd,input)=>execFileSync("docker",["compose","-p",project,"-f","compose.sql-tests.yaml","--profile","transport","exec","-T",service,...cmd],{input,encoding:"utf8"});
 const cert=file=>exec("ssh",["cat","/fixtures/tls/"+file]);
 for(const file of ["server.key","server.crt"])exec("pg",["sh","-c","cat > /tmp/"+file+" && chown postgres /tmp/"+file+" && chmod 600 /tmp/"+file],cert(file));
 exec("pg",["psql","-v","ON_ERROR_STOP=1","-U","postgres"],"ALTER SYSTEM SET ssl_cert_file='/tmp/server.crt'; ALTER SYSTEM SET ssl_key_file='/tmp/server.key'; ALTER SYSTEM SET ssl='on'; SELECT pg_reload_conf();");
 await delay(1000);
 const tls={enabled:true,ca_pem:cert("ca.crt")};
 await api("/connections/test","POST",{config:{...config,tls}});
 await api("/connections/test","POST",{config:{...config,tls:{enabled:true}}},400);
 const ssh={enabled:true,host:native?"127.0.0.1":"ssh",username:"root",port:native?28223:22,password};
 ssh.fingerprint=(await api("/connections/ssh-fingerprint","POST",{config:{...config,ssh}})).fingerprint;
 await api("/connections/test","POST",{config:{...config,postgresql:{...config.postgresql,host:"pg",port:5432},tls,ssh}});
}
async function test(engine) {
  const pg = engine === "postgresql";
  const database = pg ? "postgres" : "default",
    username = pg ? "postgres" : "operator";
  const config = {
    engine,
    name: engine,
    monitoring: true,
    [engine]: {
      username,
      password,
      database,
      ...(pg
        ? { host: pgHost, port }
        : { endpoint: native ? "http://127.0.0.1:28124" : "http://ch:8123" }),
    },
  };
  assert((await api("/connections/test", "POST", { config })).server_version);
  if(pg&&withTransport)await transport(config);
  const { id } = await api("/connections", "POST", config);
  const path = "/connections/" + id;
  const saved = (await api("/connections")).find((c) => c.id === id);
  assert.equal(saved.config[engine].password, null);
  assert(saved.has_password);
  await api(path, "PUT", saved.config);
  await api("/connections/test", "POST", {
    config: saved.config,
    saved_id: id,
  });
  const target = (user, selectedDatabase = database) => ({
    username: user,
    instance_id: id,
    auth_database: database,
    database: selectedDatabase,
    password,
  });
  const issue = async (user) => {
    const issued = await api(
      "/mcp/tokens",
      "POST",
      {
        recipient: "integration",
        targets: [target(user)],
      },
      201,
    );
    targetIds.set(issued.secret, issued.token.targets[0].id);
    return issued;
  };
  const writer = await issue(username),
    token = writer.secret;
  const sql = (sql) => call(token, "execute_sql", { sql });
  await sql("CREATE DATABASE other");
  const mixedPassword = "datahelm-mixed-fixture-only";
  await sql(
    pg
      ? "CREATE TABLE records (id int PRIMARY KEY)"
      : "CREATE TABLE records (id UInt64) ENGINE=Memory",
  );
  await sql("INSERT INTO records VALUES (1)");
  if (pg) {
    await sql("CREATE EXTENSION pg_stat_statements");
 await sql("SELECT * FROM pg_create_physical_replication_slot('fixture_slot')");
 assert((await api(path+"/postgresql?view=slots")).some(slot=>slot.slot_name==="fixture_slot"));
 const running=call(token,"execute_sql",{sql:"SELECT pg_sleep(12) AS datahelm_fixture"},true);
 // Observe early rejection while the fixture looks up the running query.
 void running.catch(() => {});
 let session;
 for(let i=0;i<30&&!session;i++){
 await delay(150);session=(await api(path+"/postgresql?view=activity")).find(row=>row.query==="SELECT pg_sleep(12) AS datahelm_fixture");}
 assert(session,"Expected active fixture query");
 await api(path+"/postgresql?database=postgres","POST",{action:"signal",pid:session.pid,query_start:session.query_start,backend_start:session.backend_start,terminate:false});
 await running;
    await sql("REVOKE CONNECT ON DATABASE other FROM PUBLIC");
    const change = (body) =>
      api(path + "/postgresql?database=postgres", "POST", body);
    const protectedDatabase = await api(
      path + "/postgresql?database=other",
      "POST",
      { action: "drop_database", name: "postgres" },
      400,
    );
    assert.match(protectedDatabase.message, /initial database/);
    const role = {
      action: "role",
      name: "reader",
      login: true,
      create: true,
      inherit: true,
      createdb: false,
      createrole: false,
      password,
    };
    await change(role);
    await change({ ...role, name: "team", login: false, password: null });
    await change({
      action: "membership",
      role: "team",
      member: "reader",
      admin: false,
      revoke: false,
    });
    await change({
      action: "privilege",
      role: "team",
      kind: "table",
      schema: "public",
      object: "records",
      column: "",
      privilege: "SELECT",
      revoke: false,
      grant_option: false,
      defaults: false,
    });
    for (const view of [
      "databases",
      "status",
      "schemas",
      "tables",
      "columns",
      "indexes",
      "constraints",
      "functions",
      "roles",
      "privileges",
      "memberships",
      "activity",
      "statistics",
      "replication",
      "wal",
      "slots",
    ]) {
      const data = await api(
        path +
          "/postgresql?database=postgres&schema=public&table=records&view=" +
          view,
      );
      assert(Array.isArray(data));
      if (["columns", "indexes", "constraints"].includes(view))
        assert(data.length, view);
    }
    assert.equal(
      (await api(path + "/postgresql?database=other&view=status"))[0].database,
      "other",
    );
  } else {
    await sql(
      "CREATE USER reader IDENTIFIED WITH bcrypt_password BY 'datahelm-test-only'",
    );
    await sql("GRANT SELECT ON default.records TO reader");
    await sql(`CREATE USER mcp_mixed_reader IDENTIFIED WITH bcrypt_password BY '${mixedPassword}'`);
    await sql("GRANT SELECT ON other.* TO mcp_mixed_reader");
    await sql("SYSTEM FLUSH LOGS query_log");
  }
  const reader = (await issue("reader")).secret;
  const list = (await rpc(token, "tools/list")).result.tools;
  assert.equal(list.length, pg ? 18 : 17);
  for (const { name } of list) {
    if (["connect", "disconnect"].includes(name)) continue;
    const args =
      name === "describe_table"
        ? { table: "records" }
        : ["export_sql", "execute_sql", "explain_query"].includes(name)
          ? { sql: "SELECT * FROM records" }
          : {};
    const value = await call(token, name, args);
    if (name === "export_sql") {
      assert.equal(value.documentCount, 1);
      assert((await rpc(token, "resources/read", { uri: value.uri })).result);
      assert((await rpc(reader, "resources/read", { uri: value.uri })).error);
    }
  }
  await call(token, "disconnect");
  await call(token, "list_tables", {}, true);
  await call(token, "connect");
  assert.equal(
    (await call(reader, "execute_sql", { sql: "SELECT * FROM records" })).rows
      .length,
    1,
  );
  await call(
    reader,
    "execute_sql",
    { sql: "INSERT INTO records VALUES (2)" },
    true,
  );
  await call(token, "list_tables", { database: "other" }, true);
  await call(token, pg ? "query_history" : "query_statistics", {}, true);
  if (pg) {
    const change = (body) =>
      api(path + "/postgresql?database=postgres", "POST", body);
    await change({
      action: "role",
      name: "reader",
      login: true,
      create: false,
      inherit: true,
      createdb: false,
      createrole: false,
      password: "new-test-password",
    });
    await call(reader, "list_tables");
    await change({ action: "drop", name: "reader" });
  } else {
    await api(path + "/clickhouse/users", "PATCH", {
      name: "reader",
      password: "new-test-password",
    });
    await call(reader, "list_tables");
    await api(path + "/clickhouse/users", "DELETE", { name: "reader" });
  }
  await rpc(reader, "tools/list", {}, 401);
  await api("/mcp/tokens/" + writer.token.id + "/revoke", "POST", {}, 204);
  await rpc(token, "tools/list", {}, 401);
  if (pg) {
    let sample;
    for (let attempt = 0; attempt < 20; attempt++) {
      sample = await api(path + "/metrics/latest");
      if (sample?.rates?.locks > 0) break;
      await delay(500);
    }
    assert(
      sample?.rates?.locks > 0,
      `Expected a PostgreSQL lock sample, received ${JSON.stringify(sample)}`,
    );
    const history = await api(path + "/metrics");
    assert(
      history.some(
        (row) => row.rates?.locks > 0 && typeof row.rates.deadlocks === "number",
      ),
      "Expected PostgreSQL lock and deadlock metrics in the historical samples",
    );
  }
  console.log(engine + " administration and MCP passed");
  return [
    pg
      ? { ...target(username, "other"), password: undefined }
      : { ...target("mcp_mixed_reader", "other"), password: mixedPassword },
    target(username),
  ];
}
try {
  compose("up", "-d", "--wait",...(native?[]:["--build"]));
  if (native)
    app = spawn(resolve("target/debug/datahelm.exe"), [], {
      stdio: "inherit",
      env: {
        ...process.env,
        DATAHELM_MASTER_KEY: randomBytes(32).toString("base64"),
        DATAHELM_BIND: "127.0.0.1:18084",
        DATAHELM_ORIGIN: base,
        DATAHELM_DATABASE_URL:
          "sqlite://" + dir.replaceAll("\\", "/") + "/fixture.db",
        DATAHELM_SECRETS_DIR: dir,
        DATAHELM_ADMIN_PASSWORD: initial,
      },
    });
  for (let i = 0; i < 60; i++) {
    if (app?.exitCode != null) throw new Error("Local server failed to start");
    if (
      await fetch(base + "/health")
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await delay(1000);
  }
  await api("/auth/login", "POST", { username: "admin", password: initial });
  await api("/auth/password", "POST", {
    current_password: initial,
    new_password: admin,
  });
  const postgresTargets = await test("postgresql");
  const clickhouseTargets = await test("clickhouse");
  const mixed = await api("/mcp/tokens", "POST", {
    recipient: "Mixed engines",
    targets: [...postgresTargets, ...clickhouseTargets],
  }, 201);
  const discovered = await call(mixed.secret, "list-connections");
  assert.equal(discovered.connections.length, 4);
  for (const { connectionId, engine, database, username } of discovered.connections) {
    const sql = engine === "postgresql"
      ? "SELECT current_database() AS database, current_user AS username"
      : "SELECT currentDatabase() AS database, currentUser() AS username";
    const result = await call(mixed.secret, "execute_sql", { connectionId, sql });
    assert.deepEqual(result.rows[0], { database, username });
  }
  await api("/mcp/tokens/" + mixed.token.id + "/revoke", "POST", {}, 204);
  await rpc(mixed.secret, "tools/list", {}, 401);
  if (process.argv.includes("--browser")) {
    const file = resolve(dir, "password");
    writeFileSync(file, admin);
    execFileSync(
      "bun",
      ["run", "--cwd", "frontend", "e2e", "postgres.spec.ts"],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          DATAHELM_E2E_URL: base,
          DATAHELM_E2E_PASSWORD_FILE: file,
          DATAHELM_PG_HOST: pgHost,
          DATAHELM_PG_PORT: String(port),
        },
      },
    );
  }
} finally {
  if (app && app.exitCode == null) {
    app.kill();
    await delay(500);
  }
  compose("down", "-v");
  rmSync(dir, { recursive: true, force: true });
}
