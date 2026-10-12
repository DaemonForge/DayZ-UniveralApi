/**
 * Self-checks for the MSGMISC release-audit fixes: crypto (single-flight, failure-safe refresh,
 * zero-price guard, bulk cap), logger (body/size/batch guards), serverquery (gamedig 5 fields,
 * one UDP socket, resolve-then-block), trueRandom (CSPRNG fallback, atomic save, consume-once
 * load, no private signal handlers) and the message queue (opt-in player writes, meta defaults,
 * kind pin, per-key server pointer with legacy seed, visibility lag, page byte cap, purge input).
 *
 * Offline by default. The DB-backed part runs when UF_TEST_MONGO is set:
 *   UF_TEST_MONGO=mongodb://127.0.0.1:27018 node test-msgmisc.js
 */
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const express = require('express');
const { sign } = require('jsonwebtoken');

const SERVER_KEY = 'K'.repeat(48);
const SERVER_KEY2 = 'L'.repeat(48);
const SERVER_KEY3 = 'M'.repeat(48);   // labelled "Alpha" (unique)
const SERVER_KEY3B = 'N'.repeat(48);  // "Alpha" after a key rotation
const SERVER_KEY4 = 'P'.repeat(48);   // labelled "Dup"
const SERVER_KEY5 = 'Q'.repeat(48);   // labelled "Dup" too
const MONGO = process.env.UF_TEST_MONGO;
global.SAVEPATH = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-msgmisc-')) + path.sep;
global.logger = { info() {}, warn() {}, error() {}, debug() {} };
global.config = {
  DBServer: MONGO || 'mongodb://127.0.0.1:1', DB: `UFMsgMiscTest_${process.pid}`,
  ServerAuth: [SERVER_KEY, SERVER_KEY2, SERVER_KEY3, SERVER_KEY4, SERVER_KEY5], ServerAuthLabels: ['', '', 'Alpha', 'Dup', 'Dup'],
  RateLimitWhiteList: [], TrustProxyHeaders: false,
  RequestLimitCrypto: 1e6, RequestLimitLogger: 1e6, RequestLimitServerQuery: 1e6, RequestLimitQuery: 1e6, RequestLimitStatus: 1e6,
  LogRetentionDays: 30, MessageRetentionDays: 0
};
const PLAYER_GUID = 'player-guid-1';
const PLAYER_JWT = sign({ GUID: PLAYER_GUID, ServerId: '' }, SERVER_KEY, { expiresIn: 900 });

const servers = [];
function mount(prefix, router) {
  const app = express();
  app.use(express.json({ limit: '32mb' })); // the real app tiers this; here we exercise the controllers' own caps
  app.use(prefix, router);
  return new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => { servers.push(s); resolve(`http://127.0.0.1:${s.address().port}`); });
  });
}
const realFetch = global.fetch;
async function call(base, p, body, key = SERVER_KEY, method = 'POST') {
  const r = await realFetch(base + p, {
    method, headers: { 'auth-key': key, 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body === undefined ? {} : body)
  });
  let json = null;
  try { json = await r.json(); } catch (_) { /* non-JSON */ }
  return { status: r.status, body: json };
}
const timeouts = () => process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
let section = '';
const log = (m) => console.log(`  ${section}: ${m}`);

