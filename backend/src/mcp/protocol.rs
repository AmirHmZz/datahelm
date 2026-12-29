use super::{Export, Target, Token, audit, authenticate, engine_name, load_targets, now, tools};
use crate::AppState;
use axum::{
    Router,
    extract::{Request, State},
    http::{StatusCode, header, request::Parts},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use rmcp::{
    ErrorData, ServerHandler,
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
        ListResourceTemplatesResult, ListToolsResult, PaginatedRequestParams,
        ReadResourceRequestParams, ReadResourceResponse, ReadResourceResult, ResourceContents,
        ResourceTemplate, ServerCapabilities, ServerConfig,
    },
    service::{RequestContext, RoleServer},
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::RwLockReadGuard;
use uuid::Uuid;

const EXPORT_SCHEME: &str = "exported-data://";

struct ExportSlot<'a> {
    exports: &'a Mutex<HashMap<String, Export>>,
    id: String,
    published: bool,
}

impl<'a> ExportSlot<'a> {
    fn reserve(exports: &'a Mutex<HashMap<String, Export>>, token: &Token) -> Result<Self, String> {
        let mut entries = exports.lock().expect("export storage lock");
        entries.retain(|_, export| export.expires_at > now());
        if entries.len() >= 32
            || entries
                .values()
                .filter(|export| export.token_id == token.id)
                .count()
                >= 4
        {
            return Err("Export storage is full. Retry after an export expires.".into());
        }
        let id = Uuid::new_v4().to_string();
        entries.insert(
            id.clone(),
            Export {
                token_id: token.id.clone(),
                expires_at: token.expires_at,
                text: None,
            },
        );
        Ok(Self {
            exports,
            id,
            published: false,
        })
    }

    fn publish(&mut self, text: String, expires_at: i64) -> Result<(), String> {
        let mut entries = self.exports.lock().expect("export storage lock");
        let entry = entries
            .get_mut(&self.id)
            .ok_or("Export is no longer available")?;
        entry.text = Some(text);
        entry.expires_at = expires_at;
        self.published = true;
        Ok(())
    }
}

impl Drop for ExportSlot<'_> {
    fn drop(&mut self) {
        if !self.published {
            self.exports
                .lock()
                .expect("export storage lock")
                .remove(&self.id);
        }
    }
}

#[cfg(test)]
#[test]
fn export_capacity_includes_pending_slots_and_releases_abandoned_slots() {
    let exports = Mutex::new(HashMap::new());
    let token = Token {
        id: "fixture".into(),
        token_hash: String::new(),
        recipient: String::new(),
        created_at: now(),
        expires_at: now() + 60_000,
        revoked_at: None,
    };
    let mut slots: Vec<_> = (0..4)
        .map(|_| ExportSlot::reserve(&exports, &token).unwrap())
        .collect();
    assert!(ExportSlot::reserve(&exports, &token).is_err());
    drop(slots.pop());

    let mut completed = ExportSlot::reserve(&exports, &token).unwrap();
    completed.publish("[]".into(), token.expires_at).unwrap();
    drop(completed);
    assert!(ExportSlot::reserve(&exports, &token).is_err());
}

pub(crate) fn router(state: AppState) -> Router<AppState> {
    let mut hosts = vec!["localhost".to_owned(), "127.0.0.1".into(), "[::1]".into()];
    if let Ok(origin) = reqwest::Url::parse(&state.origin) {
        if let Some(host) = origin.host_str() {
            hosts.push(host.to_owned());
        }
    }
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .with_allowed_hosts(hosts)
        .with_allowed_origins([state.origin.clone()])
        .enforce_origin_validation()
        .with_max_request_body_bytes(2 * 1024 * 1024);
    let app = state.clone();
    let service = StreamableHttpService::new(
        move || Ok(DatabaseMcp(app.clone())),
        Arc::new(LocalSessionManager::default()),
        config,
    );
    Router::new()
        .route_service("/mcp", service)
        .route_layer(middleware::from_fn_with_state(state, bearer))
}

async fn bearer(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    // Strip the credential before passing HTTP parts to the SDK.
    let authorization = request.headers_mut().remove(header::AUTHORIZATION);
    let token = match authorization
        .as_ref()
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split_once(' '))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("Bearer"))
    {
        Some((_, secret)) => match authenticate(&state.store, secret).await {
            Ok(token) => token,
            Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
        },
        None => None,
    };
    let Some(token) = token else {
        return (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
        )
            .into_response();
    };
    request.extensions_mut().insert(token);
    next.run(request).await
}

struct DatabaseMcp(AppState);

fn request_token(context: &RequestContext<RoleServer>) -> Result<&Token, ErrorData> {
    context
        .extensions
        .get::<Parts>()
        .and_then(|parts| parts.extensions.get::<Token>())
        .ok_or_else(|| ErrorData::internal_error("MCP credentials are unavailable", None))
}

