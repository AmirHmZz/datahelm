use crate::provider::error;
use futures_util::TryStreamExt;
use mongodb::{
    Client, Cursor, Database,
    bson::{Bson, Document, doc},
    options::UpdateModifications,
};
use rmcp::model::{Tool, ToolAnnotations};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

const QUERY_MS: i64 = 15_000;
const RESPONSE_BYTES: usize = 1024 * 1024;
const DOCUMENTS_LIMIT: usize = 1000;

#[derive(Clone, Copy)]
pub(super) struct ToolSpec {
    pub(super) name: &'static str,
    doc: &'static str,
    scope: &'static str,
    input: &'static str,
    read_only: bool,
}

macro_rules! tool {
    ($name:literal, $doc:literal, $scope:literal, $input:literal, $read:literal) => {
        ToolSpec {
            name: $name,
            doc: $doc,
            scope: $scope,
            input: $input,
            read_only: $read,
        }
    };
}

const TOOLS: &[ToolSpec] = &[
    tool!(
        "connect",
        "Open this token's assigned MongoDB connection.",
        "",
        "",
        false
    ),
    tool!(
        "disconnect",
        "Close this token's logical connection.",
        "",
        "connectionId:string",
        false
    ),
    tool!(
        "list-connections",
        "List this token's assigned connection.",
        "",
        "",
        true
    ),
    tool!(
        "list-databases",
        "List databases visible to the bound user.",
        "connection",
        "",
        true
    ),
    tool!(
        "list-collections",
        "List collections visible to the bound user.",
        "database",
        "",
        true
    ),
    tool!(
        "collection-indexes",
        "Describe the collection's indexes.",
        "collection",
        "",
        true
    ),
    tool!(
        "collection-schema",
        "Infer field types from a sample of documents.",
        "collection",
        "sampleSize?:integer responseBytesLimit?:integer",
        true
    ),
    tool!(
        "collection-storage-size",
        "Return the collection's allocated storage size.",
        "collection",
        "",
        true
    ),
    tool!(
        "db-stats",
        "Return database statistics.",
        "database",
        "",
        true
    ),
    tool!(
        "find",
        "Query documents using a filter, projection and sort.",
        "collection",
        "filter?:ejson projection?:ejson sort?:ejson limit?:integer responseBytesLimit?:integer",
        true
    ),
    tool!(
        "count",
        "Count documents matching a query.",
        "collection",
        "query?:ejson",
        true
    ),
    tool!(
        "aggregate",
        "Run a collection aggregation. A pipeline can write using $out or $merge.",
        "collection",
        "pipeline:documents responseBytesLimit?:integer",
        false
    ),
    tool!(
        "aggregate-db",
        "Run a database-level aggregation. A pipeline can write using $out or $merge.",
        "database",
        "pipeline:documents responseBytesLimit?:integer",
        false
    ),
    tool!(
        "explain",
        "Inspect the execution plan for find, count or a read-only aggregation.",
        "collection",
        "method:method verbosity?:verbosity",
        true
    ),
    tool!(
        "export",
        "Export query results to a short-lived Extended JSON resource.",
        "collection",
        "exportTitle:string exportTarget:export jsonExportFormat?:format",
        true
    ),
    tool!(
        "mongodb-logs",
        "Read recent MongoDB logs or startup warnings.",
        "connection",
        "type?:log limit?:integer",
        true
    ),
    tool!(
        "insert-many",
        "Insert documents into the collection.",
        "collection",
        "documents:documents",
        false
    ),
    tool!(
        "update-many",
        "Update matching documents, optionally inserting an upsert.",
        "collection",
        "filter?:ejson update:update upsert?:boolean",
        false
    ),
    tool!(
        "delete-many",
        "Delete matching documents. An empty filter matches the entire collection.",
        "collection",
        "filter?:ejson",
        false
    ),
    tool!(
        "create-collection",
        "Create a collection.",
        "collection",
        "",
        false
    ),
    tool!(
        "rename-collection",
        "Rename a collection in the same database.",
        "collection",
        "newName:string dropTarget?:boolean",
        false
    ),
    tool!(
        "drop-collection",
        "Drop a collection or view.",
        "collection",
        "",
        false
    ),
    tool!(
        "drop-database",
        "Drop a database and its collections.",
        "database",
        "",
        false
    ),
    tool!(
        "create-index",
        "Create a classic index or a search index when the deployment supports it.",
        "collection",
        "name?:string definition:index",
        false
    ),
    tool!(
        "drop-index",
        "Drop a classic or search index by name.",
        "collection",
        "indexName:string type:indexType",
        false
    ),
];

