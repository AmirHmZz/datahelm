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
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Instant,
};
use tokio::sync::{Mutex, RwLock, Semaphore};
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;
use zeroize::Zeroizing;

pub(crate) use protocol::router;

const TOKEN_PREFIX: &str = "dhm_";
const DAY: i64 = 86_400_000;
const TOKEN_COLUMNS: &str = "id, token_hash, recipient, created_at, expires_at, revoked_at";

type CachedPool = (String, Instant, Arc<Entry>);
type SuppliedPasswords = HashMap<Binding, Zeroizing<String>>;

pub(crate) struct Runtime {
    // Serialize credential and target changes with enrollment and pool creation.
    pub(crate) changes: RwLock<()>,
    // Track account changes that occur while a target is being validated, including
    // changes to accounts with no saved credential revision yet.
    enrollments: Mutex<HashMap<String, Weak<AtomicBool>>>,
    pools: Mutex<HashMap<Binding, CachedPool>>,
    disconnected: Mutex<HashMap<(String, String), i64>>,
    exports: std::sync::Mutex<HashMap<String, Export>>,
    requests: Semaphore,
}

impl Default for Runtime {
    fn default() -> Self {
        Self {
            changes: RwLock::new(()),
            enrollments: Default::default(),
            pools: Default::default(),
            disconnected: Default::default(),
            exports: Default::default(),
            requests: Semaphore::new(16),
        }
    }
}

impl Runtime {
    async fn enrollment_guard(&self, instance: &str) -> Arc<AtomicBool> {
        let mut active = self.enrollments.lock().await;
        active.retain(|_, guard| guard.strong_count() > 0);
        if let Some(guard) = active.get(instance).and_then(Weak::upgrade) {
            return guard;
        }
        let guard = Arc::new(AtomicBool::new(false));
        active.insert(instance.to_owned(), Arc::downgrade(&guard));
        guard
    }

    pub(crate) async fn account_changing(&self, instance: &str) {
        if let Some(guard) = self
            .enrollments
            .lock()
            .await
            .remove(instance)
            .and_then(|guard| guard.upgrade())
        {
            guard.store(true, Ordering::Relaxed);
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
                .expect("export storage lock")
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
    text: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Hash, Serialize)]
pub(crate) struct Binding {
    pub(crate) instance_id: String,
    pub(crate) auth_database: String,
    pub(crate) username: String,
}

impl Binding {
    pub(crate) async fn evict_pool(&self, state: &AppState) {
        state.mcp.pools.lock().await.remove(self);
    }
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

    async fn revision(&self, store: &Store) -> Result<Option<String>, String> {
        sqlx::query_scalar(
            "SELECT revision FROM mcp_credentials WHERE instance_id=? AND auth_database=? AND username=?",
        )
        .bind(&self.instance_id)
        .bind(&self.auth_database)
        .bind(&self.username)
        .fetch_optional(&store.pool)
        .await
        .map_err(storage)
    }

    pub(crate) async fn save(&self, store: &Store, password: &str) -> Result<(), String> {
        let mut connection = store.pool.acquire().await.map_err(storage)?;
        self.save_on(store, &mut connection, password).await
    }

    async fn save_on(
        &self,
        store: &Store,
        connection: &mut SqliteConnection,
        password: &str,
    ) -> Result<(), String> {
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
        .execute(connection)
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
        self.evict_pool(state).await;
        Ok(())
    }

