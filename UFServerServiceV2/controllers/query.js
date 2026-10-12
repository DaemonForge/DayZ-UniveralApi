const { Router } = require("express");
const { getDb } = require('../models/db');

const { isArray, isObject, GenerateLimiter, createLogger, findDangerousQueryOperator, accessGrants, buildUpdateDoc, parseWire, getByPath } = require('../utils');
const logger = createLogger(global.logger, 'DB.query');
const { getAnalyzer } = require('../models/queryAnalyzer');

const { CheckAuth, CheckServerAuth, AuthPlayerGuid } = require("../auth/utils");
const { getPlayer } = require("../models/player");

const router = Router();

// apply rate limiter to all requests
router.use(GenerateLimiter(global.config.RequestLimitQuery || 400, 10));

// Player-token queries are player-controlled query text against the shared pool, so they are
// time- and size-capped. Server queries are not.
// ponytail: fixed caps; make them config keys when an operator actually needs bigger player pages.
const PLAYER_QUERY_MAX_TIME_MS = 5000;
const PLAYER_QUERY_MAX_RESULTS = 500;

// Player tokens also lose $expr: its casts/arithmetic throw (or cost) only on the document they run
// against, so an $or of {marker} and {hidden object, $expr that throws when a guess matches} turned
// "query failed" into a yes/no oracle on rule-gated and allowlisted objects' contents, and $reduce
// into a timing one. Nothing a mod sends from a client needs $expr ($function/$accumulator only
// exist inside it). Same explicit-stack walk as utils.findDangerousQueryOperator.
const PLAYER_BLOCKED_OPERATORS = new Set(['$expr']);
function findBlockedOperator(value, blocked) {
    const stack = [value];
    while (stack.length) {
        const cur = stack.pop();
        if (cur === null || typeof cur !== 'object') continue;
        if (Array.isArray(cur)) { stack.push(...cur); continue; }
        for (const key of Object.keys(cur)) {
            if (blocked.has(key)) return key;
            stack.push(cur[key]);
        }
    }
    return null;
}

// A player's $regex runs against documents the player may not see (MongoDB does not promise to
// test the visibility clause first), so a pattern whose run time depends on the data is a timing
// oracle. Patterns that cannot backtrack heavily are allowed: plain text, prefix ^, suffix $,
// classes, alternation, bounded repeats and at most ONE unbounded repeat (* + {n,}).
const PLAYER_REGEX_MAX_LEN = 128;
function playerRegexProblem(value) {
    const stack = [value];
    while (stack.length) {
        const cur = stack.pop();
        if (cur === null || typeof cur !== 'object') continue;
        if (Array.isArray(cur)) { stack.push(...cur); continue; }
        for (const key of Object.keys(cur)) {
            if (key === '$options' && (typeof cur[key] !== 'string' || !/^[ims]*$/.test(cur[key]))) return 'Query $options may only use i, m and s';
            if (key === '$regex' && !isSimpleRegex(cur[key])) {
                return 'Query $regex is too complex for a player token: plain, prefix and contains patterns only';
            }
            stack.push(cur[key]);
        }
    }
    return null;
}
function isSimpleRegex(p) {
    if (typeof p !== 'string' || p.length > PLAYER_REGEX_MAX_LEN) return false;
    if (/\\[1-9]|\\k|\\g/.test(p)) return false;            // back-references
    const s = p.replace(/\\./g, 'E').replace(/\[(?:[^\]])*\]/g, 'C'); // escapes and classes become one atom
    if (/\(\?/.test(s)) return false;                         // lookarounds, atomic/named groups, inline flags
    if (/\)\s*[*+?{]/.test(s)) return false;                  // a repeated group, e.g. (a+)+
    let unbounded = 0, total = 0;
    for (const m of s.matchAll(/[*+?]|\{(\d+)(,(\d*))?\}/g)) {
        if (m[0] === '?') { total++; continue; }
        total++;
        if (m[0] === '*' || m[0] === '+' || (m[2] && (m[3] === '' || Number(m[3]) > 16))) unbounded++;
    }
    return unbounded <= 1 && total <= 6;
}

/**
 * Post: /[Collection]/[Mod]
 *
 */
// These handlers are async; awaiting them here (with a catch) means a throw
// before the inner try - e.g. a non-string Query, or GetCollection() returning
// undefined - becomes a response instead of an unhandled rejection that hangs
// the request forever.
router.post('/:mod', async (req, res) => {
    logger.info(`Query request received`, { mod: req.params.mod });
    try {
        await runQuery(req, res, req.params.mod, req.headers['auth-key'], GetCollection(req.baseUrl));
    } catch (err) {
        logger.error(`Unhandled error in query route: ${err.message}`, { error: err });
        if (!res.headersSent) res.status(500).json({ Status: "Error", Count: 0, Results: [] });
    }
});

