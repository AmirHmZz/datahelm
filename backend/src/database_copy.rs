//! Destructive, best-effort logical copies. Only job metadata is persisted.
use crate::{
    AppState,
    auth::{ApiError, ApiResult},
    model::DatabaseEngine,
    provider,
    store::Store,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::get,
};
use futures_util::TryStreamExt;
use mongodb::{
    Client,
    bson::{Bson, Document, RawDocumentBuf, doc},
    options::ReadPreference,
};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, time::Duration};
use utoipa::{OpenApi, ToSchema};

const BATCH_BYTES: usize = 8 * 1024 * 1024;
const BATCH_DOCUMENTS: usize = 500;
const METADATA_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Deserialize, Serialize, ToSchema)]
pub struct CopyRequest {
    pub source_connection_id: String,
    pub source_database: String,
    pub destination_connection_id: String,
    pub destination_database: String,
    pub confirmation: String,
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CopyStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Interrupted,
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
pub struct CopyJob {
    pub id: String,
    pub source_connection_id: String,
    pub source_connection_name: String,
    pub source_database: String,
    pub destination_connection_id: String,
    pub destination_connection_name: String,
    pub destination_database: String,
    pub status: CopyStatus,
    pub phase: String,
    pub current_collection: Option<String>,
    /// Decimal string to retain integer precision in browsers.
    pub documents_copied: String,
    pub collections_completed: u32,
    pub collections_total: u32,
    /// Set durably before issuing dropDatabase; a timeout leaves its outcome uncertain.
    pub destination_drop_started: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub finished_at: Option<i64>,
    pub error: Option<String>,
}

#[derive(OpenApi)]
#[openapi(
    paths(start, list, status),
    components(schemas(CopyRequest, CopyJob, CopyStatus))
)]
pub struct CopyApi;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/database-copies", get(list).post(start))
        .route("/database-copies/{id}", get(status))
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn status_name(s: &CopyStatus) -> &'static str {
    match s {
        CopyStatus::Queued => "queued",
        CopyStatus::Running => "running",
        CopyStatus::Succeeded => "succeeded",
        CopyStatus::Failed => "failed",
        CopyStatus::Interrupted => "interrupted",
    }
}
fn validate_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 63
        || name
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || "/\\.\"$*<>:|?".contains(c))
    {
        return Err(
            "Use a database name of 1–63 bytes without whitespace or reserved characters".into(),
        );
    }
    if ["admin", "config", "local"].contains(&name.to_ascii_lowercase().as_str()) {
        return Err("System databases cannot be copied or replaced".into());
    }
    Ok(())
}

pub async fn ensure_connection_idle(store: &Store, id: &str) -> ApiResult<()> {
    let active: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM database_copies WHERE status IN ('queued','running') AND (source_id=? OR destination_id=?))")
        .bind(id).bind(id).fetch_one(&store.pool).await.map_err(|_| "Cannot check active copies".to_string())?;
    if active {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "This connection is in use by a database copy".into(),
        ));
    }
    Ok(())
}

async fn save(store: &Store, job: &mut CopyJob) -> Result<(), String> {
    job.updated_at = now();
    let payload = serde_json::to_string(job).map_err(|_| "Cannot encode copy status")?;
    sqlx::query("UPDATE database_copies SET status=?,payload=? WHERE id=?")
        .bind(status_name(&job.status))
        .bind(payload)
        .bind(&job.id)
        .execute(&store.pool)
        .await
        .map_err(|_| "Cannot persist copy status".to_string())?;
    Ok(())
}

pub async fn interrupt_unfinished(store: &Store) -> Result<(), String> {
    let mut tx = store
        .pool
        .begin()
        .await
        .map_err(|_| "Cannot recover copy status")?;
    sqlx::query("INSERT INTO audit(timestamp,action,connection_id,outcome) SELECT ?,'database.copy',destination_id,'interrupted' FROM database_copies WHERE status IN ('queued','running')")
        .bind(now()).execute(&mut *tx).await.map_err(|_| "Cannot audit interrupted copies")?;
    sqlx::query("UPDATE database_copies SET status='interrupted',payload=json_set(payload,'$.status','interrupted','$.phase','interrupted','$.updated_at',?,'$.finished_at',?,'$.error','Application restarted; copy was interrupted. Destination may be incomplete. Start a new copy explicitly.') WHERE status IN ('queued','running')")
        .bind(now()).bind(now()).execute(&mut *tx).await.map_err(|_| "Cannot recover interrupted copies")?;
    tx.commit()
        .await
        .map_err(|_| "Cannot recover copy status".into())
}

