const { Router } = require('express');
const router = Router();
const { requirePlayerOrServerAuth, requireServerAuth, CheckServerAuth } = require('../auth/utils');
const { getGlobal, saveGlobalDocument, transactionGlobal, updateGlobal } = require('../models/global');
const { createLogger, parseWire } = require('../utils');
const logger = createLogger(global.logger, 'DB.global');

// Apply authentication middleware before calling the controller functions.
router.post('/Load/:mod', requirePlayerOrServerAuth, runGet);
router.post('/Save/:mod', requireServerAuth, runSave);
router.post('/Transaction/:mod', requireServerAuth, runTransaction);
router.post('/Update/:mod', requireServerAuth, runUpdate);

/**
 * Retrieves the global data for a given module.
 * If no document exists and a non-empty payload is provided,
 * the model will attempt to create one.
 *
 * Expects:
 *   - req.params.mod: the module name.
 *   - req.body: default data (optional) if a new document should be created.
 *
 * @async
 * @param {object} req - The Express request object.
 * @param {object} res - The Express response object.
 */
async function runGet(req, res) {
  const { mod } = req.params;
  const defaultData = req.body;
  try {
    const data = await getGlobal(mod, defaultData, CheckServerAuth(req.headers['auth-key']));
    // null = no document (player caller, or nothing to create from): echo the default ("{}" -> UF_EMPTY).
    // A DB failure throws instead and lands in the catch as 500, so the mod never mistakes it for "no data".
    res.json(data === null ? defaultData : data);
  } catch (error) {
    logger.error(`runGet error for module "${mod}": ${error.message}`, { mod, error });
    res.status(500).json(defaultData);
  }
}

/**
 * Saves (upserts) the global data for a given module: the body REPLACES the stored Data in one
 * atomic write (the mod docs: "Save the entire state"). The old per-key $set loop merged into the
 * existing document - removed keys lived forever, concurrent saves interleaved keys, and a failure
 * mid-loop left a partial save. Partial changes are what Update is for.
 *
 * Expects:
 *   - req.params.mod: the module name.
 *   - req.body: an object containing the data to save.
 *
 * @async
 * @param {object} req - The Express request object.
 * @param {object} res - The Express response object.
 */
async function runSave(req, res) {
  const { mod } = req.params;
  const rawData = req.body;
  try {
    const ok = await saveGlobalDocument(mod, rawData);
    // Echo the payload (the mod's Save callback expects its own document back); 500 when nothing was stored.
    res.status(ok ? 200 : 500).json(rawData);
  } catch (error) {
    logger.error(`runSave error for module "${mod}": ${error.message}`, { mod, error });
    res.status(500).json(rawData);
  }
}

/**
 * Performs a transaction (increment) on a specific field in the global data.
 *
 * Expects:
 *   - req.params.mod: the module name.
 *   - req.body: an object that must include:
 *       • Element: the field name (inside Data) to update.
 *       • Value: the number to increment by.
 *
 * @async
 * @param {object} req - The Express request object.
 * @param {object} res - The Express response object.
 */
async function runTransaction(req, res) {
  const { mod } = req.params;
  const { Element } = req.body || {};
  if (typeof Element !== "string" || Element === "") { // would otherwise write Data.undefined and answer Success
    return res.status(200).json({ Status: "Error", ID: mod, Value: 0, Element: "", Error: "Element is required" });
  }
  try {
    const newValue = await transactionGlobal(mod, req.body);
    if (newValue === undefined) { // no Globals doc for this mod yet (matchedCount 0)
      res.status(200).json({ Status: "NotFound", ID: mod, Value: 0, Element: req.body.Element });
    } else if (newValue !== null) {
      logger.info(`Transaction successful for module "${mod}" on element "${req.body.Element}". New value: ${newValue}`, { mod, element: req.body.Element, newValue });
      res.json({ Status: "Success", ID: mod, Value: newValue, Element: req.body.Element });
    } else {
      logger.warn(`Transaction failed for module "${mod}" on element "${req.body.Element}"`, { mod, element: req.body.Element });
      res.status(200).json({ Status: "Error", ID: mod, Value: 0, Element: req.body.Element });
    }
  } catch (error) {
    logger.error(`runTransaction error for module "${mod}" on element "${req.body.Element}": ${error.message}`, { mod, error });
    res.status(500).json({ Status: "Error", ID: mod, Value: 0, Element: req.body.Element });
  }
}

/**
 * Updates a specific field in the global data document using a provided operation.
 *
 * @async
 * @param {object} req - The Express request object.
 * @param {object} res - The Express response object.
 */
async function runUpdate(req, res) {
  const { mod } = req.params;
  try {
    const updated = await updateGlobal(mod, { ...req.body, Value: parseWire(req.body.Value) }); // JSON literal in a string (see UFDBEndpoint.Update docs)
    if (updated === undefined) { // no Globals doc for this mod yet
      res.status(200).json({ Status: "NotFound", Element: req.body.Element, ID: mod });
    } else if (updated !== null) {
      logger.info(`Update successful for module "${mod}" on element "${req.body.Element}"`, { mod, element: req.body.Element });
      res.status(200).json({ Status: "Success", Element: req.body.Element, ID: mod });
    } else {
      logger.warn(`Update failed for module "${mod}" on element "${req.body.Element}"`, { mod, element: req.body.Element });
      res.status(200).json({ Status: "Error", Element: req.body.Element, ID: mod });
    }
  } catch (error) {
    logger.error(`runUpdate error for module "${mod}" on element "${req.body.Element}": ${error.message}`, { mod, error });
    res.status(500).json({ Status: "Error", Element: req.body.Element, ID: mod });
  }
}

module.exports = router;
