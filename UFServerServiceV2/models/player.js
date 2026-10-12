// models/players.js
const { createHash } = require('crypto');
const { buildUpdateDoc, processValue, createLogger, getByPath } = require('../utils');
const { getDb } = require('./db');
const logger = createLogger(global.logger, 'db.player');

// The :mod URL segment becomes a top-level key of the Players document, so these names (the
// document's own identity/auth/link fields, the Public container, Mongo's _id) must never be a
// mod: Save/Delete with mod=GUID orphaned the whole player, mod=AUTH was overwritten by every token
// renewal, mod=Discord broke the Discord link. A leading '.' segment match also blocks "Discord.id".
const RESERVED_PLAYER_MOD = /^(GUID|AUTH|Discord|Public|LastUpdate|_id)(\.|$)|^\$/;

// find() cannot project an array index ("Bank.arr.0" comes back as arr: []), so project up to the
// first numeric segment and read the full path with getByPath.
const projectPath = (field) => ({ [field.split(/\.\d+(?=\.|$)/)[0]]: 1 });
function isReservedPlayerMod(mod) {
    return RESERVED_PLAYER_MOD.test(String(mod));
}

/**
 * Returns the "Players" collection using the shared pooled connection.
 *
 * @deprecated Use getCollection() instead - this is kept for backwards compatibility
 */
async function getClientAndCollection() {
    const db = await getDb();
    const collection = db.collection("Players");
    // Return a dummy client with a no-op close for backwards compatibility
    return { client: { close: () => {} }, collection };
}

/**
 * Returns the "Players" collection using the shared pooled connection.
 */
async function getCollection() {
  const db = await getDb();
  return db.collection("Players");
}

/**
 * Finds a player document by GUID.
 * @param {string} GUID - The player's GUID.
 * @returns {Promise<Object|null>} - The player document, or null if not found.
 */
async function getPlayer(GUID, throwOnError = false) {
    const collection = await getCollection();
    try {
        const player = await collection.findOne({ GUID });
        return player;
    } catch (err) {
        logger.error(`Error in getPlayer: ${err.message}. GUID: ${GUID}`, { error: err, stack: err.stack });
        // Default: swallow to null (a missing player and a DB blip look the same
        // to callers that only need best-effort data). Callers that MUST tell a
        // transient DB failure apart from a genuinely absent player opt in with
        // throwOnError - e.g. Discord GetUserAndRoles, where a false "not found"
        // makes the game client wipe its cached profile and re-prompt.
        if (throwOnError) throw err;
        return null;
    }
}

/**
 * Retrieves specific mod data for a player by GUID.
 * @param {string} GUID - The player's GUID.
 * @param {string} mod - The name of the mod data to retrieve.
 * @returns {Promise<Object|null>} - The mod-specific data for the player, or null if not found.
 */
async function getPlayerModData(GUID, mod, keyOverride, throwOnError = false) {
    const player = await getPlayer(GUID, throwOnError);
    try {
        if (player) {
            // Resolve the stored value at `key`, which may be a dotted path.
            // Public data is stored nested under "Public.<mod>" (see
            // updatePlayerModData with $set on a dotted key), so PublicLoad must
            // pass keyOverride = "Public.<mod>" to read it - and must NOT fall
            // through to the private top-level player[mod] value.
            const key = keyOverride || mod;
            const value = String(key).split('.').reduce((o, k) => (o == null ? undefined : o[k]), player);
            if (value !== undefined) {
                logger.info(`Retrieving mod data for key: ${key} and GUID: ${GUID}`);
                return value;
            }
        }
        return null;
    } catch (err) {
        logger.warn(`Error in getPlayerModData: ${err.message}. GUID: ${GUID}, mod: ${mod}`, { error: err, stack: err.stack });
        return null;
    }
}

/**
 * Checks if a player with the given GUID exists in the database.
 * @param {string} GUID - The player's GUID.
 * @returns {Promise<boolean>} - True if the player exists, false otherwise.
 */