    pub(crate) async fn revoke(&self, state: &AppState) -> Result<(), String> {
        let mut tx = state.store.pool.begin().await.map_err(storage)?;
        sqlx::query("UPDATE mcp_tokens SET revoked_at=? WHERE id IN (SELECT token_id FROM mcp_token_targets WHERE instance_id=? AND auth_database=? AND username=?) AND revoked_at IS NULL")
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
        self.evict_pool(state).await;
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
    sqlx::query("UPDATE mcp_tokens SET revoked_at=? WHERE id IN (SELECT token_id FROM mcp_token_targets WHERE instance_id=?) AND revoked_at IS NULL")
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

#[derive(Clone, PartialEq, Eq, FromRow)]
struct Token {
    id: String,
    token_hash: String,
    recipient: String,
    created_at: i64,
    expires_at: i64,
    revoked_at: Option<i64>,
}

#[derive(Clone, PartialEq, Eq, FromRow)]
pub(crate) struct Target {
    pub(crate) id: String,
    pub(crate) token_id: String,
    pub(crate) engine: String,
    pub(crate) instance_id: String,
    pub(crate) database_name: String,
    pub(crate) auth_database: String,
    pub(crate) username: String,
}

impl Target {
    pub(crate) fn binding(&self) -> Binding {
        Binding::new(&self.instance_id, &self.auth_database, &self.username)
    }

    fn identity(&self) -> (Binding, String) {
        (self.binding(), self.database_name.clone())
    }
}

#[derive(Clone, Serialize, ToSchema)]
struct TargetView {
    id: String,
    engine: String,
    instance_id: String,
    database: String,
    auth_database: String,
    username: String,
}

impl From<&Target> for TargetView {
    fn from(target: &Target) -> Self {
        Self {
            id: target.id.clone(),
            engine: target.engine.clone(),
            instance_id: target.instance_id.clone(),
            database: target.database_name.clone(),
            auth_database: target.auth_database.clone(),
            username: target.username.clone(),
        }
    }
}

#[derive(Clone, Serialize, ToSchema)]
struct TokenView {
    id: String,
    recipient: String,
    created_at: i64,
    expires_at: i64,
    revoked_at: Option<i64>,
    targets: Vec<TargetView>,
}

#[derive(Deserialize, ToSchema)]
struct IssueToken {
    recipient: String,
    targets: Vec<IssueTarget>,
    expires_at: Option<i64>,
}

#[derive(Deserialize, ToSchema)]
struct IssueTarget {
    instance_id: String,
    database: String,
    auth_database: String,
    username: String,
    password: Option<String>,
}

#[derive(Deserialize, ToSchema)]
struct EditToken {
    targets: Vec<IssueTarget>,
}

#[derive(Serialize, ToSchema)]
struct IssuedToken {
    token: TokenView,
    secret: String,
}

#[derive(OpenApi)]
#[openapi(
    paths(
        list_tokens,
        issue_token,
        edit_token,
        regenerate_token,
        delete_token,
        revoke_token
    ),
    components(schemas(TokenView, TargetView, IssueTarget, IssueToken, EditToken, IssuedToken))
)]
pub(crate) struct McpApi;

pub(crate) fn admin_router() -> Router<AppState> {
    Router::new()
        .route("/mcp/tokens", get(list_tokens).post(issue_token))
        .route(
            "/mcp/tokens/{id}",
            axum::routing::put(edit_token).delete(delete_token),
        )
        .route("/mcp/tokens/{id}/regenerate", post(regenerate_token))
        .route("/mcp/tokens/{id}/revoke", post(revoke_token))
}

async fn load_targets(store: &Store, token_id: &str) -> Result<Vec<Target>, String> {
    sqlx::query_as(
        "SELECT id,token_id,engine,instance_id,database_name,auth_database,username FROM mcp_token_targets WHERE token_id=? ORDER BY id",
    )
    .bind(token_id)
    .fetch_all(&store.pool)
    .await
    .map_err(storage)
}

fn token_view(token: &Token, targets: Vec<Target>) -> TokenView {
    TokenView {
        id: token.id.clone(),
        recipient: token.recipient.clone(),
        created_at: token.created_at,
        expires_at: token.expires_at,
        revoked_at: token.revoked_at,
        targets: targets.iter().map(TargetView::from).collect(),
    }
}

#[utoipa::path(get,path="/api/v1/mcp/tokens",responses((status=200,body=Vec<TokenView>)))]
async fn list_tokens(State(state): State<AppState>) -> ApiResult<Json<Vec<TokenView>>> {
    let _guard = state.mcp.changes.read().await;
    let tokens: Vec<Token> = sqlx::query_as(&format!(
        "SELECT {TOKEN_COLUMNS} FROM mcp_tokens ORDER BY created_at DESC, id"
    ))
    .fetch_all(&state.store.pool)
    .await
    .map_err(storage)?;
    let mut views = Vec::with_capacity(tokens.len());
    for token in tokens {
        views.push(token_view(
            &token,
            load_targets(&state.store, &token.id).await?,
        ));
    }
    Ok(Json(views))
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
        || input.targets.is_empty()
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "Provide a recipient, at least one database target, and a future expiry".into(),
        ));
    }
    let secret = format!("{TOKEN_PREFIX}{}", random_token());
    let token = Token {
        id: Uuid::new_v4().to_string(),
        token_hash: hash(&secret),
        recipient,
        created_at,
        expires_at,
        revoked_at: None,
    };
    let (targets, supplied, validations) =
        prepare_targets(&state, &token.id, input.targets, &[]).await?;
    let _guard = state.mcp.changes.write().await;
    check_validations(&state.store, &validations).await?;
    if token.expires_at <= now() {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "Token expired during validation. Select a new expiry".into(),
        ));
    }
    let mut tx = state.store.pool.begin().await.map_err(storage)?;
    sqlx::query(
        "INSERT INTO mcp_tokens(id,token_hash,recipient,created_at,expires_at) VALUES(?,?,?,?,?)",
    )
    .bind(&token.id)
    .bind(&token.token_hash)
    .bind(&token.recipient)
    .bind(token.created_at)
    .bind(token.expires_at)
    .execute(&mut *tx)
    .await
    .map_err(storage)?;
    save_targets(&state.store, &mut tx, &targets, &supplied).await?;
    tx.commit().await.map_err(storage)?;
    invalidate_password_pools(&state, &supplied).await;
    audit(&state, &token, "issue", None, "ok").await;
    Ok((
        StatusCode::CREATED,
        Json(IssuedToken {
            token: token_view(&token, targets),
            secret,
        }),
    ))
}