router.post('/Update/:mod', async (req, res) => {
    logger.info(`Query update request received`, { mod: req.params.mod });
    try {
        await runUpdateFromQuery(req, res, req.params.mod, req.headers['auth-key'], GetCollection(req.baseUrl));
    } catch (err) {
        logger.error(`Unhandled error in query update route: ${err.message}`, { error: err });
        if (!res.headersSent) res.status(500).json({ Status: "Error", Count: 0 });
    }
});

function GetCollection(URL) {
    if (URL.includes("/Player/")) {
        return "Players";
    }
    if (URL.includes("/Object/")) {
        return "Objects";
    }
}

/**
 * Decodes the wire query (UDBQueryBase: Query/OrderBy as JSON strings, FixQuery flag) and applies the
 * shaping shared by the read and update routes. Returns { query, orderBy, ReturnCol } or { error }
 * (a malformed request - the callers answer 400).
 */
function prepareQuery(raw, COLL, mod, isServer) {
    let query, orderBy;
    try {
        query = JSON.parse(raw.Query);
    } catch (e) {
        return { error: "Invalid JSON in Query" };
    }
    try {
        orderBy = JSON.parse(raw.OrderBy);
    } catch (e) {
        return { error: "Invalid JSON in OrderBy" };
    }
    if (!isObject(query) || !isObject(orderBy)) return { error: "Query and OrderBy must be JSON objects" };
    // Reject server-side-JavaScript operators ($where etc.) before the query reaches MongoDB.
    const badOp = findDangerousQueryOperator(query) || findDangerousQueryOperator(orderBy)
        || (!isServer && (findBlockedOperator(query, PLAYER_BLOCKED_OPERATORS) || findBlockedOperator(orderBy, PLAYER_BLOCKED_OPERATORS)));
    if (badOp) return { error: `Query operator ${badOp} is not allowed` };
    const regexProblem = isServer ? null : playerRegexProblem(query);
    if (regexProblem) return { error: regexProblem };

    const ReturnCol = COLL === "Players" ? mod : "data";
    if (raw.FixQuery === 1 || raw.FixQuery === true) {
        query = FixQuery(query, ReturnCol);
        orderBy = FixQuery(orderBy, ReturnCol);
    }
    if (COLL === "Players" && Object.keys(query).length === 0) {
        query[mod] = { "$exists": true };
    }
    // Objects: a player never leaves the URL mod (a Mod key in the body used to override the scope);
    // a server may target another mod explicitly.
    if (COLL === "Objects" && (!isServer || query.Mod === undefined || query.Mod === null)) {
        query.Mod = mod;
    }
    return { query, orderBy, ReturnCol };
}

async function runQuery(req, res, mod, auth, COLL) {
    const isServer = CheckServerAuth(auth);
    if (!(isServer || ((await CheckAuth(auth)) && COLL === "Objects"))) {
        logger.warn("Authentication failed during query", { mod });
        return res.status(401).json({ Status: "Error", Error: "Invalid Auth", Count: 0, Results: [] });
    }
    const RawData = req.body;
    logger.info(`[QUERY] Query request started`, {
        mod,
        collection: COLL,
        queryPreview: (typeof RawData.Query === 'string') ? RawData.Query.substring(0, 200) : 'empty'
    });

    const prep = prepareQuery(RawData, COLL, mod, isServer);
    if (prep.error) {
        logger.warn(`Rejected query: ${prep.error}`, { mod, collection: COLL });
        return res.status(400).json({ Status: "Error", Error: prep.error, Count: 0, Results: [] });
    }
    const { query, orderBy, ReturnCol } = prep;
    try {
        const collection = (await getDb()).collection(COLL);
        const max = Math.max(0, Math.floor(Number(RawData.MaxResults)) || 0); // DTO default is -1 = no limit

        const queryStartTime = Date.now();
        let theData;
        if (isServer) {
            const cursor = collection.find(query).sort(orderBy);
            if (max) cursor.limit(max);
            theData = await cursor.toArray();
        } else {
            theData = await playerVisibleObjects(collection, query, orderBy, AuthPlayerGuid(auth), max);
        }
        const queryExecutionTime = Date.now() - queryStartTime;

        // Track query for index recommendations
        try {
            getAnalyzer().recordQuery(COLL, query, orderBy, queryExecutionTime);
        } catch (analyzerErr) {
            // Don't fail the query if analyzer fails
            logger.debug('Failed to record query pattern', { error: analyzerErr.message });
        }

        const ReturnData = [];
        for (const result of theData) {
            // By path: Players public data lives nested under Public.<mod>, so ReturnCol "Public.Lead"
            // is a dotted path, not a top-level key.
            const value = getByPath(result, ReturnCol);
            if (value === undefined) continue;
            ReturnData.push(RawData.ReturnObject ? getByPath(value, RawData.ReturnObject) : value);
        }
        const count = ReturnData.length;
        logger.info(`[QUERY][${mod}] Query returned ${count} results`, { mod, collection: COLL, returnColumn: ReturnCol, resultCount: count });
        if (count === 0) {
            res.json({ Status: "Empty", Count: 0, Results: [] });
        } else {
            res.json({ Status: "Success", Count: count, Results: ReturnData });
        }
    } catch (err) {
        logger.error(`Error in Query: ${err.message}`, {
            query: JSON.stringify(query),
            collection: COLL,
            mod: mod,
            error: err,
        });
        // Status "Error" for players too: a DB outage must not read as "no results" (the mod would
        // treat an empty page as truth). The data-dependent throw channel ($expr) is closed in prepareQuery.
        res.status(200).json({ Status: "Error", Count: 0, Results: [] });
    }
};

