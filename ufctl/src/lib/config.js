/**
 * ufctl configuration
 *
 * Reads the SAME config.json used by the service binary.
 * On Linux this lives at /etc/ufserverservice/config.json
 * (with a symlink at /var/lib/ufserverservice/config.json).
 *
 * The CLI flags --config, --db-uri, --db-name can override
 * values at runtime; only `config auth add/remove` writes back.
 */

'use strict';

const fs   = require('fs');
const path = require('path');

// ──────────────────────────────────────────────────────
// Service config search paths (same order the service uses)
// ──────────────────────────────────────────────────────

const SEARCH_PATHS = [
    '/etc/ufserverservice/config.json',
    '/var/lib/ufserverservice/config.json',
];

/** Every location probed when no explicit path is given, in priority order. */
function searchPaths() {
    const paths = [];
    // The service itself reads $UF_SAVE_PATH/config.json (bin.js, install.sh unit file),
    // so a manual install that sets UF_SAVE_PATH must resolve to the same file.
    if (process.env.UF_SAVE_PATH) paths.push(path.join(process.env.UF_SAVE_PATH, 'config.json'));
    paths.push(...SEARCH_PATHS);
    // Dev fallback: cwd (running on Windows during development)
    paths.push(path.join(process.cwd(), 'config.json'));
    return paths;
}

/**
 * Find the service config.json.
 * Priority: --config flag → UF_CONFIG_PATH (documented) / UF_CONFIG (legacy) env
 *           → $UF_SAVE_PATH/config.json → well-known Linux paths → cwd.
 * An explicit path that does not exist throws; returns null when nothing was found.
 */
function findServiceConfig(flagPath) {
    const explicit = flagPath || process.env.UF_CONFIG_PATH || process.env.UF_CONFIG;
    if (explicit) {
        if (fs.existsSync(explicit)) return explicit;
        throw new Error(`Config file not found: ${explicit}`);
    }

    for (const p of searchPaths()) {
        try { if (fs.existsSync(p)) return p; } catch { /* skip */ }
    }
    return null;
}

/**
 * Load and parse the service config.json.
 * Returns the raw config object with DBServer, DB, OpenAIApi, ServerAuth, etc.
 */
function loadServiceConfig(flagPath) {
    const p = findServiceConfig(flagPath);
    if (!p) {
        throw new Error(
            'Service config.json not found.\n' +
            'Looked in:\n' +
            searchPaths().map(s => `  • ${s}`).join('\n') + '\n' +
            'Use --config <path>, or set UF_CONFIG_PATH or UF_SAVE_PATH like the service.'
        );
    }
    const raw = fs.readFileSync(p, 'utf-8');
    const cfg = JSON.parse(raw);
    cfg._configPath = p;
    return cfg;
}

/**
 * Save the config object back to disk.
 * Strips internal metadata (_configPath) before writing.
 */
function saveServiceConfig(cfg) {
    const p = cfg._configPath;
    if (!p) throw new Error('Cannot save: no _configPath on config object.');
    const toWrite = { ...cfg };
    delete toWrite._configPath;
    fs.writeFileSync(p, JSON.stringify(toWrite, null, 4), 'utf-8');
}

/**
 * Resolve the effective connection / config values.
 * CLI flags and UFCTL_* env vars override config.json values.
 *
 * Without a config.json there is NO default database or URL: the old silent
 * localhost:27017/DayZ fallback let `ufctl ... delete` succeed against the wrong (or an
 * empty) database while the running service never saw the change. resolveBackend()
 * turns the empty value into an error unless --db-uri / --url (UFCTL_DB_URI / UFCTL_URL)
 * was given explicitly.
 */
function resolveConnection(flags) {
    const cfgPath = findServiceConfig(flags?.config || null); // a missing explicit path throws
    const svcCfg  = cfgPath ? loadServiceConfig(cfgPath) : {}; // a malformed config.json throws too
    const found   = !!cfgPath;

    const dbUri  = flags?.dbUri  || process.env.UFCTL_DB_URI  || svcCfg.DBServer || (found ? 'mongodb://localhost:27017' : '');
    const dbName = flags?.dbName || process.env.UFCTL_DB_NAME || svcCfg.DB       || 'DayZ';

    // API mode
    const url = flags?.url || process.env.UFCTL_URL || (found ? `https://localhost:${svcCfg.Port || 443}` : '');
    const authKey = flags?.authKey || process.env.UFCTL_AUTH_KEY
        || (svcCfg.ServerAuth && svcCfg.ServerAuth.length > 0 ? svcCfg.ServerAuth[0] : '');
    const insecure = !!flags?.insecure || /^(1|true|yes)$/i.test(process.env.UFCTL_INSECURE || '');

    // Embedding provider: the same keys the service's aiClient.js reads
    const ai = svcCfg.OpenAIApi || {};
    const openai = {
        apiKey:         process.env.OPENAI_API_KEY || ai.ApiKey || '',
        baseURL:        ai.BaseURL || '',
        embeddingModel: ai.EmbeddingModel || '',
    };

    return {
        configPath: cfgPath,
        dbUri,
        dbName,
        url,
        authKey,
        insecure,
        openai,
        mode: flags?.mode || process.env.UFCTL_MODE || '',
        _svcCfg: svcCfg,
    };
}

module.exports = { findServiceConfig, loadServiceConfig, saveServiceConfig, resolveConnection };
