/**
 * Self-check for the data-core fixes (Globals / Players / Objects / Query / GetAuth).
 *
 *   node test-datacore.js                                         offline part only (no DB)
 *   UF_TEST_MONGO=mongodb://127.0.0.1:27018 node test-datacore.js   + live part on a throwaway database
 *
 * Offline: FixQuery prefixes field keys only, prepareQuery scoping/validation, reserved mod names.
 * Live (routers mounted in-process on an ephemeral loopback port, own database, dropped at the end):
 * Globals replace-on-Save + concurrent first saves, per-call transaction values, create-on-Load race,
 * dotted-Element transactions (Players/Objects), reserved mod 400, unknown update op -> Status Error,
 * GetAuth GUID normalization, Query oracle/caps/scoping/$elemMatch, Public.<mod> Player query,
 * player Query/Update refusal on Players, and DB-failure -> 500 (never a default) on every Load.
 */
const assert = require('assert');
const uri = process.env.UF_TEST_MONGO;

global.SAVEPATH = './';
global.logger = { info() {}, debug() {}, warn() {}, error: (m, meta) => process.env.UF_TEST_VERBOSE && console.log('  error:', m, meta && meta.error && meta.error.message) };
global.config = {
  DBServer: uri || 'mongodb://127.0.0.1:1', DB: `UFDatacoreTest_${process.pid}`,
  ServerAuth: ['K'.repeat(48)], ServerAuthLabels: ['test'], AllowClientWrite: true, RequestLimitQuery: 100000
};
const SERVER_KEY = global.config.ServerAuth[0];

const { FixQuery, prepareQuery } = require('./controllers/query');
const { isReservedPlayerMod } = require('./models/player');

// ---------- offline ----------
assert.deepStrictEqual(FixQuery({ list: { $elemMatch: { name: 'AK' } } }, 'data'), { 'data.list': { $elemMatch: { name: 'AK' } } }, '$elemMatch operand untouched');
assert.deepStrictEqual(FixQuery({ cfg: { a: 1, b: 2 } }, 'data'), { 'data.cfg': { a: 1, b: 2 } }, 'embedded-document equality untouched');
assert.deepStrictEqual(FixQuery({ $or: [{ a: 1 }, { 'data.b': 2 }], c: { $gt: 1 } }, 'data'), { $or: [{ 'data.a': 1 }, { 'data.b': 2 }], 'data.c': { $gt: 1 } }, 'logical operators recurse, already-prefixed keys kept');
assert.deepStrictEqual(FixQuery({ $expr: { $gt: ['$x', 1] } }, 'data'), { $expr: { $gt: ['$x', 1] } }, '$-keys untouched');
assert.deepStrictEqual(FixQuery({ score: -1 }, 'Public.Lead'), { 'Public.Lead.score': -1 }, 'sort spec prefixed with dotted ReturnCol');