#[utoipa::path(get,path="/api/v1/database-copies",responses((status=200,body=Vec<CopyJob>)))]
async fn list(State(s): State<AppState>) -> ApiResult<Json<Vec<CopyJob>>> {
    let payloads: Vec<String> = sqlx::query_scalar(
        "SELECT payload FROM database_copies ORDER BY created_at DESC,rowid DESC LIMIT 20",
    )
    .fetch_all(&s.store.pool)
    .await
    .map_err(|_| "Cannot load copies".to_string())?;
    Ok(Json(
        payloads
            .iter()
            .map(|p| serde_json::from_str(p).map_err(|_| "Invalid copy record".to_string()))
            .collect::<Result<_, _>>()?,
    ))
}

#[utoipa::path(get,path="/api/v1/database-copies/{id}",params(("id"=String,Path)),responses((status=200,body=CopyJob),(status=404)))]
async fn status(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<CopyJob>> {
    Ok(Json(load(&s.store, &id).await?))
}
async fn load(store: &Store, id: &str) -> ApiResult<CopyJob> {
    let payload: String = sqlx::query_scalar("SELECT payload FROM database_copies WHERE id=?")
        .bind(id)
        .fetch_optional(&store.pool)
        .await
        .map_err(|_| "Cannot load copy".to_string())?
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "Copy not found".into()))?;
    Ok(serde_json::from_str(&payload).map_err(|_| "Invalid copy record".to_string())?)
}

#[utoipa::path(post,path="/api/v1/database-copies",request_body=CopyRequest,responses((status=202,body=CopyJob),(status=409)))]
async fn start(
    State(s): State<AppState>,
    Json(input): Json<CopyRequest>,
) -> ApiResult<(StatusCode, Json<CopyJob>)> {
    validate_name(&input.source_database)?;
    validate_name(&input.destination_database)?;
    if input.confirmation != input.destination_database {
        return Err("Type the destination database name to confirm replacement"
            .to_string()
            .into());
    }
    if input.source_connection_id == input.destination_connection_id
        && input
            .source_database
            .eq_ignore_ascii_case(&input.destination_database)
    {
        return Err("Source and destination must be different databases"
            .to_string()
            .into());
    }
    let _gate = s.provider.copy_gate.lock().await;
    let source = s.store.config(&input.source_connection_id).await?;
    let destination = s.store.config(&input.destination_connection_id).await?;
    if source.engine != DatabaseEngine::Mongodb || destination.engine != DatabaseEngine::Mongodb {
        return Err("Database copies require two MongoDB connections"
            .to_string()
            .into());
    }
    let job = CopyJob {
        id: uuid::Uuid::new_v4().to_string(),
        source_connection_id: input.source_connection_id,
        source_connection_name: source.name,
        source_database: input.source_database,
        destination_connection_id: input.destination_connection_id,
        destination_connection_name: destination.name,
        destination_database: input.destination_database,
        status: CopyStatus::Queued,
        phase: "queued".into(),
        current_collection: None,
        documents_copied: "0".into(),
        collections_completed: 0,
        collections_total: 0,
        destination_drop_started: false,
        created_at: now(),
        updated_at: now(),
        finished_at: None,
        error: None,
    };
    let payload = serde_json::to_string(&job).map_err(|_| "Cannot encode copy".to_string())?;
    let result = sqlx::query("INSERT INTO database_copies(id,source_id,destination_id,status,created_at,payload) VALUES(?,?,?,'queued',?,?)")
        .bind(&job.id).bind(&job.source_connection_id).bind(&job.destination_connection_id).bind(job.created_at).bind(payload)
        .execute(&s.store.pool).await;
    if let Err(e) = result {
        return Err(
            if e.as_database_error()
                .is_some_and(|e| e.is_unique_violation())
            {
                ApiError(
                    StatusCode::CONFLICT,
                    "Another database copy is already active".into(),
                )
            } else {
                ApiError(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Cannot start database copy".into(),
                )
            },
        );
    }
    s.store
        .audit(
            "database.copy.start",
            &job.destination_connection_id,
            "queued",
        )
        .await;
    let response = job.clone();
    let state = s.clone();
    tokio::spawn(async move {
        let worker_state = state.clone();
        let fallback_id = job.id.clone();
        let outcome = tokio::spawn(async move {
            let mut job = job;
            let result = execute(&worker_state, &mut job).await;
            (job, result)
        })
        .await;
        let (mut job, result) = match outcome {
            Ok(result) => result,
            Err(_) => match load(&state.store, &fallback_id).await {
                Ok(job) => (
                    job,
                    Err("Copy worker stopped unexpectedly; destination may be incomplete".into()),
                ),
                Err(_) => {
                    tracing::error!("Cannot recover database copy worker status");
                    return;
                }
            },
        };
        job.status = if result.is_ok() {
            CopyStatus::Succeeded
        } else {
            CopyStatus::Failed
        };
        if result.is_ok() {
            job.phase = "completed".into();
        }
        job.error = result.err();
        job.finished_at = Some(now());
        if save(&state.store, &mut job).await.is_err() {
            tracing::error!("Cannot persist terminal database copy status");
        }
        state
            .store
            .audit(
                "database.copy",
                &job.destination_connection_id,
                status_name(&job.status),
            )
            .await;
    });
    Ok((StatusCode::ACCEPTED, Json(response)))
}

