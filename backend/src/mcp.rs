mod protocol;
mod sql;
#[cfg(test)]
mod tests;
mod tools;

use crate::{
    AppState,
    auth::{ApiError, ApiResult, random_token},
    model::{ConnectionConfig, DatabaseEngine},
    provider::Entry,
    store::Store,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, SqliteConnection};
use std::{collections::HashMap, sync::Arc, time::Instant};
use tokio::sync::{Mutex, RwLock, Semaphore};
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;
use zeroize::Zeroizing;

pub(crate) use protocol::router;

const TOKEN_PREFIX: &str = "dhm_";
const DAY: i64 = 86_400_000;
const TOKEN_COLUMNS: &str = "id, engine, recipient, instance_id, auth_database, username, created_at, expires_at, revoked_at";

type CachedPool = (String, Instant, Arc<Entry>);

pub(crate) struct Runtime {
    // Serialize credential and target changes with enrollment and pool creation.
    pub(crate) changes: RwLock<()>,
    pools: Mutex<HashMap<Binding, CachedPool>>,
    disconnected: Mutex<HashMap<String, i64>>,
    exports: Mutex<HashMap<String, Export>>,
    requests: Semaphore,
}

impl Default for Runtime {
    fn default() -> Self {
        Self {
            changes: RwLock::new(()),
            pools: Default::default(),
            disconnected: Default::default(),
            exports: Default::default(),
            requests: Semaphore::new(16),
        }
    }
}

pub(crate) fn start_cleanup(state: AppState) {
    tokio::spawn(async move {
        let mut timer = tokio::time::interval(std::time::Duration::from_secs(60));
        loop {
            timer.tick().await;
            state.postgres.cleanup().await;
            let runtime = &state.mcp;
            let now = now();
            runtime
                .exports
                .lock()
                .await
                .retain(|_, export| export.expires_at > now);
            runtime
                .disconnected
                .lock()
                .await
                .retain(|_, expires| *expires > now);
            runtime
                .pools
                .lock()
                .await
                .retain(|_, (_, used, _)| used.elapsed().as_secs() < 600);
        }
    });
}

struct Export {
    token_id: String,
    expires_at: i64,
    text: String,
}

#[derive(Clone, PartialEq, Eq, Hash, Serialize)]
pub(crate) struct Binding {
    pub(crate) instance_id: String,
    pub(crate) auth_database: String,
    pub(crate) username: String,
}

impl Binding {
    pub(crate) fn new(instance: &str, database: &str, username: &str) -> Self {
        Self {
            instance_id: instance.into(),
            auth_database: database.into(),
            username: username.into(),
        }
    }

    fn vault_key(&self) -> String {
        format!(
            "mcp-user:{}",
            serde_json::to_string(self).expect("binding serializes")
        )
    }

    async fn password(&self, store: &Store) -> Result<Option<(Zeroizing<String>, String)>, String> {
        let row: Option<(Vec<u8>, String)> = sqlx::query_as(
            "SELECT sealed, revision FROM mcp_credentials WHERE instance_id=? AND auth_database=? AND username=?",
        )
        .bind(&self.instance_id)
        .bind(&self.auth_database)
        .bind(&self.username)
        .fetch_optional(&store.pool)
        .await
        .map_err(storage)?;
        row.map(|(sealed, revision)| {
            let plain = store.vault.open(&self.vault_key(), &sealed)?;
            let password = String::from_utf8(plain).map_err(|_| "Invalid saved user credential")?;
            Ok((Zeroizing::new(password), revision))
        })
        .transpose()
    }

    pub(crate) async fn save(&self, store: &Store, password: &str) -> Result<(), String> {
        let sealed = store.vault.seal(&self.vault_key(), password.as_bytes())?;
        sqlx::query(
            "INSERT INTO mcp_credentials(instance_id,auth_database,username,sealed,revision) VALUES(?,?,?,?,?) \
             ON CONFLICT(instance_id,auth_database,username) DO UPDATE SET sealed=excluded.sealed,revision=excluded.revision",
        )
        .bind(&self.instance_id)
        .bind(&self.auth_database)
        .bind(&self.username)
        .bind(sealed)
        .bind(Uuid::new_v4().to_string())
        .execute(&store.pool)
        .await
        .map_err(storage)?;
        Ok(())
    }

