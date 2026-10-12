// desktopHelpers.js
// Pure helpers for the Electron main process (main.js cannot be required outside Electron,
// so anything that needs an offline check lives here - see test-desktop.js).

// Nested config objects the Settings form edits one level deep.
const FORM_NESTED_KEYS = ['Discord', 'OpenAIApi', 'LetsEncypt', 'Proxy', 'Tunnel'];

/**
 * Overlay the Settings form's fields onto the config currently on disk.
 * The form only knows a subset of config.json (never AllowClientWrite, TrustProxyHeaders,
 * RequestLimit*, MaxBodySize, LogLevel, Translate, ElevenLabs, OpenAIApi.SkipCheck, ...),
 * so persisting the form object as the whole config reset or deleted those on every Save.
 * Top level and the nested objects above merge key by key; an undefined form value never
 * clobbers a stored one.
 */
function mergeConfigForm(current, form) {
  const cur = (current && typeof current === 'object') ? current : {};
  const merged = { ...cur };
  for (const [k, v] of Object.entries(form || {})) {
    if (v === undefined) continue;
    const nested = FORM_NESTED_KEYS.includes(k) && v && typeof v === 'object' && !Array.isArray(v);
    merged[k] = nested ? { ...(cur[k] && typeof cur[k] === 'object' ? cur[k] : {}), ...v } : v;
  }
  return merged;
}

/**
 * Host/port the first-run MongoDB check should probe for a configured DBServer URI.
 * Returns null for a remote (non-loopback) server, which needs no local install check.
 * The port comes from the URI: a local mongod on 27018 used to be probed on 27017 and the
 * operator got the "install MongoDB?" dialog on every launch.
 */
function mongoProbeTarget(dbServer) {
  if (typeof dbServer !== 'string' || !dbServer.trim()) return { host: '127.0.0.1', port: 27017 };
  let host = '', port = 27017;
  try {
    const u = new URL(dbServer.replace(/^mongodb(\+srv)?:/i, 'http:'));
    host = u.hostname;
    if (u.port) port = Number(u.port);
  } catch (_) {
    // Multi-host or otherwise unparsable URI: fall back to the old substring test.
    host = /localhost|127\.0\.0\.1/.test(dbServer) ? '127.0.0.1' : dbServer;
  }
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  return local ? { host: '127.0.0.1', port } : null;
}

module.exports = { mergeConfigForm, mongoProbeTarget, FORM_NESTED_KEYS };