// Copy clients share the retained entries' TLS files and SSH tunnels but disable automatic
// retries. Primary reads also prevent stale alias/UUID checks from secondary reads.
fn copy_client(entry: &provider::Entry) -> Result<Client, String> {
    let mut options = entry.options.clone();
    options.retry_writes = Some(false);
    options.retry_reads = Some(false);
    options.selection_criteria = Some(ReadPreference::Primary.into());
    options.write_concern = Some(mongodb::options::WriteConcern::majority());
    Client::with_options(options).map_err(copy_error)
}
fn copy_error(e: mongodb::error::Error) -> String {
    // Never expose server messages: duplicate-key and validation errors can contain documents.
    if let mongodb::error::ErrorKind::Command(c) = e.kind.as_ref() {
        if c.code == 11000 {
            return "Copy failed because duplicate keys were encountered".into();
        }
    }
    provider::error(e)
}
async fn command(client: &Client, db: &str, command: Document) -> Result<Document, String> {
    let result = tokio::time::timeout(
        Duration::from_secs(1800),
        client.database(db).run_command(command),
    )
    .await
    .map_err(|_| "MongoDB copy command timed out; its outcome may be uncertain".to_string())?
    .map_err(copy_error)?;
    if result.contains_key("writeConcernError")
        || result.get_array("writeErrors").is_ok_and(|a| !a.is_empty())
    {
        return Err("MongoDB did not acknowledge the copy command successfully; destination may be incomplete".into());
    }
    Ok(result)
}
async fn metadata(client: &Client, db: &str, cmd: Document) -> Result<Vec<Document>, String> {
    let mut cursor = tokio::time::timeout(
        Duration::from_secs(120),
        client.database(db).run_cursor_command(cmd),
    )
    .await
    .map_err(|_| "Copy metadata request timed out".to_string())?
    .map_err(copy_error)?;
    let mut output = Vec::new();
    let mut bytes = 0;
    while let Some(d) = tokio::time::timeout(Duration::from_secs(120), cursor.try_next())
        .await
        .map_err(|_| "Copy metadata request timed out".to_string())?
        .map_err(copy_error)?
    {
        bytes += mongodb::bson::to_vec(&d)
            .map_err(|_| "Invalid copy metadata")?
            .len();
        if bytes > METADATA_BYTES {
            return Err("Copy metadata exceeds the 16 MiB supported limit".into());
        }
        output.push(d);
    }
    Ok(output)
}
async fn catalog(client: &Client, db: &str) -> Result<Vec<Document>, String> {
    let mut specs = metadata(
        client,
        db,
        doc! {"listCollections":1, "nameOnly":false, "cursor":{"batchSize":100}},
    )
    .await?;
    specs.sort_by(|a, b| {
        a.get_str("name")
            .unwrap_or("")
            .cmp(b.get_str("name").unwrap_or(""))
    });
    Ok(specs)
}

struct CollectionPlan {
    name: String,
    options: Document,
    id_index: Option<Document>,
    indexes: Vec<Document>,
    view: bool,
}

fn normalize_timeseries(options: &mut Document, destination_major: i32) -> Result<(), String> {
    let Some(value) = options.get_mut("timeseries") else {
        return Ok(());
    };
    let timeseries = value
        .as_document_mut()
        .ok_or("Invalid time-series options")?;
    let allowed = [
        "timeField",
        "metaField",
        "granularity",
        "bucketMaxSpanSeconds",
        "bucketRoundingSeconds",
        "fixedBucketing",
    ];
    if timeseries.keys().any(|k| !allowed.contains(&k.as_str())) {
        return Err(
            "Source has unsupported time-series settings; destination was not replaced".into(),
        );
    }
    if timeseries
        .get("fixedBucketing")
        .is_some_and(|v| !matches!(v, Bson::Boolean(_)))
    {
        return Err("Invalid time-series fixed-bucketing setting".into());
    }
    // MongoDB 9 adds this physical bucket-catalog flag and defaults it to true.
    // Logical copies regenerate buckets: keep the portable time/meta/granularity/span/
    // rounding settings on 8, and explicitly preserve legacy behavior when copying to 9.
    if destination_major < 9 {
        timeseries.remove("fixedBucketing");
    } else if !timeseries.contains_key("fixedBucketing") {
        timeseries.insert("fixedBucketing", false);
    }
    Ok(())
}

