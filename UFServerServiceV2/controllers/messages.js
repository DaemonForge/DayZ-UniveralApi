/**
 * controllers/messages.js
 *
 * This Module defines the Express routes for the Message Queue API.
 *
 * Endpoints:
 *  - POST /Messages/Meta/:Mod/:Queue
 *      * Allows the server (server authentication only) to update meta data for the Queue.
 *      * Request body may include:
 *            {
 *              "Order": "FIFO" | "LIFO",
 *              "AllowPlayerWrites": 1 | 0,
 *              "Kind": "string" | "object" | ""   (optional; pins / unpins the message kind)
 *            }
 *      * Returns:
 *            {
 *              Status: "Success" | "Error",
 *              Error: "Error message if any"
 *            }
 *
 *  - POST /Messages/Read/:Mod/:Queue
 *      * Reads messages for the authenticated user (or server).
 *      * Request body should include: { "Limit": number }
 *          - If limit is -1, return all messages.
 *          - If limit is 0, return an empty array (but still update the pointer for a player).
 *      * A server request has its own pointer too, keyed by the auth KEY it presented
 *        ("Server:<fingerprint>"), so every server reads every message once. Servers that
 *        share one key share one pointer.
 *      * Returns:
 *            {
 *              Status: "Success" | "Empty" | "Error",
 *              Error: "Error message if any",
 *              Messages: [ Array of message contents ]
 *            }
 *
 *  - POST /Messages/Write/:Mod/:Queue
 *      * Inserts a new message into the specified Mod/Queue.
 *      * Request body should include: { "Message": <message content> }
 *      * For player-authenticated requests, checks the Queue's meta to ensure that player writes are allowed.
 *      * Returns:
 *            {
 *              Status: "Success" | "NoAuth" | "Error",
 *              Error: "Error message if any"
 *            }
 *
 *  - POST /Messages/Reset/:Mod/:Queue
 *      * Resets the specified Mod/Queue by updating its global reset pointer.
 *      * Subsequent reads only return messages enQueued after this reset.
 *      * This endpoint is accessible only to the server.
 *      * Returns:
 *            {
 *              Status: "Success" | "Error",
 *              Error: "Error message if any"
 *            }
 *
 * All responses include a top-level "Status" property.
 *
 */

const express = require("express");
const router = express.Router();
const {
  getQueueMeta,
  updateQueueMeta,
  pinQueueKind,
  resetQueue,
  getPlayerStatus,
  updatePlayerStatus,
  insertMessage,
  readMessages,
  readMessagesAndUpdatePointer,
  readLatestMessagesAndUpdatePointer,
  purgeOldMessages,
  getQueueStats,
  visibleBefore
} = require("../models/messages");
const { requireServerAuth, requirePlayerOrServerAuth} = require('../auth/utils')
const { GenerateLimiter, createLogger, keyFingerprint } = require('../utils');
const logger = createLogger(global.logger, 'messages');

// Apply rate limiting: 400 requests per 10 seconds.
router.use(GenerateLimiter(global.config.RequestLimitQuery || 400, 10));

// Player-written messages are capped like player log entries (413 TooLarge, the one deliberate
// 4xx besides auth). Server writers are bounded by MaxBodySize only.
const MAX_PLAYER_MESSAGE_BYTES = 64 * 1024;

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// A queue carries either strings (UStringMessage / UReadMsgString) or objects (UMessage<T> /
// UReadMsg<T>); the mod's typed reader fails the WHOLE page on a mismatch, after the pointer moved.
const kindOf = (message) => typeof message === 'string' ? 'string' : (isPlainObject(message) ? 'object' : null);

/**
 * Who is reading. Players: the GUID the middleware verified (no second jwt.verify, which logged a
 * WARN for every server key). Servers: a pointer per auth KEY. The label-based identity it replaces
 * ("Server" for every unlabelled key) made two servers polling one broadcast queue competing
 * consumers, each event reaching only one of them. The legacy id is passed along so an upgraded
 * install continues from its old pointer instead of replaying the queue.
 */
