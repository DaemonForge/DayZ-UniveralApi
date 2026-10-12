/**
 * ufctl self-check (plain node + assert, no framework).
 *
 *   node test-ufctl.js
 *
 * The Mongo-backed section runs only when UF_TEST_MONGO is set, e.g.
 *   UF_TEST_MONGO=mongodb://127.0.0.1:27018 node test-ufctl.js
 * It uses its own database (ufctl_test_<pid>) and drops it afterwards.
 * Nothing here talks to a running service or to OpenAI.
 */

'use strict';

const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const http   = require('http');
const https  = require('https');
const EventEmitter = require('events');
const { spawnSync } = require('child_process');

const SRC = path.join(__dirname, 'src');
const CLI = path.join(SRC, 'index.js');
const SYSTEM_CONFIGS = ['/etc/ufserverservice/config.json', '/var/lib/ufserverservice/config.json'];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ufctl-test-'));
const results = [];

async function test(name, fn) {
    try {
        await fn();
        results.push(['ok', name]);
        console.log('ok   ' + name);
    } catch (err) {
        results.push(['FAIL', name]);
        console.log('FAIL ' + name + '\n     ' + (err.stack || err));
    }
}

// Env vars that steer config discovery; every test starts without them.
const CLEAN_ENV = {
    UF_CONFIG_PATH: undefined, UF_CONFIG: undefined, UF_SAVE_PATH: undefined,
    UFCTL_DB_URI: undefined, UFCTL_DB_NAME: undefined, UFCTL_URL: undefined, UFCTL_AUTH_KEY: undefined,
    UFCTL_INSECURE: undefined, UFCTL_MODE: undefined, OPENAI_API_KEY: undefined,
};

function withEnv(vars, fn) {
    const saved = {};
    for (const k of Object.keys(vars)) {
        saved[k] = process.env[k];
        if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k];
    }
    const restore = () => {
        for (const k of Object.keys(vars)) {
            if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
        }
    };
    let r;
    try { r = fn(); } catch (e) { restore(); throw e; }
    if (r && typeof r.then === 'function') return r.finally(restore);
    restore();
    return r;
}

function childEnv() {
    const env = { ...process.env, NO_COLOR: '1' };
    for (const k of Object.keys(CLEAN_ENV)) delete env[k];
    return env;
}

