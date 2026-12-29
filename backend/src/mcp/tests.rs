use super::*;
use crate::{api, auth, crypto::Vault, model::PasswordChange, provider::MongoProvider};
use axum::{body::Body, http::Request};
use base64::{Engine, engine::general_purpose::STANDARD};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

#[test]
fn mongo_bulk_mutations_require_an_explicit_filter() {
    for (name, mut arguments) in [
        (
            "update-many",
            json!({"connectionId":"fixture","collection":"records","update":{"$set":{"enabled":true}}}),
        ),
        (
            "delete-many",
            json!({"connectionId":"fixture","collection":"records"}),
        ),
    ] {
        let tool = tools::lookup(name).unwrap();
        let arguments = arguments.as_object_mut().unwrap();
        assert!(tools::validate(tool, arguments).is_err());
        arguments.insert("filter".into(), json!({}));
        assert!(tools::validate(tool, arguments).is_ok());
    }
}

async fn app() -> (AppState, Router, String, String) {
    let store = Store::new(
        "sqlite::memory:",
        Vault::new(&STANDARD.encode([27; 32])).unwrap(),
    )
    .await
    .unwrap();
    auth::bootstrap(&store, "admin", || Ok("ephemeral-admin-pass".into()))
        .await
        .unwrap();
    let state = AppState {
        store,
        provider: Arc::new(MongoProvider::new(
            std::env::var("DATAHELM_RUNTIME_DIR").unwrap_or_else(|_| "/dev/shm/datahelm".into()),
        )),
        mcp: Default::default(),
        postgres: Default::default(),
        clickhouse: Default::default(),
        login_attempts: Default::default(),
        secure_cookie: false,
        origin: "http://localhost:8080".into(),
    };
    let (session, cookie) = auth::change_password(
        &state,
        "admin",
        PasswordChange {
            current_password: "ephemeral-admin-pass".into(),
            new_password: "ephemeral-replaced-admin-pass".into(),
        },
    )
    .await
    .unwrap();
    (
        state.clone(),
        api::router(state),
        cookie,
        session.csrf_token,
    )
}

async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)))
    };
    (status, value)
}

async fn rpc(app: &Router, token: &str, method: &str, params: Value) -> (StatusCode, Value) {
    send(
        app,
        Request::post("/mcp")
            .header("host", "localhost:8080")
            .header("accept", "application/json, text/event-stream")
            .header("content-type", "application/json")
            .header("mcp-protocol-version", "2025-11-25")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::from(
                json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}).to_string(),
            ))
            .unwrap(),
    )
    .await
}

async fn fake_token(store: &Store, expires: i64, revoked: Option<i64>) -> String {
    let secret = format!("{TOKEN_PREFIX}{}", random_token());
    let token_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO mcp_tokens(id,token_hash,recipient,created_at,expires_at,revoked_at) VALUES(?,?,'test',?,?,?)",
    )
    .bind(&token_id)
    .bind(hash(&secret))
    .bind(now())
    .bind(expires)
    .bind(revoked)
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO mcp_token_targets(id,token_id,engine,instance_id,database_name,auth_database,username) VALUES(?,?,?,?,?,?,?)")
        .bind(&token_id)
        .bind(&token_id)
        .bind("mongodb")
        .bind("instance")
        .bind("database")
        .bind("admin")
        .bind("database_user")
        .execute(&store.pool)
        .await
        .unwrap();
    secret
}

