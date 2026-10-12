const {readFileSync, writeFileSync, mkdirSync} = require('fs');
const path = require('path');
const {createHmac, randomBytes} = require('crypto');
const jwt = require('jsonwebtoken');
const {createLogger, NormalizeToGUID, getClientIp} = require('../utils');
const {GetDiscordObj} = require('./dsUtils');
const {getDb} = require('../models/db');
const client = require("./bot.js");
const {render, compile} = require('ejs');
const DefaultTemplates = require('../templates/defaultTemplates.json');
const logger = createLogger(global.logger, 'discord');

// Operator-customisable pages live in <savepath>/templates (path.join: SAVEPATH may lack a trailing separator).
const TEMPLATE_DIR = path.join(global.SAVEPATH, 'templates');
mkdirSync(TEMPLATE_DIR, { recursive: true });

// Reads <name>.ejs, creating it from the built-in default when missing. A template that does not
// compile falls back to the default instead of turning every page into a 500.
function loadTemplate(name, fallback){
    const file = path.join(TEMPLATE_DIR, `${name}.ejs`);
    let tpl;
    try {
        tpl = readFileSync(file, 'utf8');
    } catch (e) {
        logger.info(`${name} template missing - creating it`, { file });
        tpl = fallback;
        try { writeFileSync(file, tpl); } catch (err) { logger.warn(`Could not write ${name} template`, { file, error: err.message }); }
    }
    try {
        compile(tpl);
    } catch (e) {
        logger.warn(`ERROR IN ${name} TEMPLATE - using the built-in default`, { file, error: e.message });
        tpl = fallback;
    }
    return tpl;
}
const LoginTemplate = loadTemplate('discordLogin', DefaultTemplates.Login);
const SuccessTemplate = loadTemplate('discordSuccess', DefaultTemplates.Success);
const ErrorTemplate = loadTemplate('discordError', DefaultTemplates.Error);

// A SteamID64 is a 17-digit number (first digit non-zero). Anchored: the id is reflected into pages and URLs.
const STEAMID64_REGEX = /^[1-9][0-9]{16}$/;
const STATE_TTL_SEC = 600;
const STATE_COOKIE = 'uf_ds_state';
const STEAM_COOKIE = 'uf_ds_steam';
const STEAM_OPENID = 'https://steamcommunity.com/openid/login';
const STEAM_CLAIMED_ID = /^https:\/\/steamcommunity\.com\/openid\/id\/([1-9][0-9]{16})$/;
const STEAM_SIGNED_FIELDS = ['claimed_id', 'identity', 'return_to', 'response_nonce', 'assoc_handle', 'op_endpoint'];

// The OAuth `state` is a signed, short-lived token minted only after the Steam sign-in and the
// sign-up gate passed, so a hand-built authorize URL cannot skip either. Signed with a key DERIVED
// from ServerAuth[0]: shared by every cluster worker, but never verifiable as a player auth JWT.
// {sid, h}: h is the host the flow ran on, so an assertion/state collected through another Host
// header cannot be finished here (Discord's registered redirect_uri vouches for the real host).
function stateKey(){
    return createHmac('sha256', String(global.config.ServerAuth?.[0] || '')).update('discord-link-state').digest();
}
function mintState(steamId, host){
    return jwt.sign({ sid: steamId, h: host }, stateKey(), { expiresIn: STATE_TTL_SEC, audience: 'discord-link' });
}
function readCookie(req, name){
    const m = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(req.headers.cookie || '');
    return m ? decodeURIComponent(m[1]) : '';
}
const COOKIE_OPTS = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: STATE_TTL_SEC * 1000, path: '/' });

// Steam's response_nonce is "<ISO-8601 UTC seconds>Z<salt>": accept it for 5 minutes and once per
// process. ponytail: per-process set (Steam refuses a second verification too); move it to Mongo if
// cluster-mode Discord login ever stops being deferred.
const NONCE_MAX_AGE_MS = 5 * 60_000;
const seenNonces = new Map(); // nonce -> expiry
function nonceIsFresh(nonce){
    const ts = Date.parse(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/.exec(nonce)?.[0]);
    return Number.isFinite(ts) && Math.abs(Date.now() - ts) <= NONCE_MAX_AGE_MS;
}
function consumeNonce(nonce){
    const now = Date.now();
    for (const [k, exp] of seenNonces) if (exp < now) seenNonces.delete(k);
    if (seenNonces.has(nonce)) return false;
    seenNonces.set(nonce, now + NONCE_MAX_AGE_MS);
    return true;
}

