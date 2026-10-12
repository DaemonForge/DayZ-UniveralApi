#!/usr/bin/env node
/**
 * Headless entry point for Universal Framework Service
 * Used for Linux/non-GUI deployments via pkg
 */

const path = require('path');
const { readFileSync, existsSync, mkdirSync } = require('fs');

// Set global flags before loading app
global.isElectron = false;
// Absolute, with a trailing separator: consumers both path.join() it and concatenate it,
// and res.sendFile() (icons) rejects relative paths.
global.SAVEPATH = path.resolve(process.env.UF_SAVE_PATH || './') + path.sep;
global.APIVERSION = require('./package.json').version;
global.rootPath = __dirname;

// --------------- Config helper ---------------
function loadConfigSync() {
  const configPath = path.join(global.SAVEPATH, 'config.json');
  try {
    const configDir = path.dirname(configPath);
    if (!existsSync(configDir)) {
      mkdirSync(configDir, { recursive: true });
    }
    return JSON.parse(readFileSync(configPath, 'utf-8').replace(/^\uFEFF/, ''));
  } catch (err) {
    console.error('Error reading config:', err);
    return {};
  }
}

// --------------- Tunnel auto-start ---------------
let tunnelManager;

function startTunnelIfConfigured() {
  try {
    const cfg = loadConfigSync();
    if (cfg.Tunnel && cfg.Tunnel.enabled && cfg.Tunnel.token && cfg.Tunnel.autoStart) {
      tunnelManager = require('./tunnelManager');
      (global.logger || console).info('[Tunnel] Auto-starting cloudflared tunnel...');
      tunnelManager.start(cfg.Tunnel.token).catch(err => {
        (global.logger || console).error('[Tunnel] Auto-start failed:', err.message);
      });
      tunnelManager.startUpdateChecks();
    }
  } catch (err) {
    (global.logger || console).error('[Tunnel] Error checking tunnel config for auto-start:', err.message);
  }
}

// --------------- Proxy auto-renew ---------------
let proxyRenewInterval;

async function renewProxyToken() {
  const config = loadConfigSync();
  if (!config.Proxy || !config.Proxy.subdomain || !config.Proxy.token || !config.Proxy.autoRenew) {
    return;
  }
  const keepaliveUrl = 'https://ufapi.daemonforge.dev/keepalive';
  try {
    const res = await fetch(keepaliveUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subdomain: config.Proxy.subdomain, token: config.Proxy.token }),
      signal: AbortSignal.timeout(15000)
    });
    if (res.ok) {
      (global.logger || console).info('Proxy token renewed successfully.');
      // Re-read and patch only lastRenew: the copy read before the fetch may be stale, and a
      // config that lost its Proxy block in the meantime must not be rewritten from memory.
      const lastRenew = new Date().toISOString();
      const fresh = loadConfigSync();
      if (fresh.Proxy && fresh.Proxy.subdomain) {
        fresh.Proxy = { ...fresh.Proxy, lastRenew };
        require('./configLoader').writeConfigAtomic(fresh);
      }
      if (global.config && global.config.Proxy) global.config.Proxy.lastRenew = lastRenew;
    } else {
      const text = await res.text();
      (global.logger || console).error('Failed to renew proxy token: ' + text);
    }
  } catch (e) {
    (global.logger || console).error('Error renewing proxy token: ' + e.message);
  }
}

function startProxyAutoRenew() {
  renewProxyToken();
  proxyRenewInterval = setInterval(renewProxyToken, 24 * 60 * 60 * 1000);
}

// --------------- Graceful shutdown ---------------
let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return; // a second Ctrl-C while hooks run must not re-enter
  shuttingDown = true;
  global.UF_SHUTTING_DOWN = true; // tells the cluster primary not to respawn exiting workers
  const cluster = require('cluster');
  const isPrimary = cluster.isMaster || cluster.isPrimary;

  // Only the primary process logs the shutdown message to avoid 8x noise
  if (isPrimary) {
    console.log(`\nReceived ${signal}. Shutting down gracefully...`);
  }

  // Flush module state (entropy pool etc.) before the pool and the process go away.
  try {
    await require('./utils').runShutdownHooks();
  } catch (_) { /* hooks log their own failures */ }

  // Stop cloudflared tunnel & update checks (only set in primary)
  try {
    if (tunnelManager) {
      tunnelManager.stopUpdateChecks();
      tunnelManager.stop();
    }
  } catch (err) {
    (global.logger || console).warn('Error stopping tunnel on exit', { error: err.message });
  }

  // Stop proxy auto-renew interval (only set in primary)
  if (proxyRenewInterval) {
    clearInterval(proxyRenewInterval);
  }

  // Close the shared MongoDB connection pool (each worker process has its own)
  try {
    const { closeDb } = require('./models/db');
    await closeDb();
  } catch (_) { /* closing silently is fine for workers */ }

  process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// --------------- Start the application ---------------
require('./app');

// Start tunnel and proxy only in the master/primary process (not in cluster workers)
const cluster = require('cluster');
setTimeout(() => {
  if (cluster.isMaster || cluster.isPrimary) {
    startTunnelIfConfigured();
    startProxyAutoRenew();
  }
}, 3000);