    pub(crate) async fn forget(&self, state: &AppState) -> Result<(), String> {
        sqlx::query(
            "DELETE FROM mcp_credentials WHERE instance_id=? AND auth_database=? AND username=?",
        )
        .bind(&self.instance_id)
        .bind(&self.auth_database)
        .bind(&self.username)
        .execute(&state.store.pool)
        .await
        .map_err(storage)?;
        state.mcp.pools.lock().await.remove(self);
        Ok(())
    }

    pub(crate) async fn revoke(&self, state: &AppState) -> Result<(), String> {
        let mut tx = state.store.pool.begin().await.map_err(storage)?;
        sqlx::query("UPDATE mcp_tokens SET revoked_at=? WHERE instance_id=? AND auth_database=? AND username=? AND revoked_at IS NULL")
            .bind(now()).bind(&self.instance_id).bind(&self.auth_database).bind(&self.username)
            .execute(&mut *tx).await.map_err(storage)?;
        sqlx::query(
            "DELETE FROM mcp_credentials WHERE instance_id=? AND auth_database=? AND username=?",
        )
        .bind(&self.instance_id)
        .bind(&self.auth_database)
        .bind(&self.username)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        state.mcp.pools.lock().await.remove(self);
        Ok(())
    }

    async fn connect(&self, state: &AppState, password: &str) -> Result<Arc<Entry>, String> {
        let config = state.store.config(&self.instance_id).await?;
        state
            .provider
            .connect_as(
                &config,
                Some((&self.username, &self.auth_database, password)),
            )
            .await
    }

    async fn entry(&self, state: &AppState) -> Result<Arc<Entry>, String> {
        let runtime = &state.mcp;
        let (password, revision) = self
            .password(&state.store)
            .await?
            .ok_or("The administrator must enroll this MongoDB user's password")?;
        {
            let mut pools = runtime.pools.lock().await;
            pools.retain(|_, (_, used, _)| used.elapsed().as_secs() < 600);
            if let Some((key, used, entry)) = pools.get_mut(self) {
                if *key == revision {
                    *used = Instant::now();
                    return Ok(entry.clone());
                }
            }
        }
        let entry = self.connect(state, &password).await?;
        let mut pools = runtime.pools.lock().await;
        if pools.len() >= 32 {
            if let Some(oldest) = pools
                .iter()
                .min_by_key(|(_, (_, used, _))| *used)
                .map(|(binding, _)| binding.clone())
            {
                pools.remove(&oldest);
            }
        }
        pools.insert(self.clone(), (revision, Instant::now(), entry.clone()));
        Ok(entry)
    }
}

pub(crate) fn target_changed(old: &ConnectionConfig, next: &ConnectionConfig) -> bool {
    old.postgresql.as_ref().map(|p| (&p.host, p.port))
        != next.postgresql.as_ref().map(|p| (&p.host, p.port))
        || old.clickhouse.as_ref().map(|p| &p.endpoint)
            != next.clickhouse.as_ref().map(|p| &p.endpoint)
        || old.mode != next.mode
        || (old.mode == "uri" && uri_target_changed(old.uri.as_deref(), next.uri.as_deref()))
        || (old.mode != "uri"
            && (old.hosts != next.hosts
                || old.replica_set != next.replica_set
                || old.direct != next.direct))
        || old.ssh.enabled != next.ssh.enabled
        || (old.ssh.enabled
            && (old.ssh.host != next.ssh.host
                || old.ssh.port != next.ssh.port
                || old.ssh.fingerprint != next.ssh.fingerprint
                || old.ssh.username != next.ssh.username))
}

fn uri_target_changed(old: Option<&str>, next: Option<&str>) -> bool {
    if old == next {
        return false;
    }
    use mongodb::options::ConnectionString;
    let (Some(old), Some(next)) = (
        old.and_then(|uri| ConnectionString::parse(uri).ok()),
        next.and_then(|uri| ConnectionString::parse(uri).ok()),
    ) else {
        return true;
    };
    old.host_info != next.host_info
        || old.replica_set != next.replica_set
        || old.direct_connection != next.direct_connection
        || old.load_balanced != next.load_balanced
        || old.srv_service_name != next.srv_service_name
        || old.socks5_proxy != next.socks5_proxy
}

