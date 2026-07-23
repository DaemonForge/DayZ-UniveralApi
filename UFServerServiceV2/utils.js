const { MongoClient } = require("mongodb");
const { writeFileSync, mkdirSync, existsSync } = require('fs');
const ConfigPath = "config.json";
const { createHash, randomInt } = require('crypto');
const RateLimit = require('express-rate-limit');
const path = require('path');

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
async function ensureUniqueIndex(collection, keys, label) {
  try {
    await collection.createIndex(keys, { unique: true });
  } catch (e) {
    global.logger.warn(`Could not create UNIQUE index on ${label}; falling back to a non-unique index. To enforce uniqueness, de-duplicate the collection (and drop the existing index), then restart.`, { error: e.message });
    try {
      await collection.createIndex(keys);
    } catch (e2) {
      global.logger.debug(`Non-unique index on ${label} already present or unavailable`, { error: e2.message });
    }
  }
}

async function InstallIndexes() {
  const client = new MongoClient(global.config.DBServer);
  let returnvalue = false;
  try {
    await client.connect();
    const db = client.db(global.config.DB);
    let pcollection = db.collection("Players");
    await ensureUniqueIndex(pcollection, { GUID: 1 }, "Players.GUID");
    const resultAUTH = await pcollection.createIndex({ GUID: 1, AUTH: 1 });
    let ocollection = db.collection("Objects");
    await ensureUniqueIndex(ocollection, { ObjectId: 1, Mod: 1 }, "Objects.{ObjectId,Mod}");
    let gcollection = db.collection("Globals");
    // Unique so concurrent first-saves for a new mod can't create duplicate
    // Global docs (the Save path is check-then-insert). Degrades to a non-unique
    // index on legacy DBs that already contain dupes (see ensureUniqueIndex).
    await ensureUniqueIndex(gcollection, { Mod: 1 }, "Globals.Mod");
    
    // Messages indexes - compound index for efficient queue queries
    let mcollection = db.collection("Messages");
    const mresult = await mcollection.createIndex({ Mod: 1, Queue: 1, createdAt: 1 });
    
    // PlayerMessagesStatus - unique compound index to prevent duplicates
    let pmscollection = db.collection("PlayerMessagesStatus");
    const pmsresult = await pmscollection.createIndex(
      { Mod: 1, Queue: 1, playerGuid: 1 }, 
      { unique: true }
    );
    
    // MessagesMeta - unique compound index for queue metadata
    let mmcollection = db.collection("MessagesMeta");
    const mmsresult = await mmcollection.createIndex(
      { Mod: 1, Queue: 1 },
      { unique: true }
    );

    // AI collections - Mod index for efficient per-mod scan/purge (models/modData.js)
    await db.collection("Chats").createIndex({ Mod: 1 });
    await db.collection("ChatSummaries").createIndex({ Mod: 1 });
    await db.collection("Threads").createIndex({ Mod: 1 });

    global.logger.info("Successfully Created Indexes");
    returnvalue = true;
  } catch (e) {
    global.logger.warn('Failed to create indexes', { error: e });
    returnvalue = false;
  } finally {
    await client.close();
    return returnvalue;
  }
}

/**
 * Checks if indexes need to be created and creates them if needed
 */
async function CheckIndexes() {
  if (global.config.CreateIndexes === undefined || global.config.CreateIndexes === null || global.config.CreateIndexes === true) {
    if ((await InstallIndexes())) {
      global.config.CreateIndexes = false;
      try {
        writeFileSync(path.join(global.SAVEPATH, ConfigPath), JSON.stringify(global.config, undefined, 4));
      } catch (e) {
        global.logger.warn('Failed to write config file', { error: e });
      }
    } else {
      global.logger.warn('Failed to create indexes');
    }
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
    global.logger.debug('Request received with auth key', { url: req.url, authKey: req.headers['auth-key'], body: req.body });
  }
  next();
}