function readerIdentity(req) {
  if (!req.isServer) return { identifier: req.GUID, legacyIdentifier: null };
  // A key with a unique label keeps the label as its identity: it is the id the legacy pointer
  // doc already uses, and it survives a key rotation (a per-key id would replay the whole queue
  // the first time a regenerated key polls). Unlabelled or duplicate-labelled keys get a per-key
  // id, seeded once from the legacy shared "Server" pointer.
  const labels = Array.isArray(global.config.ServerAuthLabels) ? global.config.ServerAuthLabels : [];
  const label = typeof req.serverId === 'string' ? req.serverId.trim() : '';
  if (label && labels.filter((l) => String(l || '').trim() === label).length === 1) {
    return { identifier: label, legacyIdentifier: null };
  }
  // Duplicate-labelled keys shared a pointer doc named after the label before the per-key ids.
  return { identifier: `Server:${keyFingerprint(req.headers['auth-key'])}`, legacyIdentifier: label || "Server" };
}

/**
 * POST: /Messages/Read/:Mod/:Queue
 *
 * Description: Reads messages for the authenticated user (or server).
 * Returns all messages enQueued after the later of the global reset pointer or the reader's
 * last-read pointer, then advances that pointer (players: per GUID; servers: per auth key).
 *
 * Returns:
 * {
 *   Status: "Success" | "Empty" | "Error",
 *   Error: "Error message if any",
 *   messages: [ Array of Messages ]
 * }
 *
 * @async
 * @function runReadMessages
 */
router.post("/Read/:Mod/:Queue", requirePlayerOrServerAuth, runReadMessages);
async function runReadMessages(req, res) {
  try {
    const ModName = req.params.Mod;
    const QueueName = req.params.Queue;
    
    // Validate mod and queue names (prevent injection/path traversal)
    if (!isValidQueueName(ModName) || !isValidQueueName(QueueName)) {
      logger.warn(`Invalid mod or queue name: Mod="${ModName}", Queue="${QueueName}"`);
      return res.status(400).json({ Status: "Error", Error: "Invalid mod or queue name" });
    }
    
    const limitParam = req.body.Limit;
    let limit = parseInt(limitParam, 10);
    if (isNaN(limit)) {
      logger.debug("Invalid limit value provided");
      return res.status(400).json({ Status: "Error", Error: "Invalid limit value" });
    }
    
    // Check for SkipToLatest parameter - if true, skip older messages and return only the latest N
    const skipToLatest = req.body.SkipToLatest === 1 || req.body.SkipToLatest === true;
    
    const { identifier, legacyIdentifier } = readerIdentity(req);
    logger.info(`Queue read request`, { ModName, QueueName, identifier, limit, skipToLatest });
    
    // Get the Queue meta.
    const meta = await getQueueMeta(ModName, QueueName);
    const sortOrder = meta.order === "LIFO" ? -1 : 1;
    logger.debug(`Using sortOrder: ${sortOrder}`);
    
    // For limit = 0, move the pointer to the visibility horizon and return an empty array.
    // This is useful for "catching up" without retrieving messages.
    if (limit === 0) {
      logger.debug("Limit is 0: updating pointer and returning empty messages array");
      await updatePlayerStatus(ModName, QueueName, identifier, visibleBefore());
      return res.status(200).json({ Status: "Empty", Messages: [] });
    }
    
    let rawMessages, newPointer;
    
    if (skipToLatest && limit > 0) {
      // SkipToLatest mode: Get the latest N messages regardless of read pointer,
      // then update the pointer to skip all older messages
      const result = await readLatestMessagesAndUpdatePointer(
        ModName,
        QueueName,
        identifier,
        meta.resetAt,
        limit,
        legacyIdentifier
      );
      rawMessages = result.messages;
      newPointer = result.newPointer;
    } else {
      // Normal mode: Use atomic read-and-update operation to prevent race conditions
      const result = await readMessagesAndUpdatePointer(
        ModName,
        QueueName,
        identifier,
        meta.resetAt,
        sortOrder,
        limit,
        legacyIdentifier
      );
      rawMessages = result.messages;
      newPointer = result.newPointer;
    }
    
    logger.debug(`Retrieved ${rawMessages.length} raw messages`);
    
    // Typed writers already store objects; parsing string-queue text that happens to be JSON broke UReadMsgString (UF_JSONERROR, whole page lost)
    const Messages = rawMessages.map(msg => msg.Message);
    
    if (newPointer) {
      logger.debug(`Pointer updated to: ${newPointer}`);
    }
    
    const Status = rawMessages.length > 0 ? "Success" : "Empty";
    logger.debug(`Final response Status: ${Status}`);
    return res.status(200).json({ Status, Messages });
  } catch (err) {
    logger.error(`Error reading from Mod "${req.params.Mod}" Queue "${req.params.Queue}": ${err.message}`, err);
    return res.status(500).json({ Status: "Error", Error: "Internal Server Error" });
  }
}