// ---------------------------------------------------------------- crypto
async function testCrypto() {
  section = 'crypto';
  let mode = 'ok';
  let upstreamCalls = 0;
  const binance = [{ symbol: 'BTCEUR', price: '50000.00' }, { symbol: 'LUNAEUR', price: '0.00000000' }, { symbol: 'ETHEUR', price: '2500' }];
  const erapi = { rates: { EUR: 1, USD: 1.1, GBP: 0.85 } };
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (!u.startsWith('https://')) return realFetch(url, opts);
    upstreamCalls++;
    if (mode === 'down') throw new TypeError('fetch failed');
    if (u.includes('coinconvert')) return new Response('<html>522</html>', { status: 522 }); // dead upstream, as live today
    return new Response(JSON.stringify(u.includes('binance') ? binance : erapi), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const fresh = () => { delete require.cache[require.resolve('./controllers/crypto')]; return require('./controllers/crypto'); };

  // Cold cache with every upstream down: prompt Error envelopes, no spinning timers.
  mode = 'down';
  let base = await mount('/Crypto', fresh());
  const t0 = Date.now(); const tBefore = timeouts();
  let r = await call(base, '/Crypto/Price/BTC/USD');
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.Status, 'Error'); assert.strictEqual(r.body.Value, -1);
  r = await call(base, '/Crypto/Price/BTC/USD');
  assert.strictEqual(r.body.Status, 'Error', 'second request answers too (used to hang forever)');
  assert.ok(Date.now() - t0 < 3000, 'answers promptly');
  assert.strictEqual(timeouts(), tBefore, 'no leaked 9 ms wait loops');
  log('all upstreams down -> prompt Error, no timer leak');

  // Healthy Binance/er-api with coinconvert 522: single-flight refresh, correct rates.
  mode = 'ok'; upstreamCalls = 0;
  base = await mount('/Crypto', fresh());
  const burst = await Promise.all([1, 2, 3, 4, 5].map(() => call(base, '/Crypto/Price/BTC/USD')));
  for (const b of burst) { assert.strictEqual(b.body.Status, 'Success'); assert.ok(Math.abs(b.body.Value - 55000) < 1e-6, `BTC/USD = ${b.body.Value}`); }
  assert.strictEqual(upstreamCalls, 3, `one refresh for 5 concurrent requests (got ${upstreamCalls} upstream calls)`);
  r = await call(base, '/Crypto/Convert/USD/GBP', { Value: 110 });
  assert.ok(Math.abs(r.body.Value - 85) < 1e-6, 'fiat convert via er-api');
  log('single-flight refresh, one dead upstream tolerated');

  // Zero-priced symbol never becomes Infinity; bulk stays numeric; prototype keys miss.
  r = await call(base, '/Crypto/Price/LUNA/USD');
  assert.strictEqual(r.body.Status, 'Error'); assert.strictEqual(r.body.Value, -1);
  r = await call(base, '/Crypto/USD', { From: ['BTC', 'LUNA', 'NOPE', 'constructor'] });
  assert.strictEqual(r.body.Status, 'Success');
  assert.deepStrictEqual(Object.keys(r.body.Values), ['BTC', 'LUNA', 'NOPE', 'constructor']);
  assert.ok(Math.abs(r.body.Values.BTC - 55000) < 1e-6 && r.body.Values.LUNA === -1 && r.body.Values.NOPE === -1 && r.body.Values.constructor === -1);
  log('zero price -> -1 (no Infinity/null), unknown -> -1');

  // Bulk cap for players (200), not servers; bad shapes answer 200 Error with an object Values.
  const many = Array.from({ length: 201 }, (_, i) => `C${i}`);
  r = await call(base, '/Crypto/USD', { From: many }, PLAYER_JWT);
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.Status, 'Error'); assert.deepStrictEqual(r.body.Values, {});
  r = await call(base, '/Crypto/USD', { From: many });
  assert.strictEqual(r.body.Status, 'Success', 'server keys are not capped');
  r = await call(base, '/Crypto/USD', { From: 'BTC' });
  assert.strictEqual(r.body.Status, 'Error'); assert.deepStrictEqual(r.body.Values, {});
  log('player bulk cap 200, Values always an object');

  // A second refresh cycle (TTL elapsed) works and a failing cycle keeps the stale snapshot.
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 6000;
    upstreamCalls = 0; mode = 'down';
    r = await call(base, '/Crypto/Price/BTC/USD');
    assert.strictEqual(r.body.Status, 'Success', 'stale-while-revalidate: answered from the previous snapshot');
    await new Promise((res) => setTimeout(res, 50));
    assert.strictEqual(upstreamCalls, 3, 'background refresh ran once');
    Date.now = () => realNow() + 12000;
    mode = 'ok'; upstreamCalls = 0;
    r = await call(base, '/Crypto/Price/ETH/EUR');
    await new Promise((res) => setTimeout(res, 50));
    assert.strictEqual(upstreamCalls, 3, 'refresh resumes after the failed cycle');
    assert.strictEqual(r.body.Status, 'Success');
    // Stale ceiling: an hour without any upstream answer stops Success with old quotes.
    mode = 'down';
    Date.now = () => realNow() + 12000 + 61 * 60 * 1000;
    r = await call(base, '/Crypto/Price/BTC/USD');
    assert.strictEqual(r.body.Status, 'Error'); assert.strictEqual(r.body.Value, -1); assert.match(r.body.Error, /unavailable/);
    r = await call(base, '/Crypto/USD', { From: ['BTC'] });
    assert.strictEqual(r.body.Status, 'Error'); assert.deepStrictEqual(r.body.Values, {});
    mode = 'ok';
    Date.now = () => realNow() + 20000 + 61 * 60 * 1000;
    r = await call(base, '/Crypto/Price/BTC/USD');
    assert.strictEqual(r.body.Status, 'Success', 'recovers as soon as an upstream answers');
  } finally { Date.now = realNow; }
  log('refresh cycles after TTL; failure keeps stale data for at most an hour');
  global.fetch = realFetch;
}