/**
 * Resolves the client IP for rate-limiting / whitelisting.
 *
 * Forwarding headers (CF-Connecting-IP, X-Forwarded-For) are trivially
 * spoofable by a direct client, so they are ONLY honored when the operator
 * has set TrustProxyHeaders (i.e. the service actually sits behind Cloudflare
 * or a reverse proxy). Otherwise we key off the real socket peer. This stops a
 * direct client from sending "X-Forwarded-For: 127.0.0.1" to land on the
 * whitelist and bypass rate limiting entirely.
 *
 * Note: Node lowercases all header names, so headers must be read lowercase.
 * @param {Object} req - Express request object
 * @returns {string} - The client IP used as the rate-limit key
 */
function getClientIp(req) {
  if (global.config && global.config.TrustProxyHeaders) {
    const fwd = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
    if (fwd) {
      // X-Forwarded-For may be a comma-separated list; the client is the first entry.
      return String(fwd).split(',')[0].trim();
    }
  }
  return req.socket?.remoteAddress || req.ip;
}

// MongoDB operators that execute server-side JavaScript. Legitimate mod queries
// never need these; $where in particular can run arbitrary JS on the database
// and bypasses the per-mod field prefixing applied by the query layer.
const DANGEROUS_QUERY_OPERATORS = new Set(['$where', '$function', '$accumulator']);

/**
 * Recursively scans a parsed query/orderBy object for MongoDB operators that
 * execute server-side JavaScript, returning the offending operator name or null.
 * Depth-limited to guard against pathologically nested input. Ordinary
 * operators ($or, $gt, $in, $regex, $expr, ...) are left untouched so normal
 * queries keep working.
 * @param {*} value - The parsed query value.
 * @param {number} [depth] - Current recursion depth (internal).
 * @returns {string|null} The disallowed operator, or null if the query is clean.
 */
function findDangerousQueryOperator(value, depth = 0) {
  if (depth > 100 || value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findDangerousQueryOperator(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_QUERY_OPERATORS.has(key)) return key;
    const found = findDangerousQueryOperator(value[key], depth + 1);
    if (found) return found;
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
    message: '{ "Status": "Error", "Error": "RateLimited" }',
    keyGenerator: (req) => getClientIp(req),
    handler: (request, response, next, options) => {
      if (request.rateLimit.used === request.rateLimit.limit + 1) {
        global.logger.warn('RateLimit reached - possible DDoS attack or need to increase request limit', { ip: getClientIp(request) });
      }
      response.status(options.statusCode).send(options.message);
    },
    skip: (req) => {
      // Skip rate limiting for whitelisted IPs
      const ip = getClientIp(req);
      const whitelist = global.config.RateLimitWhiteList;
      return ip && whitelist && isArray(whitelist) && whitelist.includes(ip);
    }
  });
}

function buildUpdateDoc(mod, element, operation, value) {
  const fieldName = `${mod}.${element}`;
  const updateObj = { [fieldName]: value };
  switch (operation) {
      case "pull":
          return { $pull: updateObj };
      case "push":
          return { $push: updateObj };
      case "unset":
          return { $unset: updateObj };
      case "mul":
          return { $mul: updateObj };
      case "rename":
          return { $rename: updateObj };
      case "pullAll":
          return { $pullAll: updateObj };
      default:
          return { $set: updateObj };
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
  // toasts, block rules...) breaks. The client is authoritative about types;
  // arithmetic ($inc) goes through the transaction path and never reaches here.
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

/**
 * Attempts to convert a string into an object.
 * If the input is already an object, it is returned as is.
 * If the string is a valid JSON representation, the parsed object is returned.
 * Otherwise, returns an empty object.
 *
 * @param {string|object} input - The string to convert or an object.
 * @returns {object} - The resulting object.
 */
function tryConvertToObject(input) {
  if (typeof input === 'object' && input !== null) {
    return input;
  }
  if (typeof input !== 'string') {
    return input;
  }
  try {
    const parsed = JSON.parse(input);
    if (typeof parsed === 'object' && parsed !== null) {
      return parsed;
    }
  } catch (e) {
    return input;
  }
  return input;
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
  tryConvertToObject,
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
  InstallIndexes,
  CheckIndexes,
  CheckRecentVersion,
  NormalizeToGUID,
  normalizeGuidList,
  ExtractAuthKey,
  CleanRegEx,
  findDangerousQueryOperator,
  getClientIp,
  GenerateLimiter,
  validAccessRule,
  normalizeRuleOp,
  ruleMatches,
  accessRulesPass,
  accessGrants
};  
