use super::Binding;
use crate::{
    clickhouse as ch,
    model::{ConnectionConfig, DatabaseEngine},
    postgres as pg, postgres_api,
};
use rmcp::model::{Tool, ToolAnnotations};
use serde_json::{Map, Value, json};

const COMMON: &[&str] = &[
    "connect",
    "disconnect",
    "list_databases",
    "list_tables",
    "describe_table",
    "list_roles",
    "list_privileges",
    "execute_sql",
    "explain_query",
    "server_status",
    "active_queries",
    "replication_status",
    "export",
];
const PG: &[&str] = &[
    "list_schemas",
    "list_indexes",
    "list_functions",
    "query_statistics",
];
const CH: &[&str] = &["list_columns", "list_users", "query_history"];
pub fn known(engine: &str, name: &str) -> bool {
    COMMON.contains(&name)
        || match engine {
            "postgresql" => PG.contains(&name),
            "clickhouse" => CH.contains(&name),
            _ => false,
        }
}
fn fields(name: &str, pg: bool) -> (Value, Vec<&'static str>) {
    let mut props = json!({"database":{"type":"string","description":"Optional database on the assigned instance"}});
    let mut required = vec![];
    match name {
        "execute_sql" | "explain_query" | "export" => {
            props["sql"] = json!({"type":"string","maxLength":65536});
            required.push("sql");
        }
        "describe_table" => {
            props["table"] = json!({"type":"string"});
            required.push("table");
            if pg {
                props["schema"] = json!({"type":"string","default":"public"});
            }
        }
        "disconnect" => props = json!({}),
        _ => {}
    }
    (props, required)
}
pub fn definitions(engine: &str) -> Vec<Tool> {
    let pg = engine == "postgresql";
    COMMON.iter().chain(if pg{PG}else{CH}).map(|&name|{
 let (props,required)=fields(name,pg);
 let desc=match name{
 "execute_sql"=>"Execute SQL with the assigned account's privileges. May write or destroy data.".to_owned(),
 "export"=>"Execute SQL and export result rows to a temporary JSON resource. SQL may write data.".to_owned(),
 "explain_query"=>"Return the database execution plan for SQL.".to_owned(),
 _=>format!("{} on the assigned {} instance",name.replace('_'," "),engine)
 };
 let input=json!({"type":"object","properties":props,"required":required,"additionalProperties":false});
 Tool::new(name,desc,input.as_object().unwrap().clone()).with_annotations(ToolAnnotations::new().read_only(!matches!(name,"execute_sql"|"export"|"explain_query"|"connect"|"disconnect")))
 }).collect()
}
pub fn validate(engine: &str, name: &str, args: &Map<String, Value>) -> Result<(), String> {
    let (props, required) = fields(name, engine == "postgresql");
    if !known(engine, name)
        || required.iter().any(|k| !args.contains_key(*k))
        || args.iter().any(|(key, value)| {
            props.get(key).is_none()
                || !value
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty() && s.len() <= 65536 && !s.contains('\0'))
        })
    {
        return Err("Invalid SQL tool arguments".into());
    }
    Ok(())
}
pub async fn run(
    mut config: ConnectionConfig,
    b: &Binding,
    password: &str,
    name: &str,
    args: &Map<String, Value>,
) -> Result<Value, String> {
    let arg = |k: &str| args.get(k).and_then(Value::as_str);
    let db = arg("database").unwrap_or(&b.auth_database);
    let sql = arg("sql").unwrap_or_default();
    let table = arg("table").unwrap_or_default();
    let result = match config.engine {
        DatabaseEngine::Postgresql => {
            let user = config
                .postgresql
                .as_mut()
                .ok_or("Missing PostgreSQL settings")?;
            user.username = b.username.clone();
            user.password = Some(password.into());
            user.database = db.into();
            let e = pg::connect(&config, db).await?;
            let query = match name {
                "connect" => return Ok(json!({"connectionId":"preconfigured","database":db})),
                "list_databases" => pg::DATABASES,
                "list_schemas" => pg::SCHEMAS,
                "list_tables" => pg::TABLES,
                "describe_table" => &pg::describe(arg("schema").unwrap_or("public"), table),
                "list_indexes" => pg::INDEXES,
                "list_functions" => pg::FUNCTIONS,
                "list_roles" => pg::ROLES,
                "list_privileges" => postgres_api::PRIVILEGES,
                "server_status" => pg::STATUS,
                "active_queries" => pg::ACTIVITY,
                "query_statistics" => &e.stats().await?,
                "replication_status" => pg::REPLICATION,
                "execute_sql" | "export" => {
                    e.restore_path().await?;
                    sql
                }
                "explain_query" => {
                    e.restore_path().await?;
                    &format!("EXPLAIN (FORMAT JSON) {sql}")
                }
                _ => return Err("Unknown PostgreSQL tool".into()),
            };
            e.execute(query).await?
        }
        DatabaseEngine::Clickhouse => {
            let user = config
                .clickhouse
                .as_mut()
                .ok_or("Missing ClickHouse settings")?;
            user.username = b.username.clone();
            user.password = Some(password.into());
            user.database = db.into();
            let query = match name {
                "connect" => "SELECT currentDatabase()",
                "list_databases" => "SELECT name, engine FROM system.databases",
                "list_tables" => {
                    "SELECT name,engine,total_rows,total_bytes FROM system.tables WHERE database=currentDatabase()"
                }
                "describe_table" => &format!("DESCRIBE TABLE {}", ch::identifier(table)?),
                "list_columns" => {
                    "SELECT table,name,type,default_kind FROM system.columns WHERE database=currentDatabase()"
                }
                "list_users" => ch::USERS,
                "list_roles" => ch::ROLES,
                "list_privileges" => ch::GRANTS,
                "execute_sql" | "export" => sql,
                "explain_query" => &format!("EXPLAIN {sql}"),
                "server_status" => "SELECT version(),hostName(),uptime(),currentDatabase()",
                "active_queries" => "SELECT query_id,user,elapsed,query FROM system.processes",
                "query_history" => {
                    "SELECT event_time,user,query_duration_ms,query FROM system.query_log WHERE type='QueryFinish' ORDER BY event_time DESC LIMIT 100"
                }
                "replication_status" => {
                    "SELECT database,table,is_leader,absolute_delay,queue_size FROM system.replicas"
                }
                _ => return Err("Unknown ClickHouse tool".into()),
            };
            let result = ch::ClickHouseProvider::mcp_query(&config, query).await?;
            if name == "connect" {
                return Ok(json!({"connectionId":"preconfigured","database":db}));
            }
            result
        }
        _ => return Err("Expected SQL engine".into()),
    };
    if result.to_string().len() > 1024 * 1024 {
        return Err("Result exceeds 1 MiB. Check writes before retrying".into());
    }
    Ok(result)
}