async function playerExists(GUID) {
    const collection = await getCollection();
    try {
        const count = await collection.countDocuments({ GUID });
        return count === 1;
    } catch (err) {
        logger.warn(`Error in playerExists: ${err.message}. GUID: ${GUID}`, { error: err, stack: err.stack });
        throw err;
    }
}

/**
 * Inserts a new player document into the Players collection.
 * @param {Object} doc - The document to insert.
 * @returns {Promise<Object>} - The result of the insert operation.
 */
async function newPlayer(GUID, doc) {
    const collection = await getCollection();
    try {
        doc.GUID = GUID;
        const result = await collection.insertOne(doc);
        return result;
    } catch (err) {
        logger.warn(`Error in newPlayer/insertPlayer: ${err.message}. GUID: ${GUID}`, { error: err, stack: err.stack });
        throw err;
    }
}

/**
 * Updates a player document using the provided query and update document.
 * @param {Object} query - The query object to match the player (usually { GUID }).
 * @param {Object} updateDoc - The update document (using $set, $push, etc.).
 * @param {Object} options - Options for the update (e.g., upsert).
 * @returns {Promise<Object>} - The result of the update operation.
 */
async function updatePlayer(GUID, updateDoc, options = {}) {
    const collection = await getCollection();
    try {
        const result = await collection.updateOne({ GUID }, { $set: updateDoc }, options);
        return result;
    } catch (err) {
        logger.warn(`Error in updatePlayer: ${err.message}. GUID: ${GUID}`, { error: err, stack: err.stack });
        throw err;
    }
}

/**
 * Updates specific mod data for a player.
 * @param {string} GUID - The player's GUID.
 * @param {string} mod - The name of the mod to update.
 * @param {Object} modData - The data to store for the mod.
 * @returns {Promise<Object>} - The result of the update operation.
 */
async function updatePlayerModData(GUID, mod, modData) {
    const collection = await getCollection();
    try {
        const updateDoc = { $set: { [mod]: modData } };
        // Upsert so saving for a not-yet-existing player is a single atomic op
        // instead of a check-then-insert race (which created duplicate player
        // documents under concurrent joins in cluster mode).
        const result = await collection.updateOne({ GUID }, updateDoc, { upsert: true });
        logger.info(`Updated player mod data for GUID: ${GUID}, mod: ${mod}. Matched count: ${result.matchedCount}`);
        return result;
    } catch (err) {
        logger.warn(`Error in updatePlayerModData: ${err.message}. GUID: ${GUID}, mod: ${mod}`, { error: err, stack: err.stack });
        throw err;
    }
}

/**
 * Stores mod data only where it is absent (a server Load's default); never overwrites, creates the player doc if needed.
 */
async function insertPlayerModDataIfAbsent(GUID, mod, modData) {
    const collection = await getCollection();
    const fill = () => collection.updateOne({ GUID, [mod]: { $exists: false } }, { $set: { [mod]: modData } });
    if ((await fill()).matchedCount > 0) return;
    try {
        await collection.updateOne({ GUID }, { $setOnInsert: { [mod]: modData } }, { upsert: true });
    } catch (err) {
        if (err.code !== 11000) throw err;
        await fill(); // a concurrent first save/load created the player doc between the two steps (Players.GUID is unique)
    }
}

/**
 * Updates a specific field in a player's document.
 *
 * @param {string} GUID - The player's unique identifier.
 * @param {string} mod - The module/property name in the document.
 * @param {string} element - The specific field (under mod) to update.
 * @param {string} operation - The update operation ("set", "pull", "push", "unset", "mul", "rename", "pullAll").
 * @param {*} value - The value to update with.
 *
 * @returns {Promise<Object>} - The result of the update operation.
 */
async function updatePlayerField(GUID, mod, element, operation, value) {
    const collection = await getCollection();
    try {
        const processedValue = processValue(value);
        const updateDoc = buildUpdateDoc(mod, element, operation, processedValue);
        const result = await executeUpdate(collection, GUID, updateDoc);
        logger.info(`Updated player field for GUID: ${GUID}, mod: ${mod}, element: ${element}, operation: ${operation}. Matched: ${result.matchedCount}, Modified: ${result.modifiedCount}`);
        return result;
    } catch (err) {
        logger.warn(`Error in updatePlayerField: ${err.message}. GUID: ${GUID}, mod: ${mod}, element: ${element}, operation: ${operation}`, { error: err, stack: err.stack });
        throw err;
    }
}

