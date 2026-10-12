/**
 * DayZ Universal API Server - Main Application
 * This service provides a RESTful API for DayZ server management and data exchange
 */

// Resolve package metadata so we can reference it even when packaged (where cwd lacks package.json)
const packageMetadata = (() => {
  try {
    return require('./package.json');
  } catch (error) {
    console.warn('[App] Unable to read package.json for metadata; falling back to defaults.', error?.message || error);
    return {
      name: 'Universal Framework Service',
      version: process.env.npm_package_version || '0.0.0'
    };
  }
})();

// Set global constants
if (global.APIVERSION === undefined) {
  global.APIVERSION = process.env.npm_package_version || packageMetadata.version || '0.0.0';
}
global.STABLEVERSION = '0.0.0';
global.NEWVERSIONDOWNLOAD = 'https://github.com/daemonforge/DayZ-UniveralApi/releases';
if (global.SAVEPATH === undefined) {
  global.SAVEPATH = './';
}
// Initialize logger
const logger = require('./log').initializeLogger();
global.logger = logger;
logger.debug('[App] Logger initialized, loading config...'); // ADDED LOG

// Process-level safety nets. Without these, a stray rejection or thrown error
// in async code is silent (unhandledRejection) or aborts the process with no
// log (uncaughtException). We always log; for a headless server we then exit so
// the supervisor/cluster restarts a clean worker (a process left running after
// an uncaught exception is in an undefined state). In the Electron desktop app
// we keep running so a background error doesn't kill the tray UI.
process.on('unhandledRejection', (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  logger.error('[App] Unhandled promise rejection', { error: err.message, stack: err.stack });
});
process.on('uncaughtException', (err) => {
  logger.error('[App] Uncaught exception', { error: err.message, stack: err.stack });
  if (!global.isElectron) {
    // Give the log a tick to flush, then exit for a clean restart.
    setTimeout(() => process.exit(1), 250);
  }
});

// Load configuration
global.config = require('./configLoader');
logger.debug('[App] Config loaded, importing dependencies...'); // ADDED LOG

// Import dependencies
const express = require('express');
const favicon = require('serve-favicon');
const { existsSync, readFileSync, mkdirSync, writeFileSync } = require('fs');
const https = require('https');
const tls = require('tls');
const { json } = require('body-parser');
const DefaultCert = require('./defaultkeys.json');
const cluster = require('cluster');
const path = require('path');

// Import utility functions
const { CheckRecentVersion, CheckIndexes, ExtractAuthKey, GenerateLimiter } = require('./utils');

// fetch is a Node global (>=18); no polyfill needed. Fail loudly if run on an
// unsupported runtime rather than silently missing HTTP capability.
if (typeof global.fetch !== 'function') {
  throw new Error('global fetch is unavailable - Node.js 18+ is required');
}

// Worker count (normalized by configLoader: absent -> 1, <= 0 -> every core)
const totalCPUs = require('./utils').effectiveWorkerCount(global.config);
if (totalCPUs < (global.config.cpuCount || 1) && (cluster.isMaster || cluster.isPrimary)) {
  logger.warn('[App] Running ONE worker process: Let\'s Encrypt and the Discord bot must not run in several workers', { cpuCount: global.config.cpuCount });
}

// Import route handlers
logger.debug('[App] Importing route handlers...');
const RouterItem = require('./controllers/object');
const RouterPlayer = require('./controllers/player');
const RouterGlobals = require('./controllers/global');
const RouterAuth = require('./auth/controller');
const { CheckServerAuth, AuthPlayerGuid } = require('./auth/utils');
const RouterStatus = require('./controllers/status');
const RouterLogger = require('./controllers/logger');
const RouterDiscordConnector = require('./discord/router');
const RouterServerQuery = require('./controllers/serverquery');
const RouterTrueRandom = require('./controllers/trueRandom');
const RouterCrypto = require('./controllers/crypto');
const messagesRouter = require('./controllers/messages');
const AIChatRouter = require('./controllers/aiChat');
const AIAssistantRouter = require('./controllers/aiAssistant');
const AudioRouter = require('./controllers/tts');
const ImageRouter = require('./controllers/images');
const KBRouter = require('./controllers/kb');
const ModSettingsRouter = require('./controllers/modSettings');
const TranslateRouter = require('./controllers/TranslateConnector');