/**
 * Validates that a queue/mod name contains only safe characters.
 * @param {string} name - The name to validate
 * @returns {boolean} True if valid
 */
function isValidQueueName(name) {
  if (!name || typeof name !== 'string') return false;
  if (name.length > 100) return false;
  // Allow alphanumeric, dash, underscore, and period
  return /^[a-zA-Z0-9_\-\.]+$/.test(name);
}

/**
 * POST: /Messages/Write/:Mod/:Queue
 * 
 * Description: Inserts a new message into the specified Mod/Queue.
 * 
 * Returns:
 * {
 *   Status: "Success" | "NoPerms" | "Error",
 *   Error: "Error message if any"
 * }
 * A player write on a queue without AllowPlayerWrites answers HTTP 200 {Status:"NoPerms"}:
 * it is a business-rule rejection, and a 4xx would make the mod client renew its token.
 *
 * @async
 * @function runWriteMessage
 */
router.post("/Write/:Mod/:Queue", requirePlayerOrServerAuth, runWriteMessage);
async function runWriteMessage(req, res) {
  try {
    const ModName = req.params.Mod;
    const QueueName = req.params.Queue;

    // Validate mod and queue names
    if (!isValidQueueName(ModName) || !isValidQueueName(QueueName)) {
      logger.warn(`Invalid mod or queue name: Mod="${ModName}", Queue="${QueueName}"`);
      return res.status(400).json({ Status: "Error", Error: "Invalid mod or queue name" });
    }

    if (req.body.Message === undefined) {
      logger.warn(`Missing message field in request body for Mod "${ModName}" Queue "${QueueName}"`);
      return res.status(400).json({ Status: "Error", Error: "Missing message field" });
    }

    const message = req.body.Message;
    const kind = kindOf(message);
    const isServer = req.isServer;
    const actorId = isServer ? (req.serverId || "Server") : req.GUID;

    if (!isServer) {
      // null / number / boolean / array can never be read by either mod reader.
      if (!kind) {
        return res.status(400).json({ Status: "Error", Error: "Message must be a string or an object" });
      }
      if (Buffer.byteLength(JSON.stringify(message)) > MAX_PLAYER_MESSAGE_BYTES) {
        return res.status(413).json({ Status: "Error", Error: "TooLarge" });
      }
    }

    const meta = await getQueueMeta(ModName, QueueName);
    if (!isServer) {
      if (!meta.allowPlayerWrites) {
        logger.warn(`Player writes are not allowed for Mod "${ModName}" Queue "${QueueName}"`);
        return res.status(200).json({ Status: "NoPerms", Error: "Player writes are not allowed for this Queue" });
      }
      if (meta.kind && meta.kind !== kind) {
        logger.warn(`Rejected ${kind} message on a ${meta.kind} queue`, { ModName, QueueName, actorId });
        return res.status(200).json({ Status: "Error", Error: `This queue carries ${meta.kind} messages` });
      }
    }
    // Only SERVER writes pin the queue's message kind (or re-pin it). A player's first write must
    // never be able to lock a player-written queue to the wrong kind for everyone else; a server
    // that wants a player-written queue typed declares it with Meta { Kind } or writes once.
    if (kind && isServer && meta.kind !== kind) {
      if (meta.kind) {
        await updateQueueMeta(ModName, QueueName, { kind }); // a typed queue changes kind: the server decides
      } else {
        const held = await pinQueueKind(ModName, QueueName, kind); // unpinned: first concurrent server writer wins
        if (held !== kind) {
          logger.warn(`Lost the kind pin race: ${kind} message on a ${held} queue`, { ModName, QueueName, actorId });
          return res.status(200).json({ Status: "Error", Error: `This queue carries ${held} messages` });
        }
      }
    }

    logger.info(`Message enqueued`, { ModName, QueueName, actorId });
    await insertMessage(ModName, QueueName, actorId, message);
    return res.status(200).json({ Status: "Success" });
  } catch (err) {
    logger.error(`Error writing to Mod "${req.params.Mod}" Queue "${req.params.Queue}": ${err.message}`, err);
    return res.status(500).json({ Status: "Error", Error: "Internal Server Error" });
  }
}

