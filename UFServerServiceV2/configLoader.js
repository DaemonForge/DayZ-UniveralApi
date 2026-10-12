const { readFileSync, writeFileSync, existsSync, mkdirSync, realpathSync, renameSync, unlinkSync, statSync } = require('fs');
const path = require('path');
const os = require('os');
const cluster = require('cluster');
const { makeAuthToken } = require('./utils');

const Defaultconfig = require('./sample-config.json');
const ConfigPath = "config.json";
const ConfigFilePath = path.join(global.SAVEPATH, ConfigPath);
const HOSTNAME_REGEX = /^(?=.{1,253}$)(?!-)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.(?!-)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

// Get the logger from global
const logger = global.logger;

const BASE_DEFAULT_CONFIG = {
  DBServer: "mongodb://localhost:27017",
  DB: "DayZ",
  AllowClientWrite: false,
  IP: "0.0.0.0",
  Port: 443,
  CreateIndexes: true,
  LogToFile: true,
  CheckForNewVersion: true,
  SkipIndexCreation: false,
  LogRetentionDays: 0, // existing configs keep their logs; sample-config.json opts fresh installs into 30
  MessageRetentionDays: 0,
  ChatRetentionDays: 0,
  cpuCount: 1,
  RequestLimit: 500,
  RequestLimitQuery: 400,
  RequestLimitStatus: 100,
  RequestLimitServerQuery: 200,
  RequestLimitTranslate: 200,
  RequestLimitLogger: 500,
  RequestLimitCrypto: 150,
  RequestLimitTTS: 15,
  RequestLimitImages: 30,
  RateLimitWhiteList: ["127.0.0.1"],
  TrustProxyHeaders: false,
  TrustedProxies: [],
  MaxBodySize: "32mb",
  ServerAuth: [],
  ServerAuthLabels: [],
  Certificate: "",
  CertificateKey: "",
  Discord: {
    Client_Id: "",
    Client_Secret: "",
    Bot_Token: "",
    Guild_Id: "",
    AllowToReRegister: false,
    Restrict_Sign_Up: false,
    Required_Role: "",
    BlackList_Role: "",
    Restrict_Sign_Up_Countries: []
  },
  OpenAIApi: {
    ApiKey: "",
    BaseURL: "",
    DefaultModel: "",
    EmbeddingModel: "",
    enablePromptProtection: true,
    RequestTimeoutSeconds: 60,
    SkipCheck: false
  },
  LetsEncypt: {
    Enabled: false,
    Domain: "",
    Email: "",
    AltNames: []
  },
  Proxy: {
    primaryDomain: "",
    subdomain: "",
    token: "",
    lastRenew: "",
    autoRenew: false
  },
  Tunnel: {
    enabled: false,
    token: "",
    autoStart: true
  }
};

function ensureDirectory() {
  const dir = path.dirname(ConfigFilePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function ensureArray(value, fallback = []) {
  return Array.isArray(value) ? [...value] : [...fallback];
}

function ensureObject(value, fallback = {}) {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : { ...fallback };
}

// Coerce a config value to boolean WITHOUT the Boolean() footgun: Boolean("false")
// is true, so a quoted config boolean (hand-edit, or an env/templating layer that
// stringifies) would silently flip a flag - dangerous for security gates like
// AllowClientWrite / TrustProxyHeaders. Real booleans pass through unchanged.
//
// `dflt` is what an unspecified value (undefined/null/"") means. It exists so the
// default-TRUE flags (CreateIndexes/LogToFile/CheckForNewVersion/Tunnel.autoStart)
// can share this helper instead of the `x !== false` idiom, which had the same
// string-"false" bug: `"false" !== false` is true, so a quoted false kept them ON.
// Passing dflt keeps their "absent means enabled" contract intact.
function toBool(v, dflt = false) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  }
  return Boolean(v);
}