const HOSTNAME_REGEX = /^(?=.{1,253}$)(?!-)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.(?!-)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function ensureDirectory(dirPath) {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true });
  }
  return dirPath;
}

function collectValidHostnames(primary, extras = []) {
  const normalized = [];
  const seen = new Set();
  const push = (candidate) => {
    if (typeof candidate !== 'string') {
      return;
    }
    const value = candidate.trim().toLowerCase();
    if (!value) {
      return;
    }
    if (!HOSTNAME_REGEX.test(value)) {
      logger.warn('[WebServer] Ignoring invalid LetsEncrypt hostname', { host: candidate, reason: 'Fails RFC-1123 validation' });
      return;
    }
    if (!seen.has(value)) {
      seen.add(value);
      normalized.push(value);
    } else {
      logger.debug('[WebServer] Ignoring duplicate LetsEncrypt hostname', { host: candidate });
    }
  };

  push(primary);
  if (Array.isArray(extras)) {
    extras.forEach(push);
  }

  return normalized;
}

/**
 * Body parsers, hoisted (a fresh json() parser used to be built on every request). The
 * limit is tiered by what the caller has proven: anyone may send 64 KB, a caller presenting
 * some auth-key (a player JWT) 1 MB, and only a valid server key gets the full MaxBodySize.
 * Before, an unauthenticated POST made the service buffer and parse a 32 MB body - or a
 * gzip bomb, body-parser inflates by default - before any auth check ran. The mod never
 * sends compressed bodies, so inflate is off.
 */
const JSON_PARSER_ANON = json({ limit: '64kb', inflate: false });
const JSON_PARSER_PLAYER = json({ limit: '1mb', inflate: false });
const JSON_PARSER_SERVER = json({ limit: global.config.MaxBodySize || '32mb', inflate: false });

/**
 * Configure rate limiting for API protection (same keying/whitelist as every per-route limiter)
 */
const limiter = GenerateLimiter(global.config.RequestLimit || 500, 10);

/**
 * Initialize and configure the Express application
 * @returns {Express} Configured Express application
 */