pub(crate) async fn revoke_instance(tx: &mut SqliteConnection, id: &str) -> Result<(), String> {
    sqlx::query("UPDATE mcp_tokens SET revoked_at=? WHERE instance_id=? AND revoked_at IS NULL")
        .bind(now())
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
    sqlx::query("DELETE FROM mcp_credentials WHERE instance_id=?")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
    Ok(())
}

pub(crate) async fn invalidate_instance(state: &AppState, id: &str) {
    state
        .mcp
        .pools
        .lock()
        .await
        .retain(|binding, _| binding.instance_id != id);
}

#[derive(Clone, Serialize, ToSchema, FromRow)]
struct Token {
    engine: String,
    id: String,
    recipient: String,
    instance_id: String,
    auth_database: String,
    username: String,
    created_at: i64,
    expires_at: i64,
    revoked_at: Option<i64>,
}

impl Token {
    fn binding(&self) -> Binding {
        Binding::new(&self.instance_id, &self.auth_database, &self.username)
    }
}

#[derive(Deserialize, ToSchema)]
struct IssueToken {
    recipient: String,
    instance_id: String,
    auth_database: String,
    username: String,
    expires_at: Option<i64>,
    password: Option<String>,
}

#[derive(Serialize, ToSchema)]
struct IssuedToken {
    token: Token,
    secret: String,
}

#[derive(OpenApi)]
#[openapi(
    paths(list_tokens, issue_token, revoke_token),
    components(schemas(Token, IssueToken, IssuedToken))
)]
pub(crate) struct McpApi;

pub(crate) fn admin_router() -> Router<AppState> {
    Router::new()
        .route("/mcp/tokens", get(list_tokens).post(issue_token))
        .route("/mcp/tokens/{id}/revoke", post(revoke_token))
}

#[utoipa::path(get,path="/api/v1/mcp/tokens",responses((status=200,body=Vec<Token>)))]
async fn list_tokens(State(state): State<AppState>) -> ApiResult<Json<Vec<Token>>> {
    let tokens = sqlx::query_as(&format!(
        "SELECT {TOKEN_COLUMNS} FROM mcp_tokens ORDER BY created_at DESC, id"
    ))
    .fetch_all(&state.store.pool)
    .await
    .map_err(storage)?;
    Ok(Json(tokens))
}

#[utoipa::path(post,path="/api/v1/mcp/tokens",request_body=IssueToken,responses((status=201,body=IssuedToken)))]
async fn issue_token(
    State(state): State<AppState>,
    Json(input): Json<IssueToken>,
) -> ApiResult<(StatusCode, Json<IssuedToken>)> {
    let created_at = now();
    let expires_at = input.expires_at.unwrap_or(created_at + 30 * DAY);
    let recipient = input.recipient.trim().to_owned();
    if recipient.is_empty()
        || recipient.len() > 200
        || expires_at <= created_at
        || expires_at > created_at + 3650 * DAY
        || input.username.trim().is_empty()
        || input.auth_database.trim().is_empty()
        || input.username.contains('\0')
        || input.auth_database.contains('\0')
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "Provide a recipient, a database account and database, and a future expiry".into(),
        ));
    }
    let _guard = state.mcp.changes.write().await;
    let cfg = state.store.config(&input.instance_id).await?;
    let engine = match cfg.engine {
        DatabaseEngine::Mongodb => "mongodb",
        DatabaseEngine::Clickhouse => "clickhouse",
        DatabaseEngine::Postgresql => "postgresql",
    };
    if engine == "mongodb" && input.auth_database == "$external" {
        return Err("Select a SCRAM account".to_owned().into());
    }
    let binding = Binding::new(&input.instance_id, &input.auth_database, &input.username);
    let supplied = input
        .password
        .filter(|password| !password.is_empty())
        .map(Zeroizing::new);
    let stored = match supplied {
        Some(_) => None,
        None => binding
            .password(&state.store)
            .await?
            .map(|(password, _)| password),
    };
    let password = supplied.as_deref().or(stored.as_deref()).ok_or_else(|| {
        ApiError(
            StatusCode::CONFLICT,
            "Enter this database user's current password to enroll it".into(),
        )
    })?;
    if engine == "mongodb" {
        binding.connect(&state, password).await?;
    } else {
        sql::run(cfg, &binding, password, "connect", &Default::default()).await?;
    }
    if supplied.is_some() {
        binding.save(&state.store, password).await?;
        state.mcp.pools.lock().await.remove(&binding);
    }
    let token = Token {
        engine: engine.into(),
        id: Uuid::new_v4().to_string(),
        recipient,
        instance_id: binding.instance_id,
        auth_database: binding.auth_database,
        username: binding.username,
        created_at,
        expires_at,
        revoked_at: None,
    };
    let secret = format!("{TOKEN_PREFIX}{}", random_token());
    sqlx::query("INSERT INTO mcp_tokens(id, token_hash, recipient, instance_id, auth_database, username, created_at, expires_at,engine) VALUES(?,?,?,?,?,?,?,?,?)")
        .bind(&token.id).bind(hash(&secret)).bind(&token.recipient).bind(&token.instance_id)
        .bind(&token.auth_database).bind(&token.username).bind(token.created_at).bind(token.expires_at).bind(engine)
        .execute(&state.store.pool).await.map_err(storage)?;
    audit(&state, &token, "issue", "ok").await;
    Ok((StatusCode::CREATED, Json(IssuedToken { token, secret })))
}

