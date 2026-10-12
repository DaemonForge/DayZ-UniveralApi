const {Router} = require('express');
const {GenerateLimiter, createLogger} = require('../utils');
const logger = createLogger(global.logger, 'crypto');
const {requirePlayerOrServerAuth} = require("../auth/utils");

const router = Router();

router.use(GenerateLimiter(global.config.RequestLimitCrypto || 150, 5));

// Both caches hold "units per 1 EUR" (CryptoCache[BTC] = BTC per EUR, CurrencyCache[USD] = USD per EUR),
// so rate(from -> to) = cache[to] / cache[from]. Null-prototype: a symbol like "constructor" must miss.
let CryptoCache = Object.create(null);
let CurrencyCache = Object.create(null);
let LastCache = 0;               // last refresh attempt (success or not)
let LastSuccess = 0;             // last refresh in which at least one upstream answered
let refresh = null;              // single-flight refresh promise; null when idle
const CACHE_TTL_MS = 5000;
const FETCH_TIMEOUT_MS = 8000;   // bounds the cold-start wait; the mod times out at 30 s
const MAX_STALE_MS = 60 * 60 * 1000; // after this long without any upstream, stop serving old prices as Success
const MAX_BULK = 200;            // per request for player callers
const URL_BINANCE = 'https://api.binance.com/api/v3/ticker/price';
const URL_COINCONVERT = 'https://api.coinconvert.net/ticker';
const URL_ERAPI = 'https://open.er-api.com/v6/latest/EUR';
const regex = /([A-Z]{2,5})(EUR)/im;


router.post('/Convert/:from/:to', requirePlayerOrServerAuth, (req, res)=>{
    DoCryptoConvert(res, req, req.params.from, req.params.to, (req.body || {}).Value);
});

router.post('/Price/:from/:to', requirePlayerOrServerAuth, (req, res)=>{
    DoCryptoConvert(res, req, req.params.from, req.params.to, 1);
});

router.post('/:from', requirePlayerOrServerAuth, (req, res)=>{
    DoBulkCryptoConvert(res, req, req.params.from);
});


async function DoCryptoConvert(res, req, from, to, amount){
    try {
        const amt = Number(amount);
        if (!Number.isFinite(amt)) {
            return res.json({Status: "Error", Error: "Invalid amount", Value: -1});
        }
        await EnsureCache();
        if (!PricesFresh()) {
            return res.json({Status: "Error", Error: "Price data unavailable", Value: -1});
        }
        const rate = GetRate(from, to);
        // -1 = unknown/miscased currency (or a source without a usable price); never a bogus Success.
        if (rate === -1) {
            return res.json({Status: "Error", Error: `Unknown currency: ${from} or ${to}`, Value: -1});
        }
        res.json({Status: "Success", Error: "", Value: rate * amt});
    }
    catch (err){
        res.json({Status: "Error", Error: `${err}`, Value: -1});
    }
}

async function DoBulkCryptoConvert(res, req, from){
    try {
        const RawData = req.body || {};
        const fromList = RawData.From !== undefined;
        const list = fromList ? RawData.From : RawData.To;
        // Values stays an object on every shape: the mod reads it as map<string,float>.
        if (!Array.isArray(list) || !list.every(s => typeof s === 'string')) {
            return res.json({Status: "Error", Error: "From/To must be an array of currency symbols", Values: {}});
        }
        if (!req.isServer && list.length > MAX_BULK) {
            return res.json({Status: "Error", Error: `Too many currencies (max ${MAX_BULK})`, Values: {}});
        }
        await EnsureCache();
        if (!PricesFresh()) {
            return res.json({Status: "Error", Error: "Price data unavailable", Values: {}});
        }
        const Values = {};
        for (const sym of list) {
            Values[sym] = fromList ? GetRate(sym, from) : GetRate(from, sym);
        }
        res.json({Status: "Success", Error: "", Values});
    }
    catch (err){
        logger.error("Bulk crypto convert failed", { error: err.message });
        res.json({Status: "Error", Error: `${err}`, Values: {}});
    }
}

// Pure cache read: -1 when either side is unknown. Caches only ever hold finite positive numbers.
function GetRate(from, to){
    const rate2 = CryptoCache[to] !== undefined ? CryptoCache[to] : CurrencyCache[to];
    const rate1 = CurrencyCache[from] !== undefined ? CurrencyCache[from] : CryptoCache[from];
    if (rate1 === undefined || rate2 === undefined) return -1;
    const r = rate2 / rate1;
    return Number.isFinite(r) ? r : -1;
}

// Stale prices are served (stale-while-revalidate) only for MAX_STALE_MS after the last upstream
// answer; past that a Success would be an hour-old quote presented as live.
const PricesFresh = () => Date.now() - LastSuccess < MAX_STALE_MS;

// Refresh at most once per TTL. With fresh data on hand answer from the previous snapshot while
// the refresh lands in the background; a cold or expired cache waits (bounded by FETCH_TIMEOUT_MS).
function EnsureCache(){
    if (Date.now() - LastCache < CACHE_TTL_MS) return;
    const p = UpdateCache();
    return PricesFresh() ? undefined : p;
}

// Single-flight: concurrent callers share one refresh, and `refresh` is cleared in finally so a
// failed upstream can never wedge later requests (the old per-source pending flags did exactly that).
function UpdateCache(){
    if (!refresh) {
        refresh = RefreshCaches()
            .catch(err => logger.error("Crypto cache refresh failed", { error: err.message }))
            .finally(() => { refresh = null; });
    }
    return refresh;
}

function getJson(url){
    return fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
        .catch(err => {
            logger.error(`Error getting data from ${new URL(url).host}`, { error: err.message });
            return null; // an upstream failure is an ordinary outcome: keep the stale entries
        });
}

// Only finite positive rates enter a cache: Binance lists some symbols at 0 (-> 1/0 = Infinity,
// which serialized as null and failed the mod's typed reader).
function setRate(cache, key, value){
    if (key && value > 0 && Number.isFinite(value)) cache[key] = value;
}

async function RefreshCaches(){
    try {
        const [binance, coinconvert, currency] = await Promise.all([getJson(URL_BINANCE), getJson(URL_COINCONVERT), getJson(URL_ERAPI)]);
        if (binance || coinconvert || currency) LastSuccess = Date.now();
        if (Array.isArray(binance)) {
            for (const element of binance) {
                const key = regex.exec(element && element.symbol);
                if (key) setRate(CryptoCache, key[1], 1 / Number(element.price));
            }
        }
        if (coinconvert && typeof coinconvert === 'object') {
            for (const [key, value] of Object.entries(coinconvert.crypto || {})) {
                const mkey = regex.exec(key);
                if (mkey) setRate(CryptoCache, mkey[1], 1 / Number(value));
            }
            for (const [key, value] of Object.entries(coinconvert.fiat || {})) {
                setRate(CurrencyCache, key, Number(value));
            }
        }
        if (currency && typeof currency === 'object' && currency.rates) {
            for (const [key, value] of Object.entries(currency.rates)) {
                setRate(CurrencyCache, key, Number(value));
            }
        }
        logger.info("Crypto currencies cache updated", { crypto: Object.keys(CryptoCache).length, fiat: Object.keys(CurrencyCache).length });
    } finally {
        LastCache = Date.now(); // also after failures/throws: retry after the TTL, not on every request
    }
}

module.exports = router;
