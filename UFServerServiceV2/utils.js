const { mkdirSync, existsSync } = require('fs');
const { createHash, randomInt } = require('crypto');
const RateLimit = require('express-rate-limit');
const { ipKeyGenerator } = RateLimit;
const path = require('path');

// Shutdown hooks: modules that must flush state on exit (trueRandom's entropy pool)
// register here and the ONE signal handler (bin.js / main.js) awaits them. Separate
// process.on('SIGTERM') handlers raced each other's process.exit().
const shutdownHooks = [];
function onShutdown(fn) { shutdownHooks.push(fn); }
async function runShutdownHooks() {
  for (const fn of shutdownHooks) {
    try { await fn(); } catch (e) { (global.logger || console).warn('Shutdown hook failed', { error: e.message }); }
  }
}

// Short, non-reversible identifier for a secret so logs can say WHICH key/token was used
// without ever containing it.
function keyFingerprint(secret) {
  // 64 bits: this doubles as the per-key message-queue identity, 32 bits could collide.
  return createHash('sha256').update(String(secret || '')).digest('hex').slice(0, 16);
}

/**
 * Resolves all promises in an object and maintains the key structure
 * @param {Object} object - Object containing promises as values
 * @returns {Promise<Object>} - Object with resolved promise values
 */
function promisedProperties(object) {
  let promisedProperties = [];
  const objectKeys = Object.keys(object);

  objectKeys.forEach((key) => promisedProperties.push(object[key]));

  return Promise.all(promisedProperties)
    .then((resolvedValues) => {
      return resolvedValues.reduce((resolvedObject, property, index) => {
        resolvedObject[objectKeys[index]] = property;
        return resolvedObject;
      }, object);
    });
}

/**
 * Sorts an array of objects by multiple properties
 * @param {Array<string>} props - Array of property names to sort by
 * @returns {Function} - Comparison function for Array.sort()
 */
function dynamicSortMultiple(props) {
  /*
   * save the arguments object as it will be overwritten
   * note that arguments object is an array-like object
   * consisting of the names of the properties to sort by
   */
  return function (obj1, obj2) {
    var i = 0, result = 0, numberOfProperties = props.length;
    /* try getting a different result from 0 (equal)
     * as long as we have extra properties to compare
     */
    while(result === 0 && i < numberOfProperties) {
      result = dynamicSort(props[i])(obj1, obj2);
      i++;
    }
    return result;
  }
}

/**
 * Creates a sorting function for a single property
 * @param {string} property - Property name to sort by (prefix with - for descending)
 * @returns {Function} - Comparison function for Array.sort()
 */
function dynamicSort(property) {
  var sortOrder = 1;
  if(property[0] === "-") {
    sortOrder = -1;
    property = property.substring(1);
  }
  return function (a,b) {
    /* next line works with strings and numbers, 
     * and you may want to customize it to your needs
     */
    var result = (a[property] < b[property]) ? -1 : (a[property] > b[property]) ? 1 : 0;
    return result * sortOrder;
  }
}

/**
 * Checks if a value is an Object
 * @param {*} a - Value to check
 * @returns {boolean} - True if value is an Object
 */
function isObject(a) {
  return (!!a) && (a.constructor === Object);
};

/**
 * Checks if a value is an Array
 * @param {*} a - Value to check
 * @returns {boolean} - True if value is an Array
 */
function isArray(a) {
  return (!!a) && (a.constructor === Array);
};

/**
 * Checks if an object is empty
 * @param {Object} obj - Object to check
 * @returns {boolean} - True if object is empty
 */
function isEmpty(obj){
  return (obj && Object.keys(obj).length === 0 && obj.constructor === Object)
}

/**
 * Generates a random authentication token
 * @returns {string} - Random 48 character authentication token
 */
function makeAuthToken() {
  let result           = '';
  let characters       = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-.!~';
  let charactersLength = characters.length;
  for ( let i = 0; i < 48; i++ ) {
    // CSPRNG: this token is the ServerAuth secret AND the JWT HMAC signing key
    // (auth/utils.js GetSigningAuth). randomInt gives a uniform, unpredictable
    // index with no modulo bias - never use Math.random() for a secret.
    result += characters.charAt(randomInt(charactersLength));
  }
  return result;
}

/**
 * Generates a unique object ID based on random characters and current timestamp
 * @returns {string} - URL-safe SHA-256 hashed object ID
 */
