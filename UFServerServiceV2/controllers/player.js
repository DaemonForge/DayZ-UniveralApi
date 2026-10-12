const express = require('express');
const router = express.Router();
const { NormalizeToGUID, createLogger, parseWire, buildUpdateDoc } = require('../utils');
const logger = createLogger(global.logger, 'c.player');

const { requireServerAuth, requirePlayerOrServerAuth } = require('../auth/utils')

// Import your player model functions
const { getPlayerModData, insertPlayerModDataIfAbsent, playerExists, newPlayer, updatePlayerModData, updatePlayerField, runPlayerTransaction, runValidatedPlayerTransaction, deletePlayerModData, isReservedPlayerMod } = require('../models/player');

// ----- Endpoint Handlers -----
const queryHandler = require("./query");

router.use('/Query', queryHandler);

// A mod named after one of the Players document's own fields (GUID, AUTH, Discord, Public, ...)
// silently corrupts the player's identity data or has its own data overwritten - 400 is a malformed
// request. Covers every :mod route below; the Query router guards its own Players writes.
router.param('mod', (req, res, next, mod) => {
    if (!isReservedPlayerMod(mod)) return next();
    logger.warn(`Rejected reserved mod name`, { mod, url: req.originalUrl });
    return res.status(400).json({ Status: "Error", Error: "Reserved mod name" });
});

/**
 * Non-public load.
 * Read requires either valid server auth OR valid player auth (handled by middleware).
 */
router.post('/Load/:GUID/:mod', requirePlayerOrServerAuth, runGet);
router.post('/Save/:GUID/:mod', requireServerAuth, runSave);
router.post('/Update/:GUID/:mod', requireServerAuth, runUpdate);
router.post('/PublicLoad/:GUID/:mod', runGetPublic);
router.post('/PublicSave/:GUID/:mod', requireServerAuth, runSavePublic);
router.post('/Transaction/:GUID/:mod', requireServerAuth, Transaction);
router.post('/Delete/:GUID/:mod', requireServerAuth, runDelete);

async function runGet(req, res) {
    const GUID = NormalizeToGUID(req.params.GUID);
    const mod = req.params.mod;
    logger.info(`Player load request`, { GUID, mod });
    try {
        const data = await getPlayerModData(GUID, mod, undefined, true); // DB errors -> 500, never a 'missing' default
        if (data == null) {
            // Mirror the object route: a missing document is the normal first load, not an error. "{}" maps to
            // UF_EMPTY on the mod; a non-empty default body (Load's jsonString) comes back as UF_SUCCESS with it,
            // so a server Load also stores it (like loadObject) - callers that got UF_SUCCESS never Save it.
            const hasDefault = req.body && Object.keys(req.body).length > 0;
            if (req.isServer && hasDefault) await insertPlayerModDataIfAbsent(GUID, mod, req.body);
            logger.debug(`Player or mod data not found - returning the caller's default`, { GUID, mod });
            return res.status(200).json(hasDefault ? req.body : {});
        }
        logger.debug(`Player data loaded successfully`, { GUID, mod });
        return res.status(200).json(data);
    } catch (err) {
        logger.error(`Error loading player data for GUID ${GUID} and mod ${mod}: ${err.message}`, { error: err });
        return res.status(500).json({ error: err.message });
    }
}

/**
 * Save mod data (write operation).
 * Requires server auth (handled by middleware).
 */
async function runSave(req, res) {
    const GUID = NormalizeToGUID(req.params.GUID);
    const mod = req.params.mod;
    logger.info(`Player save request`, { GUID, mod });
    
    try {
        const modData = req.body;
        // updatePlayerModData upserts, so this is a single atomic op that creates
        // the player document if it doesn't exist - no check-then-insert race.
        const result = await updatePlayerModData(GUID, mod, modData);

        logger.info(`Player data saved successfully`, { GUID, mod });
        return res.json(modData); // echo the saved document like the object route; the raw Mongo UpdateResult parsed into a blank T on the mod
    } catch (err) {
        logger.error(`Error saving player data for GUID ${GUID} and mod ${mod}: ${err.message}`, { error: err });
        return res.status(500).json({ error: err.message });
    }
}

/**
 * Updates a specific field in a player's document.
 */