/** Minimal JSON HTTP server; handler(url, body) returns [status, bodyObject]. */
async function jsonServer(handler) {
    const seen = [];
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => raw += c);
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : null;
            seen.push({ url: req.url, headers: req.headers, body });
            const [status, out] = handler(req.url, body);
            res.statusCode = status;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(out));
        });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    return { seen, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

(async () => {
    const { findServiceConfig, resolveConnection } = require('./src/lib/config');
    const { resolveBackend } = require('./src/lib/backend');
    const { coerceValue } = require('./src/commands/globals');
    const { isServiceIndex } = require('./src/lib/directIndex');
    const createDirectKB = require('./src/lib/directKB');
    const { ApiClient } = require('./src/lib/apiClient');

    // ── G406: config discovery, no silent localhost fallback ────────────────

    await test('G406 no config.json -> error instead of the localhost:27017/DayZ fallback', () => withEnv(CLEAN_ENV, () => {
        const cwd = process.cwd();
        process.chdir(tmp); // no config.json here
        try {
            if (SYSTEM_CONFIGS.some(p => fs.existsSync(p))) {
                console.log('     (partially skipped: a system config.json exists on this machine)');
            } else {
                assert.strictEqual(findServiceConfig(null), null);
                assert.throws(() => resolveBackend({}), /No service config\.json found/);
                assert.throws(() => resolveBackend({ mode: 'api', authKey: 'k' }), /--url/);
                assert.throws(() => resolveBackend({ mode: 'api', url: 'https://x' }), /auth key/);
            }
            // explicit overrides never need a config
            const be = resolveBackend({ dbUri: 'mongodb://127.0.0.1:1/x', dbName: 'T' });
            assert.strictEqual(be.dbUri, 'mongodb://127.0.0.1:1/x');
            assert.strictEqual(be.dbName, 'T');
        } finally {
            process.chdir(cwd);
        }
    }));

    await test('G406 $UF_SAVE_PATH/config.json and UF_CONFIG_PATH are honoured; OpenAIApi is passed through', () => {
        const dir = fs.mkdtempSync(path.join(tmp, 'cfg-'));
        const cfgFile = path.join(dir, 'config.json');
        fs.writeFileSync(cfgFile, JSON.stringify({
            DBServer: 'mongodb://db.example:27017', DB: 'UFProd', Port: 8443,
            ServerAuth: ['k'.repeat(48)],
            OpenAIApi: { ApiKey: '', BaseURL: 'http://ollama:11434/v1', EmbeddingModel: 'bge-m3' },
        }));
        withEnv({ ...CLEAN_ENV, UF_SAVE_PATH: dir }, () => {
            assert.strictEqual(findServiceConfig(null), cfgFile);
            const conn = resolveConnection({});
            assert.strictEqual(conn.configPath, cfgFile);
            assert.strictEqual(conn.dbUri, 'mongodb://db.example:27017');
            assert.strictEqual(conn.dbName, 'UFProd');
            assert.strictEqual(conn.url, 'https://localhost:8443');
            assert.strictEqual(conn.authKey, 'k'.repeat(48));
            assert.strictEqual(conn.insecure, false);
            assert.deepStrictEqual(conn.openai, { apiKey: '', baseURL: 'http://ollama:11434/v1', embeddingModel: 'bge-m3' });
            assert.deepStrictEqual(resolveBackend({}).openai, conn.openai);
        });
        withEnv({ ...CLEAN_ENV, UF_CONFIG_PATH: cfgFile, UFCTL_INSECURE: '1' }, () => {
            assert.strictEqual(findServiceConfig(null), cfgFile);
            assert.strictEqual(resolveConnection({}).insecure, true);
            assert.strictEqual(resolveConnection({ insecure: true }).insecure, true);
        });
        withEnv({ ...CLEAN_ENV, UF_CONFIG_PATH: path.join(dir, 'missing.json') }, () => {
            assert.throws(() => resolveConnection({}), /Config file not found/);
        });
    });

    // ── G407: set-param keeps the stored type ───────────────────────────────

    await test('G407 coerceValue preserves the stored JSON type and refuses a change without --force', () => {
        const o = {};
        assert.strictEqual(coerceValue('2024', o, 'Alpha', 'M.ServerName'), '2024');  // string stays string
        assert.strictEqual(coerceValue('5', o, 1, 'M.Count'), 5);                     // number stays number
        assert.strictEqual(coerceValue('2.5', o, 1, 'M.Ratio'), 2.5);
        assert.strictEqual(coerceValue('true', o, false, 'M.Flag'), true);
        assert.deepStrictEqual(coerceValue('[1,2]', o, ['a'], 'M.Tags'), [1, 2]);
        assert.deepStrictEqual(coerceValue('{"a":1}', o, { b: 2 }, 'M.Obj'), { a: 1 });
        assert.strictEqual(coerceValue('42', o, undefined, 'M.New'), 42);             // absent: auto-detect
        assert.strictEqual(coerceValue('null', o, null, 'M.Nullable'), null);         // null: nothing to keep
        assert.throws(() => coerceValue('abc', o, 1, 'M.Count'), /stored as number/);
        assert.throws(() => coerceValue('null', o, ['a'], 'M.Tags'), /stored as array/);
        assert.throws(() => coerceValue('maybe', o, true, 'M.Flag'), /stored as boolean/);
        assert.throws(() => coerceValue('5', { string: true }, 1, 'M.Count'), /would store string/);
        assert.strictEqual(coerceValue('5', { string: true, force: true }, 1, 'M.Count'), '5');
        assert.strictEqual(coerceValue('2024', { force: true }, 'Alpha', 'M.ServerName'), 2024);
        assert.strictEqual(coerceValue('7', { int: true }, 7, 'M.Count'), 7);
        assert.throws(() => coerceValue('x', { int: true }, undefined, 'M.New'), /as integer/);
        assert.throws(() => coerceValue('{bad', { asJson: true }, undefined, 'M.New'), /Invalid JSON/);
    });

    // ── G409 / G410: config auth add / remove through the real CLI ──────────

    await test('G409/G410 auth remove matches labels exactly ("0abc" is not index 0); add uses a CSPRNG', () => {
        assert.strictEqual(fs.readFileSync(CLI, 'utf8').includes('Math.random'), false);
        const cfgFile = path.join(tmp, 'auth.json');
        fs.writeFileSync(cfgFile, JSON.stringify({ ServerAuth: ['a'.repeat(48), 'b'.repeat(48)], ServerAuthLabels: ['x', '0abc'] }));
        const run = (...args) => spawnSync(process.execPath, [CLI, '--config', cfgFile, ...args], { encoding: 'utf8', env: childEnv() });
        const read = () => JSON.parse(fs.readFileSync(cfgFile, 'utf8'));

        let r = run('config', 'auth', 'remove', '0abc');
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(read().ServerAuth, ['a'.repeat(48)]);           // #0 untouched, label removed
        assert.deepStrictEqual(read().ServerAuthLabels, ['x']);

        r = run('config', 'auth', 'remove', '2ndServer');                        // parseInt would say 2
        assert.notStrictEqual(r.status, 0);
        assert.match(r.stderr, /No auth token found/);
        r = run('config', 'auth', 'remove', 'X');                                // exact, case-sensitive
        assert.notStrictEqual(r.status, 0);
        r = run('config', 'auth', 'remove', '5');
        assert.notStrictEqual(r.status, 0);
        assert.match(r.stderr, /No auth token #5/);
        assert.deepStrictEqual(read().ServerAuth, ['a'.repeat(48)]);

        r = run('config', 'auth', 'add', 'srv2');
        assert.strictEqual(r.status, 0, r.stderr);
        let cfg = read();
        assert.strictEqual(cfg.ServerAuth.length, 2);
        assert.match(cfg.ServerAuth[1], /^[A-Za-z0-9.!~-]{48}$/);
        assert.deepStrictEqual(cfg.ServerAuthLabels, ['x', 'srv2']);

        r = run('config', 'auth', 'remove', '1');                                // all digits = index
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(read().ServerAuth, ['a'.repeat(48)]);
    });

    // ── G411: API-mode globals wire contract ────────────────────────────────

    await test('G411 api mode: Load {} -> null, set-param sends a JSON literal string, NotFound -> undefined', () => withEnv(CLEAN_ENV, async () => {
        const srv = await jsonServer((url) => {
            if (url.startsWith('/Globals/Load/Missing'))        return [200, {}];
            if (url.startsWith('/Globals/Load/M'))              return [200, { Count: 1 }];
            if (url.startsWith('/Globals/Update/Missing'))      return [200, { Status: 'NotFound', Element: 'Count', ID: 'Missing' }];
            if (url.startsWith('/Globals/Update/Bad'))          return [200, { Status: 'Error', Element: 'Count', ID: 'Bad' }];
            if (url.startsWith('/Globals/Update/'))             return [200, { Status: 'Success', Element: 'Count', ID: 'M' }];
            if (url.startsWith('/Globals/Transaction/Missing')) return [200, { Status: 'NotFound', ID: 'Missing', Value: 0, Element: 'Count' }];
            if (url.startsWith('/Globals/Transaction/'))        return [200, { Status: 'Success', ID: 'M', Value: 3, Element: 'Count' }];
            return [404, { Status: 'Error', Error: 'no route' }];
        });
        try {
            const be = resolveBackend({ mode: 'api', url: srv.url, authKey: 'KEY' });
            assert.strictEqual(await be.globals.get('Missing'), null);
            assert.deepStrictEqual(await be.globals.get('M'), { mod: 'M', data: { Count: 1 } });

            assert.strictEqual(await be.globals.setParam('M', 'Count', '5'), '5');
            assert.strictEqual(srv.seen.at(-1).body.Value, '"5"');               // parseWire keeps it a string
            assert.strictEqual(await be.globals.setParam('M', 'Count', 5), 5);
            assert.strictEqual(srv.seen.at(-1).body.Value, '5');                 // ... and this a number
            assert.strictEqual(srv.seen.at(-1).body.Operation, 'set');
            assert.strictEqual(await be.globals.setParam('Missing', 'Count', 1), undefined);
            await assert.rejects(be.globals.setParam('Bad', 'Count', 1), /Update failed/);

            assert.strictEqual(await be.globals.transaction('M', 'Count', 2), 3);
            assert.strictEqual(srv.seen.at(-1).body.Value, 2);
            assert.strictEqual(await be.globals.transaction('Missing', 'Count', 2), undefined);
            assert(srv.seen.every(s => s.headers['auth-key'] === 'KEY'));
        } finally {
            srv.close();
        }
    }));

    // ── G408: TLS verification ──────────────────────────────────────────────

    await test('G408 certificates are verified by default; rejectUnauthorized:false only with insecure', async () => {
        const captured = [];
        const orig = https.request;
        https.request = (opts) => {
            captured.push(opts);
            const req = new EventEmitter();
            req.write = () => {};
            req.end = () => process.nextTick(() => req.emit('error', new Error('stub')));
            return req;
        };
        try {
            await new ApiClient('https://example.invalid:8443', 'KEY').get('/Status').catch(() => {});
            await new ApiClient('https://example.invalid:8443', 'KEY', { insecure: true }).get('/Status').catch(() => {});
        } finally {
            https.request = orig;
        }
        assert.strictEqual(captured.length, 2);
        assert.strictEqual('rejectUnauthorized' in captured[0], false);
        assert.strictEqual(captured[1].rejectUnauthorized, false);
        assert.strictEqual(new ApiClient('https://x', 'k').insecure, false);
    });

    // ── G403: chunking constants ────────────────────────────────────────────

    await test('G403 chunking matches the service (8000/500) and embeddings go in batches of 32', () => {
        assert.strictEqual(createDirectKB.MAX_CHUNK_SIZE, 8000);
        assert.strictEqual(createDirectKB.OVERLAP_SIZE, 500);
        assert.strictEqual(createDirectKB.EMBEDDING_BATCH_SIZE, 32);
        const dense = 'x'.repeat(46878);                                           // JSON/XML-like, no break points
        const chunks = createDirectKB.splitTextIntoChunks(dense);
        assert(chunks.every(c => c.length > 0 && c.length <= 8000), 'chunk over 8000 chars');
        assert(chunks.length >= 6, 'expected >= 6 chunks, got ' + chunks.length);
        assert.deepStrictEqual(createDirectKB.splitTextIntoChunks('short'), ['short']);
    });

    // ── G401: service-managed index detection ───────────────────────────────

    await test('G401 isServiceIndex recognises unique, TTL, service-spec and KB indexes', () => {
        assert(isServiceIndex('Players', { name: 'GUID_1', key: { GUID: 1 }, unique: true }));
        assert(isServiceIndex('Players', { name: 'GUID_1_AUTH_1', key: { GUID: 1, AUTH: 1 } }));               // by spec
        assert(isServiceIndex('Players', { name: 'Discord.id_1', key: { 'Discord.id': 1 }, unique: true }));
        assert(isServiceIndex('Objects', { name: 'ObjectId_1_Mod_1', key: { ObjectId: 1, Mod: 1 } }));
        assert(isServiceIndex('Messages', { name: 'createdAt_1', key: { createdAt: 1 } }));                   // retention 0 = plain
        assert(isServiceIndex('Logs', { name: 'LoggedDateTime_1', key: { LoggedDateTime: 1 }, expireAfterSeconds: 86400 }));
        assert(isServiceIndex('KB_docs', { name: 'text_search_idx', key: { _fts: 'text', _ftsx: 1 } }));
        assert(isServiceIndex('KB_docs', { name: 'documentId_idx', key: { documentId: 1 } }));
        assert(isServiceIndex('Anything', { name: '_id_', key: { _id: 1 } }));
        assert(!isServiceIndex('Objects', { name: 'Mod_1', key: { Mod: 1 } }));                               // operator-added
        assert(!isServiceIndex('Players', { name: 'MyMod.Score_1', key: { 'MyMod.Score': 1 } }));
        assert(!isServiceIndex('KB_docs', { name: 'embedding_exists_idx', key: { embedding: 1 } }));
    });

    // ── Mongo-backed checks (UF_TEST_MONGO) ─────────────────────────────────

    const mongoUri = process.env.UF_TEST_MONGO;
    if (!mongoUri) {
        console.log('skip Mongo-backed checks (set UF_TEST_MONGO=mongodb://127.0.0.1:27018 to run them)');
    } else {
        const { MongoClient } = require('mongodb');
        const dbName = 'ufctl_test_' + process.pid;
        const client = new MongoClient(mongoUri);
        await client.connect();
        const db = client.db(dbName);
        try {
            await test('G401 wizard never lists service indexes as unused; dropIndex refuses them', async () => {
                await db.collection('Players').insertMany([
                    { GUID: 'g1', AUTH: 'a', Discord: { id: '1' }, Public: { MyMod: 1 }, MyMod: { k: 1 } },
                    { GUID: 'g2', MyMod: { k: 2 } },
                ]);
                await db.collection('Players').createIndex({ GUID: 1 }, { unique: true });
                await db.collection('Players').createIndex({ 'MyMod.k': 1 });                            // operator-added, unused
                const idx = require('./src/lib/directIndex')(mongoUri, dbName);
                const a = await idx.analyzeCollection('Players');
                const byName = Object.fromEntries(a.indexes.map(i => [i.name, i]));
                assert.strictEqual(byName.GUID_1.managed, true);
                assert.strictEqual(byName.GUID_1.usageStats.ops, 0);                                      // "unused" by ops, yet managed
                assert.strictEqual(byName['MyMod.k_1'].managed, false);
                await assert.rejects(idx.dropIndex('Players', 'GUID_1'), /Refusing to drop/);
                await assert.rejects(idx.dropIndex('Players', '_id_'), /Refusing to drop/);
                await assert.rejects(idx.dropIndex('Players', 'nope_1'), /does not exist/);
                assert.deepStrictEqual(await idx.dropIndex('Players', 'MyMod.k_1'), { success: true });
                assert((await db.collection('Players').indexes()).some(i => i.name === 'GUID_1'));
            });

            await test('G402 data list hides Discord/Public; data delete refuses them and dotted bypasses', async () => {
                await db.collection('Objects').insertOne({ ObjectId: 'o1', Mod: 'MyMod' });
                const data = require('./src/lib/directData')(mongoUri, dbName);
                assert.deepStrictEqual((await data.scanInstalledMods()).map(m => m.modName), ['MyMod']);
                for (const bad of ['Discord', 'Discord.id', 'Public', 'Public.MyMod', 'AUTH.x', 'GUID', '_id', 'LastUpdate.x', '$set', '']) {
                    await assert.rejects(data.deleteModData(bad), /Cannot delete system/, `accepted "${bad}"`);
                }
                assert.strictEqual(await db.collection('Players').countDocuments({ 'Discord.id': '1' }), 1);
                const r = await data.deleteModData('MyMod');
                assert.strictEqual(r.collections['Players (subdocuments)'], 2);
                assert.strictEqual(r.collections.Objects, 1);
                assert.strictEqual(await db.collection('Players').countDocuments({ MyMod: { $exists: true } }), 0);
            });

            await test('G413 set-param/transaction: null is a stored value, a missing module is undefined', async () => {
                const g = require('./src/lib/directGlobals')(mongoUri, dbName);
                await g.setGlobal('M', { ServerName: 'Alpha', Count: 1, Tags: ['a'] });
                assert.strictEqual(await g.setParam('M', 'Tags', null), null);
                assert.strictEqual(await g.setParam('M', 'Count', 5), 5);
                assert.strictEqual(await g.setParam('M', 'Nested.Deep', 'v'), 'v');
                assert.strictEqual(await g.setParam('Missing', 'Count', 5), undefined);
                assert.strictEqual(await g.transactionGlobal('M', 'Count', 2), 7);
                assert.strictEqual(await g.transactionGlobal('Missing', 'Count', 2), undefined);
                await assert.rejects(g.transactionGlobal('M', 'ServerName', 1));                          // $inc on a string
                assert.deepStrictEqual((await g.getGlobal('M')).data, { ServerName: 'Alpha', Count: 7, Tags: null, Nested: { Deep: 'v' } });
            });

            await test('G403/G404/G405/G412 directKB: compat BaseURL + model, embeddingModel stamp, batching, surfaced errors, no embedding_exists_idx, extractModel ""', async () => {
                let fail = false;
                const srv = await jsonServer((url, body) => {
                    if (fail) return [400, { error: { message: "This model's maximum context length is 8192 tokens", type: 'invalid_request_error' } }];
                    const inputs = Array.isArray(body.input) ? body.input : [body.input];
                    // The openai SDK asks for base64 by default and decodes little-endian float32.
                    const vec = (i) => {
                        const f = new Float32Array([i, 1, 2]);
                        return body.encoding_format === 'base64' ? Buffer.from(f.buffer).toString('base64') : Array.from(f);
                    };
                    return [200, {
                        object: 'list', model: body.model, usage: { prompt_tokens: 1, total_tokens: 1 },
                        data: inputs.map((_, i) => ({ object: 'embedding', index: i, embedding: vec(i) })),
                    }];
                });
                try {
                    const kb = createDirectKB(mongoUri, dbName, { apiKey: '', baseURL: `${srv.url}/v1`, embeddingModel: 'bge-m3' });
                    const meta = await kb.createKB('t1', 'Test');
                    assert.strictEqual(meta.extractModel, '');
                    assert.strictEqual((await kb.getKB('t1')).extractModel, '');
                    // what an older ufctl left behind
                    await db.collection('KB_t1').createIndex({ embedding: 1 }, { name: 'embedding_exists_idx', partialFilterExpression: { embedding: { $exists: true } } });

                    const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} ` + 'word '.repeat(1500)).join('\n\n'); // ~300 KB
                    const r = await kb.addDocument('t1', 'big.txt', text);
                    assert.strictEqual(r.hasEmbedding, true, JSON.stringify(r));
                    assert(r.chunks > 32, 'need more than one batch, got ' + r.chunks);
                    assert.strictEqual(srv.seen.length, Math.ceil(r.chunks / 32));
                    assert(srv.seen.every(q => q.url === '/v1/embeddings' && q.body.model === 'bge-m3'
                        && !('dimensions' in q.body) && q.body.input.length <= 32), JSON.stringify(srv.seen.map(q => [q.url, q.body.model, q.body.input.length])));
                    const chunks = await db.collection('KB_t1').find({ documentId: r.documentId }).sort({ chunkIndex: 1 }).toArray();
                    assert.strictEqual(chunks.length, r.chunks);
                    assert(chunks.every(c => c.embeddingModel === 'bge-m3' && Array.isArray(c.embedding) && c.embedding.length === 3 && c.charCount <= 8000 && c.charCount > 0));
                    assert.deepStrictEqual(chunks[33].embedding, [1, 1, 2]);                                 // 2nd batch, position 1
                    assert.deepStrictEqual((await db.collection('KB_t1').indexes()).map(i => i.name).sort(), ['_id_', 'documentId_idx', 'text_search_idx']);
                    assert.strictEqual((await kb.getKB('t1')).documentCount, 1);

                    fail = true;
                    const r2 = await kb.addDocument('t1', 'fails.txt', 'some text');
                    assert.strictEqual(r2.hasEmbedding, false);
                    assert.match(r2.embeddingError, /8192 tokens/);
                    const stored = await db.collection('KB_t1').findOne({ documentId: r2.documentId });
                    assert.strictEqual(stored.embedding, null);
                    assert.strictEqual('embeddingModel' in stored, false);

                    const noKey = createDirectKB(mongoUri, dbName, { apiKey: '', baseURL: '', embeddingModel: '' });
                    const r3 = await noKey.addDocument('t1', 'nokey.txt', 'some text');
                    assert.strictEqual(r3.hasEmbedding, false);
                    assert.match(r3.embeddingError, /no OpenAIApi/);
                    assert.strictEqual((await kb.listDocuments('t1')).length, 3);
                } finally {
                    srv.close();
                }
            });
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    }

    fs.rmSync(tmp, { recursive: true, force: true });
    const failed = results.filter(r => r[0] === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
})().catch(err => {
    console.error(err);
    process.exit(1);
});
