use crate::{
    AppState,
    auth::ApiResult,
    mcp,
    postgres::{self as pg, ident, literal},
};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::get,
};
use serde::Deserialize;
use serde_json::{Value, json};
use utoipa::{IntoParams, OpenApi, ToSchema};

#[derive(OpenApi)]
#[openapi(
    paths(inspect, change),
    components(schemas(pg::PostgreSqlConfig, PgView, PgChange))
)]
struct Api;
pub fn openapi() -> utoipa::openapi::OpenApi {
    Api::openapi()
}
pub fn router() -> Router<AppState> {
    Router::new().route("/connections/{id}/postgresql", get(inspect).post(change))
}
#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum PgView {
    Databases,
    Status,
    Schemas,
    Tables,
    Columns,
    Constraints,
    Indexes,
    Functions,
    Roles,
    Memberships,
    Privileges,
    Activity,
    Statistics,
    Replication,
    Wal,
    Slots,
}
#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in=Query)]
struct Filter {
    view: PgView,
    database: Option<String>,
    schema: Option<String>,
    table: Option<String>,
}

pub const PRIVILEGES:&str="SELECT * FROM (
 SELECT 'database' AS kind,datname::text AS object,datacl::text AS grants FROM pg_database WHERE datname=current_database()
 UNION ALL SELECT 'schema',nspname,nspacl::text FROM pg_namespace WHERE nspacl IS NOT NULL AND nspname !~ '^pg_' AND nspname<>'information_schema'
 UNION ALL SELECT 'relation',oid::regclass::text,relacl::text FROM pg_class WHERE relacl IS NOT NULL AND relnamespace NOT IN ('pg_catalog'::regnamespace,'information_schema'::regnamespace)
 UNION ALL SELECT 'column',attrelid::regclass::text||'.'||attname,attacl::text FROM pg_attribute WHERE attacl IS NOT NULL
 UNION ALL SELECT 'routine',oid::regprocedure::text,proacl::text FROM pg_proc WHERE proacl IS NOT NULL AND pronamespace<>'pg_catalog'::regnamespace
 UNION ALL SELECT 'default '||defaclobjtype::text,pg_get_userbyid(defaclrole)||' @ '||defaclnamespace::regnamespace::text,defaclacl::text FROM pg_default_acl
 ) acl ORDER BY kind,object";