function discordNotConfigured(){
    const d = global.config.Discord || {};
    return !d.Client_Id || !d.Client_Secret || !d.Bot_Token || !d.Guild_Id || !global.config.ServerAuth?.[0];
}

/**
 * Public host for the OAuth redirect_uri / Steam return URL. Prefers the operator's LetsEncrypt
 * domain (plus the listen port when it is not 443 - the LE server listens on config.Port) so the
 * callback isn't derived from a client-supplied Host header; falls back to the request Host.
 */
function getCallbackHost(req){
    const host = String(req.headers.host || '');
    const le = global.config.LetsEncypt;
    if (!le?.Enabled || !le.Domain) return host;
    // The browser's own port is right whenever it is talking to the configured domain (NAT 443->8443
    // gives a port-less Host, a direct :8443 listener keeps it); anything else falls back to the config.
    if (host.replace(/:\d+$/, '').toLowerCase() === String(le.Domain).toLowerCase()) return host;
    const port = Number(process.env.PORT || global.config.Port || 8443);
    return port === 443 ? le.Domain : `${le.Domain}:${port}`;
}
const callbackUrl = (req) => `https://${getCallbackHost(req)}/discord/callback`;
const steamReturnUrl = (req) => `https://${getCallbackHost(req)}/Discord/steam`;

function sendError(res, TheError, Type){
    return res.send(render(ErrorTemplate, { TheError, Type }));
}

async function SendLoginPage(res, id, guid){
    const userObj = await GetDiscordObj(guid);
    res.send(render(LoginTemplate, {SteamId: id, Login_URL: `/Discord/login/${id}`, Connected: (userObj !== undefined && userObj !== null)}));
}

// ip-api's free tier allows 45 lookups/min per caller and bans for an hour past that; cache per IP so
// refreshes and retries don't burn it. ponytail: whole-map clear instead of LRU - the map stays tiny.
const GEO_CACHE_MS = 5 * 60_000;
const geoCache = new Map();
async function lookupGeo(ip){
    const hit = geoCache.get(ip);
    if (hit && Date.now() - hit.at < GEO_CACHE_MS) return hit.geo;
    const geo = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,message,countryCode,country,regionName,isp,org,as,proxy,hosting,query`, { signal: AbortSignal.timeout(8_000) }).then((r) => r.json());
    if (geo.status === "success"){
        if (geoCache.size >= 1000) geoCache.clear();
        geoCache.set(ip, { at: Date.now(), geo });
    }
    return geo;
}

// Restrict_Sign_Up gate. Returns the error page to render, or null when the request may proceed.
// Restrict_Sign_Up_Countries: ["blacklist", "CN", ...] blocks the listed countries; a plain list
// ["US", "CA"] allows only those; [] applies the proxy/hosting check alone.
async function signUpGateError(req, steamId){
    const cfg = global.config.Discord;
    if (!cfg.Restrict_Sign_Up) return null;
    const ip = getClientIp(req);
    if (!ip){
        logger.warn("Sign-up refused - client ip unknown", { steamId });
        return { TheError: "Invalid URL", Type: "BadURL" };
    }
    let geo;
    try {
        geo = await lookupGeo(ip);
    } catch (e) {
        logger.warn("Sign-up geo lookup failed", { steamId, error: e.message });
        return { TheError: `Error validating the signup process - ${e.message}`, Type: "ValidationError" };
    }
    const info = { steamId, ip: geo.query, country: geo.countryCode, region: geo.regionName, isp: geo.isp };
    if (geo.status !== "success" || geo.proxy || geo.hosting){
        logger.warn("Sign-up refused - proxy/hosting ip or lookup failed", { ...info, message: geo.message });
        return { TheError: "Error validating the signup process", Type: "ValidationError" };
    }
    const list = (cfg.Restrict_Sign_Up_Countries || []).map((c) => String(c).toUpperCase());
    const isBlacklist = list[0] === "BLACKLIST";
    const codes = isBlacklist ? list.slice(1) : list;
    const found = codes.includes(String(geo.countryCode).toUpperCase());
    if (codes.length && (isBlacklist ? found : !found)){
        logger.warn("Sign-up refused by country list", info);
        return { TheError: "Sign-up is not available in your region", Type: "Restricted" };
    }
    logger.info("Sign-up allowed under restricted mode", info);
    return null;
}

// Last step before Discord: run the sign-up gate, mint the state, bind it to this browser with a
// cookie, and send the browser to Discord's authorize page.
async function startDiscordAuth(req, res, steamId){
    const gateError = await signUpGateError(req, steamId);
    if (gateError) return sendError(res, gateError.TheError, gateError.Type);
    const state = mintState(steamId, getCallbackHost(req));
    res.cookie(STATE_COOKIE, state, COOKIE_OPTS(req));
    const q = new URLSearchParams({ client_id: global.config.Discord.Client_Id, scope: 'identify', response_type: 'code', redirect_uri: callbackUrl(req), state });
    return res.redirect(`https://discord.com/api/oauth2/authorize?${q}`);
}

