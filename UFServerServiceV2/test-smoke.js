// Live smoke test: boots bin.js against a real MongoDB and walks the public API contract.
//   UF_TEST_MONGO=mongodb://127.0.0.1:27017 [UF_TEST_PORT=18444] node test-smoke.js
// Skips (exit 0) when UF_TEST_MONGO is unset. Uses a throwaway DB (UFSmoke_<pid>) that is dropped afterwards.
const assert = require('node:assert');
const https = require('node:https');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// Contract points the service currently violates. Listed checks still run and report KNOWN-FAIL,
// but do not fail the exit code. Remove an entry once the service is fixed.
const KNOWN_FAILURES = [];

const MONGO = process.env.UF_TEST_MONGO;
if (!MONGO) {
  console.log('test-smoke: skipped (set UF_TEST_MONGO=mongodb://host:port)');
  process.exit(0);
}

const PORT = Number(process.env.UF_TEST_PORT || 18444);
const PID = process.pid;
const DB = 'UFSmoke_' + PID;
// Random per run: the service listens on 127.0.0.1 here, but a fixed key would still be guessable.
const KEY = ('SMOKEKEY-' + crypto.randomBytes(32).toString('hex')).slice(0, 48);
const S = { 'auth-key': KEY };
const GUID_A = 'PlayerGuidA', GUID_B = 'PlayerGuidB';
const OM = 'SmokeObj' + PID, PM = 'SmokePlayer' + PID, GM = 'SmokeGlobal' + PID, MM = 'SmokeMsg' + PID;
const QUERY_ALL = { Query: '{}', OrderBy: '{}', ReturnObject: '', MaxResults: -1, FixQuery: false };

function request(method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const r = https.request({
      host: '127.0.0.1', port: PORT, path: urlPath, method, rejectUnauthorized: false,
      headers: { 'content-type': 'application/json', ...(data !== null ? { 'content-length': Buffer.byteLength(data) } : {}), ...headers },
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', c => raw += c);
      res.on('end', () => {
        let json;
        try { json = JSON.parse(raw); } catch { json = undefined; }
        resolve({ status: res.statusCode, body: json, raw });
      });
    });
    r.on('error', reject);
    r.setTimeout(30000, () => r.destroy(new Error('request timeout')));
    if (data !== null) r.write(data);
    r.end();
  });
}
const post = (p, body, headers) => request('POST', p, body, headers);
const auth = tok => ({ 'auth-key': tok });

const got = res => `got ${res.status} ${res.raw.slice(0, 300)}`;
// Status plus a subset of top-level fields.
function has(res, status, partial = {}) {
  assert.strictEqual(res.status, status, got(res));
  for (const [k, v] of Object.entries(partial)) assert.deepStrictEqual(res.body?.[k], v, `${k}: ${got(res)}`);
  return res.body;
}
// Status plus the exact body.
function same(res, status, body) {
  assert.strictEqual(res.status, status, got(res));
  assert.deepStrictEqual(res.body, body, got(res));
  return res.body;
}

const counts = { PASS: 0, FAIL: 0, 'KNOWN-FAIL': 0, FIXED: 0 };
async function check(name, fn) {
  const known = KNOWN_FAILURES.includes(name);
  try {
    await fn();
    const tag = known ? 'FIXED' : 'PASS';
    counts[tag]++;
    console.log(known ? `PASS ${name} (listed in KNOWN_FAILURES - remove it)` : `PASS ${name}`);
  } catch (e) {
    const tag = known ? 'KNOWN-FAIL' : 'FAIL';
    counts[tag]++;
    console.log(`${tag} ${name}: ${e.message.split('\n')[0]}`);
  }
}