fn collection_plan(spec: &Document) -> Result<Option<CollectionPlan>, String> {
    let name = spec
        .get_str("name")
        .map_err(|_| "Invalid source collection metadata")?
        .to_string();
    if name.starts_with("system.") {
        return Ok(None);
    }
    let kind = spec
        .get_str("type")
        .map_err(|_| "Missing collection type")?;
    if !["collection", "timeseries", "view"].contains(&kind) {
        return Err("Unsupported source collection type".into());
    }
    let options = spec
        .get_document("options")
        .map_err(|_| "Missing collection options")?
        .clone();
    let allowed = [
        "capped",
        "size",
        "max",
        "storageEngine",
        "validator",
        "validationLevel",
        "validationAction",
        "viewOn",
        "pipeline",
        "collation",
        "indexOptionDefaults",
        "timeseries",
        "expireAfterSeconds",
        "changeStreamPreAndPostImages",
        "clusteredIndex",
        "recordIdsReplicated",
    ];
    if options.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err(
            "Source has encrypted or unsupported collection settings; destination was not replaced"
                .into(),
        );
    }
    let mut id_index = spec.get_document("idIndex").ok().cloned();
    if let Some(index) = &mut id_index {
        index.remove("ns");
    }
    // Clustered primary indexes are created by clusteredIndex, not idIndex/createIndexes.
    if options.contains_key("clusteredIndex") {
        id_index = None;
    }
    Ok(Some(CollectionPlan {
        name,
        options,
        id_index,
        indexes: Vec::new(),
        view: kind == "view",
    }))
}
fn index_plan(mut index: Document) -> Result<Option<Document>, String> {
    if index.get_str("name").ok() == Some("_id_") || index.get_bool("clustered").unwrap_or(false) {
        return Ok(None);
    }
    let allowed = [
        "v",
        "key",
        "name",
        "ns",
        "background",
        "unique",
        "sparse",
        "storageEngine",
        "expireAfterSeconds",
        "default_language",
        "language_override",
        "textIndexVersion",
        "weights",
        "2dsphereIndexVersion",
        "bits",
        "min",
        "max",
        "bucketSize",
        "partialFilterExpression",
        "collation",
        "wildcardProjection",
        "hidden",
    ];
    if index.keys().any(|k| !allowed.contains(&k.as_str())) {
        return Err("Source has unsupported index settings; destination was not replaced".into());
    }
    index.remove("ns");
    index.remove("background");
    // listIndexes exposes internal text keys, which createIndexes cannot accept verbatim.
    let keys = index
        .get_document("key")
        .map_err(|_| "Missing index keys")?
        .clone();
    if keys.contains_key("_fts") {
        let weights = index
            .get_document("weights")
            .map_err(|_| "Missing text index weights")?;
        let mut restored = Document::new();
        for (key, value) in keys {
            if key == "_fts" {
                for field in weights.keys() {
                    restored.insert(field, "text");
                }
            } else if key != "_ftsx" {
                restored.insert(key, value);
            }
        }
        index.insert("key", restored);
    }
    Ok(Some(index))
}

fn uuids(specs: &[Document]) -> HashSet<Vec<u8>> {
    specs
        .iter()
        .filter_map(|d| d.get_document("info").ok()?.get("uuid"))
        .filter_map(|u| match u {
            Bson::Binary(b) => Some(b.bytes.clone()),
            _ => None,
        })
        .collect()
}
fn check_identity(source: &[Document], destination: &[Document]) -> Result<(), String> {
    let source = uuids(source);
    let destination_uuids = uuids(destination);
    if source.is_empty() || (!destination.is_empty() && destination_uuids.is_empty()) {
        return Err("Cannot safely establish source and destination database identity".into());
    }
    if !source.is_disjoint(&destination_uuids) {
        return Err("Source and destination refer to the same database or shared collection UUIDs; destination was not replaced".into());
    }
    Ok(())
}