// ---------------------------------------------------------------- logger (rejection paths need no DB)
async function testLogger() {
  section = 'logger';
  const base = await mount('/Logger', require('./controllers/logger'));
  let r = await call(base, '/Logger/One/srv', { Log: 'x' }, 'not-a-key');
  assert.strictEqual(r.status, 401);
  r = await call(base, '/Logger/One/srv', [1], PLAYER_JWT);
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.Status, 'Error');
  r = await call(base, '/Logger/One/srv', { Log: 'A'.repeat(20 * 1024) }, PLAYER_JWT);
  assert.strictEqual(r.status, 413); assert.deepStrictEqual(r.body, { Status: 'Error', Error: 'TooLarge' });
  r = await call(base, '/Logger/Many/srv', {}, PLAYER_JWT);
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.Status, 'Error');
  r = await call(base, '/Logger/Many/srv', [1, 2], PLAYER_JWT);
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.Status, 'Error');
  r = await call(base, '/Logger/Many/srv', [], PLAYER_JWT);
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.Status, 'Success');
  r = await call(base, '/Logger/Many/srv', Array.from({ length: 101 }, () => ({ Log: 'x' })), PLAYER_JWT);
  assert.strictEqual(r.status, 413);
  r = await call(base, '/Logger/Many/srv', [{ Log: 'x' }, { Log: 'B'.repeat(20 * 1024) }], PLAYER_JWT);
  assert.strictEqual(r.status, 413);
  log('401 / 200 Error / 413 TooLarge guards');
  if (MONGO) {
    r = await call(base, '/Logger/Many/srv', Array.from({ length: 101 }, () => ({ Log: 'x' })));
    assert.strictEqual(r.body.Status, 'Success', 'server keys are not batch-capped');
    r = await call(base, '/Logger/One/srv', { Log: 'hello' }, PLAYER_JWT);
    assert.strictEqual(r.body.Status, 'Success');
    log('server batch and player single entry stored');
  }
}

// ---------------------------------------------------------------- serverquery
function fakeA2S() {
  const srv = dgram.createSocket('udp4');
  srv.on('message', (m, rinfo) => {
    const H = Buffer.from([0xff, 0xff, 0xff, 0xff]);
    const s = (x) => Buffer.concat([Buffer.from(x, 'binary'), Buffer.from([0])]);
    const t = m[4];
    if (t === 0x54) {
      const tags = 'battleye,no3rd,external,privHive,isDLC,lqs3,etm4.000000,entm8.000000,12:34';
      const body = Buffer.concat([Buffer.from([0x49, 17]), s('Fake DayZ'), s('chernarusplus'), s('dayz'), s('DayZ'), Buffer.from([0xe0, 0x0c]),
        Buffer.from([42, 60, 0, 0x64, 0x77, 0, 1]), s('1.28.160049'), Buffer.from([0xa1]), Buffer.from([0x0b, 0x09]), s(tags), Buffer.alloc(8)]);
      srv.send(Buffer.concat([H, body]), rinfo.port, rinfo.address);
    } else if (t === 0x55) {
      const ch = m.readUInt32LE(5);
      srv.send(Buffer.concat([H, ch === 0xffffffff ? Buffer.from([0x41, 1, 2, 3, 4]) : Buffer.from([0x44, 0])]), rinfo.port, rinfo.address);
    } else if (t === 0x56) {
      srv.send(Buffer.concat([H, Buffer.from([0x45, 0, 0])]), rinfo.port, rinfo.address);
    }
  });
  return new Promise((resolve) => srv.bind(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port })));
}

