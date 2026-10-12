/**
 * Live check for utils.EnsureIndexes: the legacy upgrade path (a non-unique status index with
 * duplicate rows, the old 3-key Messages index), idempotency, and retention changes
 * (TTL create -> collMod -> drop). Needs a MongoDB:
 *   UF_TEST_MONGO=mongodb://127.0.0.1:27017 node test-indexes.js   (skips cleanly when unset)
 */
const assert = require('assert');
const uri = process.env.UF_TEST_MONGO;
if (!uri) {
  console.log('test-indexes: UF_TEST_MONGO not set, skipping');
  process.exit(0);
}
const { MongoClient } = require('mongodb');
const dbName = `UFIndexTest_${process.pid}`;
global.SAVEPATH = './';
global.logger = { info() {}, debug() {}, warn: (m) => console.log('  warn:', m), error: (m) => console.log('  error:', m) };
global.config = { DBServer: uri, DB: dbName, LogRetentionDays: 30, MessageRetentionDays: 0 };
const { EnsureIndexes } = require('./utils');
const { closeDb } = require('./models/db');

const byKeys = (list, keys) => list.find((ix) => JSON.stringify(ix.key) === JSON.stringify(keys));

(async () => {
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(dbName);
  try {
    // Legacy state: non-unique status index + duplicate rows, old 3-key Messages index.
    const pms = db.collection('PlayerMessagesStatus');
    await pms.createIndex({ Mod: 1, Queue: 1, playerGuid: 1 });
    await pms.insertMany([
      { Mod: 'm', Queue: 'q', playerGuid: 'p', lastRead: new Date('2026-01-01') },
      { Mod: 'm', Queue: 'q', playerGuid: 'p', lastRead: new Date('2026-02-01') },
      { Mod: 'm', Queue: 'q', playerGuid: 'other', lastRead: new Date('2026-01-01') },
    ]);
    await db.collection('Messages').createIndex({ Mod: 1, Queue: 1, createdAt: 1 });
    // A V1 object (body under "Data") and a legacy non-unique Objects index with duplicate rows.
    const objects = db.collection('Objects');
    await objects.createIndex({ ObjectId: 1, Mod: 1 });
    await objects.insertMany([
      { ObjectId: 'v1', Mod: 'm', Data: { Coins: 7 } },
      { ObjectId: 'dup', Mod: 'm', data: { a: 1 } },
      { ObjectId: 'dup', Mod: 'm', data: { a: 2 } },
    ]);
    // Three Pending summaries for one chat: one stale, two young duplicates.
    await db.collection('ChatSummaries').insertMany([
      { ChatId: 'c1', SummaryId: 's1', Status: 'Pending', createdAt: new Date(Date.now() - 10 * 60 * 1000) },
      { ChatId: 'c1', SummaryId: 's2', Status: 'Pending', createdAt: new Date() },
      { ChatId: 'c1', SummaryId: 's3', Status: 'Pending', createdAt: new Date() },
    ]);

    assert.strictEqual(await EnsureIndexes(), true, 'first run reports success');

    const v1 = await objects.findOne({ ObjectId: 'v1' });
    assert.deepStrictEqual(v1.data, { Coins: 7 }, 'V1 Data migrated to data');
    assert.strictEqual(v1.Data, undefined, 'V1 Data field removed');
    const objIdx = byKeys(await objects.indexes(), { ObjectId: 1, Mod: 1 });
    assert.ok(objIdx && !objIdx.unique, 'duplicates keep the legacy non-unique Objects index (no drop/rebuild churn)');
    assert.strictEqual(await objects.countDocuments({ ObjectId: 'dup' }), 2, 'duplicate objects are never deleted');

    assert.ok(byKeys(await pms.indexes(), { Mod: 1, Queue: 1, playerGuid: 1 }).unique, 'status index became unique');
    const kept = await pms.find({ playerGuid: 'p' }).toArray();
    assert.strictEqual(kept.length, 1, 'duplicates collapsed');
    assert.strictEqual(kept[0].lastRead.toISOString(), '2026-02-01T00:00:00.000Z', 'newest lastRead kept');
    assert.strictEqual(await pms.countDocuments(), 2, 'other rows untouched');

    const msgIdx = await db.collection('Messages').indexes();
    assert.ok(byKeys(msgIdx, { Mod: 1, Queue: 1, createdAt: 1, _id: 1 }), '4-key Messages index created');
    assert.ok(!byKeys(msgIdx, { Mod: 1, Queue: 1, createdAt: 1 }), 'legacy 3-key index dropped');
    const mTtl = byKeys(msgIdx, { createdAt: 1 });
    assert.ok(!mTtl || mTtl.expireAfterSeconds === undefined, 'no Messages TTL while MessageRetentionDays is 0');

    assert.strictEqual(byKeys(await db.collection('Logs').indexes(), { LoggedDateTime: 1 }).expireAfterSeconds, 30 * 86400, 'Logs TTL = 30 days');

    const disc = byKeys(await db.collection('Players').indexes(), { 'Discord.id': 1 });
    assert.ok(disc && disc.unique && disc.partialFilterExpression, 'Discord.id partial unique index');

    const slot = byKeys(await db.collection('ChatSummaries').indexes(), { ChatId: 1 });
    assert.ok(slot && slot.unique && slot.partialFilterExpression, 'ChatSummaries pending slot is a partial unique index');
    assert.strictEqual(await db.collection('ChatSummaries').countDocuments({ Status: 'Pending' }), 0, 'stale and duplicate pending summaries retired');
    assert.strictEqual(await db.collection('ChatSummaries').countDocuments(), 3, 'summary rows kept (retired, not deleted)');

    assert.strictEqual(await EnsureIndexes(), true, 'second run (idempotent) reports success');

    // Retention changes: collMod in place, then back to a plain index, then enable Messages TTL.
    global.config.LogRetentionDays = 7;
    assert.strictEqual(await EnsureIndexes(), true);
    assert.strictEqual(byKeys(await db.collection('Logs').indexes(), { LoggedDateTime: 1 }).expireAfterSeconds, 7 * 86400, 'Logs TTL changed in place');
    global.config.LogRetentionDays = 0;
    global.config.MessageRetentionDays = 1;
    assert.strictEqual(await EnsureIndexes(), true);
    assert.strictEqual(byKeys(await db.collection('Logs').indexes(), { LoggedDateTime: 1 }).expireAfterSeconds, undefined, 'Logs TTL removed, plain index kept');
    assert.strictEqual(byKeys(await db.collection('Messages').indexes(), { createdAt: 1 }).expireAfterSeconds, 86400, 'Messages TTL created');
    assert.strictEqual(byKeys(await db.collection('Messages').indexes(), { createdAt: 1 }).name, 'uf_retention', 'service TTLs carry the managed name');

    // A hand-made auto-delete rule (any other name) survives while the retention setting is 0.
    await db.collection('Logs').dropIndex(byKeys(await db.collection('Logs').indexes(), { LoggedDateTime: 1 }).name);
    await db.collection('Logs').createIndex({ LoggedDateTime: 1 }, { expireAfterSeconds: 3600 });
    assert.strictEqual(await EnsureIndexes(), true);
    assert.strictEqual(byKeys(await db.collection('Logs').indexes(), { LoggedDateTime: 1 }).expireAfterSeconds, 3600, 'hand-made Logs TTL kept at retention 0');
    global.config.LogRetentionDays = 2;
    assert.strictEqual(await EnsureIndexes(), true);
    assert.strictEqual(byKeys(await db.collection('Logs').indexes(), { LoggedDateTime: 1 }).expireAfterSeconds, 2 * 86400, 'a retention above 0 still wins');

    console.log('test-indexes: all checks passed');
  } finally {
    await db.dropDatabase();
    await client.close();
    await closeDb();
  }
})().catch((e) => {
  console.error('test-indexes FAILED:', e);
  process.exit(1);
});