async fn prepare_targets(
    state: &AppState,
    token_id: &str,
    input: Vec<IssueTarget>,
    previous: &[Target],
) -> ApiResult<(Vec<Target>, SuppliedPasswords, Vec<ValidatedTarget>)> {
    if input.is_empty() {
        return Err("Select at least one database target".to_owned().into());
    }
    let existing: HashMap<_, _> = previous
        .iter()
        .map(|target| (target.identity(), target))
        .collect();
    let mut seen = HashSet::new();
    let mut pending = Vec::with_capacity(input.len());
    let mut supplied = SuppliedPasswords::new();
    for target in input {
        if [&target.database, &target.auth_database, &target.username]
            .iter()
            .any(|value| value.trim().is_empty() || value.contains('\0'))
        {
            return Err(
                "Every target needs a database, authentication database, and username"
                    .to_owned()
                    .into(),
            );
        }
        let binding = Binding::new(&target.instance_id, &target.auth_database, &target.username);
        let identity = (binding.clone(), target.database.clone());
        if !seen.insert(identity.clone()) {
            return Err("Each target must be unique".to_owned().into());
        }
        if let Some(password) = target
            .password
            .filter(|value| !value.is_empty())
            .map(Zeroizing::new)
        {
            if supplied
                .get(&binding)
                .is_some_and(|previous| previous != &password)
            {
                return Err("Targets that share an account must use the same password"
                    .to_owned()
                    .into());
            }
            supplied.insert(binding, password);
        }
        if let Some(target) = existing.get(&identity) {
            pending.push(((*target).clone(), false));
        } else {
            let cfg = state.store.config(&target.instance_id).await?;
            let engine = engine_name(&cfg.engine);
            if engine == "mongodb" && target.auth_database == "$external" {
                return Err("Select a SCRAM account".to_owned().into());
            }
            pending.push((
                Target {
                    id: Uuid::new_v4().to_string(),
                    token_id: token_id.to_owned(),
                    engine: engine.into(),
                    instance_id: target.instance_id,
                    database_name: target.database,
                    auth_database: target.auth_database,
                    username: target.username,
                },
                true,
            ));
        }
    }
    let mut targets = Vec::with_capacity(pending.len());
    let mut validations = Vec::new();
    for (target, is_new) in pending {
        let binding = target.binding();
        let password = supplied.get(&binding);
        if is_new || password.is_some() {
            validations.push(validate_target(state, &target, password).await?);
        }
        targets.push(target);
    }
    Ok((targets, supplied, validations))
}

struct ValidatedTarget {
    binding: Binding,
    connection_revision: Vec<u8>,
    credential_revision: Option<String>,
    account_changed: Arc<AtomicBool>,
}

fn enrollment_conflict() -> ApiError {
    ApiError(
        StatusCode::CONFLICT,
        "The connection, database account, or token changed during validation. Refresh and retry"
            .into(),
    )
}

// Called with the changes write lock before committing enrollment.
async fn check_validations(store: &Store, targets: &[ValidatedTarget]) -> ApiResult<()> {
    for target in targets {
        if target.account_changed.load(Ordering::Relaxed)
            || store
                .connection_revision(&target.binding.instance_id)
                .await?
                != target.connection_revision
            || target.binding.revision(store).await? != target.credential_revision
        {
            return Err(enrollment_conflict());
        }
    }
    Ok(())
}