function collectValidHostnames(primary, extras = []) {
  const values = [];
  const seen = new Set();
  const pushCandidate = (candidate) => {
    if (typeof candidate !== 'string') {
      if (candidate !== undefined && candidate !== null) {
        logger.warn('Ignoring non-string LetsEncrypt hostname', { value: candidate });
      }
      return;
    }
    const normalized = candidate.trim().toLowerCase();
    if (!normalized) {
      return;
    }
    if (!HOSTNAME_REGEX.test(normalized)) {
      logger.warn('Ignoring invalid LetsEncrypt hostname (fails RFC-1123 check)', { value: candidate });
      return;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      values.push(normalized);
    }
  };

  pushCandidate(primary);
  if (Array.isArray(extras)) {
    extras.forEach(pushCandidate);
  }

  return values;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Atomic replace: write a sibling temp file, then rename it over the target. A plain
// writeFileSync truncates first, so a concurrent reader (cluster worker, Electron save,
// renewProxyToken, an operator's editor) could observe a 0-byte config.json - and the old
// parse-failure path then regenerated defaults over the operator's real config, minting a
// new ServerAuth and dropping every token. realpath because install-linux.sh symlinks
// DATA_DIR/config.json: renaming over the link would replace the link, not the file.
// Cluster workers never write: the primary normalized the file before forking them.
function writeConfigAtomic(data) {
  if (cluster.isWorker) return;
  ensureDirectory();
  let target = ConfigFilePath;
  try { target = realpathSync(ConfigFilePath); } catch (_) { /* first install: nothing to resolve yet */ }
  const tmp = `${target}.tmp-${process.pid}`;
  // Keep the existing file mode: install-linux.sh chmods config.json to 600/640 because it holds
  // every secret, and the replacement inode would otherwise get the umask default.
  let mode;
  try { mode = statSync(target).mode & 0o777; } catch (_) { /* first install */ }
  const json = JSON.stringify(data, undefined, 4);
  try {
    writeFileSync(tmp, json, mode === undefined ? undefined : { mode });
  } catch (e) {
    if (!['EACCES', 'EPERM', 'EROFS'].includes(e.code)) throw e;
    // The config directory itself is not writable (file-only permissions, /etc read-only with a
    // bind-mounted file): fall back to the in-place write rather than failing every save.
    writeFileSync(target, json);
    return;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, target);
      return;
    } catch (e) {
      // Windows refuses to replace a file another process has open; retry briefly.
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || attempt >= 5) {
        try { unlinkSync(tmp); } catch (_) { /* best effort */ }
        // Unreplaceable target (bind-mounted file, odd ACLs): write in place rather than fail every save.
        writeFileSync(target, json);
        return;
      }
      sleepSync(20 * (attempt + 1));
    }
  }
}
const writeConfigFile = writeConfigAtomic;

function nonNegativeInt(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
}