async function executeUpdate(collection, GUID, updateDoc) {
    const query = { GUID };
    const options = { upsert: false };
    return await collection.updateOne(query, updateDoc, options);
}

/**
 * Runs a transaction that increments a specified field within a player's document.
 *
 * @param {Object} data - Transaction data containing:
 *   - Element: the field name under the module (mod) to update.
 *   - Value: the number to increment by.
 * @param {string} mod - The module name (used as the base key for the field).
 * @param {string} GUID - The player's unique identifier.
 *
 * @returns {Promise<Object>} - An object with the update result.
 */
async function runPlayerTransaction(data, mod, GUID) {
    const collection = await getCollection();
    try {
        const query = { GUID };
        const field = `${mod}.${data.Element}`;
        const update = { $inc: { [field]: data.Value } };

        // Return the value THIS increment produced, not a later re-read (concurrent transactions all
        // reported the same final value, so a mod using the result as a sequence handed out duplicates).
        const doc = await collection.findOneAndUpdate(query, update, { returnDocument: 'after', projection: projectPath(field) });
        if (doc) {
            const newValue = getByPath(doc, field); // dotted Element ("Stats.Kills") comes back nested
            logger.info(`Transaction successful for mod: ${mod}, GUID: ${GUID}, element: ${field}, incrementBy: ${data.Value}, newValue: ${newValue}`, { mod, GUID, element: field });
            return { Status: "Success", ID: GUID, Mod: mod, Value: newValue, Element: data.Element };
        } else {
            logger.warn(`Transaction failed: Invalid ID for mod: ${mod}, GUID: ${GUID}, element: ${data.Element}`, { mod, GUID, element: data.Element });
            return { Status: "NotFound", ID: GUID, Mod: mod, Value: 0, Element: data.Element };
        }
    } catch (err) {
        logger.error(`Transaction error for mod: ${mod}, GUID: ${GUID}, element: ${data.Element}: ${err.message}`, { error: err, stack: err.stack });
        return { Status: "Error", ID: GUID, Mod: mod, Value: 0, Element: data.Element };
    }
}

/**
 * Performs a validated numeric increment operation on a player's mod element within specified limits.
 * 
 * @async
 * @function runValidatedPlayerTransaction
 * @param {Object} data - Transaction data
 * @param {string} data.Element - Name of the element to update
 * @param {number} data.Value - Increment value (can be negative)
 * @param {number} data.Max - Maximum allowed value after increment
 * @param {number} data.Min - Minimum allowed value after increment
 * @param {string} mod - Mod name that contains the element
 * @param {string} GUID - Player's unique identifier
 * @returns {Promise<Object>} Transaction result
 */
async function runValidatedPlayerTransaction(data, mod, GUID) {
    const collection = await getCollection();
    try {
        const query = { GUID };
        const field = `${mod}.${data.Element}`;

        // Atomic bounds-checked update: the filter ensures the current value
        // is in the range that would keep the result within [Min, Max] after $inc.
        const minCurrent = data.Min - data.Value;
        const maxCurrent = data.Max - data.Value;
        const filter = { ...query, [field]: { $exists: true, $gte: minCurrent, $lte: maxCurrent } };
        const result = await collection.findOneAndUpdate(
            filter,
            { $inc: { [field]: data.Value } },
            { returnDocument: 'after', projection: projectPath(field) }
        );

        if (result) {
            const finalValue = getByPath(result, field); // dotted Element comes back nested
            logger.info(`Validated transaction successful for mod: ${mod}, GUID: ${GUID}, element: ${field}, incrementBy: ${data.Value}, newValue: ${finalValue}`, { mod, GUID, element: field });
            return { Status: "Success", Error: "", ID: GUID, Mod: mod, Value: finalValue, Element: data.Element };
        }

        // The atomic update didn't match — determine why.
        const doc = await collection.findOne(query, { projection: projectPath(field) });
        const oldValue = getByPath(doc, field);

        if (typeof oldValue === "undefined") {
            logger.warn(`Validated transaction failed: Invalid ID or element for mod: ${mod}, GUID: ${GUID}, element: ${data.Element}`, { mod, GUID, element: data.Element });
            return { Status: "NotFound", Error: "Element or object not found", ID: GUID, Mod: mod, Value: 0, Element: data.Element };
        }

        logger.info(`Transaction out of range for mod: ${mod}, GUID: ${GUID}, element: ${data.Element}. currentValue: ${oldValue}, attempted: ${data.Value}, range: [${data.Min}, ${data.Max}]`, { mod, GUID, element: data.Element });
        return { Status: "Error", Error: "Out of Range", ID: GUID, Mod: mod, Value: oldValue, Element: data.Element };
    } catch (err) {
        logger.error(`Validated transaction error for mod: ${mod}, GUID: ${GUID}, element: ${data.Element}: ${err.message}`, { error: err, stack: err.stack });
        return { Status: "Error", Error: `Err: ${err}`, ID: GUID, Mod: mod, Value: 0, Element: data.Element };
    }
}