const q = (Query, extra = {}) => ({ Query, OrderBy: '{}', ...extra });
assert.deepStrictEqual(prepareQuery(q('{"Mod":"other","a":1}'), 'Objects', 'm', false).query, { Mod: 'm', a: 1 }, 'player cannot override the URL mod');
assert.deepStrictEqual(prepareQuery(q('{"Mod":"other"}'), 'Objects', 'm', true).query, { Mod: 'other' }, 'server may target another mod');
assert.deepStrictEqual(prepareQuery(q('{}'), 'Players', 'Bank', true).query, { Bank: { $exists: true } }, 'empty Players query defaults to mod exists');
assert.deepStrictEqual(prepareQuery(q('{"x":1}', { FixQuery: 1 }), 'Players', 'Public.Lead', true).query, { 'Public.Lead.x': 1 }, 'FixQuery honours the dotted ReturnCol');
assert.ok(prepareQuery(q('{bad'), 'Objects', 'm', true).error, 'invalid JSON rejected');
assert.ok(prepareQuery(q('[1]'), 'Objects', 'm', true).error, 'non-object query rejected');
assert.ok(/\$where/.test(prepareQuery(q('{"$where":"1"}'), 'Objects', 'm', true).error), '$where rejected');
const marker = '{"$or":[{"ObjectId":"pub0"},{"ObjectId":"sec","$expr":{"$cond":[{"$regexMatch":{"input":"$data.code","regex":"^g"}},{"$toInt":{"$concat":["x",{"$toString":"$_id"}]}},false]}}]}';
assert.ok(/\$expr/.test(prepareQuery(q(marker), 'Objects', 'm', false).error), '$expr rejected for player tokens (throw/timing oracle)');
assert.ok(/\$expr/.test(prepareQuery(q('{}', { OrderBy: '{"$expr":1}' }), 'Objects', 'm', false).error), '$expr rejected in OrderBy too');
assert.ok(!prepareQuery(q(marker), 'Objects', 'm', true).error, '$expr still allowed for server keys');
// Players: simple regex patterns only (no data-dependent backtracking); server keys unrestricted.
const { isSimpleRegex } = require('./controllers/query');
for (const ok of ['^Admin', 'wolf', 'end$', '^[A-Z]{3}-\\d{4}$', 'red|blue|green', '^Admin.*', '\\(literal\\)+', 'a.?b']) {
  assert.ok(isSimpleRegex(ok), 'simple pattern allowed: ' + ok);
}
for (const bad of ['(a+)+$', '(a|aa)*b', '^(?=.*x)', '(\\w)\\1', 'a.*b.*c', '.{0,}x.+', 'x'.repeat(129), 5]) {
  assert.ok(!isSimpleRegex(bad), 'complex pattern refused: ' + bad);
}
const rq = (pattern, extra = {}) => q(JSON.stringify({ 'data.name': { $regex: pattern, ...extra } }));
assert.ok(!prepareQuery(rq('^Admin', { $options: 'i' }), 'Objects', 'm', false).error, 'documented prefix search still works for players');
assert.ok(/too complex/.test(prepareQuery(rq('(a+)+$'), 'Objects', 'm', false).error), 'catastrophic pattern refused for players');
assert.ok(/too complex/.test(prepareQuery(q('{"$or":[{"a":{"$not":{"$regex":"(x+)+y"}}}]}'), 'Objects', 'm', false).error), 'nested $regex found');
assert.ok(/\$options/.test(prepareQuery(rq('^a', { $options: 'x' }), 'Objects', 'm', false).error), 'only i/m/s options');
assert.ok(!prepareQuery(rq('(a+)+$'), 'Objects', 'm', true).error, 'server keys unrestricted');

for (const bad of ['GUID', 'AUTH', 'Discord', 'Public', '_id', 'LastUpdate', 'Discord.id', '$set']) assert.ok(isReservedPlayerMod(bad), `${bad} reserved`);
for (const ok of ['Bank', 'guid', 'PublicLead', 'MyMod.Sub', 'Discordia']) assert.ok(!isReservedPlayerMod(ok), `${ok} allowed`);
console.log('datacore offline checks passed');

if (!uri) {
  console.log('test-datacore: UF_TEST_MONGO not set, skipping live part');
  process.exit(0);
}

// ---------- live ----------
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { MongoClient } = require('mongodb');
const { ExtractAuthKey, EnsureIndexes, NormalizeToGUID } = require('./utils');
const { closeDb } = require('./models/db');

const app = express();
app.use(express.json());
app.use(ExtractAuthKey);
app.use('/Object', require('./controllers/object'));
app.use('/Player', require('./controllers/player'));
app.use('/Globals', require('./controllers/global'));
app.use('/GetAuth', require('./auth/controller'));