impl ServerHandler for DatabaseMcp {
    async fn initialize(
        &self,
        request: rmcp::model::InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<rmcp::model::InitializeResult, ErrorData> {
        context.peer.set_peer_info(request.clone());
        let mut info = self.negotiate_initialize(&request)?;
        let token = request_token(&context)?;
        let _guard = self.0.mcp.changes.read().await;
        self.ensure_active(token)
            .await
            .map_err(|error| ErrorData::internal_error(error, None))?;
        let targets = load_targets(&self.0.store, &token.id)
            .await
            .map_err(|error| ErrorData::internal_error(error, None))?;
        let engine = targets.first().map_or("mixed", |first| {
            if targets.iter().all(|target| target.engine == first.engine) {
                first.engine.as_str()
            } else {
                "mixed"
            }
        });
        info.server_info =
            Implementation::new(format!("datahelm-{engine}"), env!("CARGO_PKG_VERSION"));

        Ok(info)
    }
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(
            ServerCapabilities::builder()
                .enable_tools()
                .enable_resources()
                .build(),
        )
        .with_server_info(Implementation::new("datahelm", env!("CARGO_PKG_VERSION")))
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let token = request_token(&context)?;
        let _guard = self.0.mcp.changes.read().await;
        self.ensure_active(token)
            .await
            .map_err(|error| ErrorData::internal_error(error, None))?;
        let targets = load_targets(&self.0.store, &token.id)
            .await
            .map_err(|error| ErrorData::internal_error(error, None))?;
        let mut definitions = Vec::new();
        let mut names = HashSet::new();
        if targets.iter().any(|target| target.engine == "mongodb") {
            for definition in tools::definitions() {
                names.insert(definition.name.to_string());
                definitions.push(definition);
            }
        }
        if targets.iter().any(|target| target.engine == "postgresql") {
            for definition in super::sql::definitions("postgresql") {
                if names.insert(definition.name.to_string()) {
                    definitions.push(definition);
                }
            }
        }
        if targets.iter().any(|target| target.engine == "clickhouse") {
            for definition in super::sql::definitions("clickhouse") {
                if names.insert(definition.name.to_string()) {
                    definitions.push(definition);
                }
            }
        }
        Ok(ListToolsResult::with_all_items(definitions))
    }

    async fn list_resource_templates(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListResourceTemplatesResult, ErrorData> {
        Ok(ListResourceTemplatesResult::with_all_items(vec![
            ResourceTemplate::new("exported-data://{id}", "Database query export")
                .with_mime_type("application/json"),
        ]))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, ErrorData> {
        let token = request_token(&context)?;
        let _guard = self.0.mcp.changes.read().await;
        self.ensure_active(token)
            .await
            .map_err(|_| ErrorData::resource_not_found("Export not found or expired", None))?;
        let id = request.uri.strip_prefix(EXPORT_SCHEME).unwrap_or_default();
        let mut exports = self.0.mcp.exports.lock().expect("export storage lock");
        exports.retain(|_, export| export.expires_at > now());
        let text = exports
            .get(id)
            .filter(|export| export.token_id == token.id)
            .and_then(|export| export.text.as_ref())
            .ok_or_else(|| ErrorData::resource_not_found("Export not found or expired", None))?;
        Ok(ReadResourceResult::new(vec![
            ResourceContents::text(text.clone(), request.uri).with_mime_type("application/json"),
        ])
        .into())
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let token = request_token(&context)?;
        let name = request.name.as_ref();
        let runtime = &self.0.mcp;
        let Ok(_permit) = runtime.requests.try_acquire() else {
            return Ok(CallToolResult::error(vec![ContentBlock::text(
                "Too many active database tool calls",
            )])
            .into());
        };
        let arguments = request.arguments.unwrap_or_default();
        let mut target = None;
        let result = tokio::time::timeout(Duration::from_secs(40), async {
            let guard = runtime.changes.read().await;
            self.ensure_active(token).await?;
            if name == "list-connections" {
                tools::validate(tools::lookup(name).expect("discovery tool"), &arguments)?;
                return self.connections(token).await;
            }
            let id = arguments.get("connectionId").and_then(serde_json::Value::as_str)
                .ok_or("Every database operation requires a target connectionId")?;
            target = Some(sqlx::query_as::<_, Target>(
                "SELECT id,token_id,engine,instance_id,database_name,auth_database,username FROM mcp_token_targets WHERE token_id=? AND id=?",
            )
            .bind(&token.id).bind(id)
            .fetch_optional(&self.0.store.pool).await.map_err(super::storage)?
            .ok_or("Unknown connection target for this token")?);
            self.execute(token, target.as_ref().expect("target resolved"), name, &arguments, guard).await
        }).await.unwrap_or_else(|_| {
            Err("Database tool timed out. Check the database before retrying a write.".into())
        });
        audit(
            &self.0,
            token,
            name,
            target.as_ref(),
            if result.is_ok() { "ok" } else { "error" },
        )
        .await;

        Ok(match result {
            Ok(value) => CallToolResult::structured(value),
            Err(message) => CallToolResult::error(vec![ContentBlock::text(message)]),
        }
        .into())
    }
}

impl DatabaseMcp {
    async fn ensure_active(&self, token: &Token) -> Result<(), String> {
        let active: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM mcp_tokens WHERE id=? AND token_hash=? AND revoked_at IS NULL AND expires_at>?)",
        )
        .bind(&token.id)
        .bind(&token.token_hash)
        .bind(now())
        .fetch_one(&self.0.store.pool)
        .await
        .map_err(super::storage)?;
        if active {
            Ok(())
        } else {
            Err("This MCP token is no longer active".into())
        }
    }