function normalizeConfig(raw, { ensureAuthToken = false } = {}) {
  const result = {
    ...BASE_DEFAULT_CONFIG,
    ...(raw && typeof raw === 'object' ? raw : {})
  };

  result.DBServer = result.DBServer || BASE_DEFAULT_CONFIG.DBServer;
  result.DB = result.DB || BASE_DEFAULT_CONFIG.DB;
  result.IP = result.IP || BASE_DEFAULT_CONFIG.IP;
  result.Port = Number(result.Port) || BASE_DEFAULT_CONFIG.Port;
  result.AllowClientWrite = toBool(result.AllowClientWrite);
  result.CreateIndexes = toBool(result.CreateIndexes, true);
  result.LogToFile = toBool(result.LogToFile, true);
  result.CheckForNewVersion = toBool(result.CheckForNewVersion, true);
  // Indexes are (re)verified on every boot; this is the operator opt-out. The legacy
  // CreateIndexes flag is ignored: old builds persisted it as false after the first run,
  // so it cannot distinguish "operator said no" from "already ran once".
  result.SkipIndexCreation = toBool(result.SkipIndexCreation);
  result.LogRetentionDays = nonNegativeInt(result.LogRetentionDays, BASE_DEFAULT_CONFIG.LogRetentionDays);
  result.MessageRetentionDays = nonNegativeInt(result.MessageRetentionDays, BASE_DEFAULT_CONFIG.MessageRetentionDays);
  result.ChatRetentionDays = nonNegativeInt(result.ChatRetentionDays, BASE_DEFAULT_CONFIG.ChatRetentionDays);
  // Worker count: absent -> 1 (documented default; one process is the only mode the
  // Discord bot, greenlock and the in-process caches are safe in), <= 0 -> every core.
  {
    const n = Number(result.cpuCount);
    if (result.cpuCount === undefined || result.cpuCount === null || result.cpuCount === '' || !Number.isFinite(n)) result.cpuCount = 1;
    else if (n <= 0) result.cpuCount = os.cpus().length;
    else result.cpuCount = Math.max(1, Math.floor(n));
  }

  result.RequestLimit = Number(result.RequestLimit) || BASE_DEFAULT_CONFIG.RequestLimit;
  result.RequestLimitQuery = Number(result.RequestLimitQuery) || BASE_DEFAULT_CONFIG.RequestLimitQuery;
  result.RequestLimitStatus = Number(result.RequestLimitStatus) || BASE_DEFAULT_CONFIG.RequestLimitStatus;
  result.RequestLimitServerQuery = Number(result.RequestLimitServerQuery) || BASE_DEFAULT_CONFIG.RequestLimitServerQuery;
  result.RequestLimitTranslate = Number(result.RequestLimitTranslate) || BASE_DEFAULT_CONFIG.RequestLimitTranslate;
  result.RequestLimitLogger = Number(result.RequestLimitLogger) || BASE_DEFAULT_CONFIG.RequestLimitLogger;
  result.RequestLimitCrypto = Number(result.RequestLimitCrypto) || BASE_DEFAULT_CONFIG.RequestLimitCrypto;
  result.RequestLimitTTS = Number(result.RequestLimitTTS) || BASE_DEFAULT_CONFIG.RequestLimitTTS;
  result.RequestLimitImages = Number(result.RequestLimitImages) || BASE_DEFAULT_CONFIG.RequestLimitImages;

  result.RateLimitWhiteList = ensureArray(result.RateLimitWhiteList, BASE_DEFAULT_CONFIG.RateLimitWhiteList).map(String);
  result.TrustProxyHeaders = toBool(result.TrustProxyHeaders);
  // bytes.parse('32 megabytes') is 32 bytes (every server request 413s) and 'abc' is null (no limit).
  const sizeText = typeof result.MaxBodySize === 'string' ? result.MaxBodySize.trim() : '';
  const sizeBytes = sizeText ? require('bytes').parse(sizeText) : null;
  result.MaxBodySize = (sizeBytes && sizeBytes >= 1024) ? sizeText : BASE_DEFAULT_CONFIG.MaxBodySize;
  result.TrustedProxies = ensureArray(result.TrustedProxies, []).map((v) => String(v).trim()).filter(Boolean);

  // Keys must be non-blank strings. An empty-string entry (a hand-edit or a half-filled
  // settings form) matched the empty auth-key ExtractAuthKey assigns to anonymous
  // requests, i.e. it granted full server auth to everyone. Labels stay parallel.
  // V1 (DayZWebService) configs hold ONE key as a bare string; ensureArray(string) was [] and the
  // loader silently minted a new key over it on the documented upgrade path.
  const rawKeys = typeof result.ServerAuth === 'string' ? [result.ServerAuth] : ensureArray(result.ServerAuth);
  const rawLabels = typeof result.ServerAuthLabels === 'string' ? [result.ServerAuthLabels] : ensureArray(result.ServerAuthLabels);
  result.ServerAuth = [];
  result.ServerAuthLabels = [];
  rawKeys.forEach((key, i) => {
    if (typeof key !== 'string' || key.trim() === '') return;
    result.ServerAuth.push(key);
    result.ServerAuthLabels.push(rawLabels[i] === undefined || rawLabels[i] === null ? "" : String(rawLabels[i]));
  });
  if (ensureAuthToken) {
    const sampleToken = Array.isArray(Defaultconfig.ServerAuth) ? Defaultconfig.ServerAuth[0] : null;
    if (result.ServerAuth.length === 0) {
      result.ServerAuth.push(makeAuthToken());
    } else if (result.ServerAuth.length === 1 && sampleToken && result.ServerAuth[0] === sampleToken) {
      result.ServerAuth[0] = makeAuthToken();
    }
  }

  while (result.ServerAuthLabels.length < result.ServerAuth.length) {
    result.ServerAuthLabels.push("");
  }
  if (result.ServerAuthLabels.length > result.ServerAuth.length) {
    result.ServerAuthLabels = result.ServerAuthLabels.slice(0, result.ServerAuth.length);
  }
  // A label is a server key's message-queue identity; two keys sharing one fall back to per-key ids.
  const seenLabels = new Set();
  for (const raw of result.ServerAuthLabels) {
    const label = raw.trim();
    if (label && seenLabels.has(label)) logger.warn('Duplicate ServerAuthLabels entry: keys with this label read message queues under separate per-key identities', { label });
    seenLabels.add(label);
  }
  if (result.ServerAuthLabels.some((l) => !l.trim())) logger.warn('Unlabelled ServerAuth key(s): label every key - an unlabelled key replays its message queues once when it is rotated');

  result.Discord = {
    ...BASE_DEFAULT_CONFIG.Discord,
    ...ensureObject(result.Discord)
  };
  result.Discord.Restrict_Sign_Up_Countries = ensureArray(result.Discord.Restrict_Sign_Up_Countries);

  result.OpenAIApi = {
    ...BASE_DEFAULT_CONFIG.OpenAIApi,
    ...ensureObject(result.OpenAIApi)
  };
  result.OpenAIApi.SkipCheck = toBool(result.OpenAIApi.SkipCheck);
  {
    const n = Number(result.OpenAIApi.RequestTimeoutSeconds);
    result.OpenAIApi.RequestTimeoutSeconds = Number.isFinite(n) && n > 0 ? Math.floor(n) : BASE_DEFAULT_CONFIG.OpenAIApi.RequestTimeoutSeconds;
  }

  result.LetsEncypt = {
    ...BASE_DEFAULT_CONFIG.LetsEncypt,
    ...ensureObject(result.LetsEncypt)
  };
  result.LetsEncypt.AltNames = ensureArray(result.LetsEncypt.AltNames);

  result.Proxy = {
    ...BASE_DEFAULT_CONFIG.Proxy,
    ...ensureObject(result.Proxy)
  };
  result.Proxy.autoRenew = toBool(result.Proxy.autoRenew);

  result.Tunnel = {
    ...BASE_DEFAULT_CONFIG.Tunnel,
    ...ensureObject(result.Tunnel)
  };
  result.Tunnel.enabled = toBool(result.Tunnel.enabled);
  result.Tunnel.autoStart = toBool(result.Tunnel.autoStart, true);

  return result;
}

