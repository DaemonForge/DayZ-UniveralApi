/**
 * Offline self-check for the Discord area: Steam ownership proof (nonce-bound), OAuth state bound to
 * the browser AND the host, the Restrict_Sign_Up country gate, token-exchange guards, Discord
 * failure -> Status mapping, role-id guards, guild-fetch failures and the bot's v14 wiring.
 * No DB, no Discord, no network (Steam / Discord / ip-api are faked). Run with: node test-discord.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

global.logger = { info(){}, warn(){}, error(){}, debug(){} };
global.SAVEPATH = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-discord-test-')); // no trailing separator on purpose (F06)
const SERVER_KEY = 'k'.repeat(48);
global.config = {
    DBServer: 'mongodb://127.0.0.1:1', DB: 'test', ServerAuth: [SERVER_KEY], TrustProxyHeaders: true, Port: 8443,
    Discord: { Client_Id: 'CID', Client_Secret: 'SEC', Bot_Token: '', Guild_Id: '100', AllowToReRegister: false,
        Restrict_Sign_Up: false, Required_Role: '', BlackList_Role: '', Restrict_Sign_Up_Countries: [] },
    LetsEncypt: { Enabled: false }
};

// ---- stubs: player model (link state), db (Players collection), discord guild ----
const stub = (p, exp) => { const k = require.resolve(p); require.cache[k] = { id: k, loaded: true, exports: exp }; };
let linked = null; // the Discord sub-document GetDiscordObj returns, null = player unknown / not linked
stub('./models/player', { playerExists: async () => linked !== null, getPlayerModData: async () => linked, updatePlayerField: async () => {} });
const players = [];
stub('./models/db', { getDb: async () => ({ collection: () => ({
    findOne: async (q) => players.find((d) => q.GUID ? d.GUID === q.GUID : d.Discord?.id === q['Discord.id']) || null,
    updateOne: async (q, u) => { players.push({ ...u.$set }); return { matchedCount: 0, upsertedCount: 1 }; }
}) }) });

// A template with a syntax error must fall back to the built-in default, not 500 every page (F11).
fs.mkdirSync(path.join(global.SAVEPATH, 'templates'));
fs.writeFileSync(path.join(global.SAVEPATH, 'templates', 'discordError.ejs'), '<% if (Type { %>broken');

const client = require('./discord/bot.js'); // token '' -> Disabled, no login attempt
global.config.Discord.Bot_Token = 'T';
const { discordFailure, isSnowflake, GetDiscordObj } = require('./discord/dsUtils');
const { normalizeChannelOptions, CreateChannel, GetMessagesChannel } = require('./discord/channels');
const login = require('./discord/login');
const user = require('./discord/user');
const DefaultTemplates = require('./templates/defaultTemplates.json');
const { render } = require('ejs');
const { NormalizeToGUID } = require('./utils');
const { CheckAuth } = require('./auth/utils');

const DID = '55500000000000000'; // Discord user ids are snowflakes too - a short id now counts as unlinked
const ROLE = '20000000000000000'; // role ids are snowflakes; a short id is rejected before roles.fetch
const memberFetches = [];
let member = null;
let roleFetches = 0;
const fakeGuild = {
    id: '100',
    roles: { cache: new Map([[ROLE, { id: ROLE }]]), fetch: async (id) => { roleFetches++; return fakeGuild.roles.cache.get(id) ?? null; } },
    members: { fetch: async (id) => { memberFetches.push(id); if (!member) { const e = new Error('Unknown Member'); e.code = 10007; throw e; } return member; } },
    channels: { cache: new Map(), create: async () => { const e = new Error('Missing Permissions'); e.code = 50013; throw e; } }
};
client.guilds.fetch = async () => fakeGuild;

const SID = '76561198000000001';
const OTHER = '76561198000000002';
const STEAM = 'https://steamcommunity.com/openid/login';
const req = (over = {}) => ({ params: {}, query: {}, body: {}, headers: { host: 'svc.example', 'x-forwarded-for': '1.1.1.1', ...(over.headers || {}) }, socket: { remoteAddress: '127.0.0.1' }, secure: true, ...over, headers: { host: 'svc.example', 'x-forwarded-for': '1.1.1.1', ...(over.headers || {}) } });
function res() {
    return { sent: null, redirected: null, cookies: {}, cleared: [], code: 200, body: null,
        send(b){ this.sent = String(b); return this; }, redirect(u){ this.redirected = u; return this; },
        cookie(n, v, o){ this.cookies[n] = { v, o }; return this; }, clearCookie(n){ this.cleared.push(n); return this; },
        status(c){ this.code = c; return this; }, json(b){ this.body = b; return this; } };
}
const fetchLog = [];
function fakeFetch(handlers) {
    global.fetch = async (url, opts = {}) => {
        fetchLog.push(String(url));
        for (const [m, h] of handlers) if (String(url).includes(m)) return h(url, opts);
        throw new Error('unexpected fetch ' + url);
    };
}
const steamCalls = () => fetchLog.filter((u) => u === STEAM).length;
const jsonRes = (ok, body) => ({ ok, status: ok ? 200 : 400, json: async () => body, text: async () => JSON.stringify(body) });
let verdict = 'ns:http://specs.openid.net/auth/2.0\nis_valid:true\n';
const steamHandler = [STEAM, (u, o) => { assert.strictEqual(o.method, 'POST'); assert.strictEqual(o.body.get('openid.mode'), 'check_authentication'); return { ok: true, text: async () => verdict }; }];
const freshNonce = () => new Date().toISOString().slice(0, 19) + 'Z' + crypto.randomBytes(6).toString('hex');

// The real flow, leg by leg: RenderLogin -> (Steam) -> HandleSteamReturn -> (Discord authorize).
async function startSteam(sid, { host = 'svc.example', ip = '1.1.1.1' } = {}) {
    const r = res();
    await login.RenderLogin(req({ params: { id: sid }, headers: { host, 'x-forwarded-for': ip } }), r);
    assert.ok(r.redirected?.startsWith(STEAM + '?'), 'must prove Steam ownership before Discord');
    const q = new URL(r.redirected).searchParams;
    return { nonce: r.cookies.uf_ds_steam?.v, returnTo: q.get('openid.return_to'), realm: q.get('openid.realm'), r };
}
const assertion = (sid, nonce, over = {}) => ({ sid, n: nonce, 'openid.mode': 'id_res', 'openid.op_endpoint': STEAM,
    'openid.claimed_id': `https://steamcommunity.com/openid/id/${sid}`, 'openid.identity': `https://steamcommunity.com/openid/id/${sid}`,
    'openid.signed': 'signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle', 'openid.sig': 's', 'openid.assoc_handle': 'h',
    'openid.response_nonce': freshNonce(), 'openid.return_to': `https://svc.example/Discord/steam?sid=${sid}&n=${nonce}`, ...over });
async function steamReturn(query, cookieNonce, { host = 'svc.example', ip = '1.1.1.1' } = {}) {
    const r = res();
    await login.HandleSteamReturn(req({ query, headers: { host, 'x-forwarded-for': ip, cookie: cookieNonce === undefined ? '' : `uf_ds_steam=${cookieNonce}` } }), r);
    return r;
}
async function steamFlow(sid, opts = {}) { // -> res of the Steam return leg (Discord redirect on success)
    const { nonce } = await startSteam(sid, opts);
    return steamReturn(assertion(sid, nonce, { 'openid.return_to': `https://${opts.host || 'svc.example'}/Discord/steam?sid=${sid}&n=${nonce}` }), nonce, opts);
}
const stateOf = (r) => new URL(r.redirected).searchParams.get('state');
async function callback(state, { host = 'svc.example', cookie = `uf_ds_state=${state}`, code = 'good' } = {}) {
    const r = res();
    await login.HandleCallBack(req({ query: { code, state }, headers: { host, cookie } }), r);
    return r;
}

(async () => {
    // ---- bot.js: v14 wiring and the REST deadline (F07, G05: worst case 10 s wait + 10 s request < 30 s) ----
    assert.strictEqual(global.DISCORDSTATUS, 'Disabled');
    assert.strictEqual(client.rest.options.timeout, 10_000);
    assert.strictEqual(client.rest.options.retries, 0);
    assert.strictEqual(client.rest.options.rejectOnRateLimit({ timeToReset: 11_000 }), true);
    assert.strictEqual(client.rest.options.rejectOnRateLimit({ timeToReset: 9_000 }), false);
    for (const ev of ['clientReady', 'shardResume', 'shardReady', 'shardError', 'error']) assert.strictEqual(client.listenerCount(ev), 1, ev);
    assert.strictEqual(client.listenerCount('shardDisconnect'), 2, 'ours + discord.js\'s own internal listener');
    for (const ev of ['ready', 'disconnect', 'invalidated']) assert.strictEqual(client.listenerCount(ev), 0, ev + ' never fires in 14.26.4');

    // ---- dsUtils: Discord failure -> Status envelope (G06), snowflake guard (G01), unlinked shapes ----
    assert.deepStrictEqual(discordFailure({ code: 50013, message: 'Missing Permissions' }), { Status: 'NoPerms', Error: 'Missing Permissions' });
    assert.deepStrictEqual(discordFailure({ code: 10007, message: 'Unknown Member' }, 'not here'), { Status: 'NotFound', Error: 'not here' });
    assert.deepStrictEqual(discordFailure({ code: 10007, message: 'Unknown Member' }), { Status: 'NotFound', Error: 'Unknown Member' });
    assert.deepStrictEqual(discordFailure(new Error('boom'), 'x'), { Status: 'Error', Error: 'boom' });
    assert.strictEqual(discordFailure({ name: 'RateLimitError', message: 'rl' }).Status, 'Error');
    assert.ok(isSnowflake('20000000000000000') && !isSnowflake('200') && !isSnowflake(undefined) && !isSnowflake(20000000000000000));
    for (const bad of [{ id: '' }, { id: '0' }, { username: 'x' }, null]) { linked = bad; assert.strictEqual(await GetDiscordObj('g'), undefined, JSON.stringify(bad) + ' is not linked'); }
    linked = { id: DID }; assert.deepStrictEqual(await GetDiscordObj('g'), { id: DID });

    // ---- channels: overwrite type for an uncached member id (G04), Limit clamp (G09), 200 on Discord failure (O27) ----
    const ov = normalizeChannelOptions({ permissionOverwrites: [{ id: '999', allow: ['VIEW_CHANNEL'], deny: [] }, { id: ROLE, allow: [], deny: [] }, { id: '5', type: 0, allow: [], deny: [] }] }, fakeGuild).permissionOverwrites;
    assert.deepStrictEqual(ov.map((o) => o.type), [1, 0, 0]);
    assert.deepStrictEqual(ov[0].allow, ['ViewChannel']);
    let r = res();
    await CreateChannel(req({ body: { Name: 'x', Options: {} } }), r);
    assert.strictEqual(r.code, 200, 'a Discord permission failure must not be a 4xx (client would renew its token)');
    assert.deepStrictEqual(r.body, { Status: 'NoPerms', Error: 'Missing Permissions', oid: '0' });
    let captured;
    fakeGuild.channels.cache.set('c1', { messages: { fetch: async (f) => { captured = f; return new Map(); } } });
    r = res();
    await GetMessagesChannel(req({ params: { id: 'c1' }, headers: { 'auth-key': SERVER_KEY }, body: { Limit: 200 } }), r);
    assert.deepStrictEqual(r.body, { Status: 'Success', Error: '', Messages: [] });
    assert.strictEqual(captured.limit, 100, 'Limit > 100 must be clamped, Discord rejects it with 50035');

    // ---- user: not linked -> NotSetup on the public checks (G07), errors are 200 (O27), no fetch for a blank id ----
    for (const unlinked of [null, { id: '' }, { id: '0' }]) {
        linked = unlinked; memberFetches.length = 0;
        r = res(); await user.CheckId(req({ params: { GUID: SID } }), r);
        assert.strictEqual(r.body.Status, 'NotSetup');
        r = res(); await user.CheckIdHasRole(req({ params: { GUID: SID, ROLEID: ROLE } }), r);
        assert.strictEqual(r.body.Status, 'NotSetup');
        assert.deepStrictEqual(memberFetches, [], 'a blank id must never reach members.fetch (full guild fetch)');
    }
    // linked but gone from the guild -> NotFound
    linked = { id: DID, username: 'p', globalName: null, avatar: '' };
    r = res(); await user.CheckIdHasRole(req({ params: { GUID: SID, ROLEID: ROLE } }), r);
    assert.deepStrictEqual(r.body, { Status: 'NotFound', Error: 'User not found in discord' });

    // ---- user: an unavailable guild (bot kicked / wrong Guild_Id) is a 200 Status, not an escaped 4xx ----
    client.guilds.fetch = async () => { const e = new Error('Missing Access'); e.code = 50001; e.status = 403; throw e; };
    for (const [fn, params, body] of [[user.PlayerVoiceMute, { GUID: SID }, { State: 1 }], [user.PlayerVoiceKick, { GUID: SID }, {}], [user.ChannelVoiceMove, { GUID: SID, id: '1' }, {}], [user.SetNicknameUser, { GUID: SID }, { Nickname: 'n' }], [user.CheckIdHasRole, { GUID: SID, ROLEID: ROLE }, {}], [user.AddRole, { GUID: SID }, { Role: ROLE }]]) {
        r = res();
        await fn(req({ params, body }), r);
        assert.strictEqual(r.code, 200, fn.name);
        assert.strictEqual(r.body.Status, fn === user.AddRole || fn === user.CheckIdHasRole ? 'Error' : 'NoPerms', fn.name); // the two routes with the fetch inside their own try report the generic Error
    }
    client.users.fetch = async () => { const e = new Error('Unknown User'); e.code = 10013; throw e; };
    r = res(); await user.SendMessageUser(req({ params: { GUID: SID }, body: { Message: 'hi' } }), r);
    assert.deepStrictEqual([r.code, r.body.Status], [200, 'NotFound'], 'DM path never needs the guild');
    client.guilds.fetch = async () => fakeGuild;

    // ---- user.AddRole: role-id guard, unknown role, 50013 -> NoPerms, member cache untouched (G01) ----
    const roles = ['300'];
    member = { voice: { channel: null }, _roles: roles, roles: { cache: { has: (id) => roles.includes(id) },
        add: async () => { const e = new Error('Missing Permissions'); e.code = 50013; throw e; } } };
    r = res(); await user.AddRole(req({ params: { GUID: SID }, body: {} }), r);
    assert.deepStrictEqual([r.body.Status, r.body.Error, roleFetches], ['Error', 'Invalid Role', 0], 'a missing Role must never reach roles.fetch (it would return every role)');
    r = res(); await user.AddRole(req({ params: { GUID: SID }, body: { Role: '40000000000000000' } }), r);
    assert.deepStrictEqual([r.body.Status, r.body.Error], ['NotFound', 'Role not found']);
    r = res(); await user.AddRole(req({ params: { GUID: SID }, body: { Role: ROLE } }), r);
    assert.strictEqual(r.body.Status, 'NoPerms');
    assert.deepStrictEqual(r.body.Roles, ['300'], 'a failed add must not be reported as granted');
    assert.deepStrictEqual(roles, ['300'], 'the cached member must not gain the role');
    assert.strictEqual(r.body.id, DID);

    // ---- F05: the id is anchored and never spliced raw into the page's script ----
    const { STEAMID64_REGEX, getCallbackHost } = login;
    assert.ok(STEAMID64_REGEX.test(SID) && !STEAMID64_REGEX.test(SID + '${alert(1)}') && !STEAMID64_REGEX.test('x' + SID));
    for (const tpl of [DefaultTemplates.Login, fs.readFileSync(path.join(__dirname, 'templates', 'discordLogin.ejs'), 'utf8')]) {
        const page = render(tpl, { SteamId: SID, Login_URL: `/Discord/login/${SID}`, Connected: false });
        assert.ok(page.includes(`window.location.replace("/Discord/login/${SID}")`), 'Login_URL must be a JSON literal');
        assert.ok(!/`[^`\n]*<%=[^`\n]*`/.test(tpl), 'no EJS interpolation inside a template literal on one line');
    }
    assert.ok(render(DefaultTemplates.Success, { DiscordId: '1', DiscordUsername: 'u', DiscordAvatar: '', DiscordName: 'n', SteamId: SID }).includes(`"${SID}"`));
    r = res(); login.renderRootErrorTemplate(req(), r);
    assert.ok(r.sent.includes('Invalid URL'), 'broken operator template fell back to the default');

    // ---- F09: LetsEncrypt host - the browser's port when it talks to the configured domain, else config ----
    assert.strictEqual(getCallbackHost(req()), 'svc.example');
    global.config.LetsEncypt = { Enabled: true, Domain: 'uf.example' };
    assert.strictEqual(getCallbackHost(req({ headers: { host: 'evil.example' } })), 'uf.example:8443', 'foreign Host never leaks into redirect_uri');
    assert.strictEqual(getCallbackHost(req({ headers: { host: 'uf.example' } })), 'uf.example', 'NAT 443->8443: port-less registered redirect keeps working');
    assert.strictEqual(getCallbackHost(req({ headers: { host: 'UF.example:8443' } })), 'UF.example:8443');
    global.config.Port = 443;
    assert.strictEqual(getCallbackHost(req({ headers: { host: 'evil.example' } })), 'uf.example');
    global.config.Port = 8443;
    global.config.LetsEncypt = { Enabled: false };

    // ---- RenderLogin: bad id, always Steam first (F01), nonce in cookie AND return_to ----
    linked = null; // the pages refuse an already-linked Steam ID
    r = res(); await login.RenderLogin(req({ params: { id: 'nope' } }), r);
    assert.ok(r.sent.includes('Invalid URL') && !r.redirected);
    const first = await startSteam(SID);
    assert.ok(first.nonce && first.nonce.length >= 16);
    assert.strictEqual(first.returnTo, `https://svc.example/Discord/steam?sid=${SID}&n=${first.nonce}`);
    assert.strictEqual(first.realm, 'https://svc.example');
    assert.strictEqual(first.r.cookies.uf_ds_steam.o.httpOnly, true);

    // ---- Steam return: shape checks reject BEFORE asking Steam ----
    fakeFetch([steamHandler]);
    fetchLog.length = 0;
    const rejects = [
        ['no nonce cookie (assertion started in another browser = login CSRF)', assertion(SID, first.nonce), undefined],
        ['wrong nonce cookie', assertion(SID, first.nonce), 'other'],
        ['return_to without the nonce', assertion(SID, first.nonce, { 'openid.return_to': `https://svc.example/Discord/steam?sid=${SID}` }), first.nonce],
        ['foreign return_to host', assertion(SID, first.nonce, { 'openid.return_to': `https://evil.example/Discord/steam?sid=${SID}&n=${first.nonce}` }), first.nonce],
        ['cancelled', assertion(SID, first.nonce, { 'openid.mode': 'cancel' }), first.nonce],
        ['CR/LF in a forwarded value', assertion(SID, first.nonce, { 'openid.invalidate_handle': 'x\nis_valid:true' }), first.nonce],
        ['signed does not cover identity', assertion(SID, first.nonce, { 'openid.signed': 'signed,op_endpoint,claimed_id,return_to,response_nonce,assoc_handle' }), first.nonce],
        ['stale response_nonce', assertion(SID, first.nonce, { 'openid.response_nonce': new Date(Date.now() - 10 * 60_000).toISOString().slice(0, 19) + 'Zold' }), first.nonce],
        ['missing response_nonce', assertion(SID, first.nonce, { 'openid.response_nonce': '' }), first.nonce]
    ];
    for (const [why, q, cookie] of rejects) {
        r = await steamReturn(q, cookie);
        assert.ok(!r.redirected && r.sent.includes('Invalid Steam sign-in'), why);
    }
    assert.strictEqual(steamCalls(), 0, 'malformed responses are rejected without asking Steam');

    // ---- Steam return: the verdict must be exactly one is_valid line, and true ----
    verdict = 'ns:http://specs.openid.net/auth/2.0\nis_valid:false\n';
    r = await steamReturn(assertion(SID, first.nonce), first.nonce);
    assert.ok(!r.redirected && r.sent.includes('could not be verified'));
    verdict = 'ns:http://specs.openid.net/auth/2.0\nis_valid:false\ninvalidate_handle:x\nis_valid:true\n';
    r = await steamReturn(assertion(SID, first.nonce), first.nonce);
    assert.ok(!r.redirected && r.sent.includes('could not be verified'), 'a second is_valid line must not pass');
    verdict = 'ns:http://specs.openid.net/auth/2.0\nis_valid:true\n';
    r = await steamReturn(assertion(OTHER, first.nonce, { 'openid.return_to': `https://svc.example/Discord/steam?sid=${OTHER}&n=${first.nonce}`, 'openid.claimed_id': `https://steamcommunity.com/openid/id/${SID}`, 'openid.identity': `https://steamcommunity.com/openid/id/${SID}` }), first.nonce);
    assert.ok(!r.redirected && r.sent.includes('signed in to Steam as'), 'a different Steam account must not link this Steam ID');

    // ---- Steam return: success, single use ----
    const good = assertion(SID, first.nonce);
    r = await steamReturn(good, first.nonce);
    assert.ok(r.redirected?.startsWith('https://discord.com/api/oauth2/authorize?'), 'verified owner proceeds to Discord');
    assert.deepStrictEqual(r.cleared, ['uf_ds_steam']);
    const state = stateOf(r);
    assert.ok(state && state.split('.').length === 3, 'state must be a signed token, not the Steam ID');
    assert.strictEqual(r.cookies.uf_ds_state?.v, state);
    assert.strictEqual(r.cookies.uf_ds_state.o.httpOnly, true);
    assert.strictEqual(new URL(r.redirected).searchParams.get('redirect_uri'), 'https://svc.example/discord/callback');
    assert.strictEqual(await CheckAuth(state), false, 'a link state must never verify as a player auth token');
    const before = steamCalls();
    r = await steamReturn(good, first.nonce);
    assert.ok(!r.redirected && steamCalls() === before, 'a replayed assertion is refused locally, without a second Steam call');

    // ---- not configured (empty ServerAuth = derivable state key): both legs refuse before any outbound call ----
    global.config.ServerAuth = [];
    fetchLog.length = 0;
    r = await steamReturn(assertion(SID, first.nonce), first.nonce);
    assert.ok(r.sent.includes('not setup') && fetchLog.length === 0);
    r = await callback(state);
    assert.ok(r.sent.includes('not setup') && fetchLog.length === 0);
    global.config.ServerAuth = [SERVER_KEY];

    // ---- F03: Restrict_Sign_Up_Countries actually blocks (blacklist and allowlist), ip-api cached per IP (F10) ----
    global.config.Discord.Restrict_Sign_Up = true;
    const geo = {}; // ip -> countryCode
    fakeFetch([steamHandler, ['ip-api.com', (url) => jsonRes(true, { status: 'success', countryCode: geo[decodeURIComponent(url.split('/json/')[1].split('?')[0])], proxy: false, hosting: false, query: 'q' })]]);
    const gate = async (list, ip, cc) => { global.config.Discord.Restrict_Sign_Up_Countries = list; geo[ip] = cc; return steamFlow(SID, { ip }); };
    r = await gate(['blacklist', 'CN'], '2.2.2.2', 'CN');
    assert.ok(!r.redirected && r.sent.includes('not available in your region'), 'blacklisted country must be refused');
    r = await gate(['US'], '3.3.3.3', 'CN');
    assert.ok(!r.redirected && r.sent.includes('not available in your region'), 'country outside the allowlist must be refused');
    r = await gate(['blacklist', 'cn'], '4.4.4.4', 'US');
    assert.ok(r.redirected?.startsWith('https://discord.com/api/oauth2/authorize?'), 'non-blacklisted country proceeds');
    r = await gate(['us'], '5.5.5.5', 'US');
    assert.ok(r.redirected?.startsWith('https://discord.com/api/oauth2/authorize?'), 'allowlisted country proceeds (case-insensitive)');
    const geoCalls = fetchLog.filter((u) => u.includes('ip-api.com')).length;
    await gate(['us'], '5.5.5.5', 'US');
    assert.strictEqual(fetchLog.filter((u) => u.includes('ip-api.com')).length, geoCalls, 'a repeat from the same IP must hit the geo cache');
    global.config.Discord.Restrict_Sign_Up = false;

    // ---- F02: the callback refuses a forged / cookie-less / other-host state BEFORE any outbound call ----
    fakeFetch([steamHandler, ['oauth2/token', () => jsonRes(true, { access_token: 'AT' })], ['users/@me', () => jsonRes(true, { id: '999000111', username: 'attacker', global_name: 'A', avatar: 'h' })]]);
    fetchLog.length = 0;
    r = await callback(OTHER);                                                // forged plain-id state
    assert.ok(r.sent.includes('invalid or has expired') && fetchLog.length === 0 && players.length === 0);
    r = await callback(state, { cookie: '' });                                // our state, no cookie (login CSRF)
    assert.ok(r.sent.includes('invalid or has expired') && fetchLog.length === 0 && players.length === 0);
    r = await callback(state, { host: 'evil.example' });                      // state minted on svc.example, replayed via another Host
    assert.ok(r.sent.includes('invalid or has expired') && fetchLog.length === 0 && players.length === 0, 'host-bound state');

    // ---- F04: a failed token exchange stops before /users/@me and before any members.fetch ----
    fakeFetch([steamHandler, ['oauth2/token', () => jsonRes(false, { error: 'invalid_grant' })]]);
    memberFetches.length = 0;
    r = await callback(state, { code: 'bad' });
    assert.ok(r.sent.includes('authorization failed'), r.sent.slice(0, 200));
    assert.deepStrictEqual([fetchLog.filter((u) => u.includes('users/@me')).length, memberFetches], [0, []]);

    // ---- happy path: state + cookie + host + Discord ok -> linked under the Steam ID carried by the state ----
    member = { roles: { cache: new Map() } };
    fakeFetch([steamHandler, ['oauth2/token', () => jsonRes(true, { access_token: 'AT' })], ['users/@me', () => jsonRes(true, { id: '999000111', username: 'u', global_name: 'U', avatar: 'h' })]]);
    r = await callback(state);
    assert.ok(r.sent.includes('999000111') && !r.sent.includes('Invalid Link'), r.sent.slice(0, 200));
    assert.deepStrictEqual(memberFetches, ['999000111']);
    assert.deepStrictEqual(r.cleared, ['uf_ds_state']);
    assert.strictEqual(players.length, 1);
    assert.strictEqual(players[0].GUID, NormalizeToGUID(SID));
    assert.strictEqual(players[0].Discord.id, '999000111');
    // the same Discord cannot be linked to a second Steam ID
    const state2 = stateOf(await steamFlow(OTHER));
    r = await callback(state2);
    assert.ok(r.sent.includes('already linked') && players.length === 1, r.sent.slice(0, 200));

    client.destroy();
    fs.rmSync(global.SAVEPATH, { recursive: true, force: true });
    console.log('discord: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
