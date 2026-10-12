/**
 * Offline checks for the desktop (Electron) fixes: node test-desktop.js
 * Electron itself cannot run here, so main.js is not required; the pure helpers live in
 * desktopHelpers.js and the renderers are loaded into a vm with a stub DOM so the REAL
 * functions are exercised.
 *
 * Covers: settings save merge (K01/K13), Mongo probe target (K17), renderer escaping and
 * log-row coercion (K07/K16), Mod Settings bridge null/pending semantics and injection
 * (G503/G504/G505), Globals editor shape diff (G502), query analyzer recommendation
 * filter and sample retention (K02/K03), tunnel download abort + mutex + error retention
 * (K09/K10/K12), getGlobalDocument propagating DB errors (G501).
 * With UF_TEST_MONGO=<uri> it also runs the Data Manager scan/purge against Mongo (K04/K05).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const http = require('http');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-desktop-test-'));
global.SAVEPATH = tmpRoot + path.sep;
global.logger = { info() {}, warn() {}, debug() {}, error() {} };
global.config = { DBServer: 'mongodb://127.0.0.1:1', DB: 'unused' };

function loadRenderer(file, extraWindow = {}) {
  // Enough DOM for the renderers' top-level statements; functions are then called directly.
  const el = () => ({
    addEventListener() {}, dataset: {}, textContent: '', innerHTML: '', style: {}, disabled: false, value: '',
    classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, querySelectorAll() { return []; },
    querySelector() { return null; }, closest() { return null; }, remove() {}, focus() {}, click() {}
  });
  const document = {
    readyState: 'complete', addEventListener() {}, getElementById: el, createElement: el, querySelectorAll() { return []; }, querySelector() { return el(); }
  };
  const window = { addEventListener() {}, confirm() { return true; }, location: { href: 'file:///x/views/y.html' }, ...extraWindow };
  const ctx = { document, window, console: { info() {}, warn() {}, error() {}, log() {} }, URL, Blob: class { constructor(p) { this.size = String(p[0]).length; } }, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, JSON, Object, String, Number, Array, Promise, Error, TypeError, RegExp, Date, Math };
  ctx.window.document = document;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'renderers', file), 'utf8'), ctx, { filename: file });
  return ctx;
}

const step = (name) => console.log(`test-desktop: ${name}`);

(async () => {
  try {
    // ---------- K01/K13: settings save merges the form over the on-disk config ----------
    step('settings merge (K01/K13)');
    const { mergeConfigForm, mongoProbeTarget } = require('./desktopHelpers');
    const onDisk = {
      AllowClientWrite: true, TrustProxyHeaders: true, RequestLimit: 5000, MaxBodySize: '64mb', cpuCount: 4, LogLevel: 'debug',
      Translate: { Type: 'Microsoft', SubscriptionKey: 'abc' }, ElevenLabs: { ApiKey: 'k' },
      Discord: { Bot_Token: 'old', Restrict_Sign_Up_Countries: ['US'] }, OpenAIApi: { ApiKey: 'x', SkipCheck: true, RequestTimeoutSeconds: 120 },
      SkipIndexCreation: true, LogRetentionDays: 7, MessageRetentionDays: 3, ChatRetentionDays: 9,
      Proxy: { subdomain: 's', token: 't', autoRenew: true, lastRenew: 'r' }, Tunnel: { enabled: true, token: 'tt', autoStart: false }
    };
    const form = { DB: 'DayZ', Discord: { Bot_Token: 'new' }, OpenAIApi: { ApiKey: 'y' }, Proxy: { subdomain: 's', token: 't', lastRenew: 'r2' }, LogRetentionDays: undefined };
    const merged = mergeConfigForm(onDisk, form);
    assert.strictEqual(merged.AllowClientWrite, true);
    assert.strictEqual(merged.TrustProxyHeaders, true);
    assert.strictEqual(merged.RequestLimit, 5000);
    assert.strictEqual(merged.MaxBodySize, '64mb');
    assert.strictEqual(merged.cpuCount, 4);
    assert.strictEqual(merged.LogLevel, 'debug');
    assert.deepStrictEqual(merged.Translate, { Type: 'Microsoft', SubscriptionKey: 'abc' });
    assert.deepStrictEqual(merged.ElevenLabs, { ApiKey: 'k' });
    assert.strictEqual(merged.DB, 'DayZ');
    assert.deepStrictEqual(merged.Discord, { Bot_Token: 'new', Restrict_Sign_Up_Countries: ['US'] }, 'nested keys the form omits survive');
    assert.deepStrictEqual(merged.OpenAIApi, { ApiKey: 'y', SkipCheck: true, RequestTimeoutSeconds: 120 }, 'OpenAIApi.SkipCheck / RequestTimeoutSeconds survive a form without them');
    assert.strictEqual(merged.SkipIndexCreation, true);
    assert.strictEqual(merged.LogRetentionDays, 7, 'an undefined form value keeps the stored retention');
    assert.strictEqual(merged.MessageRetentionDays, 3);
    assert.strictEqual(merged.ChatRetentionDays, 9);
    assert.deepStrictEqual(merged.Proxy, { subdomain: 's', token: 't', autoRenew: true, lastRenew: 'r2' }, 'registerProxy save keeps autoRenew');
    assert.deepStrictEqual(merged.Tunnel, onDisk.Tunnel);
    assert.strictEqual(onDisk.Discord.Bot_Token, 'old', 'input not mutated');
    // Through the real normalizer the operator's values still come out intact.
    const { normalizeConfig } = require('./configLoader');
    const n = normalizeConfig(mergeConfigForm(onDisk, { ...form, ServerAuth: ['K'.repeat(48)] }));
    assert.strictEqual(n.AllowClientWrite, true);
    assert.strictEqual(n.OpenAIApi.SkipCheck, true);
    assert.strictEqual(n.OpenAIApi.RequestTimeoutSeconds, 120);
    assert.deepStrictEqual(n.Discord.Restrict_Sign_Up_Countries, ['US']);
    assert.strictEqual(n.cpuCount, 4);
    assert.strictEqual(n.SkipIndexCreation, true);
    assert.strictEqual(n.LogRetentionDays, 7);
    assert.strictEqual(n.ChatRetentionDays, 9);
    assert.deepStrictEqual(mergeConfigForm(null, { A: 1 }), { A: 1 });
    assert.deepStrictEqual(mergeConfigForm({ Discord: 'junk' }, { Discord: { a: 1 } }).Discord, { a: 1 });

    // ---------- K17: first-run Mongo check probes the configured port ----------
    assert.deepStrictEqual(mongoProbeTarget('mongodb://127.0.0.1:27018'), { host: '127.0.0.1', port: 27018 });
    assert.deepStrictEqual(mongoProbeTarget('mongodb://user:p%40ss@localhost:27019/DayZ?authSource=admin'), { host: '127.0.0.1', port: 27019 });
    assert.deepStrictEqual(mongoProbeTarget('mongodb://localhost'), { host: '127.0.0.1', port: 27017 });
    assert.strictEqual(mongoProbeTarget('mongodb+srv://cluster0.example.net/DayZ'), null);
    assert.strictEqual(mongoProbeTarget('mongodb://10.0.0.5:27017'), null);
    assert.deepStrictEqual(mongoProbeTarget(''), { host: '127.0.0.1', port: 27017 });

    // ---------- K07/K16: renderer escaping covers quotes; log rows never throw on odd types ----------
    for (const file of ['logs.js', 'modmanager.js', 'kb.js', 'indexOptimizer.js', 'indexOptimizerEmbed.js']) {
      step(`renderer escaping ${file} (K07/K16)`);
      const ctx = loadRenderer(file, { logsApi: { onNewLog() {}, offNewLog() {} }, modManagerApi: undefined, kbApi: undefined, indexOptimizer: undefined });
      const esc = vm.runInContext('escapeHtml', ctx);
      assert.strictEqual(esc(`a"b'<&>`), 'a&quot;b&#39;&lt;&amp;&gt;', `${file} escapeHtml`);
      assert.strictEqual(esc(null), '');
      assert.strictEqual(esc(5), '5');
    }
    {
      const ctx = loadRenderer('logs.js', { logsApi: { onNewLog() {}, offNewLog() {} } });
      const buildLogRow = vm.runInContext('buildLogRow', ctx);
      const row = buildLogRow({ _id: 'id1', Level: 1, Message: 'say "hi" <b>', ClientType: 7, Type: { a: 1 }, LoggedDateTime: '2026-10-11T00:00:00Z' }, '');
      assert.strictEqual(row.logId, 'id1');
      assert.ok(row.cells.includes('level-badge 1">1<'), 'numeric Level renders instead of throwing');
      assert.ok(row.cells.includes('title="say &quot;hi&quot; &lt;b&gt;"'), 'quotes cannot break out of title=');
      assert.ok(!row.cells.includes('<b>'), 'markup in Message is escaped');
      assert.ok(row.cells.includes('{&quot;a&quot;:1}'), 'object Type is stringified');
      const dayz = buildLogRow({ _id: 'x', Log: 'Kill', GUID: 12345678901, Distance: '12.345', KilledByGUID: { bad: true } }, 'kill');
      assert.ok(dayz.cells.includes('Distance: 12.3m') && dayz.cells.includes('Player: 12345678'), 'DayZ fields coerced');
      assert.ok(dayz.cells.includes('<span class="highlight">Kill</span>'), 'search highlight still works');
    }

    // ---------- G503/G504/G505: Mod Settings bridge ----------
    {
      step('mod settings bridge (G503/G504/G505)');
      const ctx = loadRenderer('modSettings.js', {});
      const inject = vm.runInContext('injectBridgeIntoTemplate', ctx);
      const buildBridgeScript = vm.runInContext('buildBridgeScript', ctx);
      const bridge = buildBridgeScript('my-mod', ["Shop$'Prices", 'A$$B', 'C$&D']);
      const withHead = inject('<html><head><meta charset="utf-8"></head><body>TAIL<script>UF.loadGlobal("x")</script></body></html>', bridge);
      assert.ok(withHead.includes(`"Shop$'Prices"`) && withHead.includes('"A$$B"') && withHead.includes('"C$&D"'), 'global names survive injection verbatim');
      assert.ok(withHead.indexOf('window.UF = {') < withHead.indexOf('<body>'), 'bridge precedes the body');
      assert.strictEqual((withHead.match(/TAIL/g) || []).length, 1, 'no $\' splice of the template tail');
      const headless = inject('<html><body><script>UF.loadGlobal("x")</script></body></html>', bridge);
      assert.ok(headless.indexOf('window.UF = {') < headless.indexOf('UF.loadGlobal'), 'head-less template: bridge runs before the template script');
      const bare = inject('<div>hi</div>', bridge);
      assert.ok(bare.startsWith('\n<script>') || bare.startsWith('<script>'), 'no head/body: bridge prepended');

      // Run the bridge itself with a fake parent and check loadGlobal(null) / :pending.
      const inner = bridge.replace(/^\s*<script>/, '').replace(/<\/script>\s*$/, '');
      const posted = []; const listeners = []; const cleared = [];
      const bctx = {
        window: { parent: { postMessage(m) { posted.push(m); } }, addEventListener(t, fn) { listeners.push(fn); } },
        document: { readyState: 'complete', addEventListener() {} },
        setTimeout: (fn, ms) => ({ fn, ms }), clearTimeout: (t) => cleared.push(t), Promise, Object, Error, Date, JSON
      };
      vm.createContext(bctx);
      vm.runInContext(inner, bctx);
      const deliver = (msg) => listeners.forEach((fn) => fn({ data: msg }));
      const p1 = bctx.window.UF.loadGlobal('Missing');
      const req1 = posted.find((m) => m.type === 'modSettings:loadGlobal');
      deliver({ type: 'modSettings:loadGlobal:response', requestId: req1.requestId, success: true, data: null });
      assert.strictEqual(await p1, null, 'loadGlobal of a missing global resolves null, not true');
      const p2 = bctx.window.UF.saveGlobal('G', { a: 1 });
      const req2 = posted.find((m) => m.type === 'modSettings:saveGlobal');
      const clearedBefore = cleared.length;
      deliver({ type: 'modSettings:saveGlobal:pending', requestId: req2.requestId, success: true });
      assert.strictEqual(cleared.length, clearedBefore + 1, ':pending clears the 30 s deadline');
      deliver({ type: 'modSettings:saveGlobal:response', requestId: req2.requestId, success: true });
      assert.strictEqual(await p2, true, 'bare success still resolves true');
    }

    // ---------- G502: Globals editor shape diff ----------
    {
      step('globals shape diff (G502)');
      const ctx = loadRenderer('globals.js', {});
      const describe = vm.runInContext('describeShapeChanges', ctx);
      assert.strictEqual(describe('{"MaxPlayers":60,"Motd":"hi"}', { MaxPlayers: 60, Motd: 'yo' }), '', 'value-only change is silent');
      assert.strictEqual(describe('{"MaxPlayers":60,"Motd":"hi"}', { MaxPlayers: '60', Motd: 'hi' }), 'Changed types: MaxPlayers: number -> string');
      assert.strictEqual(describe('{"MaxPlayers":60,"Motd":"hi"}', {}), 'Removed keys: MaxPlayers, Motd');
      assert.strictEqual(describe('{"a":1}', [1]), false, 'object -> array refused');
      assert.strictEqual(describe('{}', { a: 1 }), '', 'added keys are fine');
    }

    // ---------- K02/K03: query analyzer ----------
    {
      step('query analyzer (K02/K03)');
      const { QueryAnalyzer } = require('./models/queryAnalyzer');
      const qa = new QueryAnalyzer();
      const wrapped = { $and: [{ Mod: 'F', 'data.Owner': 'g' }, { $or: [{ AllowedPlayers: { $exists: false } }, { AllowedPlayers: 'g' }, { AccessRules: { $exists: true, $ne: [] } }] }] };
      for (let i = 0; i < 5; i++) qa.recordQuery('Objects', wrapped, {}, 3);
      let recs = qa.generateRecommendations(5).Objects;
      assert.deepStrictEqual(recs.map((r) => r.indexSpec), [{ Mod: 1, 'data.Owner': 1 }], 'permission $or branches never reach the index spec');
      assert.ok(!('example' in recs[0]), 'no sample body in recommendations');
      for (let i = 0; i < 5; i++) qa.recordQuery('Objects', { Mod: 'F', AllowedPlayers: 'g', AccessRules: { $ne: [] } });
      recs = qa.generateRecommendations(5).Objects;
      assert.ok(recs.every((r) => !('AllowedPlayers' in r.indexSpec && 'AccessRules' in r.indexSpec)), 'explicit parallel-array query is never recommended');
      qa.recordQuery('Objects', { $or: [{ a: 1 }, { b: 2 }] });
      assert.ok(![...qa.queryPatterns.get('Objects').keys()].includes(''), 'pure $or query is not retained');
      const wide = {}; for (let i = 0; i < 11; i++) wide['f' + i] = 1;
      qa.recordQuery('Objects', wide);
      assert.ok(![...qa.queryPatterns.get('Objects').values()].some((p) => p.fields.length > 10), 'queries wider than an index are not retained');
      const big = { Mod: 'F', ids: { $in: new Array(50000).fill('x') } };
      qa.recordQuery('Objects', big);
      for (const p of qa.queryPatterns.get('Objects').values()) assert.ok(!('examples' in p), 'no query bodies retained');
    }

    // ---------- K09/K10/K12: tunnel manager ----------
    {
      step('tunnel manager (K09/K10/K12)');
      const tm = require('./tunnelManager');
      // A server that declares 1 MB, sends 1 KB and cuts the connection.
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Length': 1000000 });
        res.write(Buffer.alloc(1000));
        setTimeout(() => res.socket.destroy(), 100);
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const tmp = path.join(tmpRoot, 'cf.tmp');
      const t0 = Date.now();
      await assert.rejects(tm._downloadFile(`http://127.0.0.1:${server.address().port}/x`, tmp), /premature|incomplete|aborted|ECONNRESET/i, 'cut connection rejects');
      assert.ok(Date.now() - t0 < 5000, 'rejects promptly, not after the 60 s idle timeout');
      assert.ok(!fs.existsSync(tmp), 'partial .tmp removed');
      await new Promise((r) => server.close(r));

      // One download at a time: concurrent callers share the promise.
      let fetches = 0;
      tm._fetchToTmp = () => { fetches++; return new Promise((r) => setTimeout(() => r('ignored'), 50)); };
      tm._installTmp = async () => {};
      const a = tm.downloadBinary(); const b = tm.downloadBinary();
      assert.strictEqual(a, b, 'second downloadBinary() joins the in-flight one');
      await a;
      assert.strictEqual(fetches, 1);
      assert.strictEqual(tm._downloadPromise, null, 'memo cleared after completion');

      // Errors from an unexpected exit stay visible; an operator stop clears them.
      tm._status.errors = ['Provided Tunnel token is not valid'];
      tm._stopping = false; tm._cleanup();
      assert.deepStrictEqual(tm.getStatus().errors, ['Provided Tunnel token is not valid'], 'unexpected exit keeps its error');
      tm._stopping = true; tm._cleanup();
      assert.deepStrictEqual(tm.getStatus().errors, [], 'operator stop clears shutdown noise');
      assert.ok(tm.stop() instanceof Promise, 'stop() is awaitable even with no process');
    }

    // ---------- G501: a DB error propagates instead of reading as "no document" ----------
    {
      step('getGlobalDocument on a dead DB (G501) - waits for the 5 s server selection timeout');
      const { getGlobalDocument } = require('./models/global');
      await assert.rejects(getGlobalDocument('AnyMod'), 'dead DB must throw, not return null');
    }

    // ---------- K04/K05: Data Manager scan + purge (needs Mongo) ----------
    if (process.env.UF_TEST_MONGO) {
      step('data manager scan/purge (K04/K05)');
      const { MongoClient } = require('mongodb');
      const dbName = `UFDesktopTest_${process.pid}`;
      global.config = { DBServer: process.env.UF_TEST_MONGO, DB: dbName };
      const client = new MongoClient(process.env.UF_TEST_MONGO, { serverSelectionTimeoutMS: 5000 });
      await client.connect();
      const db = client.db(dbName);
      try {
        await db.collection('Players').insertMany([
          { GUID: 'g1', AUTH: 'h', Discord: { id: '1' }, LastUpdate: new Date(), Banking: { gold: 1 }, Public: { Faction: { rank: 1 } } },
          { GUID: 'g2', AUTH: 'h', Faction: { side: 'a' }, Public: { Faction: { rank: 2 }, Banking: { show: true } } },
          { GUID: 'g3', Public: 'legacy-string' }
        ]);
        await db.collection('Objects').insertMany([{ Mod: 'Faction', ObjectId: 'o1' }, { Mod: 'a"b', ObjectId: 'o2' }]);
        const { scanInstalledMods, deleteModData } = require('./models/modData');
        const mods = await scanInstalledMods();
        const byName = Object.fromEntries(mods.map((m) => [m.modName, m.collections]));
        assert.deepStrictEqual(byName.Banking, { 'Players (subdocuments)': 1, 'Players (Public)': 1 });
        assert.deepStrictEqual(byName.Faction, { Objects: 1, 'Players (subdocuments)': 1, 'Players (Public)': 2 });
        assert.ok(byName['a"b'], 'quote-bearing mod listed (renderer escapes it)');
        for (const sys of ['GUID', 'AUTH', 'Discord', 'Public', 'LastUpdate', '_id']) assert.ok(!byName[sys], `${sys} never listed`);
        for (const sys of ['Discord', 'discord', 'Public', 'GUID', 'AUTH', 'Discord.id', '$set']) {
          await assert.rejects(deleteModData(sys), /Cannot delete system|cannot be purged/, `${sys} refused`);
        }
        const summary = await deleteModData('Faction');
        assert.strictEqual(summary.collections.Objects, 1);
        assert.strictEqual(summary.collections['Players (subdocuments)'], 2, 'both players touched');
        const players = await db.collection('Players').find({}, { projection: { _id: 0 } }).sort({ GUID: 1 }).toArray();
        assert.ok(players.every((p) => !p.Faction && !(p.Public && p.Public.Faction)), 'Faction and Public.Faction gone');
        assert.deepStrictEqual(players[0].Discord, { id: '1' }, 'Discord link untouched');
        assert.strictEqual(players[0].AUTH, 'h');
        assert.deepStrictEqual(players[0].Banking, { gold: 1 });
        assert.deepStrictEqual(players[1].Public, { Banking: { show: true } });
        console.log('test-desktop: Mongo-backed Data Manager checks passed');
      } finally {
        await db.dropDatabase();
        await client.close();
        try { await require('./models/db').closeDb(); } catch (_) { /* ignore */ }
      }
    } else {
      console.log('test-desktop: UF_TEST_MONGO unset - skipping Data Manager scan/purge checks');
    }

    console.log('test-desktop: all checks passed');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
})().then(() => {
  // The G501 check leaves models/db's failed MongoClient (127.0.0.1:1) monitoring in the background,
  // which keeps the event loop alive; exit explicitly once every assertion has run.
  process.exit(0);
}, (err) => {
  console.error(err);
  process.exit(1);
});