// Helper function to safely update config and write to file
function updateConfig(updates) {
  Object.assign(config, updates);
  try {
    writeConfigFile(config);
  } catch (e) {
    logger.error('Failed to update config', { error: e.message });
  }
}

// Load or create config.
//
// IMPORTANT: an existing config.json must NEVER be overwritten with defaults because
// a read/parse failed. The old code treated ANY error (a hand-edit JSON typo, a torn
// read of a file another process was rewriting, a transient Windows lock) as "first
// install" and regenerated defaults - destroying every ServerAuth key, the Discord bot
// token, the OpenAI key, etc. We only create the file when it genuinely does not exist.
let config;
ensureDirectory();

if (existsSync(ConfigFilePath)) {
  let rawBytes;
  try {
    rawBytes = readFileSync(ConfigFilePath);
  } catch (err) {
    // The file exists but can't be read (lock/permission). Do NOT regenerate -
    // that risks clobbering a good file. Fail so a restart can retry intact.
    throw new Error(`Unable to read existing config "${ConfigPath}": ${err.message}. Not overwriting it - fix file access and restart.`);
  }

  // Notepad / PowerShell write a UTF-8 BOM (JSON.parse chokes on it); UTF-16 files get a clear message.
  const parseConfigBuffer = (buf) => {
    if (buf.length >= 2 && ((buf[0] === 0xFF && buf[1] === 0xFE) || (buf[0] === 0xFE && buf[1] === 0xFF))) {
      throw new Error('file is UTF-16 encoded - save it as UTF-8');
    }
    return JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
  };
  let rawConfig;
  try {
    rawConfig = parseConfigBuffer(rawBytes);
  } catch (err) {
    // Readable but not valid JSON. Usually a torn read (0 bytes) of a file another
    // process is rewriting rather than a typo: retry once, then FAIL. Never regenerate.
    sleepSync(150);
    try {
      rawBytes = readFileSync(ConfigFilePath);
      rawConfig = parseConfigBuffer(rawBytes);
    } catch (err2) {
      throw new Error(`Could not parse existing config "${ConfigPath}": ${err2.message}. Not overwriting it - fix the JSON (or restore a backup) and restart.`);
    }
  }

  if (rawConfig !== undefined) {
    config = normalizeConfig(rawConfig, { ensureAuthToken: true });
    const rawString = JSON.stringify(rawConfig, undefined, 4);
    const normalizedString = JSON.stringify(config, undefined, 4);
    if (rawString !== normalizedString) {
      try { writeConfigFile(config); }
      catch (e) { logger.warn('Could not write the normalized config.json - running with the in-memory copy', { error: e.message }); }
    }
  }
}