#[tokio::test]
async fn protocol_requires_active_token_and_scopes_connection_handles_and_exports() {
    let (state, app, _, _) = app().await;
    let future = now() + DAY;
    let alice = fake_token(&state.store, future, None).await;
    let bob = fake_token(&state.store, future, None).await;
    let expired = fake_token(&state.store, now() - 1, None).await;
    let revoked = fake_token(&state.store, future, Some(now())).await;
    for token in ["invalid", &expired, &revoked] {
        assert_eq!(rpc(&app, token, "tools/list", json!({})).await.0, 401);
    }
    let (status, init) = rpc(&app, &alice, "initialize", json!({
        "protocolVersion":"2025-11-25", "capabilities":{}, "clientInfo":{"name":"datahelm-test","version":"1"}
    })).await;
    assert_eq!(status, 200, "{init}");
    assert_eq!(init["result"]["serverInfo"]["name"], "datahelm-mongodb");
    let (status, listed) = rpc(&app, &alice, "tools/list", json!({})).await;
    assert_eq!(status, 200, "{listed}");
    assert_eq!(listed["result"]["tools"].as_array().unwrap().len(), 25);
    let (status, _) = send(
        &app,
        Request::get("/api/v1/mcp/tokens")
            .header("authorization", format!("Bearer {alice}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, 401);
    let (status, _) = send(
        &app,
        Request::post("/mcp")
            .header("host", "localhost")
            .header("origin", "https://other.example")
            .header("authorization", format!("Bearer {alice}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, 403);

    let call = |token, tool, args| {
        rpc(
            &app,
            token,
            "tools/call",
            json!({"name":tool,"arguments":args}),
        )
    };
    let (_, disconnected) = call(
        &alice,
        "disconnect",
        json!({"connectionId":authenticate(&state.store, &alice).await.unwrap().unwrap().id}),
    )
    .await;
    assert_eq!(
        disconnected["result"]["structuredContent"]["outcome"], "disconnected",
        "{disconnected}"
    );
    let (_, connections) = call(&alice, "list-connections", json!({})).await;
    assert_eq!(
        connections["result"]["structuredContent"]["connections"][0]["state"],
        "disconnected"
    );
    let (_, connections) = call(&bob, "list-connections", json!({})).await;
    let bob_targets = connections["result"]["structuredContent"]["connections"]
        .as_array()
        .unwrap();
    assert_eq!(bob_targets.len(), 1);
    let (_, blocked) = call(
        &alice,
        "disconnect",
        json!({"connectionId":bob_targets[0]["connectionId"]}),
    )
    .await;
    assert_eq!(blocked["result"]["isError"], true, "{blocked}");
    let (_, blocked) = call(
        &bob,
        "connect",
        json!({"connectionString":"mongodb://other-host"}),
    )
    .await;
    assert_eq!(blocked["result"]["isError"], true);
    let owner = authenticate(&state.store, &alice).await.unwrap().unwrap();
    sqlx::query("INSERT INTO mcp_token_targets(id,token_id,engine,instance_id,database_name,auth_database,username) VALUES('analytics',?,'postgresql','other','reports','reports','analyst')")
        .bind(&owner.id).execute(&state.store.pool).await.unwrap();
    let (_, mixed) = rpc(&app, &alice, "tools/list", json!({})).await;
    let catalog = mixed["result"]["tools"].as_array().unwrap();
    for name in ["find", "export", "export_sql", "list_schemas"] {
        assert!(catalog.iter().any(|tool| tool["name"] == name), "{name}");
    }
    let (_, targets) = call(&alice, "list-connections", json!({})).await;
    let targets = targets["result"]["structuredContent"]["connections"]
        .as_array()
        .unwrap();
    assert_eq!(targets.len(), 2);
    assert!(
        targets
            .iter()
            .any(|target| target["connectionId"] == "analytics" && target["state"] == "available")
    );
    let (_, blocked) = call(
        &alice,
        "find",
        json!({"connectionId":"analytics","collection":"events"}),
    )
    .await;
    assert_eq!(blocked["result"]["isError"], true, "{blocked}");
    let (_, blocked) = call(
        &alice,
        "execute_sql",
        json!({"connectionId":"analytics","database":"elsewhere","sql":"SELECT 1"}),
    )
    .await;
    assert_eq!(blocked["result"]["isError"], true, "{blocked}");
    state
        .mcp
        .exports
        .lock()
        .expect("export storage lock")
        .insert(
            "fixture-export".into(),
            Export {
                token_id: owner.id,
                expires_at: future,
                text: Some(r#"[{"value":42}]"#.into()),
            },
        );
    let resource = json!({"uri":"exported-data://fixture-export"});
    let (_, own) = rpc(&app, &alice, "resources/read", resource.clone()).await;
    assert_eq!(own["result"]["contents"][0]["text"], r#"[{"value":42}]"#);
    let (_, foreign) = rpc(&app, &bob, "resources/read", resource).await;
    assert!(foreign["error"].is_object(), "{foreign}");
}

#[tokio::test]
async fn old_tokens_are_cleared_once_and_credentials_are_retained() {
    let dir = tempfile::tempdir_in(".").unwrap();
    let url = format!("sqlite://{}", dir.path().join("mcp.db").display());
    let vault = Vault::new(&STANDARD.encode([27; 32])).unwrap();
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    let options = url
        .parse::<SqliteConnectOptions>()
        .unwrap()
        .create_if_missing(true);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .unwrap();
    sqlx::raw_sql(
        "CREATE TABLE mcp_tokens (
             id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL,
             instance_id TEXT NOT NULL, auth_database TEXT NOT NULL, username TEXT NOT NULL,
             created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER
         );
         CREATE TABLE mcp_credentials (
             instance_id TEXT NOT NULL, auth_database TEXT NOT NULL, username TEXT NOT NULL,
             sealed BLOB NOT NULL, revision TEXT NOT NULL,
             PRIMARY KEY(instance_id, auth_database, username)
         );",
    )
    .execute(&pool)
    .await
    .unwrap();
    let store = Store {
        pool,
        vault: vault.clone(),
    };
    let credential = Binding::new("instance", "admin", "database_user");
    credential.save(&store, "fixture-password").await.unwrap();
    let old = format!("{TOKEN_PREFIX}{}", random_token());
    sqlx::query(
        "INSERT INTO mcp_tokens VALUES('old',?,'test','instance','admin','database_user',?,?,NULL)",
    )
    .bind(hash(&old))
    .bind(now())
    .bind(now() + DAY)
    .execute(&store.pool)
    .await
    .unwrap();
    store.pool.close().await;

    let store = Store::new(&url, vault.clone()).await.unwrap();
    assert!(authenticate(&store, &old).await.unwrap().is_none());
    let (password, _) = credential.password(&store).await.unwrap().unwrap();
    assert_eq!(password.as_str(), "fixture-password");
    let new = fake_token(&store, now() + DAY, None).await;
    let id = authenticate(&store, &new).await.unwrap().unwrap().id;
    store.pool.close().await;

    let store = Store::new(&url, vault).await.unwrap();
    assert!(authenticate(&store, &new).await.unwrap().is_some());
    assert_eq!(load_targets(&store, &id).await.unwrap().len(), 1);
    store.pool.close().await;
}

#[tokio::test]
#[ignore = "Requires DATAHELM_MCP_TEST_URIS with two disposable authenticated MongoDB fixture URIs"]
async fn mcp_tools_and_permissions_end_to_end() {
    let uris = std::env::var("DATAHELM_MCP_TEST_URIS").expect("Disposable MongoDB URIs required");
    let (first, second) = uris.split_once(';').expect("Provide two fixture URIs");
    let (state, app, cookie, csrf) = app().await;
    let admin = |method: &'static str, path: String, body: Value| {
        send(
            &app,
            Request::builder()
                .method(method)
                .uri(format!("/api/v1{path}"))
                .header("cookie", &cookie)
                .header("x-csrf-token", &csrf)
                .header("origin", &state.origin)
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
    };
    let mut instances = Vec::new();
    for (index, uri) in [first, second].into_iter().enumerate() {
        let (status, value) = admin(
            "POST",
            "/connections".into(),
            json!({
                "name":format!("MCP test {index}"),"mode":"uri","uri":uri,"monitoring":false
            }),
        )
        .await;
        assert_eq!(status, 200, "{value}");
        instances.push(value["id"].as_str().unwrap().to_owned());
    }
    let suffix = Uuid::new_v4().simple().to_string();
    let db = format!("mcp_test_{suffix}");
    let reader = format!("reader_{suffix}");
    let writer = format!("writer_{suffix}");
    let password = "fixture-user-password";
    let user_path = |index| format!("/connections/{}/users", instances[index]);
    for (index, user, role) in [
        (0, &reader, "read"),
        (0, &writer, "dbOwner"),
        (1, &writer, "dbOwner"),
    ] {
        let mut roles = vec![json!({"db":db,"role":role})];
        if user == &writer {
            roles.push(json!({"db":"admin","role":"clusterMonitor"}));
        }
        let (status, result) = admin(
            "POST",
            user_path(index),
            json!({
                "db":"admin","user":user,"password":password,"roles":roles
            }),
        )
        .await;
        assert_eq!(status, 200, "{result}");
        let binding = Binding::new(&instances[index], "admin", user);
        let sealed: Vec<u8> = sqlx::query_scalar(
            "SELECT sealed FROM mcp_credentials WHERE instance_id=? AND username=?",
        )
        .bind(&instances[index])
        .bind(user)
        .fetch_one(&state.store.pool)
        .await
        .unwrap();
        assert!(
            !sealed
                .windows(password.len())
                .any(|bytes| bytes == password.as_bytes())
        );
        assert_eq!(
            state
                .store
                .vault
                .open(&binding.vault_key(), &sealed)
                .unwrap(),
            password.as_bytes()
        );
    }
    let issue = |index: usize, user: &str| {
        admin(
            "POST",
            "/mcp/tokens".into(),
            json!({
                "recipient":format!("Test {user}"),
                "targets":[{"instance_id":instances[index],"database":db,"username":user,"auth_database":"admin"}]
            }),
        )
    };
    let (status, read_token) = issue(0, &reader).await;
    assert_eq!(status, 201, "{read_token}");
    let (status, write_token) = issue(0, &writer).await;
    assert_eq!(status, 201, "{write_token}");
    let (status, other_token) = issue(1, &writer).await;
    assert_eq!(status, 201, "{other_token}");
    let read = read_token["secret"].as_str().unwrap();
    let write = write_token["secret"].as_str().unwrap();
    let other = other_token["secret"].as_str().unwrap();
    let target_for = |token: &str| {
        if token == read {
            read_token["token"]["targets"][0]["id"].as_str().unwrap()
        } else if token == write {
            write_token["token"]["targets"][0]["id"].as_str().unwrap()
        } else {
            other_token["token"]["targets"][0]["id"].as_str().unwrap()
        }
    };
    let call = |token, name, mut arguments: Value| {
        if name != "list-connections" {
            let object = arguments.as_object_mut().unwrap();
            object.remove("database");
            object.insert("connectionId".into(), json!(target_for(token)));
        }
        rpc(
            &app,
            token,
            "tools/call",
            json!({"name":name,"arguments":arguments}),
        )
    };
    let ok = |token, name, arguments| {
        let call = call(token, name, arguments);
        async move {
            let (status, response) = call.await;
            assert_eq!(status, 200, "{response}");
            assert_ne!(response["result"]["isError"], true, "{name}: {response}");
            assert!(
                response["result"]["structuredContent"].is_object(),
                "{name}: {response}"
            );
            response["result"]["structuredContent"].clone()
        }
    };
    for token in [write, other] {
        assert_eq!(
            ok(token, "connect", json!({})).await["connectionId"],
            target_for(token)
        );
        ok(
            token,
            "create-collection",
            json!({"database":db,"collection":"events"}),
        )
        .await;
    }
    ok(
        write,
        "insert-many",
        json!({"database":db,"collection":"events","documents":[{"x":1},{"x":2}]}),
    )
    .await;
    let (_, denied) = call(
        read,
        "insert-many",
        json!({"database":db,"collection":"events","documents":[{"x":42}]}),
    )
    .await;
    assert_eq!(denied["result"]["isError"], true, "{denied}");
    let (_, denied) = rpc(
        &app,
        read,
        "tools/call",
        json!({"name":"find","arguments":{
            "connectionId":target_for(read),"database":"admin","collection":"system.users"
        }}),
    )
    .await;
    assert_eq!(denied["result"]["isError"], true, "{denied}");
    assert_eq!(
        ok(other, "count", json!({"database":db,"collection":"events"})).await["count"],
        0
    );
    for (tool, args) in [
        ("list-databases", json!({})),
        ("list-collections", json!({"database":db})),
        ("db-stats", json!({"database":db})),
        (
            "collection-storage-size",
            json!({"database":db,"collection":"events"}),
        ),
        (
            "collection-schema",
            json!({"database":db,"collection":"events"}),
        ),
        (
            "create-index",
            json!({"database":db,"collection":"events","name":"x_index","definition":[{"type":"classic","keys":{"x":1}}]}),
        ),
        (
            "collection-indexes",
            json!({"database":db,"collection":"events"}),
        ),
        (
            "drop-index",
            json!({"database":db,"collection":"events","indexName":"x_index","type":"classic"}),
        ),
        (
            "aggregate",
            json!({"database":db,"collection":"events","pipeline":[{"$match":{"x":1}}]}),
        ),
        (
            "aggregate-db",
            json!({"database":db,"pipeline":[{"$documents":[{"x":1}]}]}),
        ),
        (
            "explain",
            json!({"database":db,"collection":"events","method":[{"name":"find","arguments":{"filter":{"x":1}}}]}),
        ),
        (
            "update-many",
            json!({"database":db,"collection":"events","filter":{"x":1},"update":{"$set":{"x":3}}}),
        ),
        ("mongodb-logs", json!({"limit":1})),
        ("list-connections", json!({})),
    ] {
        ok(write, tool, args).await;
    }
    let found = ok(
        read,
        "find",
        json!({"database":db,"collection":"events","filter":{"x":{"$numberInt":"3"}}}),
    )
    .await;
    assert_eq!(found["documents"].as_array().unwrap().len(), 1);
    let exported = ok(read, "export", json!({"database":db,"collection":"events","exportTitle":"test","exportTarget":[{"name":"find","arguments":{}}]})).await;
    let (_, resource) = rpc(&app, read, "resources/read", json!({"uri":exported["uri"]})).await;
    assert!(
        resource["result"]["contents"][0]["text"].is_string(),
        "{resource}"
    );
    let (status, rejected) = admin(
        "PATCH",
        user_path(0),
        json!({
            "db":"admin","user":reader,"password":"fixture-rejected-password",
            "roles":[{"db":db,"role":"nonexistent_fixture_role"}]
        }),
    )
    .await;
    assert!(!status.is_success(), "{rejected}");
    assert_eq!(
        ok(read, "count", json!({"database":db,"collection":"events"})).await["count"],
        2
    );
    let (status, changed) = admin("PATCH", user_path(0), json!({
        "db":"admin","user":reader,"password":"fixture-user-rotated","roles":[{"db":db,"role":"read"}]
    })).await;
    assert_eq!(status, 200, "{changed}");
    assert_eq!(
        ok(read, "count", json!({"database":db,"collection":"events"})).await["count"],
        2
    );
    sqlx::query("CREATE TRIGGER test_vault_failure BEFORE INSERT ON mcp_credentials BEGIN SELECT RAISE(FAIL, 'test vault failure'); END")
        .execute(&state.store.pool).await.unwrap();
    let (status, partial) = admin("PATCH", user_path(0), json!({
        "db":"admin","user":reader,"password":"fixture-user-final","roles":[{"db":db,"role":"read"}]
    })).await;
    assert!(!status.is_success());
    assert!(
        partial["message"]
            .as_str()
            .unwrap()
            .contains("encrypted password")
    );
    let (_, unavailable) = call(read, "count", json!({"database":db,"collection":"events"})).await;
    assert_eq!(unavailable["result"]["isError"], true);
    sqlx::query("DROP TRIGGER test_vault_failure")
        .execute(&state.store.pool)
        .await
        .unwrap();
    let (status, enrolled) = admin(
        "POST",
        "/mcp/tokens".into(),
        json!({
            "recipient":"Re-enrollment test",
            "targets":[{"instance_id":instances[0],"database":db,"username":reader,"auth_database":"admin","password":"fixture-user-final"}]
        }),
    )
    .await;
    assert_eq!(status, 201, "{enrolled}");
    assert_eq!(
        ok(read, "count", json!({"database":db,"collection":"events"})).await["count"],
        2
    );
    ok(
        write,
        "delete-many",
        json!({"database":db,"collection":"events","filter":{"x":2}}),
    )
    .await;
    ok(
        write,
        "rename-collection",
        json!({"database":db,"collection":"events","newName":"renamed"}),
    )
    .await;
    ok(
        write,
        "drop-collection",
        json!({"database":db,"collection":"renamed"}),
    )
    .await;
    ok(write, "drop-database", json!({"database":db})).await;
    ok(other, "drop-database", json!({"database":db})).await;
    ok(other, "disconnect", json!({})).await;
    let (status, _) = admin(
        "POST",
        format!(
            "/mcp/tokens/{}/revoke",
            write_token["token"]["id"].as_str().unwrap()
        ),
        json!(null),
    )
    .await;
    assert_eq!(status, 204);
    assert_eq!(rpc(&app, write, "tools/list", json!({})).await.0, 401);
    for (index, user) in [(0, &reader), (0, &writer), (1, &writer)] {
        let (status, value) = admin(
            "DELETE",
            user_path(index),
            json!({"db":"admin","name":user}),
        )
        .await;
        assert_eq!(status, 200, "{value}");
    }
    assert_eq!(rpc(&app, read, "tools/list", json!({})).await.0, 401);
    assert_eq!(rpc(&app, other, "tools/list", json!({})).await.0, 401);
}
