use super::{Export, Token, audit, authenticate, now, tools};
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
use std::{sync::Arc, time::Duration};
use uuid::Uuid;

const EXPORT_SCHEME: &str = "exported-data://";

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
        info.server_info = Implementation::new(
            format!("datahelm-{}", request_token(&context)?.engine),
            env!("CARGO_PKG_VERSION"),
        );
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
        Ok(ListToolsResult::with_all_items(
            if token.engine == "mongodb" {
                tools::definitions()
            } else {
                super::sql::definitions(&token.engine)
            },
        ))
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
        let id = request.uri.strip_prefix(EXPORT_SCHEME).unwrap_or_default();
        let mut exports = self.0.mcp.exports.lock().await;
        exports.retain(|_, export| export.expires_at > now());
        let export = exports
            .get(id)
            .filter(|export| export.token_id == token.id)
            .ok_or_else(|| ErrorData::resource_not_found("Export not found or expired", None))?;
        Ok(ReadResourceResult::new(vec![
            ResourceContents::text(export.text.clone(), request.uri)
                .with_mime_type("application/json"),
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
        let mongo = token.engine == "mongodb";
        if (mongo && tools::lookup(name).is_none())
            || (!mongo && !super::sql::known(&token.engine, name))
        {
            return Err(ErrorData::invalid_params(
                "Unknown tool for this engine",
                None,
            ));
        }
        let runtime = &self.0.mcp;
        let Ok(_permit) = runtime.requests.try_acquire() else {
            return Ok(CallToolResult::error(vec![ContentBlock::text(
                "Too many active database tool calls",
            )])
            .into());
        };
        let result = tokio::time::timeout(
            Duration::from_secs(40),
            self.execute(token, name, request.arguments.unwrap_or_default()),
        )
        .await
        .unwrap_or_else(|_| {
            Err("Database tool timed out. Check the database before retrying a write.".into())
        });
        audit(
            &self.0,
            token,
            name,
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
    async fn execute(
        &self,
        token: &Token,
        name: &str,
        args: serde_json::Map<String, serde_json::Value>,
    ) -> Result<serde_json::Value, String> {
        use serde_json::json;
        if token.engine == "mongodb" {
            tools::validate(tools::lookup(name).ok_or("Unknown MongoDB tool")?, &args)?;
        } else {
            super::sql::validate(&token.engine, name, &args)?;
        }
        let runtime = &self.0.mcp;
        let connection = args.get("connectionId").and_then(|value| value.as_str());
        if connection.is_some_and(|id| id != "preconfigured") {
            return Err("Unknown connection. This token uses the preconfigured connection.".into());
        }
        let binding = token.binding();
        let result = {
            let _guard = runtime.changes.read().await;
            let active: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM mcp_tokens WHERE id=? AND revoked_at IS NULL AND expires_at>?)")
                .bind(&token.id).bind(now()).fetch_one(&self.0.store.pool).await.map_err(super::storage)?;
            if !active {
                return Err("This MCP token is no longer active".into());
            }
            let mut disconnected = runtime.disconnected.lock().await;
            disconnected.retain(|_, expires| *expires > now());
            match name {
                "list-connections" => {
                    return Ok(
                        json!({"connections": if disconnected.contains_key(&token.id) {
                            vec![]
                        } else {
                            vec![json!({"connectionId": "preconfigured", "name": "Assigned MongoDB account", "state": "available"})]
                        }}),
                    );
                }
                "disconnect" => {
                    disconnected.insert(token.id.clone(), token.expires_at);
                    return Ok(json!({"outcome": "disconnected"}));
                }
                "connect" => {}
                _ if disconnected.contains_key(&token.id) => {
                    return Err("Call connect to reopen this token's database connection".into());
                }
                _ => {}
            }
            drop(disconnected);
            if token.engine != "mongodb" {
                let config = self.0.store.config(&token.instance_id).await?;
                if serde_json::json!(config.engine) != token.engine {
                    return Err("Instance engine changed".into());
                }
                let (password, _) = binding
                    .password(&self.0.store)
                    .await?
                    .ok_or("Enroll the database account password")?;
                drop(_guard);
                let result = super::sql::run(config, &binding, &password, name, &args).await?;
                if name == "connect" {
                    runtime.disconnected.lock().await.remove(&token.id);
                }
                if name == "export" {
                    json!({"documents":result["rows"],"truncated":false})
                } else {
                    result
                }
            } else {
                let entry = binding.entry(&self.0).await?;
                if name == "connect" {
                    runtime.disconnected.lock().await.remove(&token.id);
                    return Ok(json!({"connectionId": "preconfigured"}));
                }
                drop(_guard);
                tools::execute(&entry.client, name, &args).await?
            }
        };
        if name != "export" {
            return Ok(result);
        }
        let id = Uuid::new_v4().to_string();
        let expires_at = token.expires_at.min(now() + 300_000);
        let text =
            serde_json::to_string(&result["documents"]).map_err(|_| "Cannot encode export")?;
        let mut exports = runtime.exports.lock().await;
        exports.retain(|_, export| export.expires_at > now());
        if exports.len() >= 32
            || exports
                .values()
                .filter(|export| export.token_id == token.id)
                .count()
                >= 4
        {
            return Err("Export storage is full. Retry after an export expires.".into());
        }
        exports.insert(
            id.clone(),
            Export {
                token_id: token.id.clone(),
                expires_at,
                text,
            },
        );
        Ok(json!({
            "uri": format!("{EXPORT_SCHEME}{id}"),
            "expiresAt": expires_at,
            "documentCount": result["documents"].as_array().map_or(0, Vec::len),
            "truncated": result["truncated"],
        }))
    }
}
