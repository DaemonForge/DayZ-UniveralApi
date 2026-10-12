/**
 * Self-check for configLoader invariants and CheckServerAuth. No DB needed: node test-config.js
 * Covers: blank ServerAuth entries dropped (labels stay parallel), cpuCount / retention
 * normalization, atomic write leaves no temp file, an existing unparseable config.json is
 * NEVER regenerated, and an empty auth-key never matches.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-config-test-'));
global.SAVEPATH = dir + path.sep;
global.logger = { info() {}, warn() {}, debug() {}, error() {} };

try {
  const config = require('./configLoader');
  const { normalizeConfig, writeConfigAtomic } = config;
  const cfgPath = path.join(dir, 'config.json');
  assert.ok(fs.existsSync(cfgPath), 'first install creates config.json');
  assert.strictEqual(config.ServerAuth.length, 1, 'first install mints one key');
  assert.strictEqual(config.ServerAuth[0].length, 48);

  // Blank / non-string keys are dropped and labels stay aligned with their keys.
  let n = normalizeConfig({ ServerAuth: ['', 'KEY-A', null, 'KEY-B', '   '], ServerAuthLabels: ['blank', 'a', 'null', 'b', 'ws'] });
  assert.deepStrictEqual(n.ServerAuth, ['KEY-A', 'KEY-B']);
  assert.deepStrictEqual(n.ServerAuthLabels, ['a', 'b']);
  n = normalizeConfig({ ServerAuth: [''] }, { ensureAuthToken: true });
  assert.strictEqual(n.ServerAuth.length, 1, 'all-blank list gets a fresh key');
  assert.notStrictEqual(n.ServerAuth[0], '');

  // cpuCount: absent -> 1, <= 0 -> all cores, fractional -> floor, garbage -> 1.
  assert.strictEqual(normalizeConfig({}).cpuCount, 1);
  assert.strictEqual(normalizeConfig({ cpuCount: 0 }).cpuCount, os.cpus().length);
  assert.strictEqual(normalizeConfig({ cpuCount: -1 }).cpuCount, os.cpus().length);
  assert.strictEqual(normalizeConfig({ cpuCount: 2.7 }).cpuCount, 2);
  assert.strictEqual(normalizeConfig({ cpuCount: 'four' }).cpuCount, 1);

  // Retention: non-negative ints with defaults; SkipIndexCreation honours string "false".
  assert.strictEqual(normalizeConfig({}).LogRetentionDays, 0, 'an existing config without the key keeps its logs');
  assert.strictEqual(config.LogRetentionDays, 30, 'a fresh install opts into 30-day retention via sample-config');
  assert.strictEqual(normalizeConfig({ LogRetentionDays: 0 }).LogRetentionDays, 0);
  assert.strictEqual(normalizeConfig({ LogRetentionDays: -5 }).LogRetentionDays, 0);
  assert.strictEqual(normalizeConfig({ LogRetentionDays: '7' }).LogRetentionDays, 7);
  assert.strictEqual(normalizeConfig({}).MessageRetentionDays, 0);
  assert.strictEqual(normalizeConfig({ SkipIndexCreation: 'false' }).SkipIndexCreation, false);
  assert.strictEqual(normalizeConfig({ SkipIndexCreation: true }).SkipIndexCreation, true);

  // Atomic write: content replaced, no temp file left behind.
  writeConfigAtomic({ ...config, DB: 'Replaced' });
  assert.strictEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).DB, 'Replaced');
  assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp-')), [], 'no temp file left');

  // V1 configs store ServerAuth as a bare string: it must be kept, never replaced by a fresh key.
  n = normalizeConfig({ ServerAuth: 'V1-KEY', ServerAuthLabels: 'main' }, { ensureAuthToken: true });
  assert.deepStrictEqual(n.ServerAuth, ['V1-KEY']);
  assert.deepStrictEqual(n.ServerAuthLabels, ['main']);
  // MaxBodySize must be a size bytes.parse understands; anything else falls back to the default.
  assert.strictEqual(normalizeConfig({ MaxBodySize: '32 megabytes' }).MaxBodySize, '32mb');
  assert.strictEqual(normalizeConfig({ MaxBodySize: 'abc' }).MaxBodySize, '32mb');
  assert.strictEqual(normalizeConfig({ MaxBodySize: '64mb' }).MaxBodySize, '64mb');
  assert.deepStrictEqual(normalizeConfig({ TrustedProxies: ['203.0.113.9', ' ', 7] }).TrustedProxies, ['203.0.113.9', '7']);

  // A UTF-8 BOM (Notepad / PowerShell) parses; UTF-16 is refused with a clear message, not regenerated.
  const loaderProbe = (out) => `global.SAVEPATH=${JSON.stringify(global.SAVEPATH)};global.logger={info(){},warn(){},debug(){},error(){}};try{const c=require(${JSON.stringify(path.resolve('./configLoader.js'))});process.stdout.write('OK:'+${out});}catch(e){process.stdout.write('THREW:'+e.message);}`;
  fs.writeFileSync(cfgPath, '\uFEFF' + JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')), DB: 'BomDb' }));
  assert.strictEqual(execFileSync(process.execPath, ['-e', loaderProbe('c.DB')], { encoding: 'utf8' }), 'OK:BomDb');
  const utf16 = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('{"DB":"x"}', 'utf16le')]);
  fs.writeFileSync(cfgPath, utf16);
  assert.ok(execFileSync(process.execPath, ['-e', loaderProbe('c.DB')], { encoding: 'utf8' }).includes('UTF-16'));
  assert.ok(fs.readFileSync(cfgPath).equals(utf16), 'UTF-16 file left untouched');
  fs.writeFileSync(cfgPath, JSON.stringify(config));

  // Forwarding headers are believed only from loopback/private peers or TrustedProxies.
  const { getClientIp } = require('./utils');
  const fakeIp = (peer, headers, cfg) => { global.config = cfg; return getClientIp({ socket: { remoteAddress: peer }, headers }); };
  assert.strictEqual(fakeIp('203.0.113.5', { 'x-forwarded-for': '1.1.1.1' }, { TrustProxyHeaders: true }), '203.0.113.5', 'public peer: header ignored');
  assert.strictEqual(fakeIp('127.0.0.1', { 'x-forwarded-for': '9.9.9.9, 1.1.1.1' }, { TrustProxyHeaders: true }), '1.1.1.1', 'loopback peer: right-most entry');
  assert.strictEqual(fakeIp('::ffff:127.0.0.1', { 'cf-connecting-ip': '2.2.2.2' }, { TrustProxyHeaders: true }), '2.2.2.2', 'cloudflare header from loopback');
  assert.strictEqual(fakeIp('127.0.0.1', { 'x-forwarded-for': '1.1.1.1' }, { TrustProxyHeaders: false }), '127.0.0.1', 'off: header ignored');
  assert.strictEqual(fakeIp('127.0.0.1', { 'x-forwarded-for': '1.1.1.1' }, { Tunnel: { enabled: true } }), '1.1.1.1', 'tunnel implies loopback trust');
  assert.strictEqual(fakeIp('203.0.113.5', { 'x-forwarded-for': '1.1.1.1' }, { TrustProxyHeaders: true, TrustedProxies: ['203.0.113.0/24'] }), '1.1.1.1', 'listed proxy subnet trusted');
  assert.strictEqual(fakeIp('10.1.2.3', { 'x-forwarded-for': '1.1.1.1' }, { TrustProxyHeaders: true }), '1.1.1.1', 'private peer trusted');

  // Let's Encrypt or the Discord bot pin the service to one worker process.
  const { effectiveWorkerCount } = require('./utils');
  assert.strictEqual(effectiveWorkerCount({ cpuCount: 4 }), 4);
  assert.strictEqual(effectiveWorkerCount({ cpuCount: 4, LetsEncypt: { Enabled: true } }), 1);
  assert.strictEqual(effectiveWorkerCount({ cpuCount: 4, Discord: { Bot_Token: 'x' } }), 1);
  assert.strictEqual(effectiveWorkerCount({ cpuCount: 4, Discord: { Bot_Token: '' }, LetsEncypt: { Enabled: false } }), 4);
  assert.strictEqual(effectiveWorkerCount({}), 1);

  // An existing but unparseable config.json must make the loader THROW, never regenerate.
  fs.writeFileSync(cfgPath, '{ "DB": "Keep me", truncated');
  const probe = `global.SAVEPATH=${JSON.stringify(global.SAVEPATH)};global.logger={info(){},warn(){},debug(){},error(){}};try{require(${JSON.stringify(path.resolve('./configLoader.js'))});console.log('LOADED')}catch(e){console.log('THREW:'+e.message)}`;
  const out = execFileSync(process.execPath, ['-e', probe], { encoding: 'utf8' });
  assert.ok(out.startsWith('THREW:'), `loader must throw on a corrupt existing config, got: ${out}`);
  assert.strictEqual(fs.readFileSync(cfgPath, 'utf8'), '{ "DB": "Keep me", truncated', 'corrupt file left untouched for the operator');

  // CheckServerAuth: empty / non-string never matches, real keys do, timing-safe path works.
  global.config = { ServerAuth: ['KEY-A', ''] };
  const { CheckServerAuth } = require('./auth/utils');
  assert.strictEqual(CheckServerAuth(''), false);
  assert.strictEqual(CheckServerAuth(undefined), false);
  assert.strictEqual(CheckServerAuth(null), false);
  assert.strictEqual(CheckServerAuth(['KEY-A']), false);
  assert.strictEqual(CheckServerAuth('KEY-A'), true);
  assert.strictEqual(CheckServerAuth('KEY-B'), false);
  assert.strictEqual(CheckServerAuth('KEY-A '), false);

  console.log('test-config: all checks passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