fn permitted(auth: &Document, db: &str, collection: &str, action: &str) -> bool {
    if auth
        .get_array("authenticatedUsers")
        .is_ok_and(|a| a.is_empty())
    {
        return true;
    }
    auth.get_array("authenticatedUserPrivileges")
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Bson::as_document)
        .any(|p| {
            let Some(resource) = p.get_document("resource").ok() else {
                return false;
            };
            let resource_ok = resource.get_bool("anyResource").unwrap_or(false)
                || (resource
                    .get_str("db")
                    .is_ok_and(|d| d.is_empty() || d == db)
                    && resource.get_str("collection").is_ok_and(|c| {
                        c.is_empty() || (!collection.is_empty() && c == collection)
                    }));
            resource_ok
                && p.get_array("actions").is_ok_and(|a| {
                    a.iter()
                        .any(|a| a.as_str().is_some_and(|a| a == action || a == "anyAction"))
                })
        })
}
async fn check_privileges(
    client: &Client,
    db: &str,
    plans: &[CollectionPlan],
) -> Result<(), String> {
    let response = command(
        client,
        "admin",
        doc! {"connectionStatus":1,"showPrivileges":true},
    )
    .await?;
    let auth = response
        .get_document("authInfo")
        .map_err(|_| "Cannot establish destination permissions")?;
    let mut required = vec![("", "dropDatabase")];
    for p in plans {
        required.push((p.name.as_str(), "createCollection"));
        if p.view {
            // View pipelines can reference multiple namespaces; conservatively require
            // database-wide find instead of pretending createCollection alone suffices.
            required.push(("", "find"));
        } else {
            required.push((&p.name, "insert"));
            if !p.indexes.is_empty() {
                required.push((&p.name, "createIndex"));
            }
            if p.options.contains_key("validator") {
                required.push((&p.name, "bypassDocumentValidation"));
            }
        }
    }
    if required.iter().any(|(c, a)| !permitted(auth, db, c, a)) {
        return Err("MongoDB permission denied: destination needs dropDatabase, createCollection, insert, createIndex, find for views, and any applicable bypassDocumentValidation privileges".into());
    }
    Ok(())
}

fn order_views(mut plans: Vec<CollectionPlan>) -> Result<Vec<CollectionPlan>, String> {
    let mut ordered = Vec::new();
    let mut remaining: Vec<_> = plans
        .iter()
        .filter(|p| p.view)
        .map(|p| p.name.clone())
        .collect();
    ordered.extend(plans.extract_if(.., |p| !p.view));
    while !plans.is_empty() {
        let index = plans.iter().position(|p| {
            p.options
                .get_str("viewOn")
                .is_ok_and(|base| !remaining.iter().any(|n| n == base))
                && !pipeline_references_view(&Bson::Document(p.options.clone()), &remaining)
        });
        let Some(index) = index else {
            return Err("Source views contain a dependency cycle or invalid viewOn".into());
        };
        let plan = plans.remove(index);
        remaining.retain(|n| n != &plan.name);
        ordered.push(plan);
    }
    Ok(ordered)
}

fn pipeline_references_view(value: &Bson, views: &[String]) -> bool {
    match value {
        Bson::Document(d) => d.iter().any(|(key, value)| {
            let reference = match key.as_str() {
                "$lookup" | "$graphLookup" => {
                    value.as_document().and_then(|d| d.get_str("from").ok())
                }
                "$unionWith" => value
                    .as_str()
                    .or_else(|| value.as_document().and_then(|d| d.get_str("coll").ok())),
                _ => None,
            };
            reference.is_some_and(|name| views.iter().any(|v| v == name))
                || pipeline_references_view(value, views)
        }),
        Bson::Array(a) => a.iter().any(|v| pipeline_references_view(v, views)),
        _ => false,
    }
}