pub(super) fn lookup(name: &str) -> Option<&'static ToolSpec> {
    TOOLS.iter().find(|tool| tool.name == name)
}

impl ToolSpec {
    fn fields(&self) -> impl Iterator<Item = (&str, bool, &str)> {
        let scope = match self.scope {
            "connection" | "database" => "connectionId:string",
            "collection" => "connectionId:string collection:string",
            _ if self.name == "connect" => "connectionId:string",
            _ => "",
        };
        scope
            .split_whitespace()
            .chain(self.input.split_whitespace())
            .map(|field| {
                let (name, kind) = field.split_once(':').expect("tool input descriptor");
                (name.trim_end_matches('?'), !name.ends_with('?'), kind)
            })
    }
}

fn schema(kind: &str) -> Value {
    match kind {
        "string" | "integer" | "boolean" => json!({"type":kind}),
        "ejson" => {
            json!({"type":"object", "description":"MongoDB document using Extended JSON for BSON types"})
        }
        "documents" => json!({"type":"array", "items":{"type":"object"}}),
        "update" => json!({"anyOf":[schema("ejson"),schema("documents")]}),
        "verbosity" => {
            json!({"type":"string","enum":["queryPlanner","executionStats","allPlansExecution"]})
        }
        "format" => json!({"type":"string","enum":["relaxed","canonical"]}),
        "log" => json!({"type":"string","enum":["global","startupWarnings"]}),
        "indexType" => json!({"type":"string","enum":["classic","search"]}),
        "method" | "export" => {
            let names = if kind == "method" {
                vec!["find", "aggregate", "count"]
            } else {
                vec!["find", "aggregate"]
            };
            let options = names.into_iter().map(|name| {
                let args = match name {
                    "find" => json!({"type":"object","properties":{"filter":schema("ejson"),"projection":schema("ejson"),"sort":schema("ejson"),"limit":schema("integer")}}),
                    "aggregate" => json!({"type":"object","properties":{"pipeline":schema("documents")},"required":["pipeline"]}),
                    _ => json!({"type":"object","properties":{"query":schema("ejson")}}),
                };
                json!({"type":"object","properties":{"name":{"type":"string","const":name},"arguments":args},"required":["name","arguments"]})
            }).collect::<Vec<_>>();
            json!({"type":"array","minItems":1,"maxItems":1,"items":{"anyOf":options}})
        }
        "index" => {
            json!({"type":"array","minItems":1,"maxItems":1,"items":{"type":"object","properties":{
            "type":{"type":"string","enum":["classic","search","vectorSearch"]},
            "keys":schema("ejson"),"definition":schema("ejson"),"fields":{"type":"array","items":{"type":"object"}},
            "mappings":schema("ejson")
        },"required":["type"]}})
        }
        _ => unreachable!("tool field descriptor"),
    }
}

pub(super) fn definitions() -> Vec<Tool> {
    TOOLS
        .iter()
        .map(|tool| {
            let mut properties = Map::new();
            let mut required = Vec::new();
            for (name, mandatory, kind) in tool.fields() {
                properties.insert(name.into(), schema(kind));
                if mandatory {
                    required.push(name);
                }
            }
            let input = Map::from_iter([
                ("type".into(), json!("object")),
                ("properties".into(), Value::Object(properties)),
                ("required".into(), json!(required)),
                ("additionalProperties".into(), json!(false)),
            ]);
            Tool::new(tool.name, tool.doc, input)
                .with_annotations(ToolAnnotations::new().read_only(tool.read_only))
        })
        .collect()
}