#[utoipa::path(get,path="/api/v1/connections/{id}/postgresql",params(Filter),responses((status=200,body=Vec<Value>)))]
async fn inspect(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<Filter>,
) -> ApiResult<Json<Vec<Value>>> {
    use PgView::*;
    let e = s
        .postgres
        .entry(&s.store, &id, q.database.as_deref())
        .await?;
    let schema = literal(q.schema.as_deref().unwrap_or("public"));
    let table = literal(q.table.as_deref().unwrap_or(""));
    let sql = match q.view {
        Databases => pg::DATABASES,
        Status => pg::STATUS,
        Schemas => pg::SCHEMAS,
        Tables => pg::TABLES,
        Columns => &pg::describe(
            q.schema.as_deref().unwrap_or("public"),
            q.table.as_deref().unwrap_or(""),
        ),
        Constraints => &format!(
            "SELECT conname AS name,pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname={schema} AND c.relname={table}"
        ),
        Indexes => &format!(
            "{} AND schemaname={schema} AND tablename={table}",
            pg::INDEXES
        ),
        Functions => pg::FUNCTIONS,
        Roles => pg::ROLES,
        Privileges => PRIVILEGES,
        Memberships => {
            "SELECT pg_get_userbyid(roleid) AS role,pg_get_userbyid(member) AS member,admin_option,inherit_option,set_option FROM pg_auth_members"
        }
        Activity => pg::ACTIVITY,
        Statistics => &e.stats().await?,
        Replication => pg::REPLICATION,
        Wal => pg::WAL,
        Slots => pg::SLOTS,
    };
    Ok(Json(e.rows(sql).await?))
}
#[derive(Deserialize, ToSchema)]
#[serde(tag = "action", rename_all = "snake_case")]
enum PgChange {
    CreateDatabase {
        name: String,
    },
    DropDatabase {
        name: String,
    },
    ChangeDatabaseOwner {
        name: String,
        owner: String,
    },
    Role {
        name: String,
        create: bool,
        login: bool,
        inherit: bool,
        createdb: bool,
        createrole: bool,
        password: Option<String>,
    },
    Drop {
        name: String,
    },
    Membership {
        role: String,
        member: String,
        revoke: bool,
        admin: bool,
    },
    Privilege {
        role: String,
        kind: String,
        schema: String,
        object: String,
        column: String,
        privilege: String,
        revoke: bool,
        grant_option: bool,
        defaults: bool,
    },
    Signal {
        pid: i32,
        backend_start: String,
        query_start: Option<String>,
        terminate: bool,
    },
}
#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in=Query)]
struct Scope {
    database: String,
}
impl PgChange {
    fn sql(&self, db: &str) -> Result<String, String> {
        Ok(match self {
            Self::CreateDatabase { name } => format!("CREATE DATABASE {}", ident(name)?),
            Self::DropDatabase { name } => {
                if name == db {
                    return Err("Change the instance's initial database before deleting it".into());
                }
                format!("DROP DATABASE {}", ident(name)?)
            }
            Self::ChangeDatabaseOwner { name, owner } => {
                format!("ALTER DATABASE {} OWNER TO {}", ident(name)?, ident(owner)?)
            }
            Self::Role {
                name,
                create,
                login,
                inherit,
                createdb,
                createrole,
                password,
            } => {
                let mut sql = format!(
                    "{} ROLE {}",
                    if *create { "CREATE" } else { "ALTER" },
                    ident(name)?
                );
                for (flag, attr) in [
                    (login, "LOGIN"),
                    (inherit, "INHERIT"),
                    (createdb, "CREATEDB"),
                    (createrole, "CREATEROLE"),
                ] {
                    sql.push_str(if *flag { " " } else { " NO" });
                    sql.push_str(attr);
                }
                if let Some(p) = password.as_ref().filter(|p| !p.is_empty()) {
                    if p.contains('\0') {
                        return Err("Invalid password".into());
                    }
                    sql += &format!(" PASSWORD {}", literal(p));
                }
                sql
            }
            Self::Drop { name } => format!("DROP ROLE {}", ident(name)?),
            Self::Membership {
                role,
                member,
                revoke,
                admin,
            } => {
                let role = ident(role)?;
                let member = ident(member)?;
                if *revoke {
                    format!("REVOKE {role} FROM {member}")
                } else {
                    format!(
                        "GRANT {role} TO {member}{}",
                        if *admin { " WITH ADMIN OPTION" } else { "" }
                    )
                }
            }
            Self::Privilege {
                role,
                kind,
                schema,
                object,
                column,
                privilege,
                revoke,
                grant_option,
                defaults,
            } => {
                if !matches!(
                    privilege.as_str(),
                    "ALL"
                        | "CONNECT"
                        | "CREATE"
                        | "TEMPORARY"
                        | "USAGE"
                        | "SELECT"
                        | "INSERT"
                        | "UPDATE"
                        | "DELETE"
                        | "TRUNCATE"
                        | "REFERENCES"
                        | "TRIGGER"
                        | "EXECUTE"
                ) {
                    return Err("Invalid privilege".into());
                }
                let mut access = privilege.clone();
                let mut prefix = String::new();
                let target = if *defaults {
                    let group = match kind.as_str() {
                        "table" => "TABLES",
                        "sequence" => "SEQUENCES",
                        "routine" => "ROUTINES",
                        "schema" => "SCHEMAS",
                        _ => return Err("Unsupported default privilege".into()),
                    };
                    prefix = "ALTER DEFAULT PRIVILEGES ".into();
                    if !schema.is_empty() && kind != "schema" {
                        prefix += &format!("IN SCHEMA {} ", ident(schema)?);
                    }
                    group.to_owned()
                } else {
                    match kind.as_str() {
                        "database" => format!("DATABASE {}", ident(db)?),
                        "schema" => format!("SCHEMA {}", ident(schema)?),
                        "table" | "column" | "sequence" | "routine" => {
                            if kind == "column" {
                                access += &format!(" ({})", ident(column)?);
                            }
                            let ty = if kind == "column" {
                                "TABLE".into()
                            } else {
                                kind.to_uppercase()
                            };
                            format!("{ty} {}.{}", ident(schema)?, ident(object)?)
                        }
                        _ => return Err("Invalid object type".into()),
                    }
                };
                let role = ident(role)?;
                if *revoke {
                    format!(
                        "{prefix}REVOKE {}{access} ON {target} FROM {role}",
                        if *grant_option {
                            "GRANT OPTION FOR "
                        } else {
                            ""
                        }
                    )
                } else {
                    format!(
                        "{prefix}GRANT {access} ON {target} TO {role}{}",
                        if *grant_option {
                            " WITH GRANT OPTION"
                        } else {
                            ""
                        }
                    )
                }
            }
            Self::Signal {
                pid,
                backend_start,
                query_start,
                terminate,
            } => {
                let function = if *terminate {
                    "pg_terminate_backend"
                } else {
                    "pg_cancel_backend"
                };
                let query = if *terminate {
                    String::new()
                } else {
                    format!(
                        " AND state='active' AND query_start={}::timestamptz",
                        literal(query_start.as_deref().ok_or("Query no longer running")?)
                    )
                };
                format!(
                    "SELECT {function}(pid) AS sent FROM pg_stat_activity WHERE pid={pid} AND backend_start={}::timestamptz AND backend_type='client backend' AND pid<>pg_backend_pid() AND datname=current_database(){query}",
                    literal(backend_start)
                )
            }
        })
    }
}
#[utoipa::path(post,path="/api/v1/connections/{id}/postgresql",params(Scope),request_body=PgChange,responses((status=200,body=Value)))]
async fn change(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<Scope>,
    Json(input): Json<PgChange>,
) -> ApiResult<Json<Value>> {
    let _guard = s.mcp.changes.write().await;
    let action = match &input {
        PgChange::Signal {
            terminate: true, ..
        } => "postgresql.terminate",
        PgChange::Signal { .. } => "postgresql.cancel",
        PgChange::CreateDatabase { .. } => "postgresql.create_database",
        PgChange::DropDatabase { .. } => "postgresql.drop_database",
        PgChange::ChangeDatabaseOwner { .. } => "postgresql.change_database_owner",
        PgChange::Role { .. } => "postgresql.role",
        PgChange::Drop { .. } => "postgresql.drop",
        PgChange::Membership { .. } => "postgresql.membership",
        PgChange::Privilege { .. } => "postgresql.privilege",
    };
    let result: Result<(), String> = async {
        let database = match &input {
            PgChange::CreateDatabase { .. }
            | PgChange::DropDatabase { .. }
            | PgChange::ChangeDatabaseOwner { .. } => {
                s.store
                    .config(&id)
                    .await?
                    .postgresql
                    .ok_or("Select a PostgreSQL instance")?
                    .database
            }
            _ => q.database,
        };
        let sql = input.sql(&database)?;
        let e = s.postgres.entry(&s.store, &id, Some(&database)).await?;
        if let PgChange::DropDatabase { name } = &input {
            s.postgres.evict_database(&id, name).await;
        }
        let reply = e.execute(&sql).await?;
        match &input {
            PgChange::Signal { .. } if reply["rows"][0]["sent"] != "t" => {
                return Err("Session changed or signal was refused. Refresh operations".into());
            }
            PgChange::Drop { name } => mcp::account_changed(&s, &id, name, None).await?,
            PgChange::Role {
                name,
                login,
                password,
                ..
            } => {
                if !login {
                    mcp::account_changed(&s, &id, name, None).await?;
                } else if let Some(p) = password.as_deref().filter(|p| !p.is_empty()) {
                    mcp::account_changed(&s, &id, name, Some(p)).await?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    .await;
    s.store
        .audit(action, &id, if result.is_ok() { "ok" } else { "failed" })
        .await;
    result?;
    Ok(Json(json!({"ok":true})))
}