async function runUpdate(req, res) {
    const GUID = NormalizeToGUID(req.params.GUID);
    const mod = req.params.mod;
    const { Element, Operation, Value } = req.body || {};
    logger.info(`Player update request`, { GUID, mod, Element, Operation });

    try {
        logger.debug('Request body for update', { Element, Operation, Value });
        if (!Element || !Operation || Value === undefined) { // caller bug: Status "Error" like the Globals/Object routes, not a 4xx that renews the token
            logger.warn(`Invalid update payload for GUID ${GUID} and mod ${mod}`, { GUID, mod, body: req.body });
            return res.status(200).json({ Status: "Error", Error: 'Invalid update payload. Must include Element, Operation, and Value.', Element: Element || "", Mod: mod, ID: GUID });
        }
        
        const value = parseWire(Value); // JSON literal in a string (see UFDBEndpoint.Update docs)
        try {
            buildUpdateDoc(mod, Element, Operation, value); // unknown operation / blank element is a caller bug: Status "Error", not a 500
        } catch (err) {
            logger.warn(`Invalid update for GUID ${GUID} and mod ${mod}: ${err.message}`, { GUID, mod, Element, Operation });
            return res.json({ Status: "Error", Error: err.message, Element, Mod: mod, ID: GUID });
        }
        logger.debug(`Updating player field ${Element} with operation ${Operation} for GUID ${GUID} and mod ${mod}`, { GUID, mod, Element, Operation });
        const result = await updatePlayerField(GUID, mod, Element, Operation, value);
        logger.debug('updatePlayerField returned', { result });
        
        logger.info(`Player field ${Element} updated successfully for GUID ${GUID} and mod ${mod}`, { GUID, mod, Element });
        return res.json({ Status: (result && result.matchedCount) ? "Success" : "NotFound", Element, Mod: mod, ID: GUID }); // Status envelope like the object route
    } catch (err) {
        logger.error(`Error updating player field ${Element} for GUID ${GUID} and mod ${mod}: ${err.message}`, { error: err });
        return res.status(500).json({ error: err.message });
    }
}

/**
 * Public load.
 * No auth required, but loads mod data with the "Public." prefix.
 */
async function runGetPublic(req, res) {
    const GUID = NormalizeToGUID(req.params.GUID);
    const mod = req.params.mod;
    logger.info(`Player public load request`, { GUID, mod });
    
    try {
        const publicMod = `Public.${mod}`;
        logger.debug(`Using public mod key: ${publicMod}`, { GUID, mod });
        const data = await getPlayerModData(GUID, mod, publicMod, true); // DB errors -> 500, never a 'missing' default
        logger.debug('getPlayerModData for public load returned', { data });
        if (data == null) {
            logger.info(`Public player data not found for GUID ${GUID} and mod ${mod} - returning the caller's default`, { GUID, mod });
            return res.status(200).json(req.body && Object.keys(req.body).length ? req.body : {}); // "{}" -> UF_EMPTY, like the object route
        }
        
        logger.info(`Public player data loaded successfully for GUID ${GUID} and mod ${mod}`, { GUID, mod });
        return res.json(data);
    } catch (err) {
        logger.error(`Error loading public player data for GUID ${GUID} and mod ${mod}: ${err.message}`, { error: err });
        return res.status(500).json({ error: err.message });
    }
}

/**
 * Public save.
 * Write operations require server auth (handled by middleware).
 */
async function runSavePublic(req, res) {
    const GUID = NormalizeToGUID(req.params.GUID);
    const mod = req.params.mod;
    logger.info(`Player public save request`, { GUID, mod });
    
    try {
        const publicMod = `Public.${mod}`;
        logger.debug(`Using public mod key for save: ${publicMod}`, { GUID, mod });
        const modData = req.body;
        logger.debug('Request body for public save', { modData });
        // updatePlayerModData upserts, so this atomically creates the player
        // document if needed - no check-then-insert race.
        const result = await updatePlayerModData(GUID, publicMod, modData);

        logger.info(`Public player data saved successfully for GUID ${GUID} and mod ${mod}`, { GUID, mod });
        logger.debug('runSavePublic result', { result });
        return res.json(modData); // see runSave
    } catch (err) {
        logger.error(`Error saving public player data for GUID ${GUID} and mod ${mod}: ${err.message}`, { error: err });
        return res.status(500).json({ error: err.message });
    }
}

/**
 * Runs a transaction that increments a specified field within a player's document.
 */
