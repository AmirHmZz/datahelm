import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

// mongosh exposes Node's assert, not the legacy mongo shell's eq/commandWorked helpers.
export function mongoEval(code) {
  return `assert.eq = assert.equal; assert.commandWorked = (result) => assert.equal(result.ok, 1); ${code}`;
}

export async function waitForDatabaseCopy(api, queued) {
  for (let attempt = 0; attempt < 240; attempt++) {
    const job = await api(`/database-copies/${queued.id}`);
    if (!["queued", "running"].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Database copy did not finish within two minutes");
}

// Called by validate-administration with its existing authenticated session and disposable DB.
export async function validateDatabaseCopies({
  api,
  version,
  config,
  sourceId,
  sourceDb,
}) {
  const other = version === 8 ? 9 : 8;
  const shell = (v, code) =>
    execFileSync(
      "docker",
      [
        "exec",
        `datahelm-test-mongo${v}`,
        "mongosh",
        "-u",
        "admin",
        "-p",
        "datahelm-test-only",
        "--authenticationDatabase",
        "admin",
        "--quiet",
        "--eval",
        mongoEval(code),
      ],
      { encoding: "utf8" },
    ).trim();
  const destinationConfig = {
    ...config,
    name: `Copy destination MongoDB ${other}`,
    uri: config.uri
      .replace(`mongo${version}:`, `mongo${other}:`)
      .replace(
        `:2801${version === 8 ? 8 : 9}/`,
        `:2801${other === 8 ? 8 : 9}/`,
      ),
  };
  const destinationId = (await api("/connections", "POST", destinationConfig))
    .id;
  const connectionIds = [destinationId];
  const otherDb = `${sourceDb}_copy`;
  const wait = (queued) => waitForDatabaseCopy(api, queued);
  const copy = async (
    source,
    destination,
    sourceDatabase = sourceDb,
    destinationDatabase = sourceDb,
  ) =>
    wait(
      await api("/database-copies", "POST", {
        source_connection_id: source,
        source_database: sourceDatabase,
        destination_connection_id: destination,
        destination_database: destinationDatabase,
        confirmation: destinationDatabase,
      }),
    );
  try {
    shell(
      version,
      `const d=db.getSiblingDB('${sourceDb}');
      d.createCollection('empty');
      d.createCollection('measurements_custom',{timeseries:{timeField:'ts',metaField:'sensor',bucketMaxSpanSeconds:300,bucketRoundingSeconds:300},expireAfterSeconds:31536000});
      d.measurements_custom.insertMany([{ts:new Date(),sensor:'a',n:1},{ts:new Date(),sensor:'b',n:2}]);
      d.createCollection('validated',{validator:{n:{$type:'number'}},validationLevel:'strict',validationAction:'error'});
      d.validated.insertOne({_id:1,n:42});
      d.validated.insertOne({_id:2,n:'historical-invalid'}, {bypassDocumentValidation:true});
      d.createCollection('collated',{collation:{locale:'en',strength:2}});
      d.collated.insertOne({_id:1,value:'Hello'});
      d.collated.createIndex({value:1},{unique:true,name:'value_unique'});
      d.events.createIndex({n:-1},{name:'n_partial',partialFilterExpression:{n:{$gt:0}},hidden:true});
      d.createView('nested_view','event_view',[]);
      d.createCollection('capped',{capped:true,size:1048576,max:10});d.capped.insertMany([{_id:1},{_id:2}]);
      d.createCollection('clustered',{clusteredIndex:{key:{_id:1},unique:true}});d.clustered.insertOne({_id:1});
      d.rich.insertOne({_id:ObjectId('0123456789abcdef01234567'),i:NumberInt(7),l:NumberLong('9007199254740993'),decimal:NumberDecimal('12345.6789'),bin:BinData(0,'AAEC'),uuid:UUID('01234567-89ab-cdef-0123-456789abcdef'),date:ISODate('2020-01-02T03:04:05Z'),regex:/abc/im,ts:Timestamp({t:123,i:4}),min:MinKey(),max:MaxKey(),password:'document-value-preserved'});
      d.rich.createIndex({password:'text'},{name:'text_search'});
      d.large.insertMany([{_id:1,payload:'x'.repeat(6*1024*1024)},{_id:2,payload:'y'.repeat(6*1024*1024)},{_id:3,payload:'z'.repeat(9*1024*1024)}]);
      d.bulk.insertMany(Array.from({length:1201},(_,i)=>({_id:i,n:i})));`,
    );
    shell(
      other,
      `const d=db.getSiblingDB('${sourceDb}');d.stale.insertOne({mustDisappear:true});d.createUser({user:'preserved',pwd:'test-copy-only-password',roles:[{role:'read',db:'${sourceDb}'}]});`,
    );
    const job = await copy(sourceId, destinationId);
    assert.equal(job.status, "succeeded", JSON.stringify(job));
    assert.equal(job.destination_drop_started, true);
    assert.ok(Number(job.documents_copied) > 1200);
    const expected = shell(
      version,
      `EJSON.stringify(db.getSiblingDB('${sourceDb}').rich.findOne(),{relaxed:false})`,
    );
    const actual = shell(
      other,
      `EJSON.stringify(db.getSiblingDB('${sourceDb}').rich.findOne(),{relaxed:false})`,
    );
    assert.equal(
      actual,
      expected,
      "BSON types and document contents must survive exactly",
    );
    shell(
      other,
      `const d=db.getSiblingDB('${sourceDb}');
      assert.eq(0,d.getCollectionInfos({name:'stale'}).length);
      assert.eq(0,d.empty.countDocuments({}));assert.eq(1,d.getCollectionInfos({name:'empty'}).length);
      assert.eq(1201,d.bulk.countDocuments({}));assert.eq(2,d.validated.countDocuments({}));
      assert.eq(3,d.large.countDocuments({}));assert.eq(9*1024*1024,d.large.findOne({_id:3}).payload.length);
      assert.eq('strict',d.getCollectionInfos({name:'validated'})[0].options.validationLevel);
      assert.eq(1,d.collated.countDocuments({value:'hello'}));assert(d.collated.getIndexes().some(i=>i.name==='value_unique'&&i.unique));
      assert(d.events.getIndexes().some(i=>i.name==='n_partial'&&i.hidden&&i.partialFilterExpression));
      assert(d.rich.getIndexes().some(i=>i.name==='text_search'&&i.weights.password===1));
      assert.eq(3,d.nested_view.countDocuments({}));assert.eq('view',d.getCollectionInfos({name:'nested_view'})[0].type);
      assert.eq('timeseries',d.getCollectionInfos({name:'measurements'})[0].type);assert.eq(2,d.measurements.countDocuments({}));
      const series=d.getCollectionInfos({name:'measurements_custom'})[0].options;
      assert.eq('sensor',series.timeseries.metaField);assert.eq(300,series.timeseries.bucketMaxSpanSeconds);assert.eq(300,series.timeseries.bucketRoundingSeconds);assert.eq(31536000,series.expireAfterSeconds);assert.eq(2,d.measurements_custom.countDocuments({}));
      ${version === 8 ? "assert.eq(false,d.getCollectionInfos({name:'measurements'})[0].options.timeseries.fixedBucketing);" : ""}
      assert.eq(true,d.getCollectionInfos({name:'capped'})[0].options.capped);assert.eq(2,d.capped.countDocuments({}));
      assert(d.getCollectionInfos({name:'clustered'})[0].options.clusteredIndex);assert.eq(1,d.clustered.countDocuments({}));
      assert(d.getUser('preserved'));assert.eq(null,d.getUser('reader'));
      assert.eq(0,d.getCollectionInfos({name:'system.profile'}).length);`,
    );

    for (const v of [version, other])
      shell(v, `db.getSiblingDB('${sourceDb}').large.drop()`);
    const renamed = await copy(sourceId, sourceId, sourceDb, otherDb);
    assert.equal(renamed.status, "succeeded", JSON.stringify(renamed));
    shell(
      version,
      `assert.eq(1201,db.getSiblingDB('${otherDb}').bulk.countDocuments({}));`,
    );

    const aliasId = (
      await api("/connections", "POST", {
        ...config,
        name: "Alias of copy source",
      })
    ).id;
    connectionIds.push(aliasId);
    const alias = await copy(sourceId, aliasId);
    assert.equal(alias.status, "failed");
    assert.equal(alias.destination_drop_started, false);
    assert.match(alias.error, /same database|UUID/);
    const missing = await copy(sourceId, destinationId, `${sourceDb}_missing`);
    assert.equal(missing.status, "failed");
    assert.equal(missing.destination_drop_started, false);

    shell(
      version,
      `const d=db.getSiblingDB('${sourceDb}');d.unsupported.insertOne({x:1});d.unsupported.createIndex({x:1},{name:'preparing'});assert.commandWorked(d.runCommand({collMod:'unsupported',index:{name:'preparing',prepareUnique:true}}));`,
    );
    const unsupported = await copy(sourceId, destinationId);
    assert.equal(unsupported.status, "failed");
    assert.equal(unsupported.destination_drop_started, false);
    assert.match(unsupported.error, /unsupported index/);
    shell(version, `db.getSiblingDB('${sourceDb}').unsupported.drop()`);

    const badAuth = (
      await api("/connections", "POST", {
        ...config,
        name: "Bad copy credentials",
        uri: config.uri.replace(
          "admin:datahelm-test-only@",
          "admin:incorrect-copy-password@",
        ),
      })
    ).id;
    connectionIds.push(badAuth);
    const authentication = await copy(badAuth, destinationId);
    assert.equal(authentication.status, "failed");
    assert.equal(authentication.destination_drop_started, false);

    shell(
      other,
      `db.getSiblingDB('admin').createUser({user:'${sourceDb}',pwd:'restricted-copy-only',roles:[{role:'read',db:'${sourceDb}'}]});`,
    );
    const restricted = (
      await api("/connections", "POST", {
        ...destinationConfig,
        name: "Restricted copy destination",
        uri: destinationConfig.uri.replace(
          "admin:datahelm-test-only@",
          `${sourceDb}:restricted-copy-only@`,
        ),
      })
    ).id;
    connectionIds.push(restricted);
    const denied = await copy(sourceId, restricted);
    assert.equal(denied.status, "failed");
    assert.equal(denied.destination_drop_started, false);
    assert.match(denied.error, /permission denied/);
    const unreadable = await copy(restricted, sourceId, sourceDb, otherDb);
    assert.equal(
      unreadable.status,
      "succeeded",
      `A read-only source account must be supported: ${JSON.stringify(unreadable)}`,
    );
    shell(
      other,
      `assert.eq(1201,db.getSiblingDB('${sourceDb}').bulk.countDocuments({}));`,
    );

    // Break the first write after drop. A retry would consume this one-shot failure and
    // incorrectly turn the copy into a success, so this also checks retryWrites=false.
    shell(
      other,
      `assert.commandWorked(db.adminCommand({configureFailPoint:'failCommand',mode:{times:1},data:{failCommands:['insert'],closeConnection:true,appName:'Datahelm'}}));`,
    );
    const networkFailure = await copy(sourceId, destinationId);
    assert.equal(networkFailure.status, "failed");
    assert.equal(networkFailure.destination_drop_started, true);
    assert.equal(networkFailure.documents_copied, "0");
    shell(
      other,
      `assert.commandWorked(db.adminCommand({configureFailPoint:'failCommand',mode:'off'}));assert.commandWorked(db.adminCommand({configureFailPoint:'failCommand',mode:{times:1},data:{failCommands:['insert'],blockConnection:true,blockTimeMS:3000,appName:'Datahelm'}}));`,
    );
    const body = {
      source_connection_id: sourceId,
      source_database: sourceDb,
      destination_connection_id: destinationId,
      destination_database: sourceDb,
      confirmation: sourceDb,
    };
    const slow = await api("/database-copies", "POST", body);
    await assert.rejects(
      () => api("/database-copies", "POST", body),
      /already active/,
    );
    for (const id of [sourceId, destinationId]) {
      await assert.rejects(
        () => api(`/connections/${id}`, "DELETE"),
        /in use by a database copy/,
      );
      await assert.rejects(
        () => api(`/connections/${id}`, "PUT", config),
        /in use by a database copy/,
      );
    }
    assert.equal((await wait(slow)).status, "succeeded");
    shell(
      other,
      `assert.commandWorked(db.adminCommand({configureFailPoint:'failCommand',mode:'off'}));`,
    );
    const audit = await api("/audit");
    assert.ok(
      audit.some(
        (row) => row.action === "database.copy" && row.outcome === "succeeded",
      ),
    );
    console.log(
      `MongoDB ${version} → ${other}: replacement, BSON, indexes/settings, views, time series, and preflight safeguards passed`,
    );
  } finally {
    for (const id of connectionIds) await api(`/connections/${id}`, "DELETE");
    shell(version, `db.getSiblingDB('${otherDb}').dropDatabase()`);
    shell(
      other,
      `db.getSiblingDB('${sourceDb}').dropUser('preserved');db.getSiblingDB('admin').dropUser('${sourceDb}');db.getSiblingDB('${sourceDb}').dropDatabase()`,
    );
  }
}
