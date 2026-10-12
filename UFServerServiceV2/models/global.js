// models/globals.js

const { isArray, isObject, isEmpty, processValue, buildUpdateDoc, createLogger, getByPath } = require("../utils");
const { getDb } = require('./db');

const logger = createLogger(global.logger, 'db.global');

// find() cannot project an array index ("Data.arr.0" comes back as arr: []), so project up to the
// first numeric segment and read the full path with getByPath.
const projectPath = (field) => ({ [field.split(/\.\d+(?=\.|$)/)[0]]: 1 });

function normalizeId(id) {
  if (id && typeof id === 'object' && typeof id.toHexString === 'function') {
    return id.toHexString();
  }
  if (id === undefined || id === null) {
    return '';
  }
  return String(id);
}

/**
 * Returns the "Globals" collection from the shared pool (models/db). A per-call MongoClient
 * used to be opened here, paying a full connect/SCRAM/close per Load and stalling 30 s on a DB blip.
 */
async function getCollection() {
  return (await getDb()).collection("Globals");
}

/**
 * Retrieves the Data of a module's global document.
 * A server caller with a non-empty default creates the document when it is missing - one atomic
 * $setOnInsert upsert on the unique Globals.Mod index, so concurrent first loads all get the stored doc.
 * Returns null when there is no document (player caller, or empty default). DB errors throw: the route
 * answers 500 (UF_SERVERERROR), never "no data" that the mod would overwrite with its defaults.
 *
 * @param {string} mod - The module name.
 * @param {Object} [defaultData={}] - Optional default data to create a new document.
 * @param {boolean} [isServer=false]
 * @returns {Promise<Object|null>}
 */
async function getGlobal(mod, defaultData = {}, isServer = false) {
  const collection = await getCollection();
  const query = { Mod: mod };
  if (isServer && !isEmpty(defaultData)) {
    try {
      const doc = await collection.findOneAndUpdate(query, { $setOnInsert: { Mod: mod, Data: defaultData } }, { upsert: true, returnDocument: 'after' });
      return doc.Data ?? null;
    } catch (err) {
      if (err.code !== 11000) throw err; // a concurrent first save/load won the insert: read what it stored
    }
  }
  const doc = await collection.findOne(query);
  return doc ? (doc.Data ?? null) : null;
}

/**
 * Updates a specific field in the global document for a given module.
 * rawData should include:
 *   - Element: The field name (within Data) to update.
 *   - Value: The value to update with.
 *   - Operation: Optional update operator (defaults to "set").
 *
 * Returns true if a document matched, undefined if the module has no global yet, or null on failure
 * (including an unknown operation, which buildUpdateDoc throws on).
 *
 * @param {string} mod - The module name.
 * @param {Object} rawData - Update instructions.
 * @returns {Promise<true|undefined|null>}
 */
async function updateGlobal(mod, rawData) {
  try {
    const collection = await getCollection();
    const element = rawData.Element;
    const operation = rawData.Operation || "set";
    const updateDoc = buildUpdateDoc("Data", element, operation, processValue(rawData.Value));
    const result = await collection.updateOne({ Mod: mod }, updateDoc, { upsert: false });
    if (result.matchedCount >= 1) {
      logger.info(`Updated Global field "${element}" for module "${mod}".`, { mod, element, operation });
      return true; // callers only test null (error) / undefined (no doc); the stored value may legitimately be null
    }
    logger.warn(`Failed to update Global field "${element}" for module "${mod}".`, { mod, element });
    return undefined; // no doc matched (controller answers NotFound); null stays 'error'
  } catch (err) {
    logger.error(`Error in updateGlobal: ${err.message}`, { mod, element: rawData?.Element, error: err });
    return null;
  }
}

/**
 * Performs an increment transaction on a specific global field.
 * rawData should include:
 *   - Element: The field (within Data) to increment.
 *   - Value: The number to increment by.
 *
 * Returns the value THIS increment produced (findOneAndUpdate, not a re-read: concurrent
 * increments used to all report the same final value), undefined if the module has no
 * global yet, or null on failure.
 *
 * @param {string} mod - The module name.
 * @param {Object} rawData - Transaction instructions.
 * @returns {Promise<number|undefined|null>}
 */