/**
 * Save AUTH token to player.
 * @param {string} GUID - Player's GUID
 * @param {string} auth - Authentication token to save
 * @returns {Promise<Object>} - The result of the operation
 */
async function saveAuthToken(GUID, auth) {    
    try {
        if (!auth) {
            logger.warn(`Missing AUTH token for GUID: ${GUID}`);
            throw new Error('Missing AUTH token');
        }
        
        let AUTH = await createHash('sha256').update(auth).digest('base64');
        // Single atomic upsert instead of check-then-insert (which raced two
        // concurrent first-time logins into duplicate player documents).
        await updatePlayer(GUID, { AUTH }, { upsert: true });

        logger.info(`AUTH token saved successfully for GUID: ${GUID}`);
        return true;
    } catch (err) {
        logger.error(`Error saving AUTH token for GUID: ${GUID}: ${err.message}`, { error: err, stack: err.stack });
        return false;
    }
}

/**
 * Deletes a mod's data from a player document
 * 
 * @async
 * @function deletePlayerModData
 * @param {string} GUID - The player's GUID
 * @param {string} mod - The mod namespace to delete
 * @returns {Promise<Object>} Result of deletion operation
 */
async function deletePlayerModData(GUID, mod) {
  try {
    const collection = await getCollection();
    
    logger.info('[DB][DELETE] Deleting player mod data', { GUID, mod });
    
    // Use $unset to remove the mod field from the player document
    const result = await collection.updateOne(
      { GUID },
      { $unset: { [mod]: "" } }
    );
    
    if (result.matchedCount === 0) {
      logger.warn('[DB][DELETE] Player not found for mod deletion', { GUID, mod });
      return { success: false, deleted: false, matchedCount: 0, modifiedCount: 0 };
    }
    
    if (result.modifiedCount === 0) {
      logger.warn('[DB][DELETE] Mod data did not exist on player', { GUID, mod });
      return { success: false, deleted: false, matchedCount: result.matchedCount, modifiedCount: 0 };
    }
    
    logger.info('[DB][DELETE] Player mod data deleted successfully', { 
      GUID, 
      mod, 
      modifiedCount: result.modifiedCount 
    });
    
    return { 
      success: true, 
      deleted: true, 
      matchedCount: result.matchedCount, 
      modifiedCount: result.modifiedCount 
    };
  } catch (err) {
    logger.error('[DB][DELETE] Error deleting player mod data', { 
      GUID, 
      mod, 
      error: err.message 
    });
    throw err;
  }
}

module.exports = {
    getClientAndCollection,
    isReservedPlayerMod,
    getPlayer,
    getPlayerModData,
    insertPlayerModDataIfAbsent,
    playerExists,
    updatePlayerModData,
    newPlayer,
    updatePlayer,
    updatePlayerField,
    runPlayerTransaction,
    runValidatedPlayerTransaction,
    saveAuthToken,
    deletePlayerModData
};