#[utoipa::path(post,path="/api/v1/mcp/tokens/{id}/revoke",params(("id"=String,Path)),responses((status=204)))]
async fn revoke_token(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    let token: Token = sqlx::query_as(&format!(
        "SELECT {TOKEN_COLUMNS} FROM mcp_tokens WHERE id=?"
    ))
    .bind(&id)
    .fetch_optional(&state.store.pool)
    .await
    .map_err(storage)?
    .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "MCP token not found".into()))?;
    let changed =
        sqlx::query("UPDATE mcp_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL")
            .bind(now())
            .bind(&id)
            .execute(&state.store.pool)
            .await
            .map_err(storage)?;
    state
        .mcp
        .exports
        .lock()
        .await
        .retain(|_, export| export.token_id != id);
    state.mcp.disconnected.lock().await.remove(&id);
    if changed.rows_affected() != 0 {
        audit(&state, &token, "revoke", "ok").await;
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn authenticate(store: &Store, secret: &str) -> Result<Option<Token>, String> {
    if !secret.starts_with(TOKEN_PREFIX) || secret.len() > 128 {
        return Ok(None);
    }
    sqlx::query_as(&format!(
        "SELECT {TOKEN_COLUMNS} FROM mcp_tokens WHERE token_hash=? AND expires_at>? AND revoked_at IS NULL"
    ))
    .bind(hash(secret)).bind(now()).fetch_optional(&store.pool).await.map_err(storage)
}

async fn audit(state: &AppState, token: &Token, action: &str, outcome: &str) {
    state
        .store
        .audit(
            &format!("mcp.{action}:{}", token.id),
            &token.instance_id,
            outcome,
        )
        .await;
}

fn hash(secret: &str) -> String {
    format!("{:x}", Sha256::digest(secret.as_bytes()))
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn storage(_: sqlx::Error) -> String {
    "MCP storage is unavailable".into()
}

pub(crate) async fn account_changed(
    state: &AppState,
    id: &str,
    user: &str,
    password: Option<&str>,
) -> Result<(), String> {
    if let Some(p) = password {
        let databases: Vec<String> = sqlx::query_scalar(
            "SELECT auth_database FROM mcp_credentials WHERE instance_id=? AND username=?",
        )
        .bind(id)
        .bind(user)
        .fetch_all(&state.store.pool)
        .await
        .map_err(storage)?;
        for db in databases {
            Binding::new(id, &db, user).save(&state.store, p).await?;
        }
    } else {
        let mut tx = state.store.pool.begin().await.map_err(storage)?;
        sqlx::query("UPDATE mcp_tokens SET revoked_at=? WHERE instance_id=? AND username=? AND revoked_at IS NULL").bind(now()).bind(id).bind(user).execute(&mut *tx).await.map_err(storage)?;
        sqlx::query("DELETE FROM mcp_credentials WHERE instance_id=? AND username=?")
            .bind(id)
            .bind(user)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
    }
    Ok(())
}