if (!config) {
  // Genuine first install: no config.json yet.
  const mergedDefaults = normalizeConfig(Defaultconfig, { ensureAuthToken: true });
  // Ensure at least one auth label exists
  if (mergedDefaults.ServerAuthLabels.length === 0) {
    mergedDefaults.ServerAuthLabels = new Array(mergedDefaults.ServerAuth.length).fill("");
  }
  config = mergedDefaults;
  writeConfigFile(config);

  logger.info(`Installing for the first time the default config "${ConfigPath}" was created with the following values`);
  ['DBServer', 'DB', 'ServerAuth', 'AllowClientWrite', 'Port'].forEach(key => {
    logger.info(`   ${key}: ${config[key]}`);
  });
}

// Handle LetsEncrypt configuration
if (config.LetsEncypt.Enabled === true) {
  const validHosts = collectValidHostnames(config.LetsEncypt.Domain, config.LetsEncypt.AltNames);

  if (validHosts.length === 0) {
    logger.error('LetsEncrypt disabled: no valid hostnames provided. Update config.json -> LetsEncypt.Domain/AltNames with publicly reachable domains.');
    config.LetsEncypt.Enabled = false;
    updateConfig({ LetsEncypt: config.LetsEncypt });
  } else {
    const primaryHost = validHosts[0];
    const additionalHosts = validHosts.slice(1);
    const leChanged = config.LetsEncypt.Domain !== primaryHost
      || JSON.stringify(config.LetsEncypt.AltNames) !== JSON.stringify(additionalHosts);
    config.LetsEncypt.Domain = primaryHost;
    config.LetsEncypt.AltNames = additionalHosts;
    logger.info('LetsEncrypt hostnames sanitized', { primary: primaryHost, altNames: additionalHosts });

    try {
      const greenlockRoot = path.join(global.SAVEPATH, 'greenlock');
      const configDir = path.join(greenlockRoot, 'greenlock.d');
      if (!existsSync(greenlockRoot)) {
        mkdirSync(greenlockRoot, { recursive: true });
      }
      if (!existsSync(configDir)) {
        mkdirSync(configDir, { recursive: true });
      }
      const leConfig = {
        defaults: {
          store: {
            module: 'greenlock-store-fs'
          },
          challenges: {
            "http-01": {
              module: "acme-http-01-standalone"
            }
          },
          renewOffset: "-45d",
          renewStagger: "3d",
          accountKeyType: "EC-P256",
          serverKeyType: "RSA-2048",
          subscriberEmail: config.LetsEncypt.Email
        },
        sites: [{
          subject: primaryHost,
          altnames: [primaryHost, ...additionalHosts]
        }]
      };
      writeFileSync(path.join(configDir, 'config.json'), JSON.stringify(leConfig, undefined, 4));
    } catch (err) {
      logger.error('Unable to write LetsEncrypt config', { error: err.message });
    }

    // Only rewrite config.json when sanitizing actually changed something; every
    // process used to rewrite it on every boot.
    if (leChanged) updateConfig({ LetsEncypt: config.LetsEncypt });
  }
}

module.exports = config;
// Expose the normalizer so callers that mutate config at runtime (e.g. the
// Electron save-config IPC handler) can re-apply the same invariants this module
// enforces at load. Attached as a function property, so it is skipped by
// JSON.stringify and never written into config.json.
module.exports.normalizeConfig = normalizeConfig;
// Every writer of config.json (Electron save-config, proxy renew, tunnel settings) must
// go through this so writes are atomic and never observed half-written.
module.exports.writeConfigAtomic = writeConfigAtomic;
