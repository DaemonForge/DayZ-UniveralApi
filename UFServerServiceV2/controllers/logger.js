const { Router } = require('express');
const { getDb } = require('../models/db');
const { CheckAuth, CheckServerAuth } = require("../auth/utils.js");
const { isArray, GenerateLimiter, createLogger, getClientIp } = require('../utils');
const { createHash } = require('crypto');

// Remove the old logger import
// const log = require("./log");

const router = Router();
const logger = createLogger(global.logger, 'logger');

router.use(GenerateLimiter(global.config.RequestLimitLogger || 500, 10));

router.post('/One/:id', (req, res)=>{
    runLoggerOne(req, res,req.params.id, req.headers['auth-key']);
});

router.post('/Many/:id', (req, res)=>{
    runLoggerMany(req, res,req.params.id, req.headers['auth-key']);
});


async function runLoggerOne(req, res, id, auth) {
    let RawData = req.body;
    let hasServerAuth = CheckServerAuth(auth);
    let hasClientAuth = await CheckAuth(auth, true);
    if ( hasClientAuth || hasServerAuth ){
        try{
            const db = await getDb();
            let collection = db.collection("Logs");
            let datetime = new Date();
            let ClientId = GetClientID(req);
            RawData.ServerId = id;
            RawData.LoggedDateTime = datetime;
            RawData.ClientId = ClientId;
            if (hasServerAuth){
                RawData.ClientType = "Server";
            } else if (hasClientAuth){
                RawData.ClientType = "Client";
            }

            const result = await collection.insertOne(RawData);
            if (result.insertedId != undefined ){
                res.json({Status: "Success", Error: ""});
                logger.info(`Log registered [${RawData.ClientType}] server=${id} client=${RawData.ClientId}`);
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
    } else {
        res.status(401).json({ Status: "NoAuth", Error: "Unauthorized" });
    }
}

async function runLoggerMany(req, res, id, auth) {
    let RawData = req.body;
    let hasServerAuth = CheckServerAuth(auth);
    let hasClientAuth = await CheckAuth(auth, true);
    if (hasClientAuth || hasServerAuth){
        try{
            const db = await getDb();
            let collection = db.collection("Logs");
            let datetime = new Date();
            let ClientId = GetClientID(req);
            let ClientType = "Server";
            RawData.forEach(element => {
                element.ServerId = id;
                element.LoggedDateTime = datetime;
                if (hasServerAuth){
                    element.ClientType = "Server";
                    ClientType = "Server";
                } else if (hasClientAuth){
                    element.ClientType = "Client";
                    ClientType = "Client";
                }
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
    } else {
        res.status(401).json({ Status: "NoAuth", Error: "Unauthorized" });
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
