import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { mongoEval } from "./validate-database-copies.mjs";
const base = process.env.DATAHELM_E2E_URL || "http://localhost:18080";
const password = readFileSync(
  process.env.DATAHELM_E2E_PASSWORD_FILE ||
    resolve(import.meta.dirname, "../secrets/admin_password"),
  "utf8",
).trim();
const login = await fetch(`${base}/api/v1/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "admin", password }),
});
if (!login.ok) throw new Error("Recovery test login failed");
const { csrf_token } = await login.json();
const cookie = login.headers.get("set-cookie").split(";")[0];
async function api(path, method = "GET", body) {
  const r = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrf_token,
      Cookie: cookie,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const v = await r.json();
  if (!r.ok) throw new Error(v.message);
  return v;
}
async function until(predicate, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Recovery condition timed out");
}
const config = {
  name: "Recovery validation",
  mode: "form",
  hosts: "rs1:27017",
  replica_set: "datahelm-rs",
  monitoring: true,
  ssh: {
    enabled: true,
    host: "ssh",
    port: 22,
    username: "root",
    password: "datahelm-test-only",
  },
};
config.ssh.fingerprint = (
  await api("/connections/ssh-fingerprint", "POST", { config })
).fingerprint;
const id = (await api("/connections", "POST", config)).id;
const latest = () => api(`/connections/${id}/metrics/latest`);
const first = await until(async () => {
  const m = await latest();
  return m?.ops_per_second != null && m;
});
const topology = await api(`/connections/${id}/topology`);
const primary = topology.replica.members
  .find((m) => m.stateStr === "PRIMARY")
  .name.split(":")[0];
try {
  execFileSync(
    "docker",
    [
      "compose",
      "-p",
      "datahelm-fixtures",
      "-f",
      "compose.tests.yaml",
      "exec",
      "-T",
      primary,
      "mongosh",
      "--quiet",
      "--eval",
      "rs.stepDown(30)",
    ],
    { stdio: "ignore" },
  );
} catch {}
const switched = await until(async () => {
  const m = await latest();
  return m && !m.error && m.source !== first.source && m;
});
if (switched.ops_per_second !== null)
  throw new Error("Failover did not produce a rate gap");
console.log("Replica failover and source-change rate gap passed");
execFileSync(
  "docker",
  [
    "compose",
    "-p",
    "datahelm-fixtures",
    "-f",
    "compose.tests.yaml",
    "restart",
    "ssh",
  ],
  { stdio: "ignore" },
);
const recovered = await until(async () => {
  const m = await latest();
  return m && !m.error && m.timestamp > switched.timestamp + 10000 && m;
});
console.log("SSH tunnel recovery passed");
const history = await api(
  `/connections/${id}/metrics?from=${first.timestamp}&to=${recovered.timestamp}`,
);
if (history.length < 2) throw new Error("Metrics history was not persisted");
// Interrupt a real copy after replacement begins, retaining the existing session and SQLite.
const copyPrimary = (await api(`/connections/${id}/topology`)).replica.members
  .find((m) => m.stateStr === "PRIMARY")
  .name.split(":")[0];
execFileSync(
  "docker",
  [
    "compose",
    "-p",
    "datahelm-fixtures",
    "-f",
    "compose.tests.yaml",
    "exec",
    "-T",
    copyPrimary,
    "mongosh",
    "--quiet",
    "--eval",
    "db.getSiblingDB('copy_restart_source').events.insertOne({value:'restart fixture'})",
  ],
  { stdio: "ignore" },
);
const target = (
  await api("/connections", "POST", {
    name: "Interrupted copy destination",
    mode: "uri",
    uri:
      process.env.DATAHELM_E2E_MONGO_URI ||
      "mongodb://admin:datahelm-test-only@host.docker.internal:28018/?authSource=admin&directConnection=true",
    monitoring: false,
  })
).id;
execFileSync(
  "docker",
  [
    "exec",
    "datahelm-test-mongo8",
    "mongosh",
    "-u",
    "admin",
    "-p",
    "datahelm-test-only",
    "--authenticationDatabase",
    "admin",
    "--quiet",
    "--eval",
    mongoEval(
      "assert.commandWorked(db.adminCommand({configureFailPoint:'failCommand',mode:{times:1},data:{failCommands:['insert'],blockConnection:true,blockTimeMS:10000,appName:'Datahelm'}}))",
    ),
  ],
  { stdio: "ignore" },
);
const copy = await api("/database-copies", "POST", {
  source_connection_id: id,
  source_database: "copy_restart_source",
  destination_connection_id: target,
  destination_database: "interrupted_copy",
  confirmation: "interrupted_copy",
});
await until(async () => {
  const job = await api(`/database-copies/${copy.id}`);
  if (["failed", "succeeded"].includes(job.status))
    throw new Error(
      `Copy did not remain active for restart: ${JSON.stringify(job)}`,
    );
  return job.destination_drop_started && job.phase === "copying_documents";
});
execFileSync("docker", ["restart", "--time", "0", "datahelm-tls-validation"], {
  stdio: "ignore",
});
await until(() =>
  fetch(`${base}/health`)
    .then((r) => r.ok)
    .catch(() => false),
);
const interrupted = await api(`/database-copies/${copy.id}`);
if (
  interrupted.status !== "interrupted" ||
  !interrupted.destination_drop_started
)
  throw new Error(
    `Copy did not retain interrupted status: ${JSON.stringify(interrupted)}`,
  );
execFileSync(
  "docker",
  [
    "exec",
    "datahelm-test-mongo8",
    "mongosh",
    "-u",
    "admin",
    "-p",
    "datahelm-test-only",
    "--authenticationDatabase",
    "admin",
    "--quiet",
    "--eval",
    "db.adminCommand({configureFailPoint:'failCommand',mode:'off'})",
  ],
  { stdio: "ignore" },
);
await api(`/connections/${target}`, "DELETE");
console.log(
  "Database copy interruption persisted across application restart without automatic resume",
);
await api(`/connections/${id}`, "DELETE");
console.log("Continuous persisted monitoring passed");