// Steam OpenID 2.0 (no API key needed): proves the browser owns the Steam account in the link, so
// nobody can bind their Discord to someone else's Steam ID. A random nonce lives in a cookie AND in
// return_to, so an assertion started in another browser (login CSRF) cannot be finished in this one.
function redirectToSteam(req, res, steamId){
    const nonce = randomBytes(16).toString('base64url');
    res.cookie(STEAM_COOKIE, nonce, COOKIE_OPTS(req));
    const q = new URLSearchParams({
        'openid.ns': 'http://specs.openid.net/auth/2.0',
        'openid.mode': 'checkid_setup',
        'openid.return_to': `${steamReturnUrl(req)}?sid=${steamId}&n=${nonce}`,
        'openid.realm': `https://${getCallbackHost(req)}`,
        'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
        'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select'
    });
    return res.redirect(`${STEAM_OPENID}?${q}`);
}

async function HandleSteamReturn(req, res){
    if (discordNotConfigured()) return sendError(res, "Discord Integration is not setup for this server", "NotSetup");
    const q = req.query;
    const steamId = String(q.sid || '');
    const nonce = String(q.n || '');
    const claimed = STEAM_CLAIMED_ID.exec(String(q['openid.claimed_id'] || ''))?.[1];
    const signed = String(q['openid.signed'] || '').split(',');
    const responseNonce = String(q['openid.response_nonce'] || '');
    // Everything openid.* is forwarded to Steam verbatim; a CR/LF inside a value Steam echoes back
    // (invalidate_handle) could forge a line of the key-value verdict.
    const injected = Object.entries(q).some(([k, v]) => /[\r\n]/.test(k + String(v)));
    if (injected || !STEAMID64_REGEX.test(steamId) || !claimed
        || !nonce || nonce !== readCookie(req, STEAM_COOKIE) // the browser that started the Steam leg
        || q['openid.mode'] !== 'id_res' || q['openid.op_endpoint'] !== STEAM_OPENID
        || !STEAM_SIGNED_FIELDS.every((f) => signed.includes(f))
        || String(q['openid.return_to'] || '') !== `${steamReturnUrl(req)}?sid=${steamId}&n=${nonce}`
        || !nonceIsFresh(responseNonce)){
        logger.warn("Steam sign-in response rejected", { steamId, mode: q['openid.mode'] });
        return sendError(res, "Invalid Steam sign-in response", "Steam");
    }
    res.clearCookie(STEAM_COOKIE, { path: '/' });
    if (!consumeNonce(responseNonce)){
        logger.warn("Steam sign-in response replayed", { steamId });
        return sendError(res, "Invalid Steam sign-in response", "Steam");
    }
    // Stateless verification: hand the assertion back to Steam and let it confirm the signature.
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (k.startsWith('openid.')) body.set(k, String(v));
    body.set('openid.mode', 'check_authentication');
    let verdict;
    try {
        verdict = await fetch(STEAM_OPENID, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(10_000) }).then((r) => r.text());
    } catch (e) {
        logger.warn("Steam check_authentication failed", { steamId, error: e.message });
        return sendError(res, "Could not reach Steam to verify your sign-in, please try again", "Steam");
    }
    // Exactly one is_valid line, and it must be true - a second (echoed/injected) line never passes.
    const validLines = String(verdict).split('\n').map((l) => l.trim()).filter((l) => l.startsWith('is_valid:'));
    if (validLines.length !== 1 || validLines[0] !== 'is_valid:true'){
        logger.warn("Steam sign-in did not verify", { steamId });
        return sendError(res, "Steam sign-in could not be verified, please try again", "Steam");
    }
    if (claimed !== steamId){
        logger.warn("Steam sign-in for a different account", { steamId, claimed });
        return sendError(res, `You are signed in to Steam as ${claimed}, but this link is for ${steamId}. Sign in to Steam with the account you play on and try again.`, "SteamMismatch");
    }
    return startDiscordAuth(req, res, steamId);
}