async fn phase(
    store: &Store,
    job: &mut CopyJob,
    phase: &str,
    collection: Option<&str>,
) -> Result<(), String> {
    job.phase = phase.into();
    job.current_collection = collection.map(str::to_owned);
    save(store, job).await
}
async fn execute(s: &AppState, job: &mut CopyJob) -> Result<(), String> {
    job.status = CopyStatus::Running;
    phase(&s.store, job, "preflight", None).await?;
    // Retain both entries until copying finishes, even if monitoring invalidates its cache.
    let source_entry = s
        .provider
        .entry(&s.store, &job.source_connection_id)
        .await?;
    let destination_entry = s
        .provider
        .entry(&s.store, &job.destination_connection_id)
        .await?;
    let source = copy_client(&source_entry)?;
    let destination = copy_client(&destination_entry)?;
    let destination_hello = command(&destination, "admin", doc! {"hello":1}).await?;
    let destination_build = command(&destination, "admin", doc! {"buildInfo":1}).await?;
    let destination_major = destination_build
        .get_array("versionArray")
        .ok()
        .and_then(|v| v.first())
        .and_then(Bson::as_i32)
        .ok_or("Cannot establish destination MongoDB version")?;
    let namespace_limit = if destination_hello.get_str("msg").ok() == Some("isdbgrid") {
        235
    } else {
        255
    };
    let source_specs = catalog(&source, &job.source_database).await?;
    if source_specs.is_empty() {
        return Err("Source database does not exist or has no collections".into());
    }
    let destination_specs = catalog(&destination, &job.destination_database).await?;
    check_identity(&source_specs, &destination_specs)?;
    let mut plans = Vec::new();
    let mut total_metadata = 0;
    for spec in &source_specs {
        if let Some(mut plan) = collection_plan(spec)? {
            normalize_timeseries(&mut plan.options, destination_major)?;
            if job.destination_database.len() + 1 + plan.name.len() > namespace_limit {
                return Err(
                    "A collection name exceeds the destination namespace length limit".into(),
                );
            }
            if !plan.view {
                let indexes = metadata(
                    &source,
                    &job.source_database,
                    doc! {"listIndexes":&plan.name,"cursor":{"batchSize":100}},
                )
                .await?;
                for index in indexes {
                    total_metadata += mongodb::bson::to_vec(&index)
                        .map_err(|_| "Invalid index metadata")?
                        .len();
                    if total_metadata > METADATA_BYTES {
                        return Err("Copy index metadata exceeds the 16 MiB supported limit".into());
                    }
                    if let Some(index) = index_plan(index)? {
                        plan.indexes.push(index);
                    }
                }
                // Test read access before destroying the destination, including empty collections.
                let collection = source
                    .database(&job.source_database)
                    .collection::<RawDocumentBuf>(&plan.name);
                let mut cursor = tokio::time::timeout(
                    Duration::from_secs(120),
                    collection.find(doc! {}).limit(1),
                )
                .await
                .map_err(|_| "Source read preflight timed out".to_string())?
                .map_err(copy_error)?;
                tokio::time::timeout(Duration::from_secs(120), cursor.try_next())
                    .await
                    .map_err(|_| "Source read preflight timed out".to_string())?
                    .map_err(copy_error)?;
            }
            plans.push(plan);
        }
    }
    if plans.is_empty() {
        return Err("Source has no supported user collections or views".into());
    }
    let plans = order_views(plans)?;
    check_privileges(&destination, &job.destination_database, &plans).await?;
    // Refuse a catalog changed during preflight, and repeat alias checks immediately before drop.
    let current_source = catalog(&source, &job.source_database).await?;
    if source_specs != current_source {
        return Err("Source collection metadata changed during preflight; start a new copy".into());
    }
    check_identity(
        &current_source,
        &catalog(&destination, &job.destination_database).await?,
    )?;
    job.collections_total = plans.len().try_into().map_err(|_| "Too many collections")?;
    job.destination_drop_started = true;
    phase(&s.store, job, "dropping_destination", None).await?;
    command(
        &destination,
        &job.destination_database,
        doc! {"dropDatabase":1,"writeConcern":{"w":"majority","wtimeout":60000}},
    )
    .await?;
    let mut copied = 0_u64;
    for plan in plans {
        phase(
            &s.store,
            job,
            if plan.view {
                "creating_views"
            } else {
                "creating_collection"
            },
            Some(&plan.name),
        )
        .await?;
        let mut create = doc! {"create":&plan.name};
        create.extend(plan.options.clone());
        if let Some(id_index) = &plan.id_index {
            create.insert("idIndex", id_index.clone());
        }
        create.insert("writeConcern", doc! {"w":"majority","wtimeout":60000});
        command(&destination, &job.destination_database, create).await?;
        if !plan.view {
            phase(&s.store, job, "copying_documents", Some(&plan.name)).await?;
            let from = source
                .database(&job.source_database)
                .collection::<RawDocumentBuf>(&plan.name);
            let to = destination
                .database(&job.destination_database)
                .collection::<RawDocumentBuf>(&plan.name);
            let mut find = from.find(doc! {}).batch_size(BATCH_DOCUMENTS as u32);
            // Only capped collections need insertion order preserved. $natural is not
            // a portable sort for logical time-series collections and mongos reads.
            if plan.options.get_bool("capped").unwrap_or(false) {
                find = find.sort(doc! {"$natural":1});
            }
            let mut cursor = tokio::time::timeout(Duration::from_secs(120), find)
                .await
                .map_err(|_| "Source read timed out".to_string())?
                .map_err(copy_error)?;
            let mut batch = Vec::new();
            let mut bytes = 0;
            while let Some(document) =
                tokio::time::timeout(Duration::from_secs(120), cursor.try_next())
                    .await
                    .map_err(|_| "Source read timed out".to_string())?
                    .map_err(copy_error)?
            {
                let size = document.as_bytes().len();
                if !batch.is_empty()
                    && (bytes + size > BATCH_BYTES || batch.len() >= BATCH_DOCUMENTS)
                {
                    insert_batch(
                        &s.store,
                        job,
                        &to,
                        std::mem::take(&mut batch),
                        plan.options.contains_key("validator"),
                        &mut copied,
                    )
                    .await?;
                    bytes = 0;
                }
                bytes += size;
                batch.push(document);
            }
            if !batch.is_empty() {
                insert_batch(
                    &s.store,
                    job,
                    &to,
                    batch,
                    plan.options.contains_key("validator"),
                    &mut copied,
                )
                .await?;
            }
            phase(&s.store, job, "creating_indexes", Some(&plan.name)).await?;
            // Build individually to keep command size bounded and make failures attributable.
            for index in plan.indexes {
                command(&destination, &job.destination_database, doc! {"createIndexes":&plan.name,"indexes":[index],"writeConcern":{"w":"majority","wtimeout":60000}}).await?;
            }
        }
        job.collections_completed += 1;
        save(&s.store, job).await?;
    }
    job.current_collection = None;
    Ok(())
}
async fn insert_batch(
    store: &Store,
    job: &mut CopyJob,
    collection: &mongodb::Collection<RawDocumentBuf>,
    batch: Vec<RawDocumentBuf>,
    bypass: bool,
    copied: &mut u64,
) -> Result<(), String> {
    let result = tokio::time::timeout(
        Duration::from_secs(120),
        collection
            .insert_many(batch)
            .ordered(true)
            .bypass_document_validation(bypass),
    )
    .await
    .map_err(|_| {
        "Destination insert timed out; some documents may have been written".to_string()
    })?;
    let result = match result {
        Ok(result) => result,
        Err(error) => {
            // Ordered write errors acknowledge the prefix before the first failing index.
            // A write-concern or network failure provides no such durability guarantee.
            if let mongodb::error::ErrorKind::InsertMany(failure) = error.kind.as_ref() {
                if failure.write_concern_error.is_none() {
                    if let Some(prefix) = failure
                        .write_errors
                        .as_ref()
                        .and_then(|errors| errors.iter().map(|e| e.index).min())
                    {
                        *copied += prefix as u64;
                        job.documents_copied = copied.to_string();
                        save(store, job).await?;
                    }
                }
            }
            return Err(copy_error(error));
        }
    };
    *copied += result.inserted_ids.len() as u64;
    job.documents_copied = copied.to_string();
    save(store, job).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn restart_interrupts_persisted_jobs_and_releases_connections() {
        use base64::Engine;
        let temp = tempfile::tempdir().unwrap();
        let url = format!("sqlite://{}", temp.path().join("copies.db").display());
        let key = base64::engine::general_purpose::STANDARD.encode([8; 32]);
        let store = Store::new(&url, crate::crypto::Vault::new(&key).unwrap())
            .await
            .unwrap();
        let job = CopyJob {
            id: "job".into(),
            source_connection_id: "a".into(),
            source_connection_name: "A".into(),
            source_database: "app".into(),
            destination_connection_id: "b".into(),
            destination_connection_name: "B".into(),
            destination_database: "app".into(),
            status: CopyStatus::Running,
            phase: "copying_documents".into(),
            current_collection: Some("events".into()),
            documents_copied: "500".into(),
            collections_total: 2,
            collections_completed: 1,
            destination_drop_started: true,
            created_at: now(),
            updated_at: now(),
            finished_at: None,
            error: None,
        };
        let payload = serde_json::to_string(&job).unwrap();
        sqlx::query("INSERT INTO database_copies VALUES('job','a','b','running',?,?)")
            .bind(now())
            .bind(&payload)
            .execute(&store.pool)
            .await
            .unwrap();
        assert_eq!(
            ensure_connection_idle(&store, "a").await.unwrap_err().0,
            StatusCode::CONFLICT
        );
        assert_eq!(
            ensure_connection_idle(&store, "b").await.unwrap_err().0,
            StatusCode::CONFLICT
        );
        ensure_connection_idle(&store, "other").await.unwrap();
        assert!(
            sqlx::query("INSERT INTO database_copies VALUES('another','x','y','queued',?,?)")
                .bind(now())
                .bind(&payload)
                .execute(&store.pool)
                .await
                .is_err()
        );
        store.pool.close().await;
        let store = Store::new(&url, crate::crypto::Vault::new(&key).unwrap())
            .await
            .unwrap();
        interrupt_unfinished(&store).await.unwrap();
        let recovered = load(&store, "job").await.unwrap();
        assert!(matches!(recovered.status, CopyStatus::Interrupted));
        assert!(recovered.destination_drop_started);
        assert_eq!(recovered.documents_copied, "500");
        assert!(recovered.finished_at.is_some());
        ensure_connection_idle(&store, "a").await.unwrap();
        let audits: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM audit WHERE outcome='interrupted'")
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(audits, 1);
        interrupt_unfinished(&store).await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM audit")
                .fetch_one(&store.pool)
                .await
                .unwrap(),
            1
        );
        store.pool.close().await;
    }
    #[test]
    fn names_and_identity_are_conservative() {
        for bad in [
            "", "Admin", "config", "local", "a.b", "a/b", "a b", "a\0b", "a?b",
        ] {
            assert!(validate_name(bad).is_err());
        }
        assert!(validate_name("app-production").is_ok());
        let spec = doc! {"info":{"uuid":Bson::Binary(mongodb::bson::Binary {subtype:mongodb::bson::spec::BinarySubtype::Uuid,bytes:vec![1;16]})}};
        assert!(check_identity(std::slice::from_ref(&spec), &[spec.clone()]).is_err());
        assert!(check_identity(&[spec], &[]).is_ok());
        assert!(check_identity(&[], &[]).is_err());
    }
    #[test]
    fn privileges_are_resource_scoped() {
        let auth = doc! {"authenticatedUsers":[{"user":"u"}],"authenticatedUserPrivileges":[{"resource":{"db":"other","collection":""},"actions":["anyAction"]}]};
        assert!(!permitted(&auth, "target", "events", "insert"));
        assert!(permitted(&auth, "other", "events", "insert"));
        let auth = doc! {"authenticatedUsers":[{"user":"u"}],"authenticatedUserPrivileges":[{"resource":{"db":"target","collection":"events"},"actions":["insert"]}]};
        assert!(permitted(&auth, "target", "events", "insert"));
        assert!(!permitted(&auth, "target", "", "dropDatabase"));
    }
    #[test]
    fn unsupported_metadata_is_not_silently_discarded() {
        assert!(
            collection_plan(
                &doc! {"name":"events","type":"collection","options":{"futureOption":true}}
            )
            .is_err()
        );
        assert!(
            collection_plan(
                &doc! {"name":"events","type":"collection","options":{"encryptedFields":{}}}
            )
            .is_err()
        );
        assert!(index_plan(doc! {"name":"i","key":{"a":1},"prepareUnique":true}).is_err());
        assert!(
            collection_plan(&doc! {"name":"system.views"})
                .unwrap()
                .is_none()
        );
    }
    #[test]
    fn time_series_metadata_is_portable_between_mongodb_versions() {
        let legacy = doc! {"timeseries":{"timeField":"ts","granularity":"seconds","bucketMaxSpanSeconds":3600}};
        let mut to_nine = legacy.clone();
        normalize_timeseries(&mut to_nine, 9).unwrap();
        assert_eq!(
            to_nine
                .get_document("timeseries")
                .unwrap()
                .get_bool("fixedBucketing"),
            Ok(false)
        );
        let mut modern = legacy.clone();
        modern
            .get_document_mut("timeseries")
            .unwrap()
            .insert("fixedBucketing", true);
        let mut to_eight = modern.clone();
        normalize_timeseries(&mut to_eight, 8).unwrap();
        assert_eq!(to_eight, legacy);
        normalize_timeseries(&mut modern, 9).unwrap();
        assert_eq!(
            modern
                .get_document("timeseries")
                .unwrap()
                .get_bool("fixedBucketing"),
            Ok(true)
        );
        let mut future = doc! {"timeseries":{"timeField":"ts","futureOption":true}};
        assert!(normalize_timeseries(&mut future, 8).is_err());
    }
    #[test]
    fn text_indexes_are_reconstructed() {
        let index = index_plan(doc! {"v":2,"key":{"prefix":1,"_fts":"text","_ftsx":1,"suffix":-1},"name":"search","weights":{"body":1,"title":2},"ns":"old.c"}).unwrap().unwrap();
        assert_eq!(
            index.get_document("key").unwrap(),
            &doc! {"prefix":1,"body":"text","title":"text","suffix":-1}
        );
        assert!(!index.contains_key("ns"));
    }
    #[test]
    fn views_are_ordered_and_cycles_fail() {
        let view = |name: &str, base: &str| {
            collection_plan(
                &doc! {"name":name,"type":"view","options":{"viewOn":base,"pipeline":[]}},
            )
            .unwrap()
            .unwrap()
        };
        let plans = order_views(vec![view("second", "first"), view("first", "events")]).unwrap();
        assert_eq!(
            plans.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
            ["first", "second"]
        );
        assert!(order_views(vec![view("a", "b"), view("b", "a")]).is_err());
        let mut lookup = view("lookup", "events");
        lookup.options.insert(
            "pipeline",
            vec![doc! {"$lookup":{"from":"first","as":"joined","pipeline":[]}}],
        );
        let ordered = order_views(vec![lookup, view("first", "events")]).unwrap();
        assert_eq!(ordered[0].name, "first");
    }
}