function createExpressApp() {
  const app = express();
  app.disable('x-powered-by');

  // Apply middleware
  app.use(limiter);
  app.use(ExtractAuthKey);

  app.use((req, res, next) => {
    const key = req.headers['auth-key'];
    // /Logger stays at the anonymous tier for non-server callers: mod log bodies are < 1 KB and the
    // controller fans /Many out into the Logs collection, so a player token must not buy 1 MB there.
    // The player tier needs a token that VERIFIES (synchronous jwt check): any non-empty auth-key
    // string used to buy the 1 MB tier before the 401.
    const parser = CheckServerAuth(key) ? JSON_PARSER_SERVER
      : (key && !req.path.toLowerCase().startsWith("/logger/") && AuthPlayerGuid(key, true)) ? JSON_PARSER_PLAYER : JSON_PARSER_ANON;
    parser(req, res, (err) => {
      if (err) {
        if (err.status === 413) return res.status(413).json({ Status: "Error", Error: "TooLarge" });
        logger.warn('[WebServer] Bad Request', { url: req.url, error: err.message });
        return res.status(400).json({ Status: "Error", Error: `Bad Request ${err.message}` });
      }
      // A body the JSON parsers did not take (text/plain with a separate auth-key header) left
      // req.body undefined and Save routes stored null over the document. Multipart is multer's.
      const hasBody = Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'];
      if (req.body === undefined && hasBody && !/^multipart\//i.test(req.headers['content-type'] || '')) {
        return res.status(400).json({ Status: "Error", Error: "Bad Request: JSON body required" });
      }
      next();
    });
  });

  const faviconFile = path.resolve(global.SAVEPATH, 'templates', 'favicon.ico');
  const defaultFavicon = path.join(__dirname, 'public', 'favicon.ico');
  const faviconPath = existsSync(faviconFile) ? faviconFile : defaultFavicon;
  app.use(favicon(faviconPath));

  // Register route handlers
  app.use('/Object', RouterItem);
  app.use('/Player', RouterPlayer);
  app.use('/Globals', RouterGlobals);
  app.use('/GetAuth', RouterAuth);
  app.use('/Status', RouterStatus);
  app.use('/Logger', RouterLogger);
  app.use('/Discord', RouterDiscordConnector);
  app.use('/ServerQuery', RouterServerQuery);
  app.use('/Random', RouterTrueRandom);
  app.use('/Crypto', RouterCrypto);
  app.use('/Messages', messagesRouter);
  app.use('/AI/Chat', AIChatRouter);
  app.use('/AI/Assistant', AIAssistantRouter);
  app.use('/TTS', AudioRouter);
  app.use('/Images', ImageRouter);
  app.use('/KB', KBRouter);
  app.use('/ModSettings', ModSettingsRouter);
  app.use('/Translate', TranslateRouter);
  
  const iconFile = path.resolve(global.SAVEPATH, 'templates', 'icon.png');
  const defaultIcon = path.join(__dirname, 'public', 'icon.png');
  const iconPath = existsSync(iconFile) ? iconFile : defaultIcon;
  app.get('/icon.png', (req, res) => {
    logger.debug(`[WebServer] Icon requested sending ${iconPath}`, { url: req.url, ip: req.ip });
    res.sendFile(iconPath, { dotfiles: 'allow' });
  });
  const iconsvgFile = path.resolve(global.SAVEPATH, 'templates', 'icon.svg');
  const defaultsvgIcon = path.join(__dirname, 'public', 'icon.svg');
  const iconsvgPath = existsSync(iconsvgFile) ? iconsvgFile : defaultsvgIcon;
  app.get('/icon.svg', (req, res) => {
    logger.debug(`[WebServer] Icon requested sending ${iconsvgPath}`, { url: req.url, ip: req.ip });
    res.sendFile(iconsvgPath, { dotfiles: 'allow' });
  });
  
  // Handle invalid routes
  app.use('/', (req, res) => {
    if (req.url !== '/') {
      logger.debug(`[WebServer] Invalid URL requested ${req.url}`, { url: req.url, ip: req.ip });
    }
    res.status(501).json({ Status: "Error", Error: "Requested bad URL" });
  });

  // Final error handler. Without one, Express answers a throwing route with its default
  // HTML page - a stack trace in development - and the mod's JSON reader fails on it.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    logger.warn('[WebServer] Request error', { url: req.url, error: err.message, status: err.status || err.statusCode });
    if (res.headersSent) return next(err);
    const status = err.status || err.statusCode;
    res.status(status >= 400 && status < 600 ? status : 500)
      .json({ Status: 'Error', Error: err.expose ? err.message : 'Server error' });
  });
  
  return app;
}

/**
 * Ensures a per-install self-signed certificate exists, generating one on first
 * run and persisting it under the data directory. This replaces the shared
 * bundled defaultkeys.json as the fallback so no two installs share a private
 * key. Returns { key, cert } PEM strings.
 *
 * @throws if generation fails (e.g. the 'selfsigned' package is unavailable),
 *         so the caller can fall back to the bundled keys.
 */