/**
 * POST: /Messages/Reset/:Mod/:Queue
 * 
 * Description: Resets the specified Mod/Queue by updating its global reset pointer.
 * 
 * Returns:
 * {
 *   Status: "Success" | "Error",
 *   Error: "Error message if any"
 * }
 *
 * @async
 * @function runResetQueue
 */
router.post("/Reset/:Mod/:Queue", requireServerAuth, runResetQueue);
async function runResetQueue(req, res) {
  try {
    const ModName = req.params.Mod;
    const QueueName = req.params.Queue;
    
    // Validate mod and queue names
    if (!isValidQueueName(ModName) || !isValidQueueName(QueueName)) {
      logger.warn(`Invalid mod or queue name: Mod="${ModName}", Queue="${QueueName}"`);
      return res.status(400).json({ Status: "Error", Error: "Invalid mod or queue name" });
    }
    
    logger.info(`Queue reset request`, { ModName, QueueName });
    const resetTime = await resetQueue(ModName, QueueName);
    logger.debug(`Queue reset for Mod "${ModName}" Queue "${QueueName}" at ${resetTime.toISOString()}`);
    return res.status(200).json({ Status: "Success", Error: "", ResetAt: resetTime.toISOString() });
  } catch (err) {
    logger.error(`Error resetting Mod "${req.params.Mod}" Queue "${req.params.Queue}": ${err.message}`, err);
    return res.status(500).json({ Status: "Error", Error: err.message });
  }
}

/**
 * POST: /Messages/Purge/:Mod/:Queue
 * 
 * Description: Purges old messages from the specified Mod/Queue.
 * This is useful for cleaning up old messages to prevent unbounded database growth.
 * 
 * Request body:
 * {
 *   "OlderThanDays": number (optional, defaults to 30)
 * }
 * 
 * Returns:
 * {
 *   Status: "Success" | "Error",
 *   Error: "Error message if any",
 *   DeletedCount: number
 * }
 *
 * @async
 * @function runPurgeQueue
 */
router.post("/Purge/:Mod/:Queue", requireServerAuth, runPurgeQueue);
async function runPurgeQueue(req, res) {
  try {
    const ModName = req.params.Mod;
    const QueueName = req.params.Queue;
    
    // Validate mod and queue names
    if (!isValidQueueName(ModName) || !isValidQueueName(QueueName)) {
      logger.warn(`Invalid mod or queue name: Mod="${ModName}", Queue="${QueueName}"`);
      return res.status(400).json({ Status: "Error", Error: "Invalid mod or queue name" });
    }
    
    // Default to 30 days if not specified. `parseInt(x) || 30` silently turned 0 into 30, and an
    // absurd value made an Invalid Date whose toISOString() threw (500).
    const olderThanDays = req.body.OlderThanDays === undefined ? 30 : Number(req.body.OlderThanDays);
    if (!Number.isInteger(olderThanDays) || olderThanDays < 1 || olderThanDays > 36500) {
      return res.status(400).json({ Status: "Error", Error: "OlderThanDays must be an integer between 1 and 36500" });
    }
    
    const olderThan = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
    logger.info(`Queue purge request`, { ModName, QueueName, olderThan: olderThan.toISOString() });
    
    const deletedCount = await purgeOldMessages(ModName, QueueName, olderThan);
    logger.info(`Purged ${deletedCount} messages for Mod "${ModName}" Queue "${QueueName}"`);
    
    return res.status(200).json({ Status: "Success", Error: "", DeletedCount: deletedCount });
  } catch (err) {
    logger.error(`Error purging Mod "${req.params.Mod}" Queue "${req.params.Queue}": ${err.message}`, err);
    return res.status(500).json({ Status: "Error", Error: err.message });
  }
}

/**
 * GET: /Messages/Stats/:Mod/:Queue
 * 
 * Description: Gets statistics for the specified Mod/Queue.
 * 
 * Returns:
 * {
 *   Status: "Success" | "Error",
 *   Error: "Error message if any",
 *   Stats: { count, oldestMessage, newestMessage }
 * }
 *
 * @async
 * @function runGetStats
 */