async function RenderLogin(req, res){
    const id = req.params.id;
    if (!STEAMID64_REGEX.test(id)){
        logger.warn("Discord login attempted with an invalid Steam ID", { id });
        return sendError(res, "Invalid URL", "BadURL");
    }
    if (discordNotConfigured()){
        logger.warn("User tried to sign up for discord but Integration is not setup for this server");
        return sendError(res, "Discord Integration is not setup for this server", "NotSetup");
    }
    // Steam sends the browser back to getCallbackHost(); the nonce cookie is host-only, so a visit
    // through an AltNames host or the raw IP must first land on the canonical host.
    const canonicalHost = getCallbackHost(req);
    if (canonicalHost.toLowerCase() !== String(req.headers.host || '').toLowerCase()) {
        return res.redirect(`https://${canonicalHost}/Discord/login/${id}`);
    }
    // Block re-linking when the Steam ID already has a Discord connected and the operator has not
    // enabled re-registration (HandleCallBack re-checks this - it is the enforcement point).
    const userObj = await GetDiscordObj(NormalizeToGUID(id));
    const alreadyLinked = userObj != null && userObj.id !== undefined && userObj.id !== "0" && userObj.id !== "";
    if (alreadyLinked && global.config.Discord.AllowToReRegister !== true){
        return sendError(res, "Trying to connect to a Steam ID that already has a Discord connected.", "AlreadyLinked");
    }
    return redirectToSteam(req, res, id); // always: without the Steam proof anyone could link to this Steam ID
}