async function run() {
  // ---- Status / auth ----
  await check('status no auth', async () => {
    const b = has(await request('GET', '/Status?noLog=1'), 200, { Status: 'Success', Error: 'NoAuth' });
    assert.strictEqual(typeof b.Version, 'string');
  });
  await check('status server key', async () => {
    has(await request('GET', '/Status?noLog=1', undefined, S), 200, { Status: 'Success', Error: 'noerror' });
  });

  let tokA = '', tokB = '';
  await check('getauth server', async () => {
    const a = has(await post('/GetAuth/' + GUID_A, {}, S), 200, { GUID: GUID_A });
    assert.match(a.AUTH, /^[\w-]+\.[\w-]+\.[\w-]+$/);
    tokA = a.AUTH;
    tokB = has(await post('/GetAuth/' + GUID_B, {}, S), 200, { GUID: GUID_B }).AUTH;
  });
  await check('getauth no key 401', async () => {
    has(await post('/GetAuth/' + GUID_A, {}), 401, { Status: 'NoAuth' });
  });
  await check('auth key in content-type', async () => {
    // The DayZ client can only set Content-Type; a non-media-type value is treated as the auth key.
    const b = has(await post('/GetAuth/' + GUID_A, '{}', { 'content-type': KEY }), 200, { GUID: GUID_A });
    assert.match(b.AUTH, /^[\w-]+\.[\w-]+\.[\w-]+$/);
  });

  // ---- Objects ----
  let newId = '';
  await check('object save new', async () => {
    const b = has(await post(`/Object/Save/NewObject/${OM}`, { Name: 'a', Count: 1 }, S), 200, { Name: 'a', Count: 1 });
    assert.ok(typeof b.ObjectId === 'string' && b.ObjectId.length > 0, got({ status: 200, raw: JSON.stringify(b) }));
    newId = b.ObjectId;
  });
  await check('object save upsert', async () => {
    same(await post(`/Object/Save/fixed1/${OM}`, { Name: 'b', Count: 1 }, S), 200, { Name: 'b', Count: 1 });
    same(await post(`/Object/Save/fixed1/${OM}`, { Name: 'b', Count: 2 }, S), 200, { Name: 'b', Count: 2 });
    same(await post(`/Object/Load/fixed1/${OM}`, {}, S), 200, { Name: 'b', Count: 2 });
  });
  await check('object load missing empty', async () => {
    same(await post(`/Object/Load/nope/${OM}`, {}, S), 200, {});
  });
  await check('object load missing creates', async () => {
    same(await post(`/Object/Load/created1/${OM}`, { Seed: 1 }, S), 200, { Seed: 1 });
    same(await post(`/Object/Load/created1/${OM}`, {}, S), 200, { Seed: 1 });
  });
  await check('object load existing', async () => {
    same(await post(`/Object/Load/${encodeURIComponent(newId)}/${OM}`, {}, S), 200, { Name: 'a', Count: 1, ObjectId: newId });
  });
  await check('object load as player', async () => {
    same(await post(`/Object/Load/fixed1/${OM}`, {}, auth(tokA)), 200, { Name: 'b', Count: 2 });
  });
  const playerWrites = {
    Save: { Name: 'hack' },
    Update: { Element: 'Count', Operation: 'set', Value: '99' },
    Transaction: { Element: 'Count', Value: 1 },
    Delete: {},
    SetAccess: { AllowedPlayers: [GUID_A] },
    SecureSave: { Access: { AllowedPlayers: [GUID_A] }, Data: { Name: 'hack' } },
  };
  for (const [op, body] of Object.entries(playerWrites)) {
    await check(`object player ${op} 401`, async () => {
      has(await post(`/Object/${op}/fixed1/${OM}`, body, auth(tokA)), 401, { Status: 'NoAuth' });
    });
  }
  await check('object update set number', async () => {
    has(await post(`/Object/Update/fixed1/${OM}`, { Element: 'Count', Operation: 'set', Value: '5' }, S), 200, { Status: 'Success' });
    has(await post(`/Object/Load/fixed1/${OM}`, {}, S), 200, { Count: 5 });
  });
  await check('object update missing', async () => {
    has(await post(`/Object/Update/nope/${OM}`, { Element: 'Count', Operation: 'set', Value: '5' }, S), 200, { Status: 'NotFound' });
  });
  await check('object transaction', async () => {
    has(await post(`/Object/Transaction/fixed1/${OM}`, { Element: 'Count', Value: 3 }, S), 200, { Status: 'Success', Value: 8 });
  });
  await check('object transaction out of range', async () => {
    has(await post(`/Object/Transaction/fixed1/${OM}`, { Element: 'Count', Value: 100, Min: 0, Max: 10 }, S), 200, { Status: 'Error', Error: 'Out of Range' });
  });
  await check('object transaction missing', async () => {
    has(await post(`/Object/Transaction/nope/${OM}`, { Element: 'Count', Value: 1 }, S), 200, { Status: 'NotFound' });
  });
  await check('object securesave allowed player', async () => {
    same(await post(`/Object/SecureSave/sec1/${OM}`, { Access: { AllowedPlayers: [GUID_A] }, Data: { Secret: 1 } }, S), 200, { Secret: 1 });
    same(await post(`/Object/Load/sec1/${OM}`, {}, auth(tokA)), 200, { Secret: 1 });
  });
  await check('object secured hidden from other player', async () => {
    same(await post(`/Object/Load/sec1/${OM}`, {}, auth(tokB)), 200, {});
  });
  await check('object setaccess missing', async () => {
    has(await post(`/Object/SetAccess/nope/${OM}`, { AllowedPlayers: [] }, S), 200, { Status: 'NotFound' });
  });
  await check('object query', async () => {
    const b = has(await post(`/Object/Query/${OM}`, QUERY_ALL, S), 200, { Status: 'Success' });
    assert.strictEqual(b.Count, b.Results.length, got({ status: 200, raw: JSON.stringify(b) }));
    assert.ok(b.Results.some(r => r.Name === 'b') && b.Results.some(r => r.Secret === 1), 'server sees all objects');
  });
  await check('object query empty', async () => {
    same(await post(`/Object/Query/${OM}none`, QUERY_ALL, S), 200, { Status: 'Empty', Count: 0, Results: [] });
  });
  await check('object query bad json 400', async () => {
    has(await post(`/Object/Query/${OM}`, { ...QUERY_ALL, Query: '{bad' }, S), 400);
  });
  await check('object query $where 400', async () => {
    has(await post(`/Object/Query/${OM}`, { ...QUERY_ALL, Query: '{"$where":"1"}' }, S), 400);
  });
  await check('object query player B hides secured', async () => {
    const b = has(await post(`/Object/Query/${OM}`, QUERY_ALL, auth(tokB)), 200, { Status: 'Success' });
    assert.ok(b.Results.some(r => r.Name === 'b'), 'public object visible');
    assert.ok(!b.Results.some(r => r.Secret !== undefined), 'secured object leaked: ' + JSON.stringify(b.Results));
  });
  await check('object query player A sees secured', async () => {
    const b = has(await post(`/Object/Query/${OM}`, QUERY_ALL, auth(tokA)), 200, { Status: 'Success' });
    assert.ok(b.Results.some(r => r.Secret === 1), 'allowed player sees secured object');
  });
  await check('object query update', async () => {
    const body = { Query: { Query: '{"data.Name":"b"}', OrderBy: '{}' }, Element: 'Tag', Operation: 'set', Value: '"x"' };
    has(await post(`/Object/Query/Update/${OM}`, body, S), 200, { Status: 'Success', Count: 1 });
    has(await post(`/Object/Load/fixed1/${OM}`, {}, S), 200, { Tag: 'x' });
  });
  await check('object delete', async () => {
    has(await post(`/Object/Delete/fixed1/${OM}`, {}, S), 200, { deleted: true });
  });
  await check('object delete missing', async () => {
    has(await post(`/Object/Delete/fixed1/${OM}`, {}, S), 200, { Status: 'NotFound' });
  });

  // ---- Players ----
  await check('player save', async () => {
    same(await post(`/Player/Save/${GUID_A}/${PM}`, { Level: 1, Name: 'A' }, S), 200, { Level: 1, Name: 'A' });
  });
  await check('player load server', async () => {
    same(await post(`/Player/Load/${GUID_A}/${PM}`, {}, S), 200, { Level: 1, Name: 'A' });
  });
  await check('player load own', async () => {
    same(await post(`/Player/Load/own/${PM}`, {}, auth(tokA)), 200, { Level: 1, Name: 'A' });
  });
  await check('player load other 401', async () => {
    has(await post(`/Player/Load/${GUID_B}/${PM}`, {}, auth(tokA)), 401);
  });
  await check('player load missing', async () => {
    same(await post(`/Player/Load/${GUID_B}/${PM}`, {}, S), 200, {});
  });
  await check('player load missing default', async () => {
    same(await post(`/Player/Load/${GUID_B}/${PM}`, { Def: 1 }, S), 200, { Def: 1 });
  });
  await check('player update', async () => {
    has(await post(`/Player/Update/${GUID_A}/${PM}`, { Element: 'Level', Operation: 'set', Value: '7' }, S), 200, { Status: 'Success' });
    has(await post(`/Player/Load/${GUID_A}/${PM}`, {}, S), 200, { Level: 7 });
  });
  await check('player update missing', async () => {
    has(await post(`/Player/Update/NoSuchGuid/${PM}`, { Element: 'Level', Operation: 'set', Value: '7' }, S), 200, { Status: 'NotFound' });
  });
  await check('player public save/load no auth', async () => {
    same(await post(`/Player/PublicSave/${GUID_A}/${PM}`, { Badge: 'gold' }, S), 200, { Badge: 'gold' });
    same(await post(`/Player/PublicLoad/${GUID_A}/${PM}`, {}), 200, { Badge: 'gold' });
  });
  await check('player publicload missing', async () => {
    same(await post(`/Player/PublicLoad/${GUID_B}/${PM}`, {}), 200, {});
  });
  await check('player transaction', async () => {
    has(await post(`/Player/Transaction/${GUID_A}/${PM}`, { Element: 'Level', Value: 2 }, S), 200, { Status: 'Success', Value: 9 });
  });
  await check('player query server', async () => {
    const b = has(await post(`/Player/Query/${PM}`, QUERY_ALL, S), 200, { Status: 'Success' });
    assert.ok(b.Results.some(r => r.Name === 'A'), got({ status: 200, raw: JSON.stringify(b) }));
  });
  await check('player query empty', async () => {
    has(await post(`/Player/Query/${PM}none`, QUERY_ALL, S), 200, { Status: 'Empty', Count: 0 });
  });
  await check('player query player token 401', async () => {
    has(await post(`/Player/Query/${PM}`, QUERY_ALL, auth(tokA)), 401);
  });
  await check('player delete', async () => {
    has(await post(`/Player/Delete/${GUID_A}/${PM}`, {}, S), 200, { deleted: true });
  });
  await check('player delete missing', async () => {
    has(await post(`/Player/Delete/${GUID_A}/${PM}`, {}, S), 200, { Status: 'NotFound' });
  });

  // ---- Globals ----
  await check('globals load creates default', async () => {
    same(await post(`/Globals/Load/${GM}`, { Score: 0, Label: 'x' }, S), 200, { Score: 0, Label: 'x' });
    same(await post(`/Globals/Load/${GM}`, {}, S), 200, { Score: 0, Label: 'x' });
  });
  await check('globals load player missing', async () => {
    same(await post(`/Globals/Load/${GM}none`, {}, auth(tokA)), 200, {});
  });
  await check('globals save', async () => {
    same(await post(`/Globals/Save/${GM}`, { Score: 1, Label: 'y' }, S), 200, { Score: 1, Label: 'y' });
  });
  await check('globals transaction', async () => {
    has(await post(`/Globals/Transaction/${GM}`, { Element: 'Score', Value: 5 }, S), 200, { Status: 'Success', Value: 6 });
  });
  await check('globals transaction missing', async () => {
    has(await post(`/Globals/Transaction/${GM}none`, { Element: 'Score', Value: 5 }, S), 200, { Status: 'NotFound' });
  });
  await check('globals update string', async () => {
    has(await post(`/Globals/Update/${GM}`, { Element: 'Label', Operation: 'set', Value: '"txt"' }, S), 200, { Status: 'Success' });
    has(await post(`/Globals/Load/${GM}`, {}, S), 200, { Label: 'txt' });
  });
  await check('globals update missing', async () => {
    has(await post(`/Globals/Update/${GM}none`, { Element: 'Label', Operation: 'set', Value: '"txt"' }, S), 200, { Status: 'NotFound' });
  });

  // ---- Messages ----
  const Q = `/${MM}/q1`;
  await check('messages meta', async () => {
    has(await post('/Messages/Meta' + Q, { Order: 'FIFO', AllowPlayerWrites: 0 }, S), 200, { Status: 'Success' });
  });
  await check('messages write', async () => {
    has(await post('/Messages/Write' + Q, { Message: 'hello' }, S), 200, { Status: 'Success' });
  });
  await check('content-type key: save/load (the real DayZ wire path)', async () => {
    const CT = { 'content-type': KEY };
    same(await post(`/Object/Save/ctkey/${OM}`, { Name: 'ct', Count: 7 }, CT), 200, { Name: 'ct', Count: 7 });
    same(await post(`/Object/Load/ctkey/${OM}`, {}, CT), 200, { Name: 'ct', Count: 7 });
  });
  await check('parser tiers: garbage key 900 KB 413, player 900 KB parsed, server 2 MB ok, player 1.5 MB 413', async () => {
    const big = (n) => ({ Name: 'x'.repeat(n) });
    has(await post(`/Object/Load/ctkey/${OM}`, big(900 * 1024), { 'auth-key': 'not-a-token' }), 413, { Status: 'Error', Error: 'TooLarge' });
    assert.notStrictEqual((await post(`/Object/Load/ctkey/${OM}`, big(900 * 1024), auth(tokA))).status, 413);
    has(await post(`/Object/Save/big/${OM}`, big(2 * 1024 * 1024), S), 200, {});
    has(await post(`/Object/Load/ctkey/${OM}`, big(1536 * 1024), auth(tokA)), 413, { Status: 'Error', Error: 'TooLarge' });
  });
  await check('gzip and unparsed bodies are refused, nothing stored', async () => {
    has(await post(`/Object/Load/ctkey/${OM}`, {}, { ...S, 'content-encoding': 'gzip' }), 400, { Status: 'Error' });
    has(await post(`/Object/Save/ctkey/${OM}`, 'not json', { ...S, 'content-type': 'text/plain' }), 400, { Status: 'Error' });
    same(await post(`/Object/Load/ctkey/${OM}`, {}, S), 200, { Name: 'ct', Count: 7 });
  });
  await check('messages player write NoPerms', async () => {
    // A business-rule rejection is HTTP 200 + Status envelope: a 4xx would make the mod renew its token.
    has(await post('/Messages/Write' + Q, { Message: 'nope' }, auth(tokA)), 200, { Status: 'NoPerms' });
  });
  // Messages become readable VISIBILITY_LAG_MS (2 s) after they are written (models/messages.js).
  const settle = () => new Promise((r) => setTimeout(r, 2200));
  await check('messages read', async () => {
    await settle();
    has(await post('/Messages/Read' + Q, { Limit: 10 }, auth(tokA)), 200, { Status: 'Success', Messages: ['hello'] });
  });
  await check('messages read again empty', async () => {
    has(await post('/Messages/Read' + Q, { Limit: 10 }, auth(tokA)), 200, { Status: 'Empty', Messages: [] });
  });
  await check('messages object and string preserved', async () => {
    has(await post('/Messages/Write' + Q, { Message: { a: 1 } }, S), 200, { Status: 'Success' });
    has(await post('/Messages/Write' + Q, { Message: '{"b":2}' }, S), 200, { Status: 'Success' });
    await settle();
    has(await post('/Messages/Read' + Q, { Limit: 10 }, auth(tokA)), 200, { Status: 'Success', Messages: [{ a: 1 }, '{"b":2}'] });
  });
  await check('messages reset', async () => {
    const b = has(await post('/Messages/Reset' + Q, {}, S), 200, { Status: 'Success' });
    assert.strictEqual(typeof b.ResetAt, 'string');
  });
  await check('messages purge', async () => {
    const b = has(await post('/Messages/Purge' + Q, { OlderThanDays: 1 }, S), 200, { Status: 'Success' });
    assert.strictEqual(typeof b.DeletedCount, 'number');
  });
  await check('messages stats', async () => {
    const b = has(await request('GET', '/Messages/Stats' + Q, undefined, S), 200, { Status: 'Success' });
    assert.strictEqual(typeof b.Stats?.count, 'number', got({ status: 200, raw: JSON.stringify(b) }));
  });
  await check('messages invalid queue name 400', async () => {
    has(await post(`/Messages/Write/${MM}/a%20b`, { Message: 'x' }, S), 400);
  });

  // ---- Logger ----
  await check('logger one server', async () => {
    has(await post('/Logger/One/smoke', { Message: 'x' }, S), 200, { Status: 'Success' });
  });
  await check('logger one player', async () => {
    has(await post('/Logger/One/smoke', { Message: 'x' }, auth(tokA)), 200);
  });
  await check('logger one no auth 401', async () => {
    has(await post('/Logger/One/smoke', { Message: 'x' }), 401);
  });
  await check('logger one player too large 413', async () => {
    has(await post('/Logger/One/smoke', { Message: 'x'.repeat(70 * 1024) }, auth(tokA)), 413);
  });
  await check('logger many', async () => {
    has(await post('/Logger/Many/smoke', [{ Message: 'a' }, { Message: 'b' }], S), 200);
  });

  // ---- ServerQuery / Random ----
  await check('serverquery player blocked host 403', async () => {
    has(await post('/ServerQuery/Status/127.0.0.1/27016', {}, auth(tokA)), 403, { Status: 'Error', Error: 'Host not allowed' });
  });
  await check('serverquery invalid port 400', async () => {
    has(await post('/ServerQuery/Status/127.0.0.1/99999', {}, auth(tokA)), 400);
  });
  await check('random 16', async () => {
    const b = has(await post('/Random', { Count: 16 }, auth(tokA)), 200, { Status: 'Success' });
    assert.ok(Array.isArray(b.Numbers) && b.Numbers.length === 16 && b.Numbers.every(Number.isInteger), got({ status: 200, raw: JSON.stringify(b) }));
  });
  await check('random too many', async () => {
    has(await post('/Random', { Count: 5000 }, auth(tokA)), 200, { Status: 'Error' });
  });

  // ---- Misc ----
  await check('unknown route 501', async () => {
    has(await request('GET', '/nothing'), 501, { Status: 'Error' });
  });
  await check('malformed json 400', async () => {
    has(await post(`/Globals/Load/${GM}`, '{bad', S), 400);
  });
  await check('discord not setup', async () => {
    const b = has(await post(`/Discord/AddRole/${GUID_A}`, {}, S), 200);
    assert.strictEqual(typeof b?.Status, 'string', got({ status: 200, raw: JSON.stringify(b) }));
  });
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-smoke-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    DBServer: MONGO, DB, IP: '127.0.0.1', Port: PORT,
    CreateIndexes: true, LogToFile: false, CheckForNewVersion: false, cpuCount: 1,
    ServerAuth: [KEY], ServerAuthLabels: ['smoke'], RateLimitWhiteList: [],
    Discord: { Client_Id: '', Client_Secret: '', Bot_Token: '', Guild_Id: '' },
    OpenAIApi: { ApiKey: '', BaseURL: '', DefaultModel: '', EmbeddingModel: '' },
  }, null, 2));

  const env = { ...process.env, UF_SAVE_PATH: dir + path.sep };
  delete env.PORT; // app.js prefers process.env.PORT over config.Port
  const child = spawn(process.execPath, ['bin.js'], { cwd: __dirname, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  const keep = d => { log = (log + d).slice(-20000); };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  let exited = false;
  const exitP = new Promise(r => child.on('exit', () => { exited = true; r(); }));

  let ok = false;
  try {
    for (let i = 0; i < 120 && !ok && !exited; i++) {
      await new Promise(r => setTimeout(r, 500));
      try { ok = (await request('GET', '/Status?noLog=1')).status === 200; } catch { /* not listening yet */ }
    }
    if (!ok) {
      console.log('FAIL service did not come up on port ' + PORT + '\n--- service output tail ---\n' + log.slice(-4000));
      counts.FAIL++;
    } else {
      await run();
    }
  } finally {
    if (!exited) { child.kill(); await Promise.race([exitP, new Promise(r => setTimeout(r, 5000))]); }
    try {
      const { MongoClient } = require('mongodb');
      const client = new MongoClient(MONGO, { serverSelectionTimeoutMS: 5000 });
      await client.connect();
      await client.db(DB).dropDatabase();
      await client.close();
    } catch (e) {
      console.log(`WARN could not drop ${DB}: ${e.message}`);
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  console.log(`test-smoke: ${counts.PASS} passed, ${counts.FAIL} failed, ${counts['KNOWN-FAIL']} known-fail` +
    (counts.FIXED ? `, ${counts.FIXED} known-fail now passing` : ''));
  process.exit(counts.FAIL ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
