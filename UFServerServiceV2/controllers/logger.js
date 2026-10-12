const { Router } = require('express');
const { getDb } = require('../models/db');
const { CheckAuth, CheckServerAuth } = require("../auth/utils.js");
const { GenerateLimiter, createLogger, getClientIp } = require('../utils');
const { createHash } = require('crypto');

const router = Router();
const logger = createLogger(global.logger, 'logger');

// Player-token callers: the body parser already caps the request at 64 KB, but one request can
// still fan out into thousands of documents (/Many) or carry a single huge entry. Mod log lines
// are < 1 KB. Server keys are trusted and bounded by MaxBodySize only.
const MAX_CLIENT_ENTRY_BYTES = 16 * 1024;
const MAX_CLIENT_BATCH = 100;

router.use(GenerateLimiter(global.config.RequestLimitLogger || 500, 10));

router.post('/One/:id', (req, res)=>{
    runLoggerOne(req, res,req.params.id, req.headers['auth-key']);
});

router.post('/Many/:id', (req, res)=>{
    runLoggerMany(req, res,req.params.id, req.headers['auth-key']);
});

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const tooLarge = (entry) => Buffer.byteLength(JSON.stringify(entry)) > MAX_CLIENT_ENTRY_BYTES;

// Resolves the caller class, or sends the auth/validation answer and returns null.
// 413 TooLarge is the one deliberate 4xx here (matches the body-parser cap); everything else
// that is not auth is an ordinary 200 envelope so the mod does not trigger token renewal.
async function checkCaller(req, res, auth) {
    const hasServerAuth = CheckServerAuth(auth);
    const hasClientAuth = !hasServerAuth && await CheckAuth(auth, true);
    if (!hasServerAuth && !hasClientAuth) {
        res.status(401).json({ Status: "NoAuth", Error: "Unauthorized" });
        return null;
    }
    return hasServerAuth ? "Server" : "Client";
}

async function runLoggerOne(req, res, id, auth) {
    const RawData = req.body;
    const ClientType = await checkCaller(req, res, auth);
    if (!ClientType) return;
    if (!isPlainObject(RawData)) {
        return res.json({ Status: "Error", Error: "Body must be a JSON object" });
    }
    if (ClientType === "Client" && tooLarge(RawData)) {
        return res.status(413).json({ Status: "Error", Error: "TooLarge" });
    }
    try{
        const db = await getDb();
        let collection = db.collection("Logs");
        RawData.ServerId = id;
        RawData.LoggedDateTime = new Date();
        RawData.ClientId = GetClientID(req);
        RawData.ClientType = ClientType;

        const result = await collection.insertOne(RawData);
        if (result.insertedId != undefined ){
            res.json({Status: "Success", Error: ""});
            logger.info(`Log registered [${ClientType}] server=${id} client=${RawData.ClientId}`);
        } else {
            logger.warn('Database Write Error', { operation: 'insertOne', collection: 'Logs' });
            res.status(500);
            res.json({Status: "Error", Error: "Database Write Error"});
        }
    }catch(err){
        logger.error('Error in runLoggerOne', { error: err.message, stack: err.stack });
        res.status(500);
        res.json({Status: "Error", Error: err.message});
    }
}

async function runLoggerMany(req, res, id, auth) {
    const RawData = req.body;
    const ClientType = await checkCaller(req, res, auth);
    if (!ClientType) return;
    // A non-array or an element that is not an object used to throw into the catch (500 for a
    // bad request); an empty batch tripped the driver's "Batch cannot be empty".
    if (!Array.isArray(RawData) || !RawData.every(isPlainObject)) {
        return res.json({ Status: "Error", Error: "Body must be an array of objects" });
    }
    if (RawData.length === 0) {
        return res.json({ Status: "Success", Error: "" });
    }
    if (ClientType === "Client" && (RawData.length > MAX_CLIENT_BATCH || RawData.some(tooLarge))) {
        return res.status(413).json({ Status: "Error", Error: "TooLarge" });
    }
    try{
        const db = await getDb();
        let collection = db.collection("Logs");
        let datetime = new Date();
        let ClientId = GetClientID(req);
        RawData.forEach(element => {
            element.ServerId = id;
            element.LoggedDateTime = datetime;
            element.ClientType = ClientType;
            element.ClientId = ClientId;
        });
        const result = await collection.insertMany(RawData);
        if (result.insertedCount > 0 ){
            res.json({Status: "Success", Error: "" });
            logger.info(`Log batch registered [${ClientType}] server=${id} client=${ClientId} count=${result.insertedCount}`);
        } else {
            res.status(500);
            res.json({Status: "Error", Error: "Database Write Error"});
            logger.warn('Database Write Error', { operation: 'insertMany', collection: 'Logs' });
        }
    }catch(err){
        logger.error('Error in runLoggerMany', { error: err.message, stack: err.stack });
        res.status(500);
        res.json({Status: "Error", Error: err.message});
    }
}

function GetClientID(req){
    // getClientIp() reads Cloudflare/XFF headers only when TrustProxyHeaders is
    // set (Node lowercases header names, so the old 'CF-Connecting-IP' literal
    // never matched and forwarded headers were trusted unconditionally).
    let ip = getClientIp(req) || '';
    let  hash = createHash('sha256');
    let theHash = hash.update(ip).digest('base64');
    return theHash.substring(0, 32);
}


module.exports = router;