function makeObjectId() {
  let result           = '';
  let characters       = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-.~()*:@,;';
  let charactersLength = characters.length;
  for ( let i = 0; i < 16; i++ ) {
    result += characters.charAt(Math.floor(Math.random() * charactersLength));
  }
  let datetime = new Date();
  let date = datetime.toISOString()
  result += date;
  let SaveToken = createHash('sha256').update(result).digest('base64');
  // Making it URLSafe
  SaveToken = SaveToken.replace(/\+/g, '-'); 
  SaveToken = SaveToken.replace(/\//g, '_');
  SaveToken = SaveToken.replace(/=+$/, '');
  return SaveToken;
}

/**
 * Recursively sanitizes object property names by replacing special characters
 * @param {Object} obj - Object to sanitize
 * @returns {Object} - Object with sanitized property names
 */
function RemoveBadProperties(obj){
  let replace = /[\!\@\#\$\%\^\&\*\(\)\+\=\\\|\]\[\"\?\>\<\.\,\;\:\- ]/g;
  Object.keys(obj).forEach(function (k) {
    if (isObject(obj[k])) {
      obj[k] = RemoveBadProperties(obj[k]);
      return;
    }
    if (isArray(obj[k])){
      obj[k].forEach(j =>{
        if (isObject(j)){
          j = RemoveBadProperties(j);
        }
      });
    }
    let K = k.replace(replace, "_");
    if (K !== k){
      obj[K] = obj[k];
      delete obj[k];
    }
  })
  return obj;
}

/**
 * Compares two version strings
 * @param {string} v1 - First version
 * @param {string} v2 - Second version
 * @param {Object} options - Comparison options
 * @returns {number} - 1 if v1 > v2, -1 if v1 < v2, 0 if equal, NaN if invalid
 */
function versionCompare(v1, v2, options) {
  var lexicographical = options && options.lexicographical,
    zeroExtend = options && options.zeroExtend,
    v1parts = v1.split('.'),
    v2parts = v2.split('.');

  function isValidPart(x) {
    return (lexicographical ? /^\d+[A-Za-z]*$/ : /^\d+$/).test(x);
  }

  if (!v1parts.every(isValidPart) || !v2parts.every(isValidPart)) {
    return NaN;
  }

  if (zeroExtend) {
    while (v1parts.length < v2parts.length) v1parts.push("0");
    while (v2parts.length < v1parts.length) v2parts.push("0");
  }

  if (!lexicographical) {
    v1parts = v1parts.map(Number);
    v2parts = v2parts.map(Number);
  }

  for (var i = 0; i < v1parts.length; ++i) {
    if (v2parts.length == i) {
      return 1;
    }

    if (v1parts[i] == v2parts[i]) {
      continue;
    }
    else if (v1parts[i] > v2parts[i]) {
      return 1;
    }
    else {
      return -1;
    }
  }

  if (v1parts.length != v2parts.length) {
    return -1;
  }

  return 0;
}

/**
 * Creates database indexes for improved query performance
 * @returns {Promise<boolean>} - True if indexes were created successfully
 */
// Creates a unique index, degrading gracefully to a non-unique one when the
// collection already contains duplicates or a conflicting index of the same
// keys (from before uniqueness was enforced). This lets fresh installs get true
// uniqueness (which, with the upsert-based writes, prevents duplicate player /
// object documents under concurrent cluster writes) without breaking index
// creation on legacy databases.
// True when at least two documents (matching `filter`, e.g. a partial index expression) share
// the same values for the index keys.
async function hasDuplicates(collection, keys, filter) {
  // positional names: a dotted field (Discord.id) is not a legal $group key
  const groupId = Object.fromEntries(Object.keys(keys).map((f, i) => [`k${i}`, `$${f}`]));
  const pipeline = [];
  if (filter) pipeline.push({ $match: filter });
  pipeline.push({ $group: { _id: groupId, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }, { $limit: 1 });
  return (await collection.aggregate(pipeline, { allowDiskUse: true }).toArray()).length > 0;
}

async function findIndexByKeys(collection, keys) {
  let existing;
  try { existing = await collection.indexes(); } catch (_) { return null; } // collection does not exist yet
  const want = JSON.stringify(keys);
  return existing.find((ix) => JSON.stringify(ix.key) === want) || null;
}

// Collapse documents that share the same values for `fields`, keeping the one `prefer`
// sorts first. Used to clear duplicates that block a unique index on legacy data.
async function dedupeByKeys(collection, fields, prefer) {
  const groupId = Object.fromEntries(fields.map((f, i) => [`k${i}`, `$${f}`]));
  const groups = await collection.aggregate([
    { $group: { _id: groupId, docs: { $push: '$$ROOT' }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } }
  ], { allowDiskUse: true }).toArray();
  let removed = 0;
  for (const g of groups) {
    g.docs.sort(prefer);
    const { deletedCount } = await collection.deleteMany({ _id: { $in: g.docs.slice(1).map((d) => d._id) } });
    removed += deletedCount;
  }
  return removed;
}

// options: any createIndex option (partialFilterExpression ...) plus onDuplicates(collection)
// -> number removed, invoked when duplicate rows block the unique index.
async function ensureUniqueIndex(collection, keys, label, options = {}) {
  const { onDuplicates, ...indexOpts } = options;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await collection.createIndex(keys, { ...indexOpts, unique: true });
      return true;
    } catch (e) {
      lastError = e;
      if ((e.code === 85 || e.code === 86) && attempt === 0) {
        // Same keys, different options: an older release built it non-unique. Drop and retry.
        const old = await findIndexByKeys(collection, keys);
        if (!old) break;
        if (!onDuplicates && await hasDuplicates(collection, keys, indexOpts.partialFilterExpression)) {
          // Legacy duplicates would make the unique build fail right after the drop: two full
          // index builds on EVERY boot. Keep the existing non-unique index and say so.
          global.logger.warn(`Could not create UNIQUE index on ${label}: the collection contains duplicate keys. Keeping the existing non-unique index; de-duplicate the collection, then restart.`);
          return false;
        }
        try { await collection.dropIndex(old.name); continue; } catch (dropErr) { lastError = dropErr; break; }
      }
      if (e.code === 11000 && onDuplicates && attempt < 2) {
        try {
          const removed = await onDuplicates(collection);
          global.logger.warn(`Removed ${removed} duplicate ${label} document(s) so the unique index can be built`);
          continue;
        } catch (dedupeErr) { lastError = dedupeErr; break; }
      }
      break;
    }
  }
  global.logger.warn(`Could not create UNIQUE index on ${label}; falling back to a non-unique index. To enforce uniqueness, de-duplicate the collection (and drop the existing index), then restart.`, { error: lastError && lastError.message });
  try {
    await collection.createIndex(keys, indexOpts);
  } catch (e2) {
    global.logger.debug(`Non-unique index on ${label} already present or unavailable`, { error: e2.message });
  }
  return false;
}

// Keep the single-field index on `field` in the state the retention setting asks for:
// days > 0 -> TTL index (collMod when the value changes, no rebuild), 0 -> plain index.
// The TTL indexes this service creates carry this name. A TTL an operator made by hand (any other
// name) is left alone while the matching *RetentionDays is 0; a value above 0 still wins.
const RETENTION_INDEX_NAME = 'uf_retention';
async function ensureRetentionIndex(db, collectionName, field, retentionDays) {
  const collection = db.collection(collectionName);
  const keys = { [field]: 1 };
  const wantSecs = retentionDays > 0 ? Math.floor(retentionDays * 86400) : null;
  const existing = await findIndexByKeys(collection, keys);
  const haveSecs = existing && typeof existing.expireAfterSeconds === 'number' ? existing.expireAfterSeconds : null;
  if (existing && haveSecs === wantSecs) return;
  if (existing && haveSecs !== null && wantSecs === null && existing.name !== RETENTION_INDEX_NAME) {
    global.logger.info(`Keeping the hand-made auto-delete index on ${collectionName}.${field} (retention setting is 0)`, { index: existing.name });
    return;
  }
  if (existing && haveSecs !== null && wantSecs !== null) {
    await db.command({ collMod: collectionName, index: { name: existing.name, expireAfterSeconds: wantSecs } });
    return;
  }
  if (existing) await collection.dropIndex(existing.name);
  await collection.createIndex(keys, wantSecs !== null ? { expireAfterSeconds: wantSecs, name: RETENTION_INDEX_NAME } : {});
}

// Runs on EVERY boot: createIndex is idempotent and cheap once the index exists. The old
// code ran once, then persisted CreateIndexes=false into config.json, so any index added
// by a later release (or one that failed on that single boot) was never created. Each
// index is attempted independently so one failure cannot block the rest.
async function EnsureIndexes({ indexes = true } = {}) {
  const { getMaintenanceDb } = require('./models/db'); // lazy: models/db requires this module
  let db;
  try {
    db = await getMaintenanceDb();
  } catch (e) {
    global.logger.warn('Index creation skipped: database unavailable', { error: e.message });
    return false;
  }
  const cfg = global.config || {};
  const steps = [
    // V1 (DayZWebService) stored object bodies under "Data"; V2 reads and writes "data".
    // Without this every V1 object looks missing to V2 and the mod saves its defaults over it.
    ['Objects V1 field migration', async () => {
      const r = await db.collection('Objects').updateMany(
        { Data: { $exists: true }, data: { $exists: false } },
        [{ $set: { data: '$Data' } }, { $unset: 'Data' }]);
      if (r.modifiedCount > 0) global.logger.info(`Migrated ${r.modifiedCount} V1 object document(s) to the V2 field layout`);
    }],
    ['Players.GUID', () => ensureUniqueIndex(db.collection('Players'), { GUID: 1 }, 'Players.GUID')],
    ['Players.{GUID,AUTH}', () => db.collection('Players').createIndex({ GUID: 1, AUTH: 1 })],
    // Discord link lookups (/Discord/:id, CheckRole) scanned the whole collection. Partial so
    // the (majority of) unlinked players do not collide on a missing value.
    ['Players.Discord.id', () => ensureUniqueIndex(db.collection('Players'), { 'Discord.id': 1 }, 'Players.Discord.id',
      { partialFilterExpression: { 'Discord.id': { $type: 'string' } } })],
    ['Objects.{ObjectId,Mod}', () => ensureUniqueIndex(db.collection('Objects'), { ObjectId: 1, Mod: 1 }, 'Objects.{ObjectId,Mod}')],
    // Unique so concurrent first-saves for a new mod can't create duplicate Global docs
    // (the Save path is check-then-insert).
    ['Globals.Mod', () => ensureUniqueIndex(db.collection('Globals'), { Mod: 1 }, 'Globals.Mod')],
    // Message pages sort on (createdAt, _id); the old 3-key index left the _id tiebreak to an
    // in-memory sort. Replace it.
    ['Messages.{Mod,Queue,createdAt,_id}', async () => {
      const col = db.collection('Messages');
      const legacy = await findIndexByKeys(col, { Mod: 1, Queue: 1, createdAt: 1 });
      await col.createIndex({ Mod: 1, Queue: 1, createdAt: 1, _id: 1 });
      if (legacy) await col.dropIndex(legacy.name);
    }],
    ['Messages retention', () => ensureRetentionIndex(db, 'Messages', 'createdAt', cfg.MessageRetentionDays || 0)],
    ['PlayerMessagesStatus.{Mod,Queue,playerGuid}', () => ensureUniqueIndex(db.collection('PlayerMessagesStatus'),
      { Mod: 1, Queue: 1, playerGuid: 1 }, 'PlayerMessagesStatus.{Mod,Queue,playerGuid}', {
        onDuplicates: (col) => dedupeByKeys(col, ['Mod', 'Queue', 'playerGuid'], (a, b) => new Date(b.lastRead || 0) - new Date(a.lastRead || 0))
      })],
    ['MessagesMeta.{Mod,Queue}', () => ensureUniqueIndex(db.collection('MessagesMeta'), { Mod: 1, Queue: 1 }, 'MessagesMeta.{Mod,Queue}', {
      onDuplicates: (col) => dedupeByKeys(col, ['Mod', 'Queue'], (a, b) => String(b._id).localeCompare(String(a._id)))
    })],
    // AI collections: Mod for per-mod purge (models/modData.js), ids for every chat lookup.
    ['Chats.Mod', () => db.collection('Chats').createIndex({ Mod: 1 })],
    ['Chats.ChatId', () => db.collection('Chats').createIndex({ ChatId: 1 })],
    ['Chats.Messages.MessageId', () => db.collection('Chats').createIndex({ 'Messages.MessageId': 1 })],
    ['ChatSummaries.Mod', () => db.collection('ChatSummaries').createIndex({ Mod: 1 })],
    ['ChatSummaries.SummaryId', () => db.collection('ChatSummaries').createIndex({ SummaryId: 1 })],
    ['Threads.Mod', () => db.collection('Threads').createIndex({ Mod: 1 })],
    // Only one summary may be in flight per chat: the partial unique index makes the
    // createChatSummary insert atomic under concurrent Summarize calls. Pending records
    // older than 5 min are retired first; younger duplicates are retired too when they
    // block the index (nothing is legitimately in flight across a boot).
    ['ChatSummaries pending slot', async () => {
      const col = db.collection('ChatSummaries');
      const retire = { $set: { Status: 'Error', Summary: 'Timed out' } };
      await col.updateMany({ Status: 'Pending', createdAt: { $lte: new Date(Date.now() - 5 * 60 * 1000) } }, retire);
      await ensureUniqueIndex(col, { ChatId: 1 }, 'ChatSummaries.ChatId(Pending)', {
        partialFilterExpression: { Status: 'Pending' },
        onDuplicates: async (c) => (await c.updateMany({ Status: 'Pending' }, retire)).modifiedCount
      });
    }],
    ['Chats retention', () => ensureRetentionIndex(db, 'Chats', 'lastUpdated', cfg.ChatRetentionDays || 0)],
    ['ChatSummaries retention', () => ensureRetentionIndex(db, 'ChatSummaries', 'createdAt', cfg.ChatRetentionDays || 0)],
    ['Logs retention', () => ensureRetentionIndex(db, 'Logs', 'LoggedDateTime', cfg.LogRetentionDays === undefined ? 30 : cfg.LogRetentionDays)],
    // TTS job records (base64 MP4 payloads) are polled for minutes, never for days.
    ['ttsJobs retention', () => ensureRetentionIndex(db, 'ttsJobs', 'createdAt', 1)],
  ];
  let failed = 0;
  // SkipIndexCreation skips indexes, never the one-time V1 data migration.
  const toRun = indexes ? steps : steps.filter(([label]) => label === 'Objects V1 field migration');
  for (const [label, run] of toRun) {
    try {
      await run();
    } catch (e) {
      failed++;
      global.logger.warn(`Failed to create index ${label}`, { error: e.message });
    }
  }
  if (failed === 0) global.logger.info(indexes ? 'Database indexes verified' : 'Legacy data migration verified');
  else global.logger.warn(`Database indexes verified with ${failed} failure(s)`);
  return failed === 0;
}

/**
 * Verifies the indexes on boot unless the operator opted out.
 */
let indexRetry = null;
async function CheckIndexes() {
  const skip = Boolean(global.config && global.config.SkipIndexCreation);
  if (skip) global.logger.info('Index creation skipped (SkipIndexCreation is set) - only the V1 data migration runs');
  const ok = await EnsureIndexes({ indexes: !skip });
  if (ok === false && !indexRetry) {
    // MongoDB not up yet (it often starts slower than the service): keep trying every 30 s.
    indexRetry = setTimeout(() => { indexRetry = null; CheckIndexes(); }, 30000);
    indexRetry.unref();
  }
}

/**
 * Checks the latest version from GitHub and logs relevant version information
 */
async function CheckRecentVersion() {
  try {
    const data = await fetch("https://api.github.com/repos/daemonforge/DayZ-UniveralApi/releases").then(response => response.json()).catch(e => global.logger.warn('Failed to fetch releases', { error: e }));
    if (data[0] !== undefined && data[0].tag_name !== undefined) {
      global.STABLEVERSION = data[0].tag_name;
      global.NEWVERSIONDOWNLOAD = data[0].html_url;
    }
    let vc = versionCompare(global.APIVERSION, global.STABLEVERSION);
    if (global.STABLEVERSION === "0.0.0") {
      global.logger.warn('Could not check for the current stable version');
    } else if (vc > 0) {
      global.logger.warn('You are running an unpublished version, it may not work as expected', { installedVersion: global.APIVERSION, stableVersion: global.STABLEVERSION });
    } else if (vc < 0) {
      global.logger.warn('Your API is currently out of date', { installedVersion: global.APIVERSION, stableVersion: global.STABLEVERSION, downloadLink: global.NEWVERSIONDOWNLOAD });
    } else {
      global.logger.info('API is currently running the most recent stable version', { version: global.APIVERSION });
    }
  } catch (err) {
    global.logger.warn('Could not check for the current stable version', { error: err });
  }
}

/**
 * Normalizes a Steam ID to a GUID format
 * @param {string} idorguid - ID or GUID to normalize
 * @returns {string} - Normalized GUID
 */
function NormalizeToGUID(idorguid) {
  // Guard against non-string input (undefined/null params) so callers that pass
  // req.params/body values straight in don't throw on .match below.
  if (typeof idorguid !== 'string') {
    return idorguid;
  }
  if (idorguid.match(/[1-9][0-9]{16}/g)) {
    idorguid = createHash('sha256').update(idorguid).digest('base64');
    idorguid = idorguid.replace(/\+/g, '-');
    idorguid = idorguid.replace(/\//g, '_');
  }
  return idorguid;
}

/**
 * Normalizes an allowlist of player identifiers: drops non-string/empty entries
 * and converts SteamID64s to DayZ GUIDs. Non-array input yields an empty list.
 * @param {*} list - Array of GUIDs/SteamID64s (or anything else).
 * @returns {string[]} Normalized GUIDs.
 */
function normalizeGuidList(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(id => typeof id === 'string' && id !== '').map(NormalizeToGUID);
}

// ---- Secure Objects access control ----
// Stored object envelopes may carry AllowedPlayers (normalized GUIDs) and
// AccessRules evaluated against the requester's Players document.
// AccessRules is stored as an array of groups { Rules: [...] } where ANY group
// whose rules all pass grants access (OR of ANDs); flat wire input is
// canonicalized into a single group at write time (see parseAccessBody).
// Server-auth requests bypass these checks entirely.

const ACCESS_RULE_OPS = ["=", "!=", ">", ">=", "<", "<=", "in", "notin", "contains", "notcontains", "exists"];

// Word aliases accepted anywhere an op is written ("EQUAL" -> "=", "NOTIN" -> "notin", ...)
const ACCESS_RULE_OP_ALIASES = {
  "equal": "=", "eq": "=", "==": "=",
  "notequal": "!=", "ne": "!=", "neq": "!=",
  "gt": ">", "gte": ">=", "lt": "<", "lte": "<=",
  "nin": "notin"
};

/**
 * Normalizes an op (case-insensitive, aliases resolved) to its canonical form.
 * @param {string} op
 * @returns {string} Canonical op, or "" when unknown.
 */
function normalizeRuleOp(op) {
  if (typeof op !== 'string') return "";
  const low = op.toLowerCase().trim();
  const mapped = ACCESS_RULE_OP_ALIASES[low] || low;
  return ACCESS_RULE_OPS.includes(mapped) ? mapped : "";
}

/**
 * Validates an access rule's shape.
 * @param {Object} rule - { Mod, Field, Op, Value }
 * @returns {boolean}
 */
function validAccessRule(rule) {
  return !!rule && typeof rule === 'object'
    && typeof rule.Mod === 'string' && rule.Mod !== ''
    && typeof rule.Field === 'string' && rule.Field !== ''
    && normalizeRuleOp(rule.Op) !== '';
}

function getByPath(obj, path) {
  return String(path).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

// Equality used by =, !=, in, notin, contains, notcontains: numeric when both
// sides are numeric (DayZ stores booleans as 0/1), otherwise string comparison.
function valueEquals(actual, expected) {
  const a = Number(actual);
  const e = Number(expected);
  const numeric = actual !== undefined && actual !== null && actual !== ''
    && String(expected).trim() !== '' && !isNaN(a) && !isNaN(e);
  return numeric ? a === e : String(actual) === String(expected);
}

// "in"/"notin" values are comma-separated lists: "Traders,Medics" or "1,2,3"
function splitList(value) {
  return String(value).split(',').map(v => v.trim()).filter(v => v !== '');
}

/**
 * Evaluates one access rule against a player's document from the Players collection.
 * Rules reference the player's per-mod data: Field is a dot path inside playerDoc[Mod].
 *
 * Ops: =, !=, >, >=, <, <= (numeric), in, notin (comma-separated list),
 * contains, notcontains (array membership), exists (field is present).
 * Word aliases (EQUAL, NOTIN, GTE, ...) are accepted case-insensitively.
 *
 * Missing player data fails positive ops (fail closed); negative ops
 * (!=, notin, notcontains) pass on missing data - combine with "exists"
 * to require the field to be present.
 * @param {Object} rule - { Mod, Field, Op, Value }
 * @param {Object|null} playerDoc - Full document from the Players collection.
 * @returns {boolean}
 */
function ruleMatches(rule, playerDoc) {
  if (!validAccessRule(rule)) return false;
  const op = normalizeRuleOp(rule.Op);
  const actual = getByPath((playerDoc || {})[rule.Mod] || {}, rule.Field);
  // Same coercion rule as valueEquals: numeric only when both sides are real numbers
  const a = Number(actual);
  const e = Number(rule.Value);
  const numeric = actual !== undefined && actual !== null && actual !== ''
    && String(rule.Value).trim() !== '' && !isNaN(a) && !isNaN(e);
  switch (op) {
    case "=": return valueEquals(actual, rule.Value);
    case "!=": return !valueEquals(actual, rule.Value);
    case "in": return splitList(rule.Value).some(v => valueEquals(actual, v));
    case "notin": return !splitList(rule.Value).some(v => valueEquals(actual, v));
    case "contains": return Array.isArray(actual) && actual.some(item => valueEquals(item, rule.Value));
    case "notcontains": return !Array.isArray(actual) || !actual.some(item => valueEquals(item, rule.Value));
    case "exists": return actual !== undefined && actual !== null;
    case ">": return numeric && a > e;
    case ">=": return numeric && a >= e;
    case "<": return numeric && a < e;
    case "<=": return numeric && a <= e;
  }
  return false;
}

/**
 * Evaluates a stored AccessRules value: [{ Rules: [rule, rule] }, { Rules: [rule] }].
 * ANY group whose rules ALL pass grants access (OR of ANDs). Empty groups never
 * grant. Storage is always this grouped shape - parseAccessBody canonicalizes
 * flat wire input into a single group - so anything else (e.g. hand-edited
 * plain rules) fails closed.
 * @param {Array} rules - AccessRules from the object envelope.
 * @param {Object|null} playerDoc - The requester's Players document.
 * @returns {boolean}
 */
function accessRulesPass(rules, playerDoc) {
  if (!Array.isArray(rules)) return false;
  return rules.some(g => g && Array.isArray(g.Rules) && g.Rules.length > 0 && g.Rules.every(r => ruleMatches(r, playerDoc)));
}

/**
 * Full access decision for a stored object envelope. Granted when the object is
 * public (no allowlist, no rules), when the GUID is on the allowlist, or when
 * the access rules pass against the player's saved data (see accessRulesPass).
 * @param {Object} doc - Object envelope (may carry AllowedPlayers/AccessRules).
 * @param {string} guid - Requesting player's normalized GUID.
 * @param {Object|null} playerDoc - The player's Players document (only needed when rules exist).
 * @returns {boolean}
 */
function accessGrants(doc, guid, playerDoc) {
  const list = (doc && doc.AllowedPlayers) || [];
  const rules = (doc && doc.AccessRules) || [];
  if (list.length === 0 && rules.length === 0) return true;
  if (guid && list.includes(guid)) return true;
  return accessRulesPass(rules, playerDoc);
}

/**
 * Express middleware to extract and validate authentication keys from requests
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 * @param {Function} next - Express next function
 */
function ExtractAuthKey(req, res, next) {
  let contentType = req.headers['content-type'] || "application/json";
  if (`${contentType}`.match(/^(text\/|application\/|multipart\/|audio\/|image\/|video\/)/gi)) {
    req.headers['auth-key'] = req.headers['auth-key'] || '';
  } else {
    req.headers['auth-key'] = req.headers['auth-key'] || req.headers['content-type'] || '';
    req.headers['content-type'] = 'application/json';
  }
  if (global.config.debug !== undefined && global.config.debug === 1) {
    global.logger.debug('Request received', { url: req.url });
  }
  if (global.config.debug !== undefined && global.config.debug === 2) {
    // Fingerprint only: a debug log level must never make the server key or a player JWT recoverable from log files.
    global.logger.debug('Request received with auth key', { url: req.url, authKey: keyFingerprint(req.headers['auth-key']) });
  }
  next();
}

// Node reports IPv4 peers on a dual-stack listener as "::ffff:1.2.3.4"; the whitelist is
// written as "1.2.3.4".
function normalizeIp(ip) {
  if (typeof ip !== 'string') return ip || '';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

// Peers whose forwarding headers are believed: loopback and private ranges (a local cloudflared,
// nginx or docker proxy) plus config.TrustedProxies (IPs, CIDRs or hostnames; the hosted proxy is
// added automatically in Proxy mode). Anything else on the internet can write X-Forwarded-For.
const netMod = require('net');
const dnsMod = require('dns');
let trustedPeers = null, trustedPeersCfg = null, trustedPeersBuiltAt = 0;
function buildTrustedPeers(cfg) {
  const bl = new netMod.BlockList();
  bl.addSubnet('127.0.0.0', 8, 'ipv4'); bl.addAddress('::1', 'ipv6');
  bl.addSubnet('10.0.0.0', 8, 'ipv4'); bl.addSubnet('172.16.0.0', 12, 'ipv4'); bl.addSubnet('192.168.0.0', 16, 'ipv4');
  bl.addSubnet('fc00::', 7, 'ipv6');
  const extra = Array.isArray(cfg.TrustedProxies) ? [...cfg.TrustedProxies] : [];
  if (cfg.Proxy && cfg.Proxy.subdomain) extra.push('ufapi.daemonforge.dev');
  for (const entry of extra) {
    const [addr, bits] = String(entry).split('/');
    const fam = (a) => (netMod.isIPv6(a) ? 'ipv6' : 'ipv4');
    if (netMod.isIP(addr)) {
      if (bits) bl.addSubnet(addr, Number(bits), fam(addr)); else bl.addAddress(addr, fam(addr));
    } else {
      dnsMod.lookup(addr, { all: true }, (err, addrs) => { if (!err) for (const a of addrs) bl.addAddress(a.address, a.family === 6 ? 'ipv6' : 'ipv4'); });
    }
  }
  return bl;
}
function isTrustedPeer(ip, cfg) {
  if (!trustedPeers || trustedPeersCfg !== cfg || Date.now() - trustedPeersBuiltAt > 600000) {
    trustedPeers = buildTrustedPeers(cfg); trustedPeersCfg = cfg; trustedPeersBuiltAt = Date.now();
  }
  return netMod.isIP(ip) ? trustedPeers.check(ip, netMod.isIPv6(ip) ? 'ipv6' : 'ipv4') : false;
}

/**
 * Resolves the client IP for rate-limiting / whitelisting / the sign-up geo gate.
 *
 * Forwarding headers are honored only when the operator asked for it (TrustProxyHeaders, or the
 * built-in Tunnel which always sits on loopback) AND the direct peer is a trusted proxy; the
 * RIGHT-most X-Forwarded-For entry is the one that proxy appended, everything left of it is
 * client-supplied. CF-Connecting-IP is a fallback for the same trusted peers.
 * @param {Object} req - Express request object
 * @returns {string} - The client IP
 */
function getClientIp(req) {
  const peer = normalizeIp(req.socket?.remoteAddress || req.ip);
  const cfg = global.config || {};
  if ((cfg.TrustProxyHeaders || (cfg.Tunnel && cfg.Tunnel.enabled)) && isTrustedPeer(peer, cfg)) {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) {
      const parts = String(fwd).split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length) return normalizeIp(parts[parts.length - 1]);
    }
    const cf = req.headers['cf-connecting-ip'];
    if (cf) return normalizeIp(String(cf).trim());
  }
  return peer;
}

/**
 * Worker processes the service actually runs. Every worker would run its own Let's Encrypt
 * renewal (duplicate certificates, rate-limited by Let's Encrypt) and its own Discord gateway
 * session on the one bot token, so either feature pins the service to a single process.
 * ponytail: single process; a primary-owned ACME manager + bot with IPC if multi-core matters.
 * @returns {number}
 */
function effectiveWorkerCount(cfg = global.config || {}) {
  const wanted = cfg.cpuCount || 1;
  const pinned = (cfg.LetsEncypt && cfg.LetsEncypt.Enabled) || (cfg.Discord && cfg.Discord.Bot_Token);
  return wanted > 1 && pinned ? 1 : wanted;
}

// express-rate-limit's ipKeyGenerator buckets IPv6 clients by /56 so one host cannot rotate
// through its 2^64 addresses to dodge the limiter.
function rateLimitKey(req) {
  return ipKeyGenerator(getClientIp(req) || 'unknown');
}

function isRateLimitWhitelisted(req) {
  const whitelist = global.config && global.config.RateLimitWhiteList;
  if (!isArray(whitelist) || whitelist.length === 0) return false;
  const ip = getClientIp(req);
  return Boolean(ip) && whitelist.includes(ip);
}

// MongoDB operators that execute server-side JavaScript. Legitimate mod queries
// never need these; $where in particular can run arbitrary JS on the database
// and bypasses the per-mod field prefixing applied by the query layer.
const DANGEROUS_QUERY_OPERATORS = new Set(['$where', '$function', '$accumulator']);

/**
 * Scans a parsed query/orderBy object for MongoDB operators that execute server-side
 * JavaScript, returning the offending operator name or null. Walks with an explicit
 * stack and no depth cap: the old recursive version stopped at depth 100 and reported
 * "clean", so a $where nested 101 levels deep was passed straight to MongoDB. Ordinary
 * operators ($or, $gt, $in, $regex, $expr, ...) are left untouched.
 * @param {*} value - The parsed query value.
 * @returns {string|null} The disallowed operator, or null if the query is clean.
 */
function findDangerousQueryOperator(value) {
  const stack = [value];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== 'object') continue;
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
      continue;
    }
    for (const key of Object.keys(cur)) {
      if (DANGEROUS_QUERY_OPERATORS.has(key)) return key;
      stack.push(cur[key]);
    }
  }
  return null;
}