async fn validate_target(
    state: &AppState,
    target: &Target,
    supplied: Option<&Zeroizing<String>>,
) -> ApiResult<ValidatedTarget> {
    let binding = target.binding();
    let (cfg, validation, stored) = {
        let _guard = state.mcp.changes.read().await;
        let (cfg, connection_revision) = state
            .store
            .config_with_revision(&target.instance_id)
            .await?;
        if engine_name(&cfg.engine) != target.engine {
            return Err("Instance engine changed".to_owned().into());
        }
        let (stored, credential_revision) = if supplied.is_some() {
            (None, binding.revision(&state.store).await?)
        } else {
            match binding.password(&state.store).await? {
                Some((password, revision)) => (Some(password), Some(revision)),
                None => (None, None),
            }
        };
        let validation = ValidatedTarget {
            binding: binding.clone(),
            connection_revision,
            credential_revision,
            account_changed: state.mcp.enrollment_guard(&target.instance_id).await,
        };
        (cfg, validation, stored)
    };
    let password = supplied.or(stored.as_ref()).ok_or_else(|| {
        ApiError(
            StatusCode::CONFLICT,
            format!(
                "Enter the current password for {} on {}",
                target.username, cfg.name
            ),
        )
    })?;
    if target.engine == "mongodb" {
        let entry = state
            .provider
            .connect_as(
                &cfg,
                Some((&binding.username, &binding.auth_database, password)),
            )
            .await?;
        tools::validate_database(&entry.client, &target.database_name).await?;
    } else {
        sql::run(
            cfg,
            &binding,
            password,
            &target.database_name,
            "connect",
            &Default::default(),
        )
        .await?;
    }
    Ok(validation)
}

async fn save_targets(
    store: &Store,
    tx: &mut SqliteConnection,
    targets: &[Target],
    supplied: &SuppliedPasswords,
) -> Result<(), String> {
    for (binding, password) in supplied {
        binding.save_on(store, tx, password).await?;
    }
    for target in targets {
        sqlx::query("INSERT INTO mcp_token_targets(id,token_id,engine,instance_id,database_name,auth_database,username) VALUES(?,?,?,?,?,?,?)")
            .bind(&target.id)
            .bind(&target.token_id)
            .bind(&target.engine)
            .bind(&target.instance_id)
            .bind(&target.database_name)
            .bind(&target.auth_database)
            .bind(&target.username)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
    }
    Ok(())
}

async fn invalidate_password_pools(state: &AppState, supplied: &SuppliedPasswords) {
    state
        .mcp
        .pools
        .lock()
        .await
        .retain(|binding, _| !supplied.contains_key(binding));
}

fn engine_name(engine: &DatabaseEngine) -> &'static str {
    match engine {
        DatabaseEngine::Mongodb => "mongodb",
        DatabaseEngine::Clickhouse => "clickhouse",
        DatabaseEngine::Postgresql => "postgresql",
    }
}

async fn find_token(store: &Store, id: &str) -> ApiResult<Token> {
    sqlx::query_as(&format!(
        "SELECT {TOKEN_COLUMNS} FROM mcp_tokens WHERE id=?"
    ))
    .bind(id)
    .fetch_optional(&store.pool)
    .await
    .map_err(storage)?
    .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "MCP token not found".into()))
}

#[utoipa::path(put,path="/api/v1/mcp/tokens/{id}",params(("id"=String,Path)),request_body=EditToken,responses((status=200,body=TokenView)))]
async fn edit_token(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<EditToken>,
) -> ApiResult<Json<TokenView>> {
    let (token, previous) = {
        let _guard = state.mcp.changes.read().await;
        (
            find_token(&state.store, &id).await?,
            load_targets(&state.store, &id).await?,
        )
    };
    let (targets, supplied, validations) =
        prepare_targets(&state, &id, input.targets, &previous).await?;
    let _guard = state.mcp.changes.write().await;
    if find_token(&state.store, &id).await? != token
        || load_targets(&state.store, &id).await? != previous
    {
        return Err(enrollment_conflict());
    }
    check_validations(&state.store, &validations).await?;
    let mut tx = state.store.pool.begin().await.map_err(storage)?;
    sqlx::query("DELETE FROM mcp_token_targets WHERE token_id=?")
        .bind(&id)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
    save_targets(&state.store, &mut tx, &targets, &supplied).await?;
    tx.commit().await.map_err(storage)?;
    invalidate_password_pools(&state, &supplied).await;
    let retained: HashSet<_> = targets.iter().map(|target| &target.id).collect();
    if previous.iter().any(|target| !retained.contains(&target.id)) {
        clear_exports(&state, &id);
        state
            .mcp
            .disconnected
            .lock()
            .await
            .retain(|(token, target), _| token != &id || retained.contains(target));
    }
    audit(&state, &token, "edit", None, "ok").await;
    Ok(Json(token_view(&token, targets)))
}

