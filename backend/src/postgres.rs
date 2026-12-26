use crate::{
    model::{ConnectionConfig, DatabaseEngine, Metric},
    ssh,
    store::Store,
};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{net::TcpStream, sync::Mutex, time::timeout};
use tokio_postgres::{
    Client, Config, NoTls, SimpleQueryMessage, config::SslMode, tls::MakeTlsConnect,
};
use utoipa::ToSchema;

#[derive(Clone, Serialize, Deserialize, ToSchema)]
pub struct PostgreSqlConfig {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: Option<String>,
    pub database: String,
}
impl PostgreSqlConfig {
    pub fn validate(&self) -> Result<(), String> {
        if self.host.trim().is_empty()
            || self.host.contains(['@', '/', '?', '#', '\0'])
            || self.port == 0
        {
            return Err("Enter a PostgreSQL host and port".into());
        }
        ident(&self.username)?;
        ident(&self.database)?;
        Ok(())
    }
}
pub fn ident(name: &str) -> Result<String, String> {
    if name.trim().is_empty() || name.len() > 63 || name.chars().any(char::is_control) {
        return Err("Expected a PostgreSQL name of 1–63 bytes".into());
    }
    Ok(format!("\"{}\"", name.replace('"', "\"\"")))
}
pub fn literal(s: &str) -> String {
    format!("E'{}'", s.replace('\\', "\\\\").replace('\'', "''"))
}
fn failure(e: tokio_postgres::Error) -> String {
    match e.code().map(|c| c.code()) {
        Some("42501") => "PostgreSQL permission denied for this operation".into(),
        Some("28P01" | "28000") => "PostgreSQL authentication rejected".into(),
        Some("3D000") => "Database does not exist".into(),
        Some("42P04") => "PostgreSQL database already exists".into(),
        Some("55006") => "PostgreSQL object is in use".into(),
        Some("55000") => {
            "Check that pg_stat_statements is loaded in shared_preload_libraries".into()
        }
        Some("57014") => "PostgreSQL statement cancelled or timed out".into(),
        Some(code) => format!("PostgreSQL rejected the statement (SQLSTATE {code})"),
        None => "PostgreSQL connection failed. Check network, TLS and credentials".into(),
    }
}
pub struct Entry {
    client: Client,
    _tunnel: Option<ssh::Tunnel>,
}
pub async fn connect(c: &ConnectionConfig, db: &str) -> Result<Arc<Entry>, String> {
    c.validate()?;
    ident(db)?;
    let pg = c
        .postgresql
        .as_ref()
        .ok_or("Select a PostgreSQL instance")?;
    timeout(Duration::from_secs(20), async {
        let tunnel = if c.ssh.enabled {
            Some(ssh::open(&c.ssh).await?)
        } else {
            None
        };
        let target = (pg.host.as_str(), pg.port);
        let socket = if let Some(t) = &tunnel {
            tokio_socks::tcp::Socks5Stream::connect(("127.0.0.1", t.port), target)
                .await
                .map_err(|_| "Cannot reach PostgreSQL over SSH")?
                .into_inner()
        } else {
            TcpStream::connect(target)
                .await
                .map_err(|_| "Cannot reach PostgreSQL server")?
        };
        let mut cfg = Config::new();
        cfg.user(&pg.username)
            .dbname(db)
            .application_name("Datahelm")
            .options("-c statement_timeout=15000");
        if let Some(password) = &pg.password {
            cfg.password(password);
        }
        let client = if c.tls.enabled {
            let mut roots = rustls::RootCertStore::empty();
            roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
            if let Some(ca) = c.tls.ca_pem.as_deref().filter(|s| !s.is_empty()) {
                let certs = rustls_pemfile::certs(&mut ca.as_bytes())
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| "Invalid CA certificate")?;
                if certs.is_empty() {
                    return Err("Missing PEM certificate".to_string());
                }
                for cert in certs {
                    roots.add(cert).map_err(|_| "Invalid CA certificate")?;
                }
            }
            let config = rustls::ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .map_err(|_| "Cannot initialize TLS")?
            .with_root_certificates(roots)
            .with_no_client_auth();
            let mut tls = tokio_postgres_rustls::MakeRustlsConnect::new(config);
            let connector = MakeTlsConnect::<TcpStream>::make_tls_connect(&mut tls, &pg.host)
                .map_err(|_| "Invalid TLS hostname")?;
            let (client, conn) = cfg
                .ssl_mode(SslMode::Require)
                .connect_raw(socket, connector)
                .await
                .map_err(failure)?;
            tokio::spawn(async move {
                let _ = conn.await;
            });
            client
        } else {
            let (client, conn) = cfg
                .ssl_mode(SslMode::Disable)
                .connect_raw(socket, NoTls)
                .await
                .map_err(failure)?;
            tokio::spawn(async move {
                let _ = conn.await;
            });
            client
        };
        let version: i32 = client
            .query_one("SELECT current_setting('server_version_num')::int", &[])
            .await
            .map_err(failure)?
            .get(0);
        if version < 160000 {
            return Err("PostgreSQL 16 or newer is required".into());
        }
        client
            .batch_execute("SET search_path=pg_catalog")
            .await
            .map_err(failure)?;
        Ok(Arc::new(Entry {
            client,
            _tunnel: tunnel,
        }))
    })
    .await
    .map_err(|_| "PostgreSQL connection timed out")?
}
impl Entry {
    pub async fn restore_path(&self) -> Result<(), String> {
        self.client
            .batch_execute("RESET search_path")
            .await
            .map_err(failure)
    }
    // SQL tools use a fresh connection per invocation, so session state cannot leak.
    pub async fn execute(&self, sql: &str) -> Result<Value, String> {
        let stream = self.client.simple_query_raw(sql).await.map_err(failure)?;
        tokio::pin!(stream);
        let mut rows = vec![];
        let mut size = 0;
        let mut affected = 0;
        while let Some(msg) = stream.try_next().await.map_err(failure)? {
            match msg {
                SimpleQueryMessage::Row(row) => {
                    let mut obj = serde_json::Map::new();
                    for (i, col) in row.columns().iter().enumerate() {
                        let mut key = col.name().to_owned();
                        while obj.contains_key(&key) {
                            key.push('_');
                        }
                        obj.insert(key, json!(row.get(i)));
                    }
                    let v = Value::Object(obj);
                    size += v.to_string().len();
                    if size > 1024 * 1024 || rows.len() >= 1000 {
                        return Err("Result exceeds 1 MiB or 1000 rows. Narrow the query. Check writes before retrying".into());
                    }
                    rows.push(v);
                }
                SimpleQueryMessage::CommandComplete(n) => affected = n,
                _ => {}
            }
        }
        Ok(json!({"rows":rows,"rowCount":affected}))
    }
    pub async fn rows(&self, sql: &str) -> Result<Vec<Value>, String> {
        let query = format!("SELECT row_to_json(t)::text AS item FROM ({sql}) t LIMIT 1001");
        let result = self.execute(&query).await?;
        result["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| {
                serde_json::from_str(v["item"].as_str().unwrap_or_default())
                    .map_err(|_| "Invalid PostgreSQL response".into())
            })
            .collect()
    }
    pub async fn stats(&self) -> Result<String, String> {
        let row=self.client.query_opt("SELECT n.nspname::text FROM pg_extension e JOIN pg_namespace n ON e.extnamespace=n.oid WHERE extname='pg_stat_statements'",&[]).await.map_err(failure)?.ok_or("Ask the database administrator to enable pg_stat_statements in shared_preload_libraries and install the extension in this database")?;
        Ok(format!(
            "SELECT queryid::text, left(query,2000) AS query,calls,total_exec_time AS total_ms,mean_exec_time AS mean_ms,rows,shared_blks_hit,shared_blks_read,shared_blks_written FROM {}.pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) ORDER BY total_exec_time DESC LIMIT 100",
            ident(row.get(0))?
        ))
    }
}
type Cache = HashMap<(String, String), (Instant, Arc<Entry>)>;
#[derive(Default)]
pub struct Provider {
    cache: Mutex<Cache>,
}
impl Provider {
    pub async fn evict_database(&self, id: &str, database: &str) {
        self.cache
            .lock()
            .await
            .remove(&(id.to_owned(), database.to_owned()));
    }
    pub async fn invalidate(&self, id: &str) {
        self.cache
            .lock()
            .await
            .retain(|(instance, _), _| instance != id);
    }
    pub async fn cleanup(&self) {
        self.cache
            .lock()
            .await
            .retain(|_, (used, e)| used.elapsed().as_secs() < 600 && !e.client.is_closed());
    }
    pub async fn entry(
        &self,
        store: &Store,
        id: &str,
        database: Option<&str>,
    ) -> Result<Arc<Entry>, String> {
        let config = store.config(id).await?;
        if config.engine != DatabaseEngine::Postgresql {
            return Err("Select a PostgreSQL instance".into());
        }
        let db = database.unwrap_or(
            &config
                .postgresql
                .as_ref()
                .ok_or("Missing PostgreSQL settings")?
                .database,
        );
        let key = (id.to_owned(), db.to_owned());
        self.cleanup().await;
        if let Some((time, entry)) = self.cache.lock().await.get_mut(&key) {
            *time = Instant::now();
            return Ok(entry.clone());
        }
        let entry = connect(&config, db).await?;
        let mut cache = self.cache.lock().await;
        if serde_json::to_vec(&config).ok() != serde_json::to_vec(&store.config(id).await?).ok() {
            return Err("Instance changed. Refresh and retry".into());
        }
        if cache.len() >= 32 {
            if let Some(k) = cache
                .iter()
                .min_by_key(|(_, v)| v.0)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&k);
            }
        }
        cache.insert(key, (Instant::now(), entry.clone()));
        Ok(entry)
    }
    pub async fn capabilities(&self, store: &Store, id: &str) -> Result<Value, String> {
        let e = self.entry(store, id, None).await?;
        Ok(e.rows("SELECT current_user AS username,rolcreaterole OR rolsuper AS manage_roles,pg_has_role('pg_read_all_stats','USAGE') AS all_stats,pg_has_role('pg_signal_backend','USAGE') AS signal_backend FROM pg_roles WHERE rolname=current_user").await?.remove(0))
    }
    pub async fn sample(
        &self,
        store: &Store,
        id: &str,
        old: Option<&Metric>,
        now: i64,
    ) -> Result<Metric, String> {
        let e = self.entry(store, id, None).await?;
        let v = e.rows(METRICS).await?.remove(0);
        let source = v["source"].as_str().unwrap_or_default().to_owned();
        let ops_per_second = old
            .filter(|m| m.source == source && m.timestamp < now)
            .and_then(|m| {
                let delta = v["transactions"].as_f64()? - m.opcounters["transactions"].as_f64()?;
                (delta >= 0.).then_some(delta * 1000. / (now - m.timestamp) as f64)
            });
        Ok(Metric {
            clickhouse: None,
            timestamp: now,
            source,
            connections: v["connections"].as_f64(),
            memory_bytes: None,
            virtual_memory_bytes: None,
            ops_per_second,
            replication_lag_seconds: v["lag"].as_f64(),
            rates: json!({"cache_hit":v["cache_hit"],"deadlocks":v["deadlocks"],"locks":v["locks"]}),
            opcounters: v,
            error: None,
        })
    }
}
pub async fn test(c: &ConnectionConfig) -> Result<Value, String> {
    let start = Instant::now();
    let e = connect(
        c,
        &c.postgresql
            .as_ref()
            .ok_or("Missing PostgreSQL settings")?
            .database,
    )
    .await?;
    let mut v = e.rows(STATUS).await?.remove(0);
    v["engine"] = json!("postgresql");
    v["latency_ms"] = json!(start.elapsed().as_millis());
    Ok(v)
}
pub const STATUS: &str = "SELECT current_setting('server_version') server_version,current_database() AS database,pg_database_size(current_database()) AS bytes,EXTRACT(epoch FROM now()-pg_postmaster_start_time())::bigint AS uptime_seconds,CASE WHEN pg_is_in_recovery() THEN 'standby' ELSE 'primary' END AS topology,current_setting('max_connections')::int AS max_connections";
pub const METRICS: &str = "SELECT pg_postmaster_start_time()::text source,sum(numbackends) connections,sum(xact_commit+xact_rollback) transactions,round(100.0*sum(blks_hit)/nullif(sum(blks_hit+blks_read),0),2) cache_hit,sum(deadlocks) deadlocks,(SELECT count(*) FROM pg_locks) locks,(SELECT max(extract(epoch FROM replay_lag)) FROM pg_stat_replication) lag FROM pg_stat_database";
pub const DATABASES: &str = "SELECT datname AS name,pg_get_userbyid(datdba) AS owner,datallowconn AND has_database_privilege(oid,'CONNECT') AS accessible,CASE WHEN datallowconn AND has_database_privilege(oid,'CONNECT') THEN pg_database_size(oid) END AS bytes FROM pg_database WHERE NOT datistemplate ORDER BY datname";
pub const SCHEMAS: &str = "SELECT nspname AS schema,pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname<>'information_schema' ORDER BY 1";
pub const TABLES: &str = "SELECT n.nspname AS schema,c.relname AS name,CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' WHEN 'f' THEN 'foreign table' END AS kind,pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid WHERE c.relkind IN ('r','p','v','m','S','f') AND n.nspname !~ '^pg_' AND n.nspname<>'information_schema' ORDER BY 1,2";
pub const INDEXES: &str = "SELECT schemaname AS schema,tablename AS name,indexname,indexdef FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog','information_schema')";
pub const FUNCTIONS: &str = "SELECT routine_schema AS schema,routine_name AS name,routine_type,data_type FROM information_schema.routines WHERE routine_schema NOT IN ('pg_catalog','information_schema')";
pub const ROLES: &str = "SELECT rolname AS name,rolcanlogin AS login,rolinherit AS inherit,rolcreatedb AS createdb,rolcreaterole AS createrole,rolsuper AS superuser,rolreplication AS replication FROM pg_roles ORDER BY 1";
pub const ACTIVITY: &str = "SELECT pid,backend_start::text,query_start::text,usename AS username,state,now()-query_start AS duration,wait_event_type,wait_event,pg_blocking_pids(pid) AS blocked_by,left(query,1500) AS query FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid() ORDER BY query_start";
pub const REPLICATION: &str = "SELECT application_name,client_addr,state,sync_state,sent_lsn,write_lsn,flush_lsn,replay_lsn,replay_lag FROM pg_stat_replication";
pub const WAL: &str = "SELECT pg_is_in_recovery() AS standby,CASE WHEN NOT pg_is_in_recovery() THEN pg_current_wal_lsn() END AS current_lsn,pg_last_wal_receive_lsn() AS receive_lsn,pg_last_wal_replay_lsn() AS replay_lsn";
pub const SLOTS: &str = "SELECT slot_name,slot_type,database,active,restart_lsn,confirmed_flush_lsn FROM pg_replication_slots";
pub fn describe(schema: &str, table: &str) -> String {
    let table = literal(table);
    let schema = literal(schema);
    format!(
        "SELECT a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS required,pg_get_expr(d.adbin,d.adrelid) AS default_value FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE n.nspname={schema} AND c.relname={table} AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn config_and_vault_view() {
        let mut cfg:ConnectionConfig=serde_json::from_value(json!({"name":"test","engine":"postgresql","postgresql":{"host":"localhost","port":5432,"username":"app","password":"fixture","database":"db"}})).unwrap();
        cfg.validate().unwrap();
        let mut public = cfg.public();
        assert!(public.postgresql.as_ref().unwrap().password.is_none());
        public.preserve(&cfg);
        assert_eq!(
            public.postgresql.unwrap().password.as_deref(),
            Some("fixture")
        );
        cfg.postgresql.as_mut().unwrap().port = 0;
        assert!(cfg.validate().is_err());
    }
    #[test]
    fn identifier_quoting() {
        assert_eq!(ident("a\"b").unwrap(), "\"a\"\"b\"");
        assert!(ident(&"x".repeat(64)).is_err());
        assert_eq!(literal("it's"), "E'it''s'");
    }
}
