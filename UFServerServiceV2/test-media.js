/**
 * Self-check for the media area: TTS (controllers/tts.js, models/tts.js), image download
 * (controllers/images.js) and the Knowledge Base (controllers/kb.js, models/kb.js).
 *
 * Offline by default (OpenAI, auth and the TTS job store are stubbed; ffmpeg-static is real).
 * Run with: node test-media.js
 * With UF_TEST_MONGO=1 it also exercises the KB/TTS models against a disposable mongod on
 * mongodb://127.0.0.1:27018 (database UFTest_media, dropped afterwards).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const SAVE = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-test-media-'));
global.SAVEPATH = SAVE + path.sep;
global.rootPath = __dirname;
global.isElectron = false;
const errors = [];
global.logger = { info() {}, warn() {}, debug() {}, error: (...a) => errors.push(a[0]) };
global.config = { RequestLimitTTS: 1000, RequestLimitImages: 1000, OpenAIApi: { ApiKey: 'test-key' } };

// ---------- stubs (installed before the controllers are required) ----------
const tonePath = path.join(SAVE, 'tone.mp3');
execFileSync(require('ffmpeg-static'), ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5', '-c:a', 'libmp3lame', '-b:a', '32k', tonePath], { stdio: 'ignore' });
const toneBytes = fs.readFileSync(tonePath);

const stubState = { speechCalls: 0, embedBatches: [], failNextEmbedBatch: 0 };
const realAiClient = require('./aiClient');
require.cache[require.resolve('./aiClient')].exports = {
  ...realAiClient,
  createClient: () => ({
    audio: { speech: { create: async () => { stubState.speechCalls++; await new Promise(r => setTimeout(r, 300)); return { arrayBuffer: async () => toneBytes }; } } },
    embeddings: {
      create: async ({ input }) => {
        if (stubState.failNextEmbedBatch > 0) { stubState.failNextEmbedBatch--; const e = new Error('rate limited'); e.status = 429; throw e; }
        stubState.embedBatches.push(input.length);
        return { data: input.map((t, i) => ({ embedding: [t.length, i] })), usage: {} };
      }
    }
  })
};

const jobs = new Map();
let jobSeq = 0;
require.cache[require.resolve('./models/tts')] = { id: require.resolve('./models/tts'), filename: require.resolve('./models/tts'), loaded: true, exports: {
  createJob: async () => { const id = String(++jobSeq); jobs.set(id, { status: 'Pending' }); return id; },
  updateJob: async (id, u) => { Object.assign(jobs.get(id), u); },
  getJob: async (id) => jobs.get(id) || null
} };
require.cache[require.resolve('./auth/utils')] = { id: require.resolve('./auth/utils'), filename: require.resolve('./auth/utils'), loaded: true, exports: {
  requirePlayerOrServerAuth: (req, res, next) => { req.isServer = req.headers['x-test-server'] === '1'; if (!req.isServer) req.GUID = req.headers['x-test-guid'] || 'g1'; next(); },
  requireServerAuth: (req, res, next) => next()
} };
require.cache[require.resolve('./discord/dsUtils.js')] = { id: require.resolve('./discord/dsUtils.js'), filename: require.resolve('./discord/dsUtils.js'), loaded: true, exports: {
  GetDiscordObj: async () => null, RefreshDiscordAvatar: async () => null
} };

const express = require('express');
const kbController = require('./controllers/kb');
const kbModel = require('./models/kb');
const imagesController = require('./controllers/images');
const ttsRouter = require('./controllers/tts');

const listen = (app) => new Promise(resolve => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- KB: pdf-parse v2, .doc rejection ----------
function makePdf(text) {
  const objs = [];
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  objs.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>');
  const stream = `BT /F1 24 Tf 20 100 Td (${text}) Tj ET`;
  objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let out = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

async function testKbExtract() {
  const text = await kbController.extractTextFromFile(makePdf('Hello KB'), 'guide.pdf', 'application/pdf');
  assert.ok(text.includes('Hello KB'), `pdf text extracted: ${JSON.stringify(text)}`);
  assert.ok(!/-- 1 of 1 --/.test(text), 'no page-footer marker in the extracted text');
  await assert.rejects(() => kbController.extractTextFromFile(Buffer.from('x'), 'old.doc', 'application/msword'), /save the file as \.docx/);
  assert.strictEqual(await kbController.extractTextFromFile(Buffer.from('plain'), 'a.txt', 'text/plain'), 'plain');
  console.log('ok  kb: pdf-parse v2 extraction, .doc rejected');
}

// ---------- KB: embedding batches, retry per batch, empty-text guard ----------
async function testKbEmbeddings() {
  stubState.embedBatches = [];
  const texts = Array.from({ length: 70 }, (_, i) => 'text ' + i);
  const vecs = await kbController.generateEmbeddings(texts);
  assert.deepStrictEqual(stubState.embedBatches, [32, 32, 6]);
  assert.strictEqual(vecs.length, 70);
  assert.deepStrictEqual(vecs[69], ['text 69'.length, 5], 'vector 69 belongs to input 69 (batch-local index 5)');

  stubState.embedBatches = [];
  stubState.failNextEmbedBatch = 1;
  const vecs2 = await kbController.generateEmbeddings(texts.slice(0, 40), 3);
  assert.strictEqual(vecs2.length, 40);
  assert.deepStrictEqual(stubState.embedBatches, [32, 8], 'a 429 on the first batch is retried without re-sending later batches');

  // Legacy 22,000-char chunks: the character budget (250k) cuts batches before the count does.
  const legacy = Array.from({ length: 20 }, () => 'x'.repeat(22000));
  assert.deepStrictEqual(kbController.batchTexts(legacy).map(b => b.length), [11, 9]);
  stubState.embedBatches = [];
  assert.strictEqual((await kbController.generateEmbeddings(legacy)).length, 20);
  assert.deepStrictEqual(stubState.embedBatches, [11, 9]);
  assert.deepStrictEqual(kbController.batchTexts(['a']).map(b => b.length), [1]);

  await assert.rejects(() => kbController.generateEmbeddings(['a', '   ', 'c']), /Text #1 is empty/);
  console.log('ok  kb: embeddings batched by 32 and by 250k chars, retried per batch, empty text rejected');
}

// ---------- KB: chunk overlap is removed when a document is reassembled ----------
function testKbStitch() {
  const { splitTextIntoChunks, stitchChunks, MAX_CHUNK_SIZE } = kbModel;
  const prose = (n) => Array.from({ length: n }, (_, i) => `Sentence ${i} of the survival guide, boil water and bandage wounds.`).join(' ');
  for (const text of [prose(230), prose(600), prose(230).replace(/ /g, '\n\n')]) {
    const chunks = splitTextIntoChunks(text);
    assert.ok(chunks.length >= 2, `${text.length} chars split into ${chunks.length}`);
    assert.ok(chunks.join('\n').length > text.length, 'a verbatim join really does duplicate the overlap');
    assert.strictEqual(stitchChunks(chunks), text, `round trip of ${text.length} chars is exact`);
  }
  // Documents chunked before the sizes were lowered (22,000 / 1,200 overlap) round-trip too.
  const big = prose(900);
  assert.strictEqual(stitchChunks(splitTextIntoChunks(big, 22000, 1200)), big);
  // Chunks without any overlap keep the old newline join.
  assert.strictEqual(stitchChunks(['first part', 'second part']), 'first part\nsecond part');
  assert.strictEqual(stitchChunks(['only']), 'only');
  assert.ok(MAX_CHUNK_SIZE === 8000);
  console.log('ok  kb: stitchChunks reassembles overlapping chunks exactly (current and legacy sizes)');
}

// ---------- KB: chunking and staleness filters (pure) ----------
function testKbChunking() {
  const { splitTextIntoChunks, MAX_CHUNK_SIZE, OVERLAP_SIZE, staleEmbeddingFilter, currentEmbeddingFilter, DEFAULT_EMBEDDING_MODEL } = kbModel;
  assert.strictEqual(MAX_CHUNK_SIZE, 8000);
  const words = Array.from({ length: 5000 }, (_, i) => 'word' + i).join(' ') + '   \n\n   ';
  const chunks = splitTextIntoChunks(words);
  assert.ok(chunks.length >= 3, `split into ${chunks.length} chunks`);
  for (const c of chunks) { assert.ok(c.length > 0 && c.length <= MAX_CHUNK_SIZE, `chunk size ${c.length}`); }
  assert.ok(words.includes(chunks[1].slice(0, 50)), 'chunks are substrings of the source');
  assert.ok(OVERLAP_SIZE < MAX_CHUNK_SIZE / 2);

  delete global.config.OpenAIApi.EmbeddingModel;
  assert.deepStrictEqual(currentEmbeddingFilter(), { embeddingModel: { $in: [DEFAULT_EMBEDDING_MODEL, null] } });
  assert.deepStrictEqual(staleEmbeddingFilter(), { $or: [
    { embedding: null },
    { embeddingModel: { $nin: [DEFAULT_EMBEDDING_MODEL, null] } },
    // unstamped legacy chunk whose vector is not 3072 long: produced by another model, must be re-embedded
    { embeddingModel: null, $expr: { $and: [{ $isArray: '$embedding' }, { $ne: [{ $size: '$embedding' }, 3072] }] } }
  ] });
  global.config.OpenAIApi.EmbeddingModel = 'nomic-embed-text';
  assert.deepStrictEqual(currentEmbeddingFilter(), { embeddingModel: 'nomic-embed-text' });
  assert.deepStrictEqual(staleEmbeddingFilter(), { $or: [{ embedding: null }, { embeddingModel: { $ne: 'nomic-embed-text' } }] });
  delete global.config.OpenAIApi.EmbeddingModel;
  console.log('ok  kb: chunking within 8000 chars, no empty chunks, model staleness filters');
}

// ---------- images: tool detection from a source checkout ----------
function testImageToolDetection() {
  const tool = imagesController.getImageConversionTool();
  if (process.platform === 'win32') {
    // process.execPath is node here (no texconv.exe beside it), so the repo's bin/ must be found.
    assert.ok(tool && tool.type === 'texconv', `texconv detected from bin/: ${JSON.stringify(tool)}`);
    assert.strictEqual(path.resolve(tool.path), path.resolve(__dirname, 'bin', 'texconv.exe'));
    console.log('ok  images: source run finds bin/texconv.exe');
  } else {
    console.log(`skip images tool detection assertion on ${process.platform} (detected: ${JSON.stringify(tool)})`);
  }
}

// ---------- shipped binaries are staged into SAVEPATH/bin, never reused from a shared temp dir ----------
function testStageBinary() {
  for (const [label, stage] of [['images', imagesController.stageBinary], ['tts', ttsRouter.stageBinary]]) {
    const staged = stage(tonePath, `uf-test-${label}`);
    assert.strictEqual(path.dirname(staged), path.join(SAVE, 'bin'), `${label}: staged under SAVEPATH/bin`);
    assert.ok(fs.readFileSync(staged).equals(toneBytes));
    fs.writeFileSync(staged, 'planted');           // a stale/planted copy is replaced on the next boot
    assert.strictEqual(stage(tonePath, `uf-test-${label}`), staged);
    assert.ok(fs.readFileSync(staged).equals(toneBytes), `${label}: re-copied, not reused`);
    assert.deepStrictEqual(fs.readdirSync(path.join(SAVE, 'bin')).filter(f => f.endsWith('.tmp')), [], 'no temp file left');
  }
  console.log('ok  staging: bundled binaries copied fresh into SAVEPATH/bin');
}

// ---------- ensure-embeddings.js refuses to run without the service config ----------
function testEnsureEmbeddingsGuard() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-test-noconfig-'));
  const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'ensure-embeddings.js')], { env: { ...process.env, UF_SAVE_PATH: dir }, encoding: 'utf8', cwd: dir });
  assert.strictEqual(r.status, 1, `exit code (stdout: ${r.stdout}, stderr: ${r.stderr})`);
  assert.ok(/No config\.json found/.test(r.stderr), r.stderr);
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'no config.json or logs/ written');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('ok  ensure-embeddings: exits 1 without creating a config when config.json is missing');
}

// ---------- images: downloadFile closes its fd on every failure path ----------
async function testDownloadFile() {
  const streams = [];
  const origCreate = fs.createWriteStream;
  fs.createWriteStream = (...a) => { const s = origCreate(...a); streams.push(s); return s; };
  const srv = await listen(http.createServer((req, res) => {
    if (req.url === '/missing') { res.writeHead(404); return res.end('no'); }
    res.writeHead(200, { 'content-type': 'image/png' });
    if (req.url === '/ok') return res.end(Buffer.from('PNGDATA'));
    if (req.url === '/big') { const b = Buffer.alloc(64 * 1024); let n = 0; const t = setInterval(() => { res.write(b); if (++n > 40) { clearInterval(t); res.end(); } }, 1); }
    else if (req.url === '/reset') { res.write('abc'); setTimeout(() => req.socket.destroy(), 50); }
    else if (req.url === '/stall') { res.write('abc'); }
    else if (req.url === '/drip') { const t = setInterval(() => res.write('x'), 50); req.on('close', () => clearInterval(t)); }
  }));
  const port = srv.address().port;
  const opts = { timeoutMs: 300, totalMs: 900, maxBytes: 1024 * 1024 };
  try {
    for (const [u, re] of [['missing', /404/], ['big', /size limit/], ['reset', /./], ['stall', /timed out/], ['drip', /abort|timeout/i]]) {
      const dest = path.join(SAVE, `dl_${u}.png`);
      await assert.rejects(() => imagesController.downloadFile(`http://127.0.0.1:${port}/${u}`, dest, opts), re, `case ${u}`);
      await sleep(50);
      assert.ok(!fs.existsSync(dest), `${u}: partial file removed`);
    }
    for (const s of streams) { assert.ok(s.destroyed && s.closed, `write stream destroyed=${s.destroyed} closed=${s.closed}`); }
    assert.ok(streams.length >= 4, `streams created: ${streams.length}`);
    const okDest = path.join(SAVE, 'dl_ok.png');
    await imagesController.downloadFile(`http://127.0.0.1:${port}/ok`, okDest, opts);
    assert.strictEqual(fs.readFileSync(okDest, 'utf8'), 'PNGDATA');
  } finally {
    fs.createWriteStream = origCreate;
    srv.closeAllConnections?.();
    srv.close();
  }
  console.log('ok  images: downloadFile rejects 404/size/reset/idle/deadline, closes the fd, removes the partial file');
}

// ---------- TTS: validation, per-player limiter, concurrent same-text generation ----------
async function testTts() {
  const app = express();
  app.use(express.json());
  app.use('/TTS', ttsRouter);
  const srv = await listen(app);
  const port = srv.address().port;
  const post = (body, headers = {}) => fetch(`http://127.0.0.1:${port}/TTS/Generate/nova`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body)
  });
  try {
    let r = await post({ Message: 42 });
    assert.strictEqual(r.status, 400, 'non-string Message is a malformed request');
    r = await post({ Message: 'x'.repeat(2001) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await r.json()).Status, 'Error', 'over-length Message -> 200 + Status envelope');
    r = await post({ Message: 'ok', Instructions: 'y'.repeat(1001) });
    assert.strictEqual((await r.json()).Status, 'Error', 'over-length Instructions -> Status Error');

    // Player limiter: the 3 requests above already counted for GUID g1 (limit 10/min).
    for (let i = 0; i < 7; i++) { r = await post({ Message: 'z'.repeat(2001) }); assert.strictEqual(r.status, 200, `request ${i + 4} allowed`); }
    r = await post({ Message: 'z'.repeat(2001) });
    assert.strictEqual(r.status, 429, '11th player request within a minute is rate limited');
    r = await post({ Message: 'z'.repeat(2001) }, { 'x-test-guid': 'g2' });
    assert.strictEqual(r.status, 200, 'another player is not affected');
    r = await post({ Message: 'z'.repeat(4097) }, { 'x-test-server': '1' });
    assert.strictEqual(r.status, 200, 'server key skips the per-player limiter');
    assert.strictEqual((await r.json()).Status, 'Error', 'server keys are capped at 4096');
    const hdr = { 'x-test-server': '1' };
    const longJob = await post({ Message: 'z'.repeat(2001), Visual: 'none' }, hdr).then(x => x.json());
    assert.ok(longJob.TTSId, 'a 2001-char Message is accepted from a server key');
    const deadline = Date.now() + 90000;
    while (jobs.get(longJob.TTSId).status === 'Pending' && Date.now() < deadline) await sleep(250);
    assert.strictEqual(jobs.get(longJob.TTSId).status, 'Success', jobs.get(longJob.TTSId).error || '');
    stubState.speechCalls = 0;
    fs.rmSync(path.join(SAVE, 'audioCache'), { recursive: true, force: true });
    fs.mkdirSync(path.join(SAVE, 'audioCache'));

    // Same text from two players at once, a third while the first is still encoding:
    // one OpenAI call, three Success jobs, one complete cache file, no temp leftovers.
    const body = { Message: 'Same NPC line', Instructions: 'calm', Visual: 'none' };
    const [a, b] = await Promise.all([post(body, hdr).then(x => x.json()), post(body, hdr).then(x => x.json())]);
    await sleep(400);
    const c = await post(body, hdr).then(x => x.json());
    const ids = [a.TTSId, b.TTSId, c.TTSId];
    assert.ok(ids.every(Boolean), `job ids ${JSON.stringify(ids)}`);
    while (ids.some(id => jobs.get(id).status === 'Pending') && Date.now() < deadline) await sleep(250);
    for (const id of ids) assert.strictEqual(jobs.get(id).status, 'Success', `job ${id}: ${jobs.get(id).error || ''}`);
    assert.ok(jobs.get(ids[0]).file.length > 1000 && jobs.get(ids[2]).file.length > 1000, 'base64 mp4 stored');
    assert.strictEqual(stubState.speechCalls, 1, 'one OpenAI TTS call for three identical requests');
    const cache = fs.readdirSync(path.join(SAVE, 'audioCache'));
    assert.deepStrictEqual(cache.map(f => f.replace(/^[0-9a-f]{128}/, 'HASH')), ['HASH.mp3'], `cache holds the one mp3: ${cache}`);
    const temp = fs.readdirSync(path.join(SAVE, 'temp')).filter(f => /\.(wav|mp4)$/.test(f));
    assert.deepStrictEqual(temp, [], 'per-job wav/mp4 removed');

    // A corrupt cached clip is evicted so the next request re-fetches it.
    fs.writeFileSync(path.join(SAVE, 'audioCache', cache[0]), 'not audio');
    const d = await post(body, hdr).then(x => x.json());
    while (jobs.get(d.TTSId).status === 'Pending' && Date.now() < deadline) await sleep(250);
    assert.strictEqual(jobs.get(d.TTSId).status, 'Error');
    assert.ok(!fs.existsSync(path.join(SAVE, 'audioCache', cache[0])), 'corrupt cache entry evicted');
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
  console.log('ok  tts: input caps, per-player limiter, single OpenAI call per text, complete cache files, temp cleanup');
}

// ---------- Mongo-backed checks (UF_TEST_MONGO=1) ----------
async function testWithMongo() {
  global.config.DBServer = 'mongodb://127.0.0.1:27018';
  global.config.DB = 'UFTest_media';
  const { getDb, closeDb } = require('./models/db');
  const db = await getDb();
  await db.dropDatabase();
  const kbId = 'media_test';
  try {
    // Legacy index is removed, the useful ones created
    await db.collection(`KB_${kbId}`).createIndex({ embedding: 1 }, { name: 'embedding_exists_idx', partialFilterExpression: { embedding: { $exists: true } } });
    const kb = await kbModel.createKB(kbId, 'Media test', '', { shorterAnswers: true });
    assert.strictEqual(kb.extractModel, '', 'extractModel is empty unless chosen (compat-mode safe)');
    const idx = (await db.collection(`KB_${kbId}`).indexes()).map(i => i.name);
    assert.ok(!idx.includes('embedding_exists_idx'), `embedding_exists_idx dropped: ${idx}`);
    assert.ok(idx.includes('documentId_idx') && idx.includes('text_search_idx'));

    // Add a 3-chunk document and embed by chunk id
    const content = Array.from({ length: 4500 }, (_, i) => 'alpha' + i).join(' ');
    const added = await kbModel.addDocument(kbId, 'doc.txt', content, 'hint', 'txt');
    assert.ok(added.chunks >= 2 && added.chunkIds.length === added.chunks, `chunkIds for ${added.chunks} chunks`);
    const vec = (seed, dims = 3072) => Array.from({ length: dims }, (_, i) => Math.sin(seed + i));
    await kbModel.updateDocumentEmbeddings(kbId, added.documentId, added.chunkIds.map((_, i) => vec(i)), added.chunkIds);
    assert.strictEqual((await kbModel.getDocumentsMissingEmbeddings(kbId)).length, 0);
    const stored = await db.collection(`KB_${kbId}`).find({ documentId: added.documentId }).toArray();
    assert.ok(stored.every(c => c.embeddingModel === 'text-embedding-3-large' && c.embedding.length === 3072));

    // Search: content comes back for the top hits; a mismatched query dimension yields []
    const hits = await kbModel.vectorSearch(kbId, vec(1), 5);
    assert.strictEqual(hits.length, 1, 'deduped by documentId');
    assert.ok(hits[0].content.length > 0 && hits[0].name === 'doc.txt' && hits[0].chunkIndex === 1 && hits[0].score > 0.99, JSON.stringify({ ...hits[0], content: hits[0].content.length }));
    assert.deepStrictEqual(await kbModel.vectorSearch(kbId, vec(1, 1536), 5), []);

    // Editor round trip: getDocument returns the original text, and saving it back does not grow it
    const prose = Array.from({ length: 230 }, (_, i) => `Sentence ${i} of the survival guide, boil water and bandage wounds.`).join(' ');
    const roundTrip = await kbModel.addDocument(kbId, 'guide.txt', prose, '', 'txt');
    assert.ok(roundTrip.chunks >= 2);
    let saved = await kbModel.getDocument(kbId, roundTrip.documentId);
    assert.strictEqual(saved.content, prose, 'reassembled text equals the upload');
    for (let i = 0; i < 3; i++) {
      await kbModel.updateDocument(kbId, roundTrip.documentId, null, saved.content, null);
      saved = await kbModel.getDocument(kbId, roundTrip.documentId);
      assert.strictEqual(saved.content.length, prose.length, `no-op save ${i + 1} keeps ${prose.length} chars`);
    }
    await kbModel.deleteDocument(kbId, roundTrip.documentId);

    // Stale writer: an edit replaces the chunks; the old ids match nothing
    const edited = await kbModel.updateDocument(kbId, added.documentId, null, content + ' edited', null);
    await kbModel.updateDocumentEmbeddings(kbId, added.documentId, added.chunkIds.map((_, i) => vec(i)), added.chunkIds);
    assert.strictEqual((await kbModel.getDocumentsMissingEmbeddings(kbId)).length, edited.chunks, 'new chunks untouched by the stale writer');

    // Changing EmbeddingModel marks every chunk stale; regenerate repairs it through the shared path
    await kbModel.updateDocumentEmbeddings(kbId, added.documentId, edited.chunkIds.map((_, i) => vec(i)), edited.chunkIds);
    assert.strictEqual((await kbModel.listDocuments(kbId))[0].hasEmbedding, true);
    global.config.OpenAIApi.EmbeddingModel = 'nomic-embed-text';
    assert.strictEqual((await kbModel.getDocumentsMissingEmbeddings(kbId)).length, edited.chunks, 'other-model chunks are stale');
    assert.deepStrictEqual(await kbModel.vectorSearch(kbId, vec(1, 768), 5), [], 'stale chunks are not searched');
    assert.strictEqual((await kbModel.listDocuments(kbId))[0].hasEmbedding, false, 'list badge reflects model staleness');
    assert.strictEqual((await kbModel.getDocument(kbId, added.documentId)).hasEmbedding, false, 'getDocument reflects model staleness');
    const gen = async (texts) => texts.map((t, i) => vec(i, 768));
    assert.deepStrictEqual(await kbModel.regenerateEmbeddings(kbId, gen), { processed: 1, failed: 0, total: 1 });
    assert.strictEqual((await kbModel.getDocumentsMissingEmbeddings(kbId)).length, 0);
    assert.strictEqual((await kbModel.listDocuments(kbId))[0].hasEmbedding, true);
    assert.strictEqual((await kbModel.vectorSearch(kbId, vec(0, 768), 5)).length, 1);
    delete global.config.OpenAIApi.EmbeddingModel;
    assert.strictEqual((await kbModel.getDocumentsMissingEmbeddings(kbId)).length, edited.chunks, 'switching back marks them stale again');
    assert.deepStrictEqual(await kbModel.ensureAllEmbeddings(async (texts) => texts.map((t, i) => vec(i))), { totalMissing: 1, fixed: 1, failed: 0 });
    assert.strictEqual((await kbModel.getDocumentsMissingEmbeddings(kbId)).length, 0);
    console.log('ok  kb(mongo): index cleanup, id-addressed embeddings, model change detection, regenerate path');

    // TTS job store: TTL index, stale Pending reported as Error
    delete require.cache[require.resolve('./models/tts')];
    const ttsModel = require('./models/tts');
    const jobId = await ttsModel.createJob('nova', 'hi', '', 0, 'none');
    assert.strictEqual((await ttsModel.getJob(jobId)).status, 'Pending');
    await db.collection('ttsJobs').updateOne({ jobId }, { $set: { createdAt: new Date(Date.now() - ttsModel.PENDING_STALE_MS - 1000) } });
    assert.strictEqual((await ttsModel.getJob(jobId)).status, 'Error', 'orphaned Pending job reported as Error');
    // The 24 h TTL index belongs to utils.EnsureIndexes (honours SkipIndexCreation); the model must not race it.
    assert.deepStrictEqual((await db.collection('ttsJobs').indexes()).map(i => i.name), ['_id_'], 'models/tts.js creates no indexes');
    assert.strictEqual(await ttsModel.getJob(new (require('mongodb').ObjectId)().toString()), null);
    console.log('ok  tts(mongo): stale Pending -> Error, no index management in the model');
  } finally {
    await db.dropDatabase();
    await closeDb();
  }
}

(async () => {
  try {
    await testKbExtract();
    await testKbEmbeddings();
    testKbChunking();
    testKbStitch();
    testImageToolDetection();
    testStageBinary();
    testEnsureEmbeddingsGuard();
    await testDownloadFile();
    await testTts();
    if (process.env.UF_TEST_MONGO) {
      await testWithMongo();
    } else {
      console.log('skip mongo-backed checks (set UF_TEST_MONGO=1 with a mongod on 127.0.0.1:27018)');
    }
    console.log('test-media: all checks passed');
    fs.rmSync(SAVE, { recursive: true, force: true });
    process.exit(0);
  } catch (err) {
    console.error('test-media FAILED:', err && err.stack || err);
    if (errors.length) console.error('logged errors:', errors.slice(-5));
    process.exit(1);
  }
})();