#[utoipa::path(post,path="/api/v1/mcp/tokens/{id}/regenerate",params(("id"=String,Path)),responses((status=200,body=IssuedToken)))]
async fn regenerate_token(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<IssuedToken>> {
    let (mut token, targets) = {
        let _guard = state.mcp.changes.read().await;
        (
            find_token(&state.store, &id).await?,
            load_targets(&state.store, &id).await?,
        )
    };
    if targets.is_empty() {
        return Err(
            "Select at least one database target before regenerating this token"
                .to_owned()
                .into(),
        );
    }
    let needs_validation = token.revoked_at.is_some() || token.expires_at <= now();
    let mut validations = Vec::new();
    if needs_validation {
        for target in &targets {
            validations.push(validate_target(&state, target, None).await?);
        }
    }
    let _guard = state.mcp.changes.write().await;
    if find_token(&state.store, &id).await? != token
        || load_targets(&state.store, &id).await? != targets
    {
        return Err(enrollment_conflict());
    }
    check_validations(&state.store, &validations).await?;
    let rotated_at = now();
    if !needs_validation && token.expires_at <= rotated_at {
        return Err(enrollment_conflict());
    }
    if token.expires_at <= rotated_at {
        token.expires_at = rotated_at + (token.expires_at - token.created_at).clamp(1, 3650 * DAY);
        token.created_at = rotated_at;
    }
    let secret = format!("{TOKEN_PREFIX}{}", random_token());
    token.token_hash = hash(&secret);
    token.revoked_at = None;
    sqlx::query("UPDATE mcp_tokens SET token_hash=?, created_at=?, expires_at=?, revoked_at=NULL WHERE id=?")
        .bind(&token.token_hash)
        .bind(token.created_at)
        .bind(token.expires_at)
        .bind(&id)
        .execute(&state.store.pool)
        .await
        .map_err(storage)?;
    clear_token_runtime(&state, &id).await;
    audit(&state, &token, "regenerate", None, "ok").await;
    Ok(Json(IssuedToken {
        token: token_view(&token, targets),
        secret,
    }))
}

#[utoipa::path(delete,path="/api/v1/mcp/tokens/{id}",params(("id"=String,Path)),responses((status=204)))]
async fn delete_token(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    let _guard = state.mcp.changes.write().await;
    let token = find_token(&state.store, &id).await?;
    let mut tx = state.store.pool.begin().await.map_err(storage)?;
    sqlx::query("DELETE FROM mcp_token_targets WHERE token_id=?")
        .bind(&id)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
    sqlx::query("DELETE FROM mcp_tokens WHERE id=?")
        .bind(&id)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
    tx.commit().await.map_err(storage)?;
    clear_token_runtime(&state, &id).await;
    audit(&state, &token, "delete", None, "ok").await;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(post,path="/api/v1/mcp/tokens/{id}/revoke",params(("id"=String,Path)),responses((status=204)))]
async fn revoke_token(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    let _guard = state.mcp.changes.write().await;
    let token = find_token(&state.store, &id).await?;
    let changed =
        sqlx::query("UPDATE mcp_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL")
            .bind(now())
            .bind(&id)
            .execute(&state.store.pool)
            .await
            .map_err(storage)?;
    clear_token_runtime(&state, &id).await;
    if changed.rows_affected() != 0 {
        audit(&state, &token, "revoke", None, "ok").await;
    }
    Ok(StatusCode::NO_CONTENT)
}

fn clear_exports(state: &AppState, id: &str) {
    state
        .mcp
        .exports
        .lock()
        .expect("export storage lock")
        .retain(|_, export| export.token_id != id);
}

async fn clear_token_runtime(state: &AppState, id: &str) {
    clear_exports(state, id);
    state
        .mcp
        .disconnected
        .lock()
        .await
        .retain(|(token, _), _| token != id);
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

async fn audit(
    state: &AppState,
    token: &Token,
    action: &str,
    target: Option<&Target>,
    outcome: &str,
) {
    let action = target.map_or_else(
        || format!("mcp.{action}:{}", token.id),
        |target| format!("mcp.{action}:{}:{}", token.id, target.id),
    );
    state
        .store
        .audit(
            &action,
            target.map_or("", |target| &target.instance_id),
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
    state.mcp.account_changing(id).await;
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
        sqlx::query("UPDATE mcp_tokens SET revoked_at=? WHERE id IN (SELECT token_id FROM mcp_token_targets WHERE instance_id=? AND username=?) AND revoked_at IS NULL").bind(now()).bind(id).bind(user).execute(&mut *tx).await.map_err(storage)?;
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