async function runTransaction(req, res) {
    const GUID = NormalizeToGUID(req.params.GUID);
    const mod = req.params.mod;
    logger.info(`Player transaction request`, { GUID, mod });
    
    try {
        const transactionData = req.body;
        logger.debug('Transaction payload received', { transactionData });
        if (typeof transactionData.Element !== "string" || transactionData.Element === "" || transactionData.Value === undefined) {
            logger.warn(`Invalid transaction payload for GUID ${GUID} and mod ${mod}`, { GUID, mod, body: req.body });
            return res.status(200).json({ Status: "Error", ID: GUID, Mod: mod, Value: 0, Element: "", Error: 'Invalid transaction payload. Must include Element and Value.' }); // 200 + Status like the Globals/Object routes
        }
        
        logger.debug(`Processing transaction on Element ${transactionData.Element} with value ${transactionData.Value}`, { GUID, mod });
        const result = await runPlayerTransaction(transactionData, mod, GUID);
        logger.debug('runPlayerTransaction returned', { result });
        
        logger.info(`Player transaction completed for GUID ${GUID} and mod ${mod} on element ${transactionData.Element}`, { GUID, mod, result });
        return res.json(result);
    } catch (err) {
        logger.error(`Error in player transaction for GUID ${GUID} and mod ${mod} on element ${req.body.Element}: ${err.message}`, { error: err });
        return res.status(500).json({ Status: "Error", ID: GUID, Mod: mod, Error: err.message });
    }
}

/**
 * Runs a validated transaction that increments a field within limits.
 */
async function runValidatedTx(req, res) {
    const GUID = NormalizeToGUID(req.params.GUID);
    const mod = req.params.mod;
    logger.info(`Validated transaction request`, { GUID, mod });

    try {
        const transactionData = req.body;
        logger.debug('Validated transaction payload received', { transactionData });
        if (typeof transactionData.Element !== "string" || transactionData.Element === "" || transactionData.Value === undefined ||
            transactionData.Min === undefined || transactionData.Max === undefined) {
            logger.warn(`Invalid validated transaction payload for GUID ${GUID} and mod ${mod}`, { GUID, mod, body: req.body });
            return res.status(200).json({ Status: "Error", ID: GUID, Mod: mod, Value: 0, Element: "",
                Error: 'Invalid transaction payload. Must include Element, Value, Min, and Max.'
            }); // 200 + Status like the Globals/Object routes
        }
        
        logger.debug(`Processing validated transaction on Element ${transactionData.Element} with value ${transactionData.Value} (Min: ${transactionData.Min}, Max: ${transactionData.Max})`, { GUID, mod });
        const result = await runValidatedPlayerTransaction(transactionData, mod, GUID);
        logger.debug('runValidatedPlayerTransaction returned', { result });
        
        logger.info(`Validated player transaction completed for GUID ${GUID}, mod ${mod} on element ${transactionData.Element}`, { GUID, mod, result });
        return res.json(result);
    } catch (err) {
        logger.error(`Error in validated player transaction for GUID ${GUID} and mod ${mod} on element ${req.body.Element}: ${err.message}`, { error: err });
        return res.status(500).json({ Status: "Error", ID: GUID, Mod: mod, Error: err.message });
    }
}

async function Transaction(req, res) {
    const GUID = NormalizeToGUID(req.params.GUID);
    const mod = req.params.mod;
    logger.debug(`Received Transaction call for GUID ${GUID} and mod ${mod}`, { GUID, mod, clientIP: req.ip });
    let RawData = req.body;
    logger.debug('Raw transaction payload', { RawData });
    if (RawData.Min !== undefined && RawData.Max !== undefined) {
        logger.debug('Routing to validated transaction');
        runValidatedTx(req, res);
    } else {
        logger.debug('Routing to normal transaction');
        runTransaction(req, res);
    }
}

/**
 * Deletes a mod's data from a player document
 */
async function runDelete(req, res) {
    const GUID = NormalizeToGUID(req.params.GUID);
    const mod = req.params.mod;
    
    logger.info(`Player delete request`, { GUID, mod });
    
    try {
        const result = await deletePlayerModData(GUID, mod);
        
        if (!result.success || !result.deleted) {
            logger.warn(`Player mod data not found or not deleted`, { GUID, mod, result });
            return res.status(200).json({ Status: "NotFound", Error: 'Player or mod data not found', deleted: false }); // 200 + Status so the mod maps it to UF_NOTFOUND
        }
        
        logger.info(`Player mod data deleted successfully`, { 
            GUID, 
            mod, 
            modifiedCount: result.modifiedCount
        });
        
        return res.status(200).json({
            success: true,
            deleted: true,
            modifiedCount: result.modifiedCount
        });
    } catch (err) {
        logger.error(`Error deleting player mod data for GUID ${GUID} and mod ${mod}: ${err.message}`, { error: err });
        return res.status(500).json({ error: err.message });
    }
}

module.exports = router;