async function HandleCallBack(req, res){
    const code = req.query.code;
    const state = req.query.state;
    // Do NOT log the OAuth `code` - it is a live credential until consumed/expired.
    logger.info("Discord OAuth callback received", { hasCode: !!code, hasState: !!state });
    if (typeof code !== 'string' || !code || typeof state !== 'string' || !state){
        logger.warn("HandleCallBack - Invalid Response from Discord");
        return sendError(res, "Invalid Response from Discord", "Discord");
    }
    if (discordNotConfigured()) return sendError(res, "Discord Integration is not setup for this server", "NotSetup"); // empty ServerAuth = derivable state key
    // The state must be one WE minted (Steam sign-in + gate passed) on THIS host, and must match the
    // cookie set on the browser that started the flow (login CSRF: a victim cannot be tricked into
    // finishing an attacker's authorize URL). All checks run before any outbound call.
    let steamId;
    try {
        if (state !== readCookie(req, STATE_COOKIE)) throw new Error("state does not match the browser cookie");
        const p = jwt.verify(state, stateKey(), { audience: 'discord-link' });
        if (p.h !== getCallbackHost(req)) throw new Error("state was minted for another host");
        steamId = p.sid;
        if (!STEAMID64_REGEX.test(steamId)) throw new Error("state carries no Steam ID");
    } catch (e) {
        logger.warn("HandleCallBack - state rejected", { error: e.message });
        return sendError(res, "Your sign-in session is invalid or has expired, please start again from the game", "Discord");
    }
    res.clearCookie(STATE_COOKIE, { path: '/' });
    try {
        const tokenRes = await fetch(`https://discord.com/api/oauth2/token`, {
            method: 'POST',
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                client_id: global.config.Discord.Client_Id,
                client_secret: global.config.Discord.Client_Secret,
                grant_type: 'authorization_code',
                code,
                redirect_uri: callbackUrl(req) // must match the authorize step
            }),
            signal: AbortSignal.timeout(10_000)
        });
        const token = await tokenRes.json().catch(() => ({}));
        // Never log access_token/refresh_token - they are live bearer credentials.
        if (!tokenRes.ok || !token.access_token){
            logger.warn("Discord token exchange failed", { status: tokenRes.status, error: token.error });
            return sendError(res, "Discord authorization failed or expired, please try again", "Discord");
        }
        const meRes = await fetch(`https://discord.com/api/users/@me`, { headers: { Authorization: `Bearer ${token.access_token}` }, signal: AbortSignal.timeout(10_000) });
        const me = await meRes.json().catch(() => ({}));
        if (!meRes.ok || typeof me.id !== 'string' || !me.id){
            logger.warn("Discord /users/@me failed", { status: meRes.status });
            return sendError(res, "Discord authorization failed or expired, please try again", "Discord");
        }
        logger.debug("Received Discord user details", { discordId: me.id });
        const guild = await client.guilds.fetch(global.config.Discord.Guild_Id);
        let msg = "User not found in discord";
        let errType = "UserNotFound";
        let player;
        try {
            player = await guild.members.fetch(me.id);
        } catch (e) {
            logger.info("Discord user is not a member of the guild", { discordId: me.id, error: e.message });
        }
        if (player){
            const roles = player.roles.cache;
            msg = "User is missing the role";
            errType = "RoleRequired";
            if (global.config.Discord.BlackList_Role && roles.has(global.config.Discord.BlackList_Role)){
                msg = "You have a blacklisted role";
                errType = "Blacklisted";
            } else if (!global.config.Discord.Required_Role || roles.has(global.config.Discord.Required_Role)){
                msg = "Success";
            }
        }
        if (msg !== "Success"){
            logger.info("Discord user does not meet the link requirements", { discordId: me.id, errType });
            return sendError(res, msg, errType);
        }
        const avatar = `https://cdn.discordapp.com/avatars/${me.id}/${me.avatar}`;
        const guid = NormalizeToGUID(steamId);
        const collection = (await getDb()).collection("Players");
        const other = await collection.findOne({ "Discord.id": me.id }, { projection: { GUID: 1 } });
        if (other){
            if (other.GUID === guid){
                logger.warn("Player tried to link a discord that is already linked to them", { GUID: guid, discordId: me.id });
                return sendError(res, "It seems you already have your discord account Linked", "AlreadyLinked");
            }
            logger.warn("Player tried to link a discord already in use by another account", { GUID: guid, discordId: me.id, existingGUID: other.GUID });
            return sendError(res, "You already have your discord linked to another account", "Conflict");
        }
        // Overwrite protection: a Steam ID already linked to a DIFFERENT Discord stays linked unless
        // the operator enabled re-registration.
        const existing = await collection.findOne({ GUID: guid }, { projection: { "Discord.id": 1 } });
        if (existing?.Discord?.id && existing.Discord.id !== me.id && global.config.Discord.AllowToReRegister !== true){
            logger.warn("Refusing to overwrite an existing Discord link", { GUID: guid, existingDiscordId: existing.Discord.id, attemptedDiscordId: me.id });
            return sendError(res, "This account is already linked to a different Discord. Re-linking is disabled on this server.", "AlreadyLinked");
        }
        const result = await collection.updateOne({ GUID: guid }, { $set: { GUID: guid, Discord: { id: me.id, globalName: me.global_name, username: me.username, avatar } } }, { upsert: true });
        if (result.matchedCount !== 1 && result.upsertedCount !== 1){
            logger.warn("Error when trying to link player to discord", { GUID: guid, discordId: me.id });
            return sendError(res, "There was an error linking your discord account", "Database");
        }
        logger.info("Player connected to Discord", { GUID: guid, discordId: me.id });
        return res.send(render(SuccessTemplate, { DiscordId: me.id, DiscordUsername: me.username, DiscordAvatar: avatar, DiscordName: me.global_name, SteamId: steamId }));
    } catch (error){
        logger.warn("Error in HandleCallback", { error: error?.message || `${error}`, stack: error?.stack });
        try {
            return sendError(res, `${error?.message || error}`, "System");
        } catch (err){
            logger.warn("Error rendering error template", { error: err.message });
            return res.send(`<html><head><title>Invalid Link</title></head><body><h1>Error: Invalid Error Templates</h1></body></html>`);
        }
    }
}

function renderRootErrorTemplate(req, res){
    return sendError(res, "Invalid URL", "BadURL");
}

function GetErrorTemplate(){ return ErrorTemplate; }
function GetSuccessTemplate(){ return SuccessTemplate; }
function GetLoginTemplate(){ return LoginTemplate; }

module.exports = {renderRootErrorTemplate, RenderLogin, HandleSteamReturn, HandleCallBack, SendLoginPage, GetLoginTemplate, GetSuccessTemplate, GetErrorTemplate, STEAMID64_REGEX, discordNotConfigured, getCallbackHost};