async function transactionGlobal(mod, rawData) {
  const field = "Data." + rawData.Element;
  try {
    const collection = await getCollection();
    const doc = await collection.findOneAndUpdate({ Mod: mod }, { $inc: { [field]: rawData.Value } }, { returnDocument: 'after', projection: projectPath(field) });
    if (!doc) return undefined; // no Globals doc for this mod yet (controller answers NotFound)
    const newValue = getByPath(doc.Data, rawData.Element) ?? null; // "Data.a.b" comes back nested; undefined stays reserved for no doc
    logger.info(
      `Transaction on Global for module "${mod}": incremented "${rawData.Element}" by ${rawData.Value}. New value: ${newValue}`,
      { mod, field, incrementBy: rawData.Value, newValue }
    );
    return newValue;
  } catch (err) {
    logger.error(`Error in transactionGlobal: ${err.message}`, { mod, error: err });
    return null;
  }
}

/**
 * Retrieves a lightweight list of all global documents, including the module name and id.
 * Used by the desktop editor to populate the module list.
 *
 * @returns {Promise<Array<{id: string, mod: string}>>}
 */
async function listGlobals() {
  try {
    const collection = await getCollection();
    const docs = await collection
      .find({}, { projection: { Mod: 1, mod: 1, ID: 1, id: 1, Module: 1, module: 1 } })
      .sort({ Mod: 1, mod: 1, ID: 1 })
      .toArray();
    return docs.map((doc) => {
      const modName = doc.Mod
        || doc.mod
        || doc.Module
        || doc.module
        || doc.ID
        || doc.Id
        || doc.id
        || '';
      return {
        id: normalizeId(doc._id),
        mod: String(modName)
      };
    });
  } catch (err) {
    logger.error(`Error in listGlobals: ${err.message}`, { error: err });
    return [];
  }
}

/**
 * Retrieves the full global document for a given module (Globals Editor, Mod Settings templates).
 * Returns null only when there is genuinely no document. A DB error THROWS, like getGlobal: it
 * used to read as "no document", so the Mod Settings template fell back to its defaults with
 * Save enabled and the operator's next Save replaced the mod's real config with them.
 *
 * @param {string} mod
 * @returns {Promise<{id: string, mod: string, data: Object}|null>}
 */
async function getGlobalDocument(mod) {
  try {
    const collection = await getCollection();
    const doc = await collection.findOne({ Mod: mod });
    if (!doc) {
      logger.warn(`getGlobalDocument: Global for module "${mod}" not found.`, { mod });
      return null;
    }
    return {
      id: normalizeId(doc._id),
      mod: doc.Mod,
      data: doc.Data ?? {}
    };
  } catch (err) {
    logger.error(`Error in getGlobalDocument for module "${mod}": ${err.message}`, { mod, error: err });
    throw err;
  }
}

/**
 * Replaces the Data payload for a specific module with the provided document.
 * Upserts the record if it does not exist. This is the Save route and the desktop editor:
 * one atomic write, so concurrent saves never interleave keys and a first save cannot lose
 * to a concurrent one (the unique Globals.Mod index makes the upsert race-safe).
 *
 * @param {string} mod
 * @param {Object} data
 * @returns {Promise<boolean>} true when the document was stored successfully.
 */
async function saveGlobalDocument(mod, data) {
  if (!mod || typeof mod !== 'string') {
    throw new Error('Module name is required to save global data.');
  }
  if ( data === null || (!isObject(data) && !isArray(data)) ) {
    throw new Error('Global data must be a JSON object or array.');
  }

  try {
    const collection = await getCollection();
    const update = { $set: { Mod: mod, Data: data } };
    const result = await collection.updateOne({ Mod: mod }, update, { upsert: true });
    const success = (result.matchedCount === 1 || result.upsertedCount === 1);
    if (success) {
      logger.info(`Saved Global document for module "${mod}".`, { mod, upserted: result.upsertedCount === 1 });
    } else {
      logger.warn(`saveGlobalDocument: No document updated for module "${mod}".`, { mod });
    }
    return success;
  } catch (err) {
    logger.error(`Error in saveGlobalDocument for module "${mod}": ${err.message}`, { mod, error: err });
    throw err;
  }
}

/**
 * Deletes the Global document associated with the provided module name.
 *
 * @param {string} mod
 * @returns {Promise<boolean>} true when a document was removed.
 */
async function deleteGlobal(mod) {
  try {
    const collection = await getCollection();
    const result = await collection.deleteOne({ Mod: mod });
    if (result.deletedCount === 1) {
      logger.info(`Deleted Global document for module "${mod}".`, { mod });
      return true;
    }
    logger.warn(`deleteGlobal: No document deleted for module "${mod}".`, { mod });
    return false;
  } catch (err) {
    logger.error(`Error in deleteGlobal for module "${mod}": ${err.message}`, { mod, error: err });
    throw err;
  }
}

module.exports = {
  getGlobal,
  updateGlobal,
  transactionGlobal,
  listGlobals,
  getGlobalDocument,
  saveGlobalDocument,
  deleteGlobal,
};