async function ensureSelfSignedCertificate() {
  const certDir = ensureDirectory(path.join(path.resolve(global.SAVEPATH || process.cwd()), 'certs'));
  const keyPath = path.join(certDir, 'self-signed-key.pem');
  const certPath = path.join(certDir, 'self-signed-cert.pem');

  if (existsSync(keyPath) && existsSync(certPath)) {
    return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  }

  // Lazy require so a missing dependency degrades to the bundled fallback
  // rather than crashing startup.
  const selfsigned = require('selfsigned');
  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: 'localhost' }],
    {
      keySize: 2048,
      notAfterDate: new Date(Date.now() + 3650 * 24 * 60 * 60 * 1000),
      algorithm: 'sha256',
      extensions: [{
        name: 'subjectAltName',
        altNames: [
          { type: 2, value: 'localhost' }, // DNS
          { type: 7, ip: '127.0.0.1' }     // IP
        ]
      }]
    }
  );

  // Under cluster mode, several workers can reach here concurrently on first
  // boot. Writing key and cert as two independent files let their writes
  // interleave and persist a MISMATCHED key/cert pair, which then failed the
  // HTTPS listener on the NEXT boot. Guard with an exclusive create ('wx'): only
  // the first worker writes the pair; the others wait for the cert to land and
  // read the winner's matching pair. 0o600 keeps the key non-world-readable
  // (no-op on Windows ACLs).
  try {
    writeFileSync(keyPath, pems.private, { mode: 0o600, flag: 'wx' });
    writeFileSync(certPath, pems.cert);
    logger.info('[WebServer] Generated a unique self-signed certificate for this install', { certDir });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    // Another worker won the race and is writing the matching pair; wait briefly
    // for the cert file to appear, then fall through to read both from disk.
    for (let i = 0; i < 100 && !existsSync(certPath); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

/**
 * Load SSL certificates for HTTPS.
 * Priority: operator-provided cert/key files -> per-install self-signed cert
 * (generated on first run) -> bundled defaultkeys.json (last-ditch fallback).
 * @returns {Object} Object containing key and cert for HTTPS server
 */
async function loadCertificates() {
  // 1. Operator-provided certificate files take priority. The original code
  //    read Certificate as the key and CertificateKey as the cert (swapped
  //    vs. the docs), so existing configs exist both ways around — detect the
  //    private key by PEM content so either orientation works.
  if (global.config.Certificate != "" && global.config.CertificateKey != ""){
    if (existsSync(global.config.Certificate) && existsSync(global.config.CertificateKey)){
      const certField = readFileSync(global.config.Certificate);
      const keyField = readFileSync(global.config.CertificateKey);
      if (certField.includes('PRIVATE KEY') && !keyField.includes('PRIVATE KEY')) {
        return { key: certField, cert: keyField };
      }
      return { key: keyField, cert: certField };
    }
  }

  // 2. Per-install self-signed certificate (unique private key per install).
  try {
    return await ensureSelfSignedCertificate();
  } catch (err) {
    // 3. Last-ditch fallback to the shared bundled keys so the server still
    //    starts (e.g. before `npm install` pulls in the selfsigned package).
    logger.warn('[WebServer] Self-signed certificate unavailable, using bundled fallback keys', { error: err.message });
    return { key: DefaultCert.Key, cert: DefaultCert.Cert };
  }
}

// A listener that fails to bind (EADDRINUSE, EACCES on :443) used to leave a headless
// process alive and serving nothing, which neither systemd nor the cluster primary would
// ever restart. Exit so the supervisor retries; Electron keeps its tray UI.
function onListenError(label, e) {
  logger.error(label, { error: e.message, code: e.code, stack: e.stack });
  if (!global.isElectron) { setTimeout(() => process.exit(1), 250); return; }
  // Under Electron the single-instance lock cannot see a headless bin.js on the same port: keep
  // going and the desktop copy would log the Discord bot in and start cloudflared beside it,
  // while the tray probe reports the OTHER process as Online. Say so and quit.
  try {
    const { app, dialog } = require('electron');
    dialog.showErrorBox('Universal Framework Service', `${label}: ${e.message}

Another service instance is probably listening on this port. Stop it (or change Port in config.json) and start the app again.`);
    app.exit(1);
  } catch (_) { /* not running inside Electron after all */ }
}

/**
 * Start the web server with appropriate SSL configuration
 */
async function startWebServer() {
  const webapp = createExpressApp();
  const port = process.env.PORT || global.config.Port || 8443;
  // The default 0.0.0.0 means "every address": listening without a host binds "::" which also
  // accepts IPv4 (as the pre-V2 service did). A specific IP still binds only that address.
  const ip = (!global.config.IP || global.config.IP === "0.0.0.0") ? undefined : global.config.IP;
  const packageAgent = `${packageMetadata.name || 'UniversalFrameworkService'}/${global.APIVERSION || packageMetadata.version || '0.0.0'}`;

  // Check if Let's Encrypt is enabled
  const letsEncrypt = global.config.LetsEncypt;
  const letsEncryptHosts = collectValidHostnames(letsEncrypt?.Domain, letsEncrypt?.AltNames);
  const resolvedDataRoot = ensureDirectory(path.resolve(global.SAVEPATH || process.cwd()));
  const greenlockRootDir = ensureDirectory(path.join(resolvedDataRoot, 'greenlock'));
  const greenlockDir = ensureDirectory(path.join(greenlockRootDir, 'greenlock.d'));
  const greenlockPackageJsonPath = path.join(greenlockRootDir, 'package.json');
  if (!existsSync(greenlockPackageJsonPath)) {
    try {
      const minimalPackageJson = {
        name: packageMetadata.name || 'universal-framework-service',
        version: packageMetadata.version || '0.0.0'
      };
      writeFileSync(greenlockPackageJsonPath, JSON.stringify(minimalPackageJson, null, 2));
      logger.info('[WebServer] Created Greenlock package metadata', { path: greenlockPackageJsonPath });
    } catch (err) {
      logger.warn('[WebServer] Failed to write Greenlock package metadata', { error: err.message });
    }
  } else {
    logger.debug('[WebServer] Greenlock package metadata exists', { path: greenlockPackageJsonPath });
  }
  if (letsEncrypt?.Enabled === true && letsEncrypt?.Email && letsEncryptHosts.length > 0) {
    // Let's Encrypt SSL setup
    logger.info('[WebServer] Initializing LetsEncrypt', {
      packageRoot: greenlockRootDir,
      configDir: greenlockDir,
      email: letsEncrypt.Email,
      domains: letsEncryptHosts
    });

    // Check for existing ACME accounts (accounts live inside greenlock.d/, not the root)
    const accountsDir = path.join(greenlockDir, 'accounts');
    if (!existsSync(accountsDir)) {
      logger.warn('[WebServer] No existing ACME accounts found. A new Let\'s Encrypt account will be registered on first certificate order.');
    }

    // Seed greenlock config.json with proper site entries, defaults, and challenge config.
    // Without this, greenlock does not know which domains to manage and the ACME ordering
    // flow can hit undefined-challenges edge cases in @root/acme.
    const greenlockConfigPath = path.join(greenlockDir, 'config.json');
    try {
      let glConfig;
      try {
        glConfig = JSON.parse(readFileSync(greenlockConfigPath, 'utf8'));
      } catch (_e) {
        glConfig = {};
      }

      // Ensure defaults
      if (!glConfig.defaults) glConfig.defaults = {};
      glConfig.defaults.subscriberEmail = letsEncrypt.Email;
      glConfig.defaults.agreeToTerms = true;
      if (!glConfig.defaults.store) {
        glConfig.defaults.store = { module: 'greenlock-store-fs' };
      }
      if (!glConfig.defaults.challenges) {
        glConfig.defaults.challenges = {
          'http-01': { module: 'acme-http-01-standalone' }
        };
      }

      // Ensure sites (greenlock-manager-fs accepts both object and array formats)
      if (!glConfig.sites) glConfig.sites = {};
      if (Array.isArray(glConfig.sites)) {
        const sitesObj = {};
        glConfig.sites.forEach(s => { if (s.subject) sitesObj[s.subject] = s; });
        glConfig.sites = sitesObj;
      }

      const subject = letsEncryptHosts[0];
      if (!glConfig.sites[subject]) {
        glConfig.sites[subject] = {
          subject: subject,
          altnames: letsEncryptHosts.slice(0),
          renewAt: 1
        };
        logger.info('[WebServer] Adding site to Greenlock config', { subject, altnames: letsEncryptHosts });
      } else {
        // Update altnames in case the config changed
        glConfig.sites[subject].altnames = letsEncryptHosts.slice(0);
      }

      // Remove stale sites that are no longer in the user's LetsEncrypt config
      const letsEncryptSubjects = new Set(letsEncryptHosts);
      Object.keys(glConfig.sites).forEach(key => {
        if (!letsEncryptSubjects.has(key)) {
          logger.info('[WebServer] Removing stale site from Greenlock config', { subject: key });
          delete glConfig.sites[key];
        }
      });

      writeFileSync(greenlockConfigPath, JSON.stringify(glConfig, null, 2));
      logger.debug('[WebServer] Greenlock config.json written', { path: greenlockConfigPath });
    } catch (err) {
      logger.warn('[WebServer] Failed to seed Greenlock config', { error: err.message });
    }

    require("greenlock-express").init({
      packageRoot: greenlockRootDir,
      packageAgent,
      configDir: greenlockDir,
      subscriberEmail: letsEncrypt.Email,
      agreeToTerms: true,
      notify: function(type, object) {
        const details = typeof object === 'object' && object !== null ? object : { message: object };
        
        // Suppress expected errors caused by local health checks (Electron Tray) polling 'localhost'
        if (type === 'error' && details.code === 'INVALID_HOSTNAME' && (details.message || '').includes("'localhost'")) {
          logger.debug("[WebServer] Suppressed Greenlock error for localhost (local health check)", { code: details.code });
          return;
        }

        if (type === 'error') {
          logger.warn("[WebServer] Let's Encrypt error", {
            code: details.code,
            context: details.context,
            message: details.message || details.detail || details.reason,
            stack: details.stack,
            raw: details
          });
        } else {
          logger.info(`[WebServer] Let's Encrypt event: ${type}`, { details });
        }
      },
      maintainerEmail: letsEncrypt.Email,
      cluster: false
    }).ready(setupGreenlockServer);

    async function setupGreenlockServer(glx) {
      // Load fallback certificates for localhost/non-configured hostnames
      const fallbackCerts = await loadCertificates();
      const letsEncryptHostsSet = new Set(letsEncryptHosts.map(h => h.toLowerCase()));

      // greenlock's httpsServer() assigns its own SNICallback onto the secureOpts we pass
      // in, right before it calls https.createServer(). A setter captures that callback and
      // the getter hands Node a wrapper that answers localhost / non-LE names with the
      // fallback cert instead of greenlock's INVALID_HOSTNAME error (the Electron tray polls
      // https://localhost). The getter reads as undefined until greenlock has assigned, so
      // its "ignoring the given SNICallback" branch never fires. The previous approach called
      // setSecureContext({ SNICallback }) after construction, which Node ignores.
      const fallbackCtx = tls.createSecureContext({ key: fallbackCerts.key, cert: fallbackCerts.cert });
      let greenlockSNI = null;
      const secureOpts = { key: fallbackCerts.key, cert: fallbackCerts.cert };
      Object.defineProperty(secureOpts, 'SNICallback', {
        enumerable: true,
        configurable: true,
        set(fn) { greenlockSNI = fn; },
        get() {
          if (!greenlockSNI) return undefined;
          return (servername, cb) => {
            const hostname = (servername || '').toLowerCase();
            if (hostname === 'localhost' || hostname === '127.0.0.1' || !letsEncryptHostsSet.has(hostname)) return cb(null, fallbackCtx);
            return greenlockSNI(servername, cb);
          };
        }
      });

      const greenlockHttpsServer = glx.httpsServer(secureOpts, webapp);

      greenlockHttpsServer.listen(port, ip, function() {
        logger.info("[WebServer] Server started", { 
          address: greenlockHttpsServer.address().address, 
          port: greenlockHttpsServer.address().port, 
          ssl: "Let's Encrypt" 
        });
      });
      
      greenlockHttpsServer.on('error', (e) => onListenError('[WebServer] HTTPS server error', e));

      // Also listen on port 80 for ACME challenges
      const httpServer = glx.httpServer(function(req, res) {
        res.statusCode = 301;
        res.setHeader("Location", "https://" + req.headers.host + req.url);
        res.end("Insecure connections are not allowed. Redirecting...");
      });

      httpServer.listen(80, ip, function() {
        logger.info("[WebServer] HTTP redirect server started", { 
          address: httpServer.address().address, 
          port: 80, 
          purpose: "Let's Encrypt ACME challenges" 
        });
      });
      
      httpServer.on('error', (e) => onListenError('[WebServer] HTTP server error', e));
    }
  } else {
    const certificates = await loadCertificates();
    logger.info('[WebServer] Starting HTTPS server with bundled certificates', { port, address: ip || 'all IPv4 + IPv6 addresses' });
    const server = https.createServer(certificates, webapp)
      .listen(port, ip, function() {
        logger.info("[App] API Webservice started", { port, address: ip || 'all IPv4 + IPv6 addresses' });
      });
    server.on('error', (e) => onListenError('[WebServer] Server error', e));
  }
}

/**
 * Main application startup function
 * @param {boolean} isElectron - Whether the app is running in Electron environment
 */
function Start(isElectron = false) {
  logger.debug('[App] Start() called');
  logger.info(`[App] Starting Universal Framework Service v${global.APIVERSION}`, { 
    savePath: global.SAVEPATH,  
    isElectron,
    nodeVersion: process.version,
    platform: process.platform
  });

  // Setup clustering if enabled and not in Electron
  if (cluster.isMaster && totalCPUs > 1 && !isElectron) {
    logger.info("[App] Starting server in cluster mode", { workers: totalCPUs });
    
    // Indexes and the V1 data migration land before any worker listens (a V1 object read in the
    // gap would be saved back as defaults and orphan its data). A down DB is retried by CheckIndexes.
    CheckIndexes().catch(() => {}).then(() => {
      for (let i = 0; i < totalCPUs; i++) {
        cluster.fork();
      }
    });
    
    // Restart a crashed worker with exponential backoff (1 s -> 32 s, reset once a worker
    // listens again). The unconditional immediate re-fork turned a deterministic boot
    // failure into a CPU-pinning fork loop, and respawned workers the primary itself was
    // shutting down.
    let crashes = 0;
    cluster.on('listening', () => { crashes = 0; });
    cluster.on('exit', (worker, code, signal) => {
      if (worker.exitedAfterDisconnect || global.UF_SHUTTING_DOWN) return;
      const delay = Math.min(30000, 1000 * 2 ** Math.min(crashes++, 5));
      logger.warn("[App] Worker died, restarting", { workerId: worker.id, exitCode: code, signal, retryInMs: delay });
      setTimeout(() => cluster.fork(), delay);
    });

    // Check for updates and DB indexes in master process
    if (global.config?.CheckForNewVersion) {
      CheckRecentVersion();
    }
    // (indexes + V1 migration ran before the workers were forked)
    const { ensureAllKBIndexes: ensureKB, ensureAllEmbeddings: ensureEmb } = require('./models/kb');
    setTimeout(ensureKB, 2000);
    const { ensureModSettingsIndexes } = require('./models/modSettings');
    setTimeout(ensureModSettingsIndexes, 2500);
    setTimeout(async () => {
      try {
        const kbController = require('./controllers/kb');
        if (kbController.generateEmbeddings) {
          await ensureEmb(kbController.generateEmbeddings);
        }
      } catch (err) {
        (global.logger || console).warn('[KB] Could not run embedding check on startup', { error: err.message });
      }
    }, 5000);
  } else {
    // Single process mode (worker or single-CPU)
    // Indexes and the V1 data migration land before the first request is served (see cluster
    // branch); a down DB is retried by CheckIndexes while the service runs.
    const prepare = (totalCPUs <= 1 || isElectron) ? CheckIndexes().catch(() => {}) : Promise.resolve();
    prepare.then(() => startWebServer()).catch(err => {
      logger.error('[WebServer] Failed to start web server', { error: err.message, stack: err.stack });
    });

    // Run the one-time setup here when this is the ONLY process doing it: a
    // single-CPU headless install, OR Electron (which is always single-process,
    // regardless of core count). Without the isElectron clause, a multi-core
    // Electron install - the primary Windows deployment - skipped index/KB/
    // embedding creation entirely because the cluster-master branch never runs
    // in Electron and totalCPUs > 1 here.
    if (totalCPUs <= 1 || isElectron) {
      if (global.config?.CheckForNewVersion) {
        CheckRecentVersion();
      }
      const { ensureAllKBIndexes, ensureAllEmbeddings } = require('./models/kb');
      setTimeout(ensureAllKBIndexes, 2000);
      const { ensureModSettingsIndexes: ensureModSettingsIdx } = require('./models/modSettings');
      setTimeout(ensureModSettingsIdx, 2500);
      setTimeout(async () => {
        try {
          const kbController = require('./controllers/kb');
          if (kbController.generateEmbeddings) {
            await ensureAllEmbeddings(kbController.generateEmbeddings);
          }
        } catch (err) {
          (global.logger || console).warn('[KB] Could not run embedding check on startup', { error: err.message });
        }
      }, 5000);
    }
  }
}


Start(global.isElectron);