/**
 * Secure Objects read path for player tokens. The permission clause admits rule-gated objects as
 * candidates, so they must be dropped BEFORE they count toward MaxResults: limiting at the DB first let
 * sort + MaxResults 1 act as a yes/no oracle on a hidden object's contents (the hidden doc took the only
 * slot and was then filtered out). The cursor is time- and size-capped because the query text is
 * player-controlled.
 */
async function playerVisibleObjects(collection, query, orderBy, guid, max) {
    const cap = max ? Math.min(max, PLAYER_QUERY_MAX_RESULTS) : PLAYER_QUERY_MAX_RESULTS;
    const cursor = collection.find(buildObjectPermissionClause(query, guid, true)).sort(orderBy).maxTimeMS(PLAYER_QUERY_MAX_TIME_MS);
    const out = [];
    // Always fetched, before the scan: fetching it lazily on the first rule-gated candidate made the
    // response time depend on whether a hidden object matched the query.
    const playerDoc = await getPlayer(guid);
    for await (const doc of cursor) {
        if (!accessGrants(doc, guid, playerDoc)) continue;
        out.push(doc);
        if (out.length >= cap) break;
    }
    return out;
}

async function runUpdateFromQuery(req, res, mod, auth, COLL) {
    const isServer = CheckServerAuth(auth);
    if (!(isServer || ((await CheckAuth(auth)) && global.config.AllowClientWrite))) {
        logger.warn("Authentication failed during update", { mod, url: req.url });
        return res.status(401).json({ Status: "Error", Error: "Invalid Auth", Element: "", Mod: mod });
    }
    const RawData = req.body;
    const envelope = { Element: RawData.Element, Mod: mod, Count: 0 };
    // AllowClientWrite covers Objects of the URL mod only. Secure Objects AccessRules are evaluated
    // against Players data, so a player who could write their own Players document could satisfy any
    // rule; the Players routes are server-only everywhere else. NoPerms, not 401: a 4xx makes the
    // game client renew its token.
    if (COLL === "Players" && !isServer) {
        logger.warn("Player token refused for Players query-update", { mod });
        return res.status(200).json({ Status: "NoPerms", Error: "Player writes are limited to Objects", ...envelope });
    }
    // Bare system fields only: this server-only route is the bulk-edit path for Public.<mod>
    // data, so (unlike the player Save/Delete guard) the Public. prefix must stay allowed.
    if (COLL === "Players" && /^(GUID|AUTH|Discord|Public|LastUpdate|_id)$|^\$|^Discord\./.test(mod)) {
        return res.status(400).json({ Status: "Error", Error: "Reserved mod name", ...envelope });
    }
    const prep = prepareQuery(RawData.Query || {}, COLL, mod, isServer);
    if (prep.error) {
        logger.warn(`Rejected update query: ${prep.error}`, { mod, collection: COLL });
        return res.status(400).json({ Status: "Error", Error: prep.error, ...envelope, Results: [] });
    }
    let { query, ReturnCol } = prep;
    try {
        // Secure Objects: player-auth query-updates can only touch objects the player
        // is allowlisted for (or public ones). Rule-gated objects are deliberately
        // excluded from player query-updates - rules can't be evaluated per-doc in updateMany.
        if (COLL === "Objects" && !isServer) {
            query = buildObjectPermissionClause(query, AuthPlayerGuid(auth), false);
        }
        const element = RawData.Element;
        const operation = RawData.Operation || "set";

        // Build the update with a computed key (buildUpdateDoc), NOT a
        // string-concatenated JSON document. The old `{ "data.${element}": ... }`
        // template let a crafted Element (e.g. `x": 1, "AllowedPlayers`) inject
        // sibling top-level fields and tamper with Secure-Objects access control.
        // ReturnCol ("data" for Objects, the mod name for Players) keeps writes
        // in the same namespace the read path looks in.
        const updateDoc = buildUpdateDoc(ReturnCol, element, operation, parseWire(RawData.Value)); // JSON literal in a string (see UFDBEndpoint.Update docs)

        // Query-based update: apply to ALL documents matching the query,
        // not just the first one.
        const result = await (await getDb()).collection(COLL).updateMany(query, updateDoc, { upsert: false });
        if (result.matchedCount >= 1) {
            logger.info(`Update operation succeeded. ${result.matchedCount} document(s) affected. Query: ${JSON.stringify(query)}`, { element, mod });
            res.status(200).json({ Status: "Success", Element: element, Mod: mod, Count: result.matchedCount });
        } else {
            logger.info(`Update operation found no matches. Query: ${JSON.stringify(query)}`, { element, mod });
            res.status(200).json({ Status: "Empty", Element: element, Mod: mod, Count: 0 });
        }
    } catch (err) {
        logger.error(`Error during update operation: ${err.message}`, { error: err });
        res.status(200).json({ Status: "Error", ...envelope });
    }
};