async function testServerQuery() {
  section = 'serverquery';
  const { srv, port } = await fakeA2S();
  let udpSockets = 0;
  const realCreate = dgram.createSocket;
  dgram.createSocket = function (...a) { udpSockets++; return realCreate.apply(this, a); };
  const sq = require('./controllers/serverquery');
  for (const h of ['127.0.0.1', '::ffff:127.0.0.1', '::ffff:7f00:1', '[::1]', '::1', '0.0.0.0', '10.1.2.3',
    '172.16.5.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '224.0.0.1', 'fd00::1', 'fe80::1', '']) {
    assert.deepStrictEqual(sq.resolveAllowed(h), { error: 'blocked' }, `${h} must be blocked`);
  }
  // Names and shorthands never reach a resolver on the player path (no libuv threadpool use).
  for (const h of ['localhost', 'localtest.me', '127.1', '0x7f000001', 'no-such-host.invalid']) {
    assert.deepStrictEqual(sq.resolveAllowed(h), { error: 'unresolvable' }, `${h} is not an IP literal`);
  }
  assert.deepStrictEqual(sq.resolveAllowed('8.8.8.8'), { address: '8.8.8.8' });
  assert.deepStrictEqual(sq.resolveAllowed('[2001:4860:4860::8888]'), { address: '2001:4860:4860::8888' });
  log('loopback/private/link-local/IPv6-mapped literals blocked; names rejected without DNS');

  const base = await mount('/ServerQuery', sq);
  let r = await call(base, `/ServerQuery/Status/127.0.0.1/${port}`, {}, PLAYER_JWT);
  assert.strictEqual(r.status, 403, 'player may not probe loopback');
  r = await call(base, `/ServerQuery/Status/127.0.0.1/${port}`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.Status, 'Online');
  assert.strictEqual(r.body.Players, 42, 'Players comes from state.numplayers');
  assert.strictEqual(r.body.ServerVersion, '1.28.160049', 'ServerVersion comes from state.version');
  assert.strictEqual(r.body.Name, 'Fake DayZ'); assert.strictEqual(r.body.MaxPlayers, 60); assert.strictEqual(r.body.QueuePlayers, 3);
  assert.strictEqual(r.body.GameTime, '12:34'); assert.strictEqual(r.body.FirstPerson, 1); assert.strictEqual(r.body.GamePort, 2315);
  assert.strictEqual(r.body.QueryPort, port);
  for (let i = 0; i < 10; i++) await call(base, `/ServerQuery/Status/127.0.0.1/${port}`);
  assert.strictEqual(udpSockets, 1, `one UDP socket for the process (got ${udpSockets})`);
  r = await call(base, '/ServerQuery/Status/no-such-host.invalid/27016', {}, PLAYER_JWT);
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.Status, 'Offline'); assert.strictEqual(r.body.Players, 0);
  r = await call(base, '/ServerQuery/Status/127.0.0.1/70000');
  assert.strictEqual(r.status, 400);
  dgram.createSocket = realCreate;
  srv.close();
  log('gamedig 5 fields populated, 1 socket after 11 queries, unresolvable -> Offline');
}

// ---------------------------------------------------------------- trueRandom
async function testRandom() {
  section = 'random';
  const sigBefore = process.listenerCount('SIGTERM') + process.listenerCount('SIGINT');
  const tr = require('./controllers/trueRandom');
  assert.strictEqual(process.listenerCount('SIGTERM') + process.listenerCount('SIGINT'), sigBefore, 'no private signal handlers');
  const base = await mount('/Random', tr);
  let r = await call(base, '/Random', { Count: 50 }, PLAYER_JWT);
  assert.strictEqual(r.body.Status, 'Success'); assert.strictEqual(r.body.Numbers.length, 50);
  assert.ok(r.body.Numbers.every((n) => Number.isInteger(n) && n >= -2147483648 && n <= 2147483647), 'int32 range');
  assert.ok(new Set(r.body.Numbers).size > 45, 'not degenerate');
  r = await call(base, '/Random', { Count: 5000 });
  assert.strictEqual(r.body.Status, 'Error');
  const { saveRandomPool, loadRandomPool, pool, setPool, POOL_FILE } = tr._test;
  setPool([1, 2, 3]);
  const [p1, p2] = [saveRandomPool(), saveRandomPool()];
  assert.strictEqual(p1, p2, 'a save racing another awaits the in-flight one instead of skipping');
  await p1;
  assert.ok(fs.existsSync(POOL_FILE) && !fs.existsSync(POOL_FILE + '.tmp'), 'atomic save: final file present, temp gone');
  setPool([]);
  await loadRandomPool();
  assert.deepStrictEqual(pool(), [1, 2, 3], 'pool restored');
  assert.ok(!fs.existsSync(POOL_FILE), 'snapshot consumed once (file removed after load)');
  await require('./utils').runShutdownHooks();
  assert.ok(fs.existsSync(POOL_FILE), 'shutdown hook saves the pool');
  log('CSPRNG fallback, atomic save, consume-once load, shutdown hook');
}