(async () => {
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, key = SERVER_KEY) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'auth-key': key }, body: JSON.stringify(body ?? {}) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json };
  };
  const admin = new MongoClient(uri);
  await admin.connect();
  const db = admin.db(global.config.DB);
  try {
    assert.strictEqual(await EnsureIndexes(), true, 'indexes created');

    // ----- Globals -----
    let r = await post('/Globals/Save/G1', { a: 1, b: 2 });
    assert.strictEqual(r.status, 200);
    r = await post('/Globals/Save/G1', { a: 5 });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual((await post('/Globals/Load/G1', {})).body, { a: 5 }, 'Save replaces the stored Data (removed keys are gone)');
    const saves = await Promise.all(Array.from({ length: 8 }, (_, i) => post('/Globals/Save/G2', { who: i })));
    assert.ok(saves.every(s => s.status === 200), `concurrent first saves all succeed: ${saves.map(s => s.status)}`);
    assert.strictEqual(await db.collection('Globals').countDocuments({ Mod: 'G2' }), 1, 'exactly one Globals doc');
    await post('/Globals/Save/G3', { n: 0 });
    const txs = await Promise.all(Array.from({ length: 20 }, () => post('/Globals/Transaction/G3', { Element: 'n', Value: 1 })));
    assert.deepStrictEqual([...new Set(txs.map(t => t.body.Value))].sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1), 'every concurrent transaction sees its own value');
    r = await post('/Globals/Transaction/G3', { Element: 'deep.count', Value: 2 });
    assert.deepStrictEqual([r.body.Status, r.body.Value], ['Success', 2], 'dotted Element transaction returns the value');
    assert.strictEqual((await post('/Globals/Transaction/Nope', { Element: 'n', Value: 1 })).body.Status, 'NotFound');
    r = await post('/Globals/Transaction/G3', { Value: 1 });
    assert.deepStrictEqual([r.status, r.body.Status], [200, 'Error'], 'Globals transaction without Element -> 200 Status Error');
    await post('/Globals/Save/G6', { arr: [1, 2] });
    r = await post('/Globals/Transaction/G6', { Element: 'arr.0', Value: 5 });
    assert.deepStrictEqual([r.body.Status, r.body.Value], ['Success', 6], 'array-index Element transaction returns the value');
    r = await post('/Globals/Update/G3', { Element: 'n', Operation: 'pul', Value: '1' });
    assert.deepStrictEqual([r.status, r.body.Status], [200, 'Error'], 'unknown operation -> 200 Status Error');
    r = await post('/Globals/Update/G3', { Element: 'a', Operation: 'set', Value: 'null' });
    assert.deepStrictEqual([r.status, r.body.Status], [200, 'Success'], 'setting null is a success');
    const loads = await Promise.all(Array.from({ length: 8 }, (_, i) => post('/Globals/Load/G4', { seed: i })));
    assert.ok(loads.every(l => l.status === 200), 'concurrent create-on-Load all 200');
    assert.strictEqual(new Set(loads.map(l => JSON.stringify(l.body))).size, 1, 'all callers get the one stored document');
    assert.deepStrictEqual((await post('/Globals/Load/G5', {})).body, {}, 'player-style empty Load of a missing global echoes {}');

    // ----- Players -----
    const steam = '76561198000000001';
    const G = NormalizeToGUID(steam);
    r = await post(`/GetAuth/${steam}`);
    assert.strictEqual(r.body.GUID, steam, 'GetAuth echoes the id as sent');
    assert.strictEqual(jwt.decode(r.body.AUTH).GUID, G, 'token carries the normalized GUID');
    const token = r.body.AUTH;
    assert.strictEqual(await db.collection('Players').countDocuments({ GUID: steam }), 0, 'no stray Players doc keyed by the raw SteamID');
    await post(`/Player/Save/${G}/Prof`, { Stats: { Kills: 1 } });
    assert.strictEqual((await post(`/Player/Load/${steam}/Prof`, {}, token)).status, 200, 'explicit SteamID route works with the token');
    r = await post(`/Player/Transaction/${G}/Prof`, { Element: 'Stats.Kills', Value: 1 });
    assert.deepStrictEqual([r.body.Status, r.body.Value], ['Success', 2], 'dotted Element player transaction returns Value');
    r = await post(`/Player/Transaction/${G}/Prof`, { Element: 'Stats.Kills', Value: 1000, Min: 0, Max: 100 });
    assert.deepStrictEqual([r.body.Status, r.body.Error, r.body.Value], ['Error', 'Out of Range', 2], 'bounded refusal reports Out of Range with the current value');
    const ptx = await Promise.all(Array.from({ length: 10 }, () => post(`/Player/Transaction/${G}/Prof`, { Element: 'Seq', Value: 1 })));
    assert.strictEqual(new Set(ptx.map(t => t.body.Value)).size, 10, 'concurrent player transactions return distinct values');
    for (const bad of ['GUID', 'AUTH', 'Discord', 'Public']) {
      assert.strictEqual((await post(`/Player/Save/${G}/${bad}`, { x: 1 })).status, 400, `mod ${bad} rejected`);
    }
    assert.strictEqual((await post(`/Player/Load/${G}/Prof`, {})).status, 200, 'player still intact after reserved attempts');
    r = await post(`/Player/Update/${G}/Prof`, { Element: 'Stats.Kills', Operation: 'pul', Value: '1' });
    assert.deepStrictEqual([r.status, r.body.Status], [200, 'Error'], 'unknown player update op -> 200 Status Error');
    r = await post(`/Player/Update/${G}/Prof`, { Element: 'Stats.Kills', Operation: 'set' });
    assert.deepStrictEqual([r.status, r.body.Status], [200, 'Error'], 'player update without Value -> 200 Status Error');
    r = await post(`/Player/Transaction/${G}/Prof`, { Value: 1 });
    assert.deepStrictEqual([r.status, r.body.Status], [200, 'Error'], 'player transaction without Element -> 200 Status Error');
    assert.strictEqual((await db.collection('Players').countDocuments({ GUID: G, 'Prof.undefined': { $exists: true } })), 0, 'no Prof.undefined written');
    await post(`/Player/Save/${G}/Arr`, { arr: [1] });
    r = await post(`/Player/Transaction/${G}/Arr`, { Element: 'arr.0', Value: 1 });
    assert.deepStrictEqual([r.body.Status, r.body.Value], ['Success', 2], 'player array-index transaction returns the value');
    r = await post(`/Player/Transaction/${G}/Arr`, { Element: 'arr.0', Value: -100, Min: 0, Max: 10 });
    assert.deepStrictEqual([r.body.Status, r.body.Error, r.body.Value], ['Error', 'Out of Range', 2], 'player bounded array-index refusal reports the current value');
    assert.strictEqual((await post(`/Player/Save/${G}/DiscordStats`, { msgs: 1 })).status, 200, 'DiscordStats is a legal mod name');

    // ----- Objects -----
    const creates = await Promise.all(Array.from({ length: 6 }, () => post('/Object/Load/fresh1/m', { v: 1 })));
    assert.ok(creates.every(c => c.status === 200 && c.body.v === 1), `concurrent first Loads: ${creates.map(c => c.status)}`);
    assert.strictEqual(await db.collection('Objects').countDocuments({ ObjectId: 'fresh1', Mod: 'm' }), 1, 'one object created');
    await post('/Object/Save/bank/m', { Accounts: { alice: 100 } });
    r = await post('/Object/Transaction/bank/m', { Element: 'Accounts.alice', Value: -500, Min: 0, Max: 1000 });
    assert.deepStrictEqual([r.body.Status, r.body.Error, r.body.Value], ['Error', 'Out of Range', 100], 'nested bounded refusal');
    r = await post('/Object/Transaction/bank/m', { Element: 'Accounts.alice', Value: 5 });
    assert.deepStrictEqual([r.body.Status, r.body.Value], ['Success', 105], 'nested transaction returns Value');
    assert.strictEqual((await post('/Object/SecureSave/nul/m', { Access: {}, Data: null })).status, 400, 'Data null rejected');
    r = await post('/Object/Transaction/bank/m', { Value: 1 });
    assert.deepStrictEqual([r.status, r.body.Status], [200, 'Error'], 'object transaction without Element -> 200 Status Error');
    await post('/Object/Save/arrobj/m', { arr: [10] });
    r = await post('/Object/Transaction/arrobj/m', { Element: 'arr.0', Value: 1 });
    assert.deepStrictEqual([r.body.Status, r.body.Value], ['Success', 11], 'object array-index transaction returns the value');
    r = await post('/Object/Transaction/arrobj/m', { Element: 'arr.0', Value: -100, Min: 0, Max: 1000 });
    assert.deepStrictEqual([r.body.Status, r.body.Error, r.body.Value], ['Error', 'Out of Range', 11], 'object bounded array-index refusal reports the current value');

    // ----- Query (Objects, player token) -----
    for (let i = 0; i < 3; i++) await post(`/Object/Save/pub${i}/m`, { i });
    await post('/Object/Save/other1/othermod', { i: 9 });
    await post('/Object/Save/listy/m', { list: [{ name: 'AK' }] });
    await post('/Object/SecureSave/sec/m', { Access: { AccessRules: [{ Mod: 'RPG', Field: 'Level', Op: '>=', Value: '50' }] }, Data: { code: 'zebra' } });
    const oracle = (prefix) => post('/Object/Query/m', { Query: JSON.stringify({ $or: [{ ObjectId: 'sec', 'data.code': { $regex: `^${prefix}` } }, { ObjectId: 'pub0' }] }), OrderBy: '{"ObjectId":-1}', MaxResults: 1, FixQuery: 0, ReturnObject: '' }, token);
    const hit = await oracle('z'), miss = await oracle('q');
    assert.deepStrictEqual(hit.body, miss.body, 'hidden object never changes the visible page (no oracle)');
    assert.deepStrictEqual([hit.body.Status, hit.body.Count], ['Success', 1]);
    r = await post('/Object/Query/m', { Query: marker, OrderBy: '{}', MaxResults: -1, FixQuery: 0, ReturnObject: '' }, token);
    assert.deepStrictEqual([r.status, r.body.Error], [400, 'Query operator $expr is not allowed'], '$expr marker attack rejected for a player token');
    r = await post('/Object/Query/Update/m', { Query: { Query: marker, OrderBy: '{}', FixQuery: 0 }, Element: 'x', Value: '1' }, token);
    assert.strictEqual(r.status, 400, '$expr rejected on player query-update too');
    assert.strictEqual((await post('/Object/Query/m', { Query: marker, OrderBy: '{}', MaxResults: -1, FixQuery: 0, ReturnObject: '' })).status, 200, 'server key may still use $expr');
    // Load must not reveal that a hidden object exists: denied and missing look identical to a player.
    const hidden = await post('/Object/Load/sec/m', { probe: 1 }, token);
    const missing = await post('/Object/Load/nothere/m', { probe: 1 }, token);
    assert.deepStrictEqual([hidden.status, hidden.body], [missing.status, missing.body], 'hidden Load answers like a missing object');
    assert.deepStrictEqual(hidden.body, { probe: 1 });
    r = await post('/Object/Query/m', { Query: '{}', OrderBy: '{}', MaxResults: -1, FixQuery: 0, ReturnObject: '' }, token);
    assert.strictEqual(r.body.Count, 7, 'player sees the public objects only (pub0-2, listy, fresh1, bank, arrobj), not sec');
    r = await post('/Object/Query/m', { Query: '{"Mod":"othermod"}', OrderBy: '{}', MaxResults: -1, FixQuery: 0, ReturnObject: '' }, token);
    assert.ok(r.body.Count === 7 && !r.body.Results.some(x => x.i === 9), 'player Mod override is ignored');
    r = await post('/Object/Query/m', { Query: '{"list":{"$elemMatch":{"name":"AK"}}}', OrderBy: '{}', MaxResults: -1, FixQuery: 1, ReturnObject: '' }, token);
    assert.strictEqual(r.body.Count, 1, 'FixQuery leaves $elemMatch operands alone');
    r = await post('/Object/Query/m', { Query: '{}', OrderBy: '{"ObjectId":1}', MaxResults: 2, FixQuery: 0, ReturnObject: 'i' }, token);
    assert.deepStrictEqual([r.body.Count, r.body.Results.length], [2, 2], 'MaxResults honoured and ReturnObject applied');
    r = await post('/Player/Query/Update/Prof', { Query: { Query: '{}', OrderBy: '{}', FixQuery: 0 }, Element: 'Level', Value: '99' }, token);
    assert.deepStrictEqual([r.status, r.body.Status], [200, 'NoPerms'], 'player cannot query-update Players even with AllowClientWrite');
    r = await post('/Object/Query/Update/m', { Query: { Query: '{"Mod":{"$exists":true}}', OrderBy: '{}', FixQuery: 0 }, Element: 'x', Value: '1' }, token);
    assert.strictEqual((await db.collection('Objects').countDocuments({ 'data.x': 1, Mod: 'othermod' })), 0, 'player query-update stays inside the URL mod');
    assert.ok(r.body.Count >= 5 && r.body.Status === 'Success', `player query-update applied to own-mod public objects (${r.body.Count})`);
    r = await post('/Object/Query/Update/m', { Query: { Query: '{}', OrderBy: '{}', FixQuery: 0 }, Element: 'x', Operation: 'pul', Value: '1' });
    assert.deepStrictEqual([r.status, r.body.Status], [200, 'Error'], 'unknown query-update op -> 200 Status Error');

    // ----- Player Query on Public.<mod> -----
    await post(`/Player/PublicSave/${G}/Lead`, { score: 10 });
    await post(`/Player/PublicSave/${NormalizeToGUID('76561198000000002')}/Lead`, { score: 20 });
    r = await post('/Player/Query/Public.Lead', { Query: '{}', OrderBy: '{"score":-1}', MaxResults: -1, FixQuery: 1, ReturnObject: '' });
    assert.deepStrictEqual([r.body.Count, r.body.Results[0].score], [2, 20], 'Public.<mod> query resolves the nested path');
    r = await post('/Player/Query/Update/Public.Lead', { Query: { Query: '{}', OrderBy: '{}', FixQuery: 0 }, Element: 'bonus', Value: '1' });
    assert.deepStrictEqual([r.status, r.body.Status], [200, 'Success'], 'server bulk-edit of Public.<mod> is allowed');
    r = await post('/Player/Query/Update/DiscordStats', { Query: { Query: '{}', OrderBy: '{}', FixQuery: 0 }, Element: 'msgs', Value: '2' });
    assert.strictEqual(r.status, 200, 'DiscordStats accepted on Players query-update');
    assert.strictEqual((await post('/Player/Query/Update/Discord.id', { Query: { Query: '{}', OrderBy: '{}', FixQuery: 0 }, Element: 'x', Value: '1' })).status, 400, 'Discord.id still reserved');

    // ----- DB failure -> 500 on every Load (never the default) -----
    await closeDb();
    global.config.DBServer = 'mongodb://127.0.0.1:1';
    const down = await Promise.all([
      post('/Globals/Load/G1', { a: 0 }),
      post('/Object/Load/bank/m', { Accounts: {} }),
      post(`/Player/Load/${G}/Prof`, { Stats: {} }),
      post('/Object/Query/m', { Query: '{}', OrderBy: '{}', MaxResults: -1, FixQuery: 0, ReturnObject: '' }, token),
      post(`/GetAuth/${steam}`),
    ]);
    assert.deepStrictEqual(down.slice(0, 3).map(d => d.status), [500, 500, 500], `DB failure answers 500: ${down.map(d => d.status)}`);
    assert.deepStrictEqual([down[3].status, down[3].body.Status], [200, 'Error'], 'player query during DB failure is Status Error, not Empty');
    assert.ok(down[4].status === 200 && down[4].body.AUTH !== 'ERROR' && jwt.decode(down[4].body.AUTH).GUID === G, 'GetAuth still issues a token while the DB is down');
    console.log('datacore live checks passed');
  } finally {
    await db.dropDatabase().catch(() => {});
    await admin.close();
    await closeDb();
    server.close();
  }
})().catch(err => { console.error(err); process.exit(1); });