/**
 * Wraps a player's query with the Secure Objects visibility clause so they only
 * match objects they are permitted to see. Server-auth queries never call this.
 *
 * @param {object} query - The (already Mod-scoped) user query.
 * @param {string} guid - The requesting player's normalized GUID.
 * @param {boolean} allowRuleCandidates - For reads (true): rule-gated objects pass
 *   as candidates and are post-filtered against the player's data. For bulk writes
 *   (false): rule-gated objects are excluded, since rules can't be evaluated per-doc
 *   in updateMany.
 * @returns {object} The query AND-ed with the permission clause.
 *
 * Perf note: the visibility $or ($exists:false / $size:0) is not index-selective on
 * its own, so it acts as a residual filter. This is bounded because the caller has
 * already added `Mod: <mod>` to the query, scoping the scan to a single mod's objects
 * (fine at game scale). If one mod's Objects collection ever grows large enough to
 * matter, add a partial index (e.g. on { Mod: 1, AllowedPlayers: 1 }) rather than
 * complicating this clause.
 */
function buildObjectPermissionClause(query, guid, allowRuleCandidates) {
    const visibility = [
        { AllowedPlayers: { "$exists": false } }, // legacy / never secured
        { AllowedPlayers: { "$size": 0 } },       // explicitly public
        { AllowedPlayers: guid }                  // on the allowlist
    ];
    if (allowRuleCandidates) {
        visibility.push({ AccessRules: { "$exists": true, "$ne": [] } });
        return { "$and": [query, { "$or": visibility }] };
    }
    return { "$and": [
        query,
        { "$or": visibility },
        { "$or": [{ AccessRules: { "$exists": false } }, { AccessRules: { "$size": 0 } }] }
    ] };
}

/**
 * Prefixes the FIELD keys of a query (or sort spec) with `prefix.` so a mod can write
 * {"owner": "x"} against the stored {data: {owner: "x"}} shape. Only query-level keys are
 * fields: the logical operators $and/$or/$nor hold sub-queries and are recursed into, every
 * other value (operator objects, $elemMatch operands, embedded-document equality) is left
 * untouched. The old version rewrote keys inside values too, turning
 * {list: {$elemMatch: {name: "AK"}}} into {"data.list": {$elemMatch: {"data.name": "AK"}}},
 * which can never match.
 *
 * @param {(Object|*)} query - Parsed query or sort object.
 * @param {string} prefix - "data" for Objects, the mod name for Players.
 * @returns {(Object|*)} A new object with prefixed field keys.
 */
function FixQuery(query, prefix) {
    if (!isObject(query)) return query;
    const out = {};
    for (const [key, value] of Object.entries(query)) {
        if (/^\$(and|or|nor)$/.test(key) && isArray(value)) {
            out[key] = value.map(q => FixQuery(q, prefix));
        } else if (key.startsWith('$') || key.startsWith(`${prefix}.`)) {
            out[key] = value;
        } else {
            out[`${prefix}.${key}`] = value;
        }
    }
    return out;
}

module.exports = router;
module.exports.FixQuery = FixQuery;         // exposed for test-datacore.js
module.exports.prepareQuery = prepareQuery;
module.exports.isSimpleRegex = isSimpleRegex;     // exposed for test-datacore.js