router.get("/Stats/:Mod/:Queue", requireServerAuth, runGetStats);
async function runGetStats(req, res) {
  try {
    const ModName = req.params.Mod;
    const QueueName = req.params.Queue;
    
    // Validate mod and queue names
    if (!isValidQueueName(ModName) || !isValidQueueName(QueueName)) {
      logger.warn(`Invalid mod or queue name: Mod="${ModName}", Queue="${QueueName}"`);
      return res.status(400).json({ Status: "Error", Error: "Invalid mod or queue name" });
    }
    
    const stats = await getQueueStats(ModName, QueueName);
    const meta = await getQueueMeta(ModName, QueueName);
    
    return res.status(200).json({ 
      Status: "Success", 
      Error: "", 
      Stats: stats,
      Meta: {
        order: meta.order,
        allowPlayerWrites: meta.allowPlayerWrites,
        kind: meta.kind || "",
        resetAt: meta.resetAt
      }
    });
  } catch (err) {
    logger.error(`Error getting stats for Mod "${req.params.Mod}" Queue "${req.params.Queue}": ${err.message}`, err);
    return res.status(500).json({ Status: "Error", Error: err.message });
  }
}

/**
 * POST: /Messages/Meta/:Mod/:Queue
 * 
 * Description: Allows the server to update meta data for the Queue.
 * 
 * Returns:
 * {
 *   Status: "Success" | "Error",
 *   Error: "Error message if any",
 *   meta: { ...updated meta data }
 * }
 *
 * @async
 * @function runUpdateMeta
 */
router.post("/Meta/:Mod/:Queue", requireServerAuth, runUpdateMeta);
async function runUpdateMeta(req, res) {
  try {
    const ModName = req.params.Mod;
    const QueueName = req.params.Queue;
    
    // Validate mod and queue names
    if (!isValidQueueName(ModName) || !isValidQueueName(QueueName)) {
      logger.warn(`Invalid mod or queue name: Mod="${ModName}", Queue="${QueueName}"`);
      return res.status(400).json({ Status: "Error", Error: "Invalid mod or queue name" });
    }
    
    logger.debug(`Parameters: Mod="${ModName}", Queue="${QueueName}"`);
    const metaData = {};
    logger.debug(`Request body: ${JSON.stringify(req.body)}`);
    
    // Validate 'order'
    if (req.body.Order !== undefined) {
      if (req.body.Order !== "FIFO" && req.body.Order !== "LIFO") {
        logger.debug("Invalid order value provided");
        return res.status(400).json({ Status: "Error", Error: "Invalid order value. Must be 'FIFO' or 'LIFO'." });
      }
      metaData.order = req.body.Order;
    } else {
      logger.debug("Missing order field in body");
      return res.status(400).json({ Status: "Error", Error: "Missing order field" });
    }
    
    // Validate 'allowPlayerWrites'
    if (req.body.AllowPlayerWrites !== undefined) {
      const value = parseInt(req.body.AllowPlayerWrites, 10);
      if (value !== 1 && value !== 0) {
        logger.debug("Invalid allowPlayerWrites value provided");
        return res.status(400).json({ Status: "Error", Error: "Invalid allowPlayerWrites value" });
      }
      metaData.allowPlayerWrites = (value === 1);
    } else {
      logger.debug("Missing allowPlayerWrites field in body");
      return res.status(400).json({ Status: "Error", Error: "Missing allowPlayerWrites field" });
    }

    // Optional 'Kind': "string" | "object" pins the message kind a player-written queue accepts
    // before any message exists (only server writes pin otherwise); "" or null unpins.
    if (req.body.Kind !== undefined) {
      const Kind = req.body.Kind;
      if (Kind === "string" || Kind === "object") {
        metaData.kind = Kind;
      } else if (Kind === "" || Kind === null) {
        metaData.kind = null;
      } else {
        return res.status(400).json({ Status: "Error", Error: "Invalid Kind value. Must be 'string', 'object' or ''." });
      }
    }

    logger.debug(`Updating meta with: ${JSON.stringify(metaData)}`);
    const updatedMeta = await updateQueueMeta(ModName, QueueName, metaData);
    logger.debug(`Queue meta updated for Mod "${ModName}" Queue "${QueueName}" by Server`);
    logger.debug(`Updated meta: ${JSON.stringify(updatedMeta)}`);
    return res.status(200).json({ Status: "Success" });
  } catch (err) {
    logger.error(`Error updating meta for Mod "${req.params.Mod}" Queue "${req.params.Queue}": ${err.message}`, err);
    return res.status(500).json({ Status: "Error", Error: err.message });
  }
}

module.exports = router;