pub(super) fn validate(tool: &ToolSpec, args: &Map<String, Value>) -> Result<(), String> {
    for (name, required, kind) in tool.fields() {
        let Some(value) = args.get(name) else {
            if required {
                return Err(format!("Missing required argument: {name}"));
            }
            continue;
        };
        let valid = match kind {
            "string" => value
                .as_str()
                .is_some_and(|text| !text.is_empty() && !text.contains('\0')),
            "integer" => value.as_u64().is_some_and(|n| n > 0),
            "boolean" => value.is_boolean(),
            "ejson" => value.is_object(),
            "documents" => value
                .as_array()
                .is_some_and(|array| array.iter().all(Value::is_object)),
            "update" => value.is_object() || value.is_array(),
            "method" | "export" | "index" => value
                .as_array()
                .is_some_and(|array| array.len() == 1 && array[0].is_object()),
            _ => schema(kind)["enum"]
                .as_array()
                .is_some_and(|choices| choices.contains(value)),
        };
        if !valid {
            return Err(format!("Invalid argument: {name}"));
        }
    }
    if args
        .keys()
        .any(|name| !tool.fields().any(|(field, _, _)| field == name))
    {
        return Err("This tool received an unsupported argument".into());
    }
    Ok(())
}

fn document(value: &Value) -> Result<Document, String> {
    match Bson::try_from(value.clone()) {
        Ok(Bson::Document(document)) => Ok(document),
        _ => Err("Expected an Extended JSON document".into()),
    }
}

fn documents(value: &Value) -> Result<Vec<Document>, String> {
    value
        .as_array()
        .ok_or("Expected an array of Extended JSON documents")?
        .iter()
        .map(document)
        .collect()
}