// ---------------------------------------------------------------- DB-backed
async function testWithMongo() {
  const { getDb, closeDb } = require('./models/db');
  const { EnsureIndexes, keyFingerprint } = require('./utils');
  const db = await getDb();
  try {
    assert.strictEqual(await EnsureIndexes(), true);

    section = 'status';
    const base = await mount('/Status', require('./controllers/status'));
    let r = await call(base, '/Status');
    assert.strictEqual(r.body.Status, 'Success'); assert.strictEqual(r.body.Error, 'noerror');
    r = await call(base, '/Status', {}, '');
    assert.strictEqual(r.body.Status, 'Success'); assert.strictEqual(r.body.Error, 'NoAuth');
    log('status through the shared pool');

    section = 'modSettings';
    const ms = require('./models/modSettings');
    await ms.ensureModSettingsIndexes();
    assert.strictEqual((await ms.upsertModSettings('m1', { template: '<p>x</p>' })).action, 'created');
    assert.strictEqual((await ms.getModSettings('m1')).template, '<p>x</p>');
    assert.strictEqual((await ms.listModSettings()).length, 1);
    assert.strictEqual(await ms.deleteModSettings('m1'), true);
    log('model round trip through the shared pool');

    section = 'messages';
    const m = require('./models/messages');
    const mbase = await mount('/Messages', require('./controllers/messages'));
    const Messages = db.collection('Messages');
    const Status = db.collection('PlayerMessagesStatus');
    // Insert "old" messages directly so the visibility lag does not force sleeps.
    const insertOld = async (Queue, Message, msAgo) => {
      const doc = { Mod: 'T', Queue, Actor: 'Server', Message, createdAt: new Date(Date.now() - msAgo) };
      await Messages.insertOne(doc); return doc;
    };
    const fp = (key) => `Server:${keyFingerprint(key)}`;

    // E01/E06: opt-in player writes; defaults survive a Reset-only meta doc.
    let meta = await m.getQueueMeta('T', 'fresh');
    assert.strictEqual(meta.allowPlayerWrites, false); assert.strictEqual(meta.order, 'FIFO');
    await m.resetQueue('T', 'fresh');
    meta = await m.getQueueMeta('T', 'fresh');
    assert.strictEqual(meta.allowPlayerWrites, false); assert.strictEqual(meta.order, 'FIFO'); assert.ok(meta.resetAt instanceof Date);
    await m.updateQueueMeta('T', 'fresh', { allowPlayerWrites: true });
    await m.resetQueue('T', 'fresh');
    assert.strictEqual((await m.getQueueMeta('T', 'fresh')).allowPlayerWrites, true, 'reset keeps an explicit setting');
    log('allowPlayerWrites defaults to false; Reset-only meta gets defaults');

    // Write path: NoPerms is a 200 envelope; kind pin (server/Meta only); size cap.
    r = await call(mbase, '/Messages/Write/T/q1', { Message: 'hi' }, PLAYER_JWT);
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.Status, 'NoPerms');
    r = await call(mbase, '/Messages/Meta/T/q1', { Order: 'FIFO', AllowPlayerWrites: 1 });
    assert.strictEqual(r.body.Status, 'Success');
    r = await call(mbase, '/Messages/Write/T/q1', { Message: 'hi' }, PLAYER_JWT);
    assert.strictEqual(r.body.Status, 'Success');
    assert.strictEqual((await m.getQueueMeta('T', 'q1')).kind, undefined, 'a player write never pins the kind');
    r = await call(mbase, '/Messages/Write/T/q1', { Message: { a: 1 } }, PLAYER_JWT);
    assert.strictEqual(r.body.Status, 'Success', 'unpinned queue accepts both kinds');
    r = await call(mbase, '/Messages/Write/T/q1', { Message: 5 }, PLAYER_JWT);
    assert.strictEqual(r.status, 400);
    r = await call(mbase, '/Messages/Write/T/q1', { Message: null }, PLAYER_JWT);
    assert.strictEqual(r.status, 400);
    r = await call(mbase, '/Messages/Write/T/q1', { Message: 'Z'.repeat(70 * 1024) }, PLAYER_JWT);
    assert.strictEqual(r.status, 413); assert.strictEqual(r.body.Error, 'TooLarge');
    // Meta Kind declares a player-written queue's kind up front.
    r = await call(mbase, '/Messages/Meta/T/q1', { Order: 'FIFO', AllowPlayerWrites: 1, Kind: 'bogus' });
    assert.strictEqual(r.status, 400);
    r = await call(mbase, '/Messages/Meta/T/q1', { Order: 'FIFO', AllowPlayerWrites: 1, Kind: 'string' });
    assert.strictEqual(r.body.Status, 'Success');
    r = await call(mbase, '/Messages/Write/T/q1', { Message: { a: 1 } }, PLAYER_JWT);
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.Status, 'Error', 'kind mismatch is a 200 business-rule Error');
    r = await call(mbase, '/Messages/Write/T/q1', { Message: 'ok' }, PLAYER_JWT);
    assert.strictEqual(r.body.Status, 'Success');
    r = await call(mbase, '/Messages/Meta/T/q1', { Order: 'FIFO', AllowPlayerWrites: 1, Kind: '' });
    assert.strictEqual(r.body.Status, 'Success');
    assert.ok(!(await m.getQueueMeta('T', 'q1')).kind, 'Kind "" unpins');
    r = await call(mbase, '/Messages/Write/T/q1', { Message: { a: 1 } }, PLAYER_JWT);
    assert.strictEqual(r.body.Status, 'Success');
    // A server write pins (first) and re-pins (typed queue changes kind).
    r = await call(mbase, '/Messages/Write/T/q1', { Message: { cmd: 'x' } });
    assert.strictEqual(r.body.Status, 'Success');
    assert.strictEqual((await m.getQueueMeta('T', 'q1')).kind, 'object', 'server write pins');
    r = await call(mbase, '/Messages/Write/T/q1', { Message: 'hi' }, PLAYER_JWT);
    assert.strictEqual(r.body.Status, 'Error', 'string rejected on the object queue');
    r = await call(mbase, '/Messages/Write/T/q1', { Message: 'srv' });
    assert.strictEqual(r.body.Status, 'Success');
    assert.strictEqual((await m.getQueueMeta('T', 'q1')).kind, 'string', 'server write re-pins');
    r = await call(mbase, '/Messages/Stats/T/q1', undefined, SERVER_KEY, 'GET');
    assert.strictEqual(r.body.Meta.kind, 'string');
    // Concurrent first server writes of different kinds: exactly one kind holds and both see it.
    const [h1, h2] = await Promise.all([m.pinQueueKind('T', 'pinrace', 'string'), m.pinQueueKind('T', 'pinrace', 'object')]);
    assert.strictEqual(h1, h2); assert.ok(['string', 'object'].includes(h1));
    assert.strictEqual(await m.pinQueueKind('T', 'pinrace', h1 === 'string' ? 'object' : 'string'), h1, 'a later pin does not override');
    log('NoPerms is HTTP 200; kind pinned by Meta Kind / server writes only; 64 KB player cap');

    // Server-side timestamps: createdAt is the DB clock; "$x" strings/objects are stored literally.
    const id = await m.insertMessage('T', 'now', '$Actor', '$notAFieldPath');
    const stored = await Messages.findOne({ _id: id });
    assert.strictEqual(stored.Message, '$notAFieldPath'); assert.strictEqual(stored.Actor, '$Actor');
    assert.ok(stored.createdAt instanceof Date && Math.abs(stored.createdAt - Date.now()) < 5000, 'createdAt stamped by mongod ($$NOW)');
    const id2 = await m.insertMessage('T', 'now', 'S', { s: '$x', n: 1, nested: { $literal: 'kept' } });
    assert.deepStrictEqual((await Messages.findOne({ _id: id2 })).Message, { s: '$x', n: 1, nested: { $literal: 'kept' } });
    const resetAt = await m.resetQueue('T', 'now');
    assert.ok(resetAt instanceof Date && Math.abs(resetAt - Date.now()) < 5000, 'resetAt stamped by mongod');
    log('createdAt/resetAt are server stamps, $-strings stored verbatim');

    // Label identity: a unique label IS the pointer id and survives a key rotation.
    for (let i = 1; i <= 3; i++) await insertOld('lbl', { n: i }, 10000 - i * 10);
    r = await call(mbase, '/Messages/Read/T/lbl', { Limit: -1 }, SERVER_KEY3);
    assert.deepStrictEqual(r.body.Messages.map((x) => x.n), [1, 2, 3]);
    assert.ok(await Status.findOne({ Mod: 'T', Queue: 'lbl', playerGuid: 'Alpha' }), 'label is the pointer id');
    global.config.ServerAuth[2] = SERVER_KEY3B; // "generate new key" for Alpha
    r = await call(mbase, '/Messages/Read/T/lbl', { Limit: -1 }, SERVER_KEY3B);
    assert.strictEqual(r.body.Status, 'Empty', 'rotated key with the same label does not replay');
    await insertOld('lbl', { n: 4 }, 5000);
    r = await call(mbase, '/Messages/Read/T/lbl', { Limit: -1 }, SERVER_KEY3B);
    assert.deepStrictEqual(r.body.Messages.map((x) => x.n), [4]);
    const lblDocs = []; for (let i = 1; i <= 3; i++) lblDocs.push(await insertOld('lbl2', { n: i }, 10000 - i * 10));
    await Status.insertOne({ Mod: 'T', Queue: 'lbl2', playerGuid: 'Alpha', lastRead: lblDocs[1].createdAt, lastReadId: lblDocs[1]._id });
    r = await call(mbase, '/Messages/Read/T/lbl2', { Limit: -1 }, SERVER_KEY3B);
    assert.deepStrictEqual(r.body.Messages.map((x) => x.n), [3], 'pre-upgrade label pointer used directly');
    // Duplicate labels fall back to per-key ids: both servers get everything.
    for (let i = 1; i <= 3; i++) await insertOld('dup', { n: i }, 10000 - i * 10);
    r = await call(mbase, '/Messages/Read/T/dup', { Limit: -1 }, SERVER_KEY4);
    assert.deepStrictEqual(r.body.Messages.map((x) => x.n), [1, 2, 3]);
    r = await call(mbase, '/Messages/Read/T/dup', { Limit: -1 }, SERVER_KEY5);
    assert.deepStrictEqual(r.body.Messages.map((x) => x.n), [1, 2, 3], 'duplicate-labelled keys do not share a pointer');
    assert.ok(await Status.findOne({ Mod: 'T', Queue: 'dup', playerGuid: fp(SERVER_KEY4) }));
    assert.ok(await Status.findOne({ Mod: 'T', Queue: 'dup', playerGuid: fp(SERVER_KEY5) }));
    log('unique label = identity (survives rotation); duplicate labels -> per-key ids');

    // E05/E10: every unlabelled server key has its own pointer; legacy "Server" pointer seeds the new id.
    for (let i = 1; i <= 3; i++) await insertOld('bc', { n: i }, 10000 - i * 10);
    r = await call(mbase, '/Messages/Read/T/bc', { Limit: -1 }, SERVER_KEY);
    assert.deepStrictEqual(r.body.Messages.map((x) => x.n), [1, 2, 3]);
    r = await call(mbase, '/Messages/Read/T/bc', { Limit: -1 }, SERVER_KEY2);
    assert.deepStrictEqual(r.body.Messages.map((x) => x.n), [1, 2, 3], 'second unlabelled server gets the broadcast too');
    r = await call(mbase, '/Messages/Read/T/bc', { Limit: -1 }, SERVER_KEY);
    assert.strictEqual(r.body.Status, 'Empty');
    assert.ok(await Status.findOne({ Mod: 'T', Queue: 'bc', playerGuid: fp(SERVER_KEY) }), 'per-key pointer doc');
    const legacyDocs = []; for (let i = 1; i <= 3; i++) legacyDocs.push(await insertOld('legacy', { n: i }, 10000 - i * 10));
    await Status.insertOne({ Mod: 'T', Queue: 'legacy', playerGuid: 'Server', lastRead: legacyDocs[1].createdAt, lastReadId: legacyDocs[1]._id });
    r = await call(mbase, '/Messages/Read/T/legacy', { Limit: -1 }, SERVER_KEY);
    assert.deepStrictEqual(r.body.Messages.map((x) => x.n), [3], 'continues from the legacy pointer, no replay');
    log('per-key server pointers, legacy pointer seeded');

    // E02: visibility lag. Fresh writes are not visible yet; synthetic pointers sit at the horizon.
    r = await call(mbase, '/Messages/Write/T/lag', { Message: 'now' });
    r = await call(mbase, '/Messages/Read/T/lag', { Limit: -1 }, PLAYER_JWT);
    assert.strictEqual(r.body.Status, 'Empty', 'a message younger than LAG is not delivered yet');
    await insertOld('lag', 'old', m.VISIBILITY_LAG_MS + 500);
    r = await call(mbase, '/Messages/Read/T/lag', { Limit: -1 }, PLAYER_JWT);
    assert.deepStrictEqual(r.body.Messages, ['old']);
    const before0 = Date.now();
    r = await call(mbase, '/Messages/Read/T/lag0', { Limit: 0 }, PLAYER_JWT);
    const st = await Status.findOne({ Mod: 'T', Queue: 'lag0', playerGuid: PLAYER_GUID });
    assert.ok(st.lastRead.getTime() <= before0 - m.VISIBILITY_LAG_MS + 1000 && st.lastRead.getTime() >= before0 - m.VISIBILITY_LAG_MS - 1000, 'Limit 0 pointer = horizon');
    r = await call(mbase, '/Messages/Read/T/lag0', { Limit: 5, SkipToLatest: 1 }, PLAYER_JWT);
    assert.strictEqual(r.body.Status, 'Empty');
    log('visibility horizon applied to reads and synthetic pointers');

    // E02 stress: concurrent writers + one polling reader lose nothing and duplicate nothing.
    const N = 3000, CONC = 40;
    let done = false, doneAt = 0, i = 0, reads = 0;
    const delivered = new Map();
    const reader = (async () => {
      for (;;) {
        const page = await m.readMessagesAndUpdatePointer('T', 'race', 'reader', new Date(0), 1, -1);
        reads++;
        for (const x of page.messages) delivered.set(String(x._id), (delivered.get(String(x._id)) || 0) + 1);
        if (done && page.messages.length === 0 && Date.now() - doneAt > m.VISIBILITY_LAG_MS + 300) break;
      }
    })();
    await Promise.all(Array.from({ length: CONC }, async () => { while (i < N) { i++; await m.insertMessage('T', 'race', 'w', { n: i }); } }));
    done = true; doneAt = Date.now();
    await reader;
    const total = await Messages.countDocuments({ Mod: 'T', Queue: 'race' });
    const dup = [...delivered.values()].filter((v) => v > 1).length;
    assert.strictEqual(total, N);
    assert.strictEqual(delivered.size, N, `lost ${N - delivered.size} of ${N}`);
    assert.strictEqual(dup, 0);
    log(`race: ${N} msgs / ${CONC} writers / ${reads} reads -> lost 0, dup 0`);

    // E03: page byte budget. Three 2.5 MB messages come one per page, none lost.
    for (let k = 1; k <= 3; k++) await insertOld('big', { k, blob: 'x'.repeat(2.5 * 1024 * 1024) }, 10000 - k * 10);
    const pages = [];
    for (let guard = 0; guard < 6; guard++) {
      const p = await m.readMessagesAndUpdatePointer('T', 'big', 'reader', new Date(0), 1, -1);
      if (!p.messages.length) break;
      pages.push(p.messages.map((x) => x.Message.k));
    }
    assert.deepStrictEqual(pages, [[1], [2], [3]]);
    log('page byte cap splits oversized pages, pointer advances per page');

    // E12: purge input validation.
    for (const bad of [0, -1, 1e9, 'abc', 1.5]) {
      r = await call(mbase, '/Messages/Purge/T/q1', { OlderThanDays: bad });
      assert.strictEqual(r.status, 400, `OlderThanDays ${bad} -> 400`);
    }
    r = await call(mbase, '/Messages/Purge/T/q1', {});
    assert.strictEqual(r.body.Status, 'Success'); assert.strictEqual(typeof r.body.DeletedCount, 'number');
    log('purge rejects 0 / huge / non-integer with 400');
  } finally {
    await db.dropDatabase();
    await closeDb();
  }
}

(async () => {
  try {
    await testCrypto();
    await testLogger();
    await testServerQuery();
    await testRandom();
    if (MONGO) await testWithMongo();
    else console.log('  (UF_TEST_MONGO not set: DB-backed message/status/modSettings checks skipped)');
    console.log('msgmisc self-check passed');
    process.exitCode = 0;
  } catch (err) {
    console.error(`msgmisc self-check FAILED in [${section}]:`, err && err.stack || err);
    process.exitCode = 1;
  } finally {
    for (const s of servers) s.close();
    fs.rmSync(global.SAVEPATH, { recursive: true, force: true });
    process.exit(); // trueRandom's refill timers would otherwise keep the process alive
  }
})();