    async fn ensure_target(&self, token: &Token, target: &Target) -> Result<(), String> {
        self.ensure_active(token).await?;
        let available: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM mcp_token_targets WHERE token_id=? AND id=?)",
        )
        .bind(&token.id)
        .bind(&target.id)
        .fetch_one(&self.0.store.pool)
        .await
        .map_err(super::storage)?;
        if available {
            Ok(())
        } else {
            Err("This database target is no longer assigned to the token".into())
        }
    }

    async fn connections(&self, token: &Token) -> Result<serde_json::Value, String> {
        use serde_json::json;
        let targets = load_targets(&self.0.store, &token.id).await?;
        let disconnected = self.0.mcp.disconnected.lock().await;
        Ok(json!({"connections": targets.into_iter().map(|target| {
            let key = (token.id.clone(), target.id.clone());
            json!({
                "connectionId": target.id,
                "instanceId": target.instance_id,
                "name": format!("{} · {}", target.username, target.database_name),
                "engine": target.engine,
                "database": target.database_name,
                "username": target.username,
                "state": if disconnected.contains_key(&key) { "disconnected" } else { "available" }
            })
        }).collect::<Vec<_>>() }))
    }

    async fn execute(
        &self,
        token: &Token,
        target: &Target,
        name: &str,
        args: &serde_json::Map<String, serde_json::Value>,
        guard: RwLockReadGuard<'_, ()>,
    ) -> Result<serde_json::Value, String> {
        use serde_json::json;
        if args.contains_key("database") {
            return Err(
                "The target supplies the database. Select another connectionId instead".into(),
            );
        }
        let mongo = target.engine == "mongodb";
        if mongo {
            tools::validate(tools::lookup(name).ok_or("Unknown MongoDB tool")?, args)?;
        } else {
            super::sql::validate(&target.engine, name, args)?;
        }
        let runtime = &self.0.mcp;
        let key = (token.id.clone(), target.id.clone());
        if name == "disconnect" {
            runtime
                .disconnected
                .lock()
                .await
                .insert(key, token.expires_at);
            return Ok(json!({"outcome": "disconnected"}));
        }
        if name != "connect" && runtime.disconnected.lock().await.contains_key(&key) {
            return Err("Call connect to reopen this target".into());
        }
        let mut export_slot = matches!(name, "export" | "export_sql")
            .then(|| ExportSlot::reserve(&runtime.exports, token))
            .transpose()?;
        let binding = target.binding();
        let result = if mongo {
            let entry = binding.entry(&self.0).await?;
            drop(guard);
            if name == "connect" {
                tools::validate_database(&entry.client, &target.database_name).await?;
                json!({})
            } else {
                tools::execute(&entry.client, &target.database_name, name, args).await?
            }
        } else {
            let config = self.0.store.config(&target.instance_id).await?;
            if engine_name(&config.engine) != target.engine {
                return Err("Instance engine changed".into());
            }
            let (password, _) = binding
                .password(&self.0.store)
                .await?
                .ok_or("Enroll the database account password")?;
            // PostgreSQL query cancellation also uses the changes lock.
            drop(guard);
            super::sql::run(
                config,
                &binding,
                &password,
                &target.database_name,
                name,
                args,
            )
            .await?
        };
        if name == "connect" {
            let _guard = runtime.changes.read().await;
            self.ensure_target(token, target).await?;
            runtime.disconnected.lock().await.remove(&key);
            return Ok(json!({"connectionId": target.id, "database": target.database_name}));
        }
        let result = match name {
            "export" => result,
            "export_sql" => json!({"documents": result["rows"], "truncated": false}),
            _ => return Ok(result),
        };

        let _guard = runtime.changes.read().await;
        let export_error = |error: String| {
            if name == "export_sql" {
                format!("{error}. SQL may have executed. Check the database before retrying.")
            } else {
                error
            }
        };
        self.ensure_target(token, target)
            .await
            .map_err(export_error)?;
        let expires_at = token.expires_at.min(now() + 300_000);
        let text = serde_json::to_string(&result["documents"])
            .map_err(|_| export_error("Cannot encode export".into()))?;
        let slot = export_slot.as_mut().expect("export slot was reserved");
        slot.publish(text, expires_at).map_err(export_error)?;
        Ok(json!({
            "uri": format!("{EXPORT_SCHEME}{}", slot.id),
            "expiresAt": expires_at,
            "documentCount": result["documents"].as_array().map_or(0, Vec::len),
            "truncated": result["truncated"],
        }))
    }
}