fn reject_operators(value: &Value, forbidden: &[&str]) -> Result<(), String> {
    match value {
        Value::Object(object) => {
            for (key, value) in object {
                if forbidden.contains(&key.as_str()) {
                    return Err(
                        "This tool does not allow the requested MongoDB operator or stage".into(),
                    );
                }
                reject_operators(value, forbidden)?;
            }
        }
        Value::Array(array) => {
            for value in array {
                reject_operators(value, forbidden)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn extjson(document: Document, canonical: bool) -> Value {
    if canonical {
        Bson::Document(document).into_canonical_extjson()
    } else {
        Bson::Document(document).into_relaxed_extjson()
    }
}

async fn command(db: &Database, cmd: Document) -> Result<Document, String> {
    db.run_command(cmd).await.map_err(error)
}

async fn read_cursor(
    mut cursor: Cursor<Document>,
    limit: usize,
    bytes: usize,
    canonical: bool,
) -> Result<(Vec<Value>, bool), String> {
    let mut values = Vec::new();
    let mut remaining = bytes.saturating_sub(2);
    while let Some(document) = cursor.try_next().await.map_err(error)? {
        if values.len() == limit {
            return Ok((values, true));
        }
        let value = extjson(document, canonical);
        let length = serde_json::to_vec(&value)
            .map_err(|_| "Cannot encode MongoDB response")?
            .len()
            + 1;
        if length > remaining {
            return Ok((values, true));
        }
        remaining -= length;
        values.push(value);
    }
    Ok((values, false))
}

fn read_command(
    method: &str,
    collection: &str,
    args: &Value,
    allow_writes: bool,
) -> Result<Document, String> {
    let args = args.as_object().ok_or("Expected query arguments")?;
    let optional_doc = |name: &str| args.get(name).map(document).transpose();
    let required_doc = |name: &str| optional_doc(name).map(Option::unwrap_or_default);
    let mut cmd = match method {
        "find" => {
            let limit = match args.get("limit") {
                Some(value) => value
                    .as_u64()
                    .filter(|n| *n > 0)
                    .ok_or("Invalid find limit")?,
                None => DOCUMENTS_LIMIT as u64 + 1,
            };
            let mut cmd = doc! {"find":collection,"filter":required_doc("filter")?,"limit":limit.min(DOCUMENTS_LIMIT as u64 + 1) as i64,"batchSize":50};
            for field in ["projection", "sort"] {
                if let Some(value) = optional_doc(field)? {
                    cmd.insert(field, value);
                }
            }
            cmd
        }
        "count" => doc! {"count": collection, "query":required_doc("query")?},
        "aggregate" | "aggregate-db" => {
            let pipeline = args
                .get("pipeline")
                .ok_or("An aggregation pipeline is required")?;
            if !allow_writes {
                reject_operators(pipeline, &["$out", "$merge"])?;
            }
            let target = if method == "aggregate-db" {
                Bson::Int32(1)
            } else {
                Bson::String(collection.into())
            };
            doc! {"aggregate":target,"pipeline":documents(pipeline)?,"cursor":{"batchSize":50}}
        }
        _ => return Err("Unsupported query method".into()),
    };
    cmd.insert("maxTimeMS", QUERY_MS);
    Ok(cmd)
}

fn collect_schema(
    document: &Map<String, Value>,
    parent: &str,
    depth: usize,
    fields: &mut BTreeMap<String, BTreeSet<String>>,
) {
    if depth == 8 || fields.len() >= 500 {
        return;
    }
    for (key, value) in document {
        if fields.len() >= 500 {
            break;
        }
        let path = if parent.is_empty() {
            key.clone()
        } else {
            format!("{parent}.{key}")
        };
        let kind = if let Some(value) = value.as_object() {
            if value.len() == 1 {
                match value.keys().next().map(String::as_str) {
                    Some("$oid") => "objectId",
                    Some("$date") => "date",
                    Some("$numberInt") => "int",
                    Some("$numberLong") => "long",
                    Some("$numberDouble") => "double",
                    Some("$numberDecimal") => "decimal",
                    Some("$binary") => "binData",
                    _ => "object",
                }
            } else {
                "object"
            }
        } else if value.is_array() {
            "array"
        } else if value.is_string() {
            "string"
        } else if value.is_boolean() {
            "bool"
        } else if value.is_number() {
            "number"
        } else {
            "null"
        };
        fields.entry(path.clone()).or_default().insert(kind.into());
        if kind == "object" {
            collect_schema(
                value.as_object().expect("object field"),
                &path,
                depth + 1,
                fields,
            );
        }
    }
}

pub(super) async fn validate_database(client: &Client, database: &str) -> Result<(), String> {
    client.database(database)
        .run_cursor_command(doc! {"listCollections":1,"nameOnly":true,"authorizedCollections":true,"cursor":{"batchSize":1},"maxTimeMS":QUERY_MS})
        .await
        .map_err(error)?;
    Ok(())
}

pub(super) async fn execute(
    client: &Client,
    database: &str,
    tool: &str,
    args: &Map<String, Value>,
) -> Result<Value, String> {
    let args = Value::Object(args.clone());
    if tool != "insert-many" {
        reject_operators(&args, &["$where", "$function", "$accumulator"])?;
    }
    let db = client.database(database);
    let collection = args["collection"].as_str().unwrap_or("");
    let coll = db.collection::<Document>(collection);
    let number = |name: &str, default: usize, max: usize| {
        args[name]
            .as_u64()
            .unwrap_or(default as u64)
            .min(max as u64) as usize
    };
    let bytes = number("responseBytesLimit", RESPONSE_BYTES, RESPONSE_BYTES);
    let data = match tool {
        "list-databases" => extjson(
            command(
                &client.database("admin"),
                doc! {"listDatabases":1,"authorizedDatabases":true,"filter":{"name":database},"maxTimeMS":QUERY_MS},
            )
            .await?,
            false,
        ),
        "list-collections" => {
            let cursor = db.run_cursor_command(doc! {"listCollections":1,"nameOnly":true,"authorizedCollections":true,"cursor":{"batchSize":50},"maxTimeMS":QUERY_MS}).await.map_err(error)?;
            let (items, truncated) = read_cursor(cursor, DOCUMENTS_LIMIT, bytes, false).await?;
            json!({"collections":items,"truncated":truncated})
        }
        "collection-indexes" => {
            let cursor = db
                .run_cursor_command(
                    doc! {"listIndexes":collection,"cursor":{"batchSize":50},"maxTimeMS":QUERY_MS},
                )
                .await
                .map_err(error)?;
            let (items, truncated) = read_cursor(cursor, DOCUMENTS_LIMIT, bytes, false).await?;
            let used = serde_json::to_vec(&items)
                .map_err(|_| "Cannot encode indexes")?
                .len();
            // Some self-managed deployments also support search indexes.
            let search = db
                .run_cursor_command(doc! {
                    "aggregate":collection, "pipeline":[{"$listSearchIndexes":{}}],
                    "cursor":{"batchSize":50}, "maxTimeMS":QUERY_MS,
                })
                .await;
            let (search_indexes, search_truncated) = match search {
                Ok(cursor) => {
                    read_cursor(cursor, DOCUMENTS_LIMIT, bytes.saturating_sub(used), false).await?
                }
                Err(_) => (Vec::new(), false),
            };
            json!({"indexes":items,"searchIndexes":search_indexes,"truncated":truncated || search_truncated})
        }
        "collection-schema" => {
            let sample_size = number("sampleSize", 50, 500);
            let cursor = db.run_cursor_command(doc! {"aggregate":collection,"pipeline":[{"$sample":{"size":sample_size as i32}}],"cursor":{"batchSize":50},"maxTimeMS":QUERY_MS}).await.map_err(error)?;
            let (sample, truncated) = read_cursor(cursor, sample_size, bytes, true).await?;
            let mut fields = BTreeMap::new();
            for document in &sample {
                if let Some(document) = document.as_object() {
                    collect_schema(document, "", 0, &mut fields);
                }
            }
            json!({"sampledDocuments":sample.len(),"fields":fields,"truncated":truncated || fields.len() >= 500})
        }
        "collection-storage-size" => {
            let mut cursor = db
                .run_cursor_command(doc! {"aggregate":collection,"pipeline":[
                    {"$collStats":{"storageStats":{}}},
                    {"$group":{"_id":null,"size":{"$sum":"$storageStats.storageSize"}}}
                ],"cursor":{},"maxTimeMS":QUERY_MS})
                .await
                .map_err(error)?;
            let row = cursor.try_next().await.map_err(error)?.unwrap_or_default();
            let size = row
                .get_i64("size")
                .map(|n| n as f64)
                .or_else(|_| row.get_i32("size").map(f64::from))
                .or_else(|_| row.get_f64("size"))
                .unwrap_or_default();
            json!({"bytes":size,"megabytes":size / (1024.0 * 1024.0)})
        }
        "db-stats" => extjson(
            command(&db, doc! {"dbStats":1,"maxTimeMS":QUERY_MS}).await?,
            false,
        ),
        "count" => {
            let data = command(&db, read_command(tool, collection, &args, false)?).await?;
            json!({"count":data.get("n").cloned().unwrap_or(Bson::Int32(0)).into_relaxed_extjson()})
        }
        "find" | "aggregate" | "aggregate-db" | "export" => {
            let (method, options) = if tool == "export" {
                let target = &args["exportTarget"][0];
                let method = target["name"]
                    .as_str()
                    .filter(|name| matches!(*name, "find" | "aggregate"))
                    .ok_or("Unsupported export target")?;
                (method, &target["arguments"])
            } else {
                (tool, &args)
            };
            let cmd = read_command(method, collection, options, tool != "export")?;
            let cursor = db.run_cursor_command(cmd).await.map_err(error)?;
            let limit = options["limit"]
                .as_u64()
                .unwrap_or(DOCUMENTS_LIMIT as u64)
                .min(DOCUMENTS_LIMIT as u64) as usize;
            let (items, truncated) = read_cursor(
                cursor,
                limit,
                bytes,
                args["jsonExportFormat"] == "canonical",
            )
            .await?;
            json!({"documents":items,"truncated":truncated})
        }
        "explain" => {
            let method = &args["method"][0];
            let name = method["name"]
                .as_str()
                .filter(|name| matches!(*name, "find" | "count" | "aggregate"))
                .ok_or("Unsupported explain method")?;
            let mut inner = read_command(name, collection, &method["arguments"], false)?;
            inner.remove("maxTimeMS");
            let verbosity = args["verbosity"].as_str().unwrap_or("queryPlanner");
            extjson(
                command(
                    &db,
                    doc! {"explain":inner,"verbosity":verbosity,"maxTimeMS":QUERY_MS},
                )
                .await?,
                false,
            )
        }
        "mongodb-logs" => {
            let kind = args["type"].as_str().unwrap_or("global");
            let result = command(&client.database("admin"), doc! {"getLog":kind,"maxTimeMS":QUERY_MS}).await?;
            let lines = result
                .get_array("log")
                .map_err(|_| "MongoDB did not return a log")?;
            let count = number("limit", 50, 1024).min(lines.len());
            json!({"logs":lines[lines.len()-count..].iter().filter_map(Bson::as_str).collect::<Vec<_>>()})
        }
        "insert-many" => {
            let result = coll
                .insert_many(documents(&args["documents"])?)
                .await
                .map_err(error)?;
            let mut ids: Vec<_> = result.inserted_ids.into_iter().collect();
            ids.sort_unstable_by_key(|(position, _)| *position);
            json!({"insertedCount":ids.len(),"insertedIds":ids.into_iter().map(|(_, id)| id.into_relaxed_extjson()).collect::<Vec<_>>()})
        }
        "update-many" => {
            let filter = args
                .get("filter")
                .map(document)
                .transpose()?
                .unwrap_or_default();
            let update = if args["update"].is_array() {
                UpdateModifications::Pipeline(documents(&args["update"])?)
            } else {
                UpdateModifications::Document(document(&args["update"])?)
            };
            let result = coll
                .update_many(filter, update)
                .upsert(args["upsert"].as_bool().unwrap_or(false))
                .await
                .map_err(error)?;
            json!({"matchedCount":result.matched_count,"modifiedCount":result.modified_count,"upsertedId":result.upserted_id.map(Bson::into_relaxed_extjson)})
        }
        "delete-many" => {
            let filter = args
                .get("filter")
                .map(document)
                .transpose()?
                .unwrap_or_default();
            let result = coll.delete_many(filter).await.map_err(error)?;
            json!({"deletedCount":result.deleted_count})
        }
        "create-collection" => {
            db.create_collection(collection).await.map_err(error)?;
            json!({"database":db.name(),"collection":collection})
        }
        "rename-collection" => {
            let name = args["newName"].as_str().ok_or("Expected a new name")?;
            command(
                &client.database("admin"),
                doc! {
                    "renameCollection":format!("{}.{collection}",db.name()),
                    "to":format!("{}.{name}",db.name()),
                    "dropTarget":args["dropTarget"].as_bool().unwrap_or(false),
                    "maxTimeMS":QUERY_MS,
                },
            )
            .await?;
            json!({"database":db.name(),"collection":name})
        }
        "drop-collection" => {
            coll.drop().await.map_err(error)?;
            json!({"dropped":true})
        }
        "drop-database" => {
            db.drop().await.map_err(error)?;
            json!({"dropped":true})
        }
        "drop-index" => {
            let name = args["indexName"].as_str().ok_or("Expected an index name")?;
            if args["type"] == "search" {
                command(
                    &db,
                    doc! {"dropSearchIndex":collection,"name":name,"maxTimeMS":QUERY_MS},
                )
                .await?;
            } else {
                if name == "*" {
                    return Err("Specify a single index name".into());
                }
                coll.drop_index(name).await.map_err(error)?;
            }
            json!({"dropped":true})
        }
        "create-index" => {
            let input = &args["definition"][0];
            let kind = input["type"].as_str().ok_or("An index type is required")?;
            let name = args["name"].as_str();
            if kind == "classic" {
                let keys = document(&input["keys"])?;
                let index = mongodb::IndexModel::builder()
                    .keys(keys)
                    .options(
                        mongodb::options::IndexOptions::builder()
                            .name(name.map(str::to_owned))
                            .build(),
                    )
                    .build();
                let result = coll.create_index(index).await.map_err(error)?;
                json!({"indexes":[result.index_name]})
            } else {
                let mut definition = match kind {
                    "search" if input["definition"].is_null() => {
                        doc! {"mappings":document(&input["mappings"])?}
                    }
                    "vectorSearch" if input["definition"].is_null() => {
                        doc! {"fields":documents(&input["fields"])?}
                    }
                    "search" | "vectorSearch" => document(&input["definition"])?,
                    _ => return Err("Unsupported index type".into()),
                };
                if kind == "search" {
                    for field in [
                        "analyzer",
                        "searchAnalyzer",
                        "analyzers",
                        "synonyms",
                        "storedSource",
                    ] {
                        if let Some(value) = input.get(field) {
                            definition.insert(
                                field,
                                Bson::try_from(value.clone())
                                    .map_err(|_| "Invalid search index definition")?,
                            );
                        }
                    }
                }
                extjson(
                    command(
                        &db,
                        doc! {"createSearchIndexes":collection,"indexes":[
                            {"name":name.unwrap_or("default"),"type":kind,"definition":definition}
                        ],"maxTimeMS":QUERY_MS},
                    )
                    .await?,
                    false,
                )
            }
        }
        _ => return Err("Unknown MongoDB tool".into()),
    };
    if serde_json::to_vec(&data)
        .map_err(|_| "Cannot encode MongoDB response")?
        .len()
        > RESPONSE_BYTES + 128
    {
        return Err(
            "Result exceeds the MCP response size limit. Reduce the query or log limit.".into(),
        );
    }
    Ok(data)
}