/**
 * Escapes special characters in a string for use in regular expressions
 * @param {string} value - String to clean
 * @returns {string} - Escaped string safe for RegEx
 */
function CleanRegEx(value) {
  return value.replace(/[-[\]{}()*+!<=:?.\/\\^$|#\s,]/g, '\\$&');
}

/**
 * Creates a rate limiter middleware for Express
 * @param {number} limitRate - Maximum number of requests allowed
 * @param {number} seconds - Time window in seconds
 * @returns {Function} - Express middleware for rate limiting
 */
function GenerateLimiter(limitRate, seconds) {
  let Seconds = seconds || 10;
  let LimitRate = limitRate || 300;
  return RateLimit({
    windowMs: Seconds * 1000,
    limit: LimitRate,
    message: { Status: "Error", Error: "RateLimited" }, // an object is sent as application/json
    standardHeaders: 'draft-7',
    keyGenerator: rateLimitKey,
    handler: (request, response, next, options) => {
      if (request.rateLimit.used === request.rateLimit.limit + 1) {
        global.logger.warn('RateLimit reached - possible DDoS attack or need to increase request limit', { ip: getClientIp(request) });
      }
      response.status(options.statusCode).send(options.message);
    },
    skip: isRateLimitWhitelisted
  });
}

// Builds the MongoDB update for the mod's Update(element, operation, value) call. The
// operation names are the UpdateOpts constants on the mod side (set | pull | push | unset
// | mul | rename | pullAll). Throws on anything else - callers already map a throw to a
// Status "Error" response - instead of silently running an unknown operation as $set
// (a typo'd "pul" used to OVERWRITE the array it meant to pull from).
function buildUpdateDoc(mod, element, operation, value) {
  if (typeof element !== 'string' || element === '') throw new Error('element must be a non-empty field name');
  const fieldName = `${mod}.${element}`;
  const updateObj = { [fieldName]: value };
  // Matched case-insensitively ("Set", "PUSH" from older mods); absent means set.
  const op = (operation === undefined || operation === null || operation === '') ? 'set' : String(operation).toLowerCase();
  switch (op) {
      case "set":
          return { $set: updateObj };
      case "pull":
          return { $pull: updateObj };
      case "push":
          return { $push: updateObj };
      case "unset":
          return { $unset: updateObj };
      case "mul":
          return { $mul: updateObj };
      case "rename":
          if ((typeof value !== 'string' && typeof value !== 'number') || value === '') throw new Error('rename target must be a field name');
          return { $rename: { [fieldName]: `${mod}.${value}` } }; // keep the renamed field inside the mod/data namespace, or Load never sees it again
      case "pullall":
          // The mod documents pullAll as "empty an array"; MongoDB's $pullAll needs an array of
          // values to remove. Honor both: a non-empty array removes those values, anything else empties the field.
          return Array.isArray(value) && value.length > 0 ? { $pullAll: updateObj } : { $set: { [fieldName]: [] } };
      default:
          throw new Error(`Unknown update operation "${operation}"`);
  }
}
function processValue(value) {
  // Preserve the caller's JSON type. This used to coerce any numeric-looking
  // string to a Number (`Number(value)`), which silently corrupted string fields
  // whose value happens to be all digits - Discord role IDs, ConfigVersion,
  // numeric GUIDs - turning e.g. "123456789" into the number 123456789 in Mongo.
  // Enforce's typed deserializer then can't read a JSON number back into a
  // `string` field ("Cannot convert to string"), so the ENTIRE config document
  // fails to load and every feature depending on it (humanity, leaderboards,
  // toasts, block rules...) breaks. Value now arrives decoded by parseWire (the documented
  // JSON-literal contract), so string fields must be sent JSON-quoted by the mod; unsafe
  // integers (snowflakes, role ids) stay strings.
  return value;
}
/**
 * Wraps the provided logger so that every log message is prefixed with "[mod.functionName]".
 *
 * @param {object} logger - The original logger object.
 * @param {string} prefix - The mod identifier.
 * @returns {object} A wrapped logger that prepends the prefix.
 */
function createLogger(logger, prefix) {
  return {
    info: (...args) => logger.info(`[${prefix}] ${args.shift()}`, ...args),
    error: (...args) => logger.error(`[${prefix}] ${args.shift()}`, ...args),
    warn: (...args) => logger.warn(`[${prefix}] ${args.shift()}`, ...args),
    debug: (...args) => logger.debug(`[${prefix}] ${args.shift()}`, ...args)
  };
}

// Decodes the mod's Update/QueryUpdate Value wire contract: a JSON literal inside a string
// ("2", "\"John\"", "{\"a\":1}"). The old object-only decoder, so MUL got a
// string and numbers were stored as strings. Unsafe integers (snowflakes, role ids) stay strings.
function parseWire(v) {
  if (typeof v !== 'string') return v;
  try {
    const p = JSON.parse(v);
    return (Number.isInteger(p) && !Number.isSafeInteger(p)) ? v : p;
  } catch {
    return v;
  }
}

/**
 * Ensures that the temporary directory exists.
 */
function ensureDirExsist(folderPath) {
  const tempDir = path.join(global.SAVEPATH, folderPath);
  if (!existsSync(tempDir)) {
    mkdirSync(tempDir, { recursive: true });
  }
  return tempDir;
}

module.exports = {
  ensureDirExsist,
  parseWire,
  createLogger,
  processValue,
  buildUpdateDoc,
  promisedProperties,
  dynamicSortMultiple,
  dynamicSort,
  isObject,
  isArray,
  isEmpty,
  makeAuthToken,
  makeObjectId,
  RemoveBadProperties,
  versionCompare,
  EnsureIndexes,
  CheckIndexes,
  CheckRecentVersion,
  NormalizeToGUID,
  normalizeGuidList,
  ExtractAuthKey,
  CleanRegEx,
  findDangerousQueryOperator,
  getByPath,
  getClientIp,
  rateLimitKey,
  isRateLimitWhitelisted,
  keyFingerprint,
  effectiveWorkerCount,
  onShutdown,
  runShutdownHooks,
  GenerateLimiter,
  validAccessRule,
  normalizeRuleOp,
  ruleMatches,
  accessRulesPass,
  accessGrants
};  
