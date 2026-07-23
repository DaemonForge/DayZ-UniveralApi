/**
 * Models/Messages.js
 *
 * This Module provides database operations for the Message Queue system.
 *
 * Collections:
 *   - "Messages": Stores individual Messages.
 *   - "MessagesMeta": Stores global metadata for each Mod/Queue.
 *       * Fields include:
 *           - resetAt: Global reset timestamp.
 *           - order: "FIFO" or "LIFO" (determines sort order on read).
 *           - allowPlayerWrites: Boolean indicating if players may submit Messages.
 *   - "PlayerMessagesStatus": Stores each player's last-read pointer per Mod/Queue.
 *
 * Uses the application's MongoDB connection style with connection pooling.
 */

const { createLogger } = require('../utils');
const { getDb } = require('./db');
const logger = createLogger(global.logger, 'db.messages');

/**
 * Gets the collections for message operations.
 * Uses pooled connection instead of creating new connections.
 * 
 * @async
 * @function getCollections
 * @returns {Promise<Object>} An object containing:
 *    - messages: The "Messages" collection.
 *    - messagesMeta: The "MessagesMeta" collection.
 *    - playerStatus: The "PlayerMessagesStatus" collection.
 */
async function getCollections() {
  const db = await getDb();
  return {
    messages: db.collection("Messages"),
    messagesMeta: db.collection("MessagesMeta"),
    playerStatus: db.collection("PlayerMessagesStatus")
  };
}

// Default meta settings for a new Queue.
const defaultMeta = {
  resetAt: new Date(0),
  order: "FIFO",           // Default ordering is FIFO.
  allowPlayerWrites: true    // By default, players can write.
};

/**
 * Builds a query matching messages strictly after a (createdAt, _id) cursor.
 *
 * The read pointer is a compound cursor rather than a bare timestamp: multiple
 * messages can share the same createdAt millisecond, and a plain
 * `createdAt > time` comparison would skip any that a previous read's limit
 * left behind at that exact timestamp (silent message loss). Tiebreaking on
 * _id makes reads resume exactly where they stopped.
 *
 * When cursorId is null - a legacy pointer written before this field existed,
 * or a queue-reset boundary that has no associated message - it falls back to
 * the historical `createdAt > time` behavior.
 *
 * @param {string} Mod
 * @param {string} Queue
 * @param {Date} time - The cursor's createdAt.
 * @param {ObjectId|null} cursorId - The cursor's _id, or null for no tiebreak.
 * @returns {Object} A MongoDB filter.
 */
function buildAfterCursorQuery(Mod, Queue, time, cursorId) {
  if (!cursorId) {
    return { Mod, Queue, createdAt: { $gt: time } };
  }
  return {
    Mod,
    Queue,
    $or: [
      { createdAt: { $gt: time } },
      { createdAt: time, _id: { $gt: cursorId } }
    ]
  };
}

/**
 * Resolves the effective read cursor from a player's stored status and the
 * queue's reset time. The reset boundary (which has no _id) wins when it is
 * newer than the player's last read.
 *
 * @param {Object|null} status - The PlayerMessagesStatus doc.
 * @param {Date} resetAt - The queue reset timestamp.
 * @returns {{ time: Date, id: (ObjectId|null) }}
 */
function resolveCursor(status, resetAt) {
  const lastRead = status && status.lastRead ? new Date(status.lastRead) : new Date(0);
  const lastReadId = status && status.lastReadId ? status.lastReadId : null;
  if (resetAt > lastRead) {
    return { time: resetAt, id: null };
  }
  return { time: lastRead, id: lastReadId };
}

/**
 * Retrieves the meta document for a given Mod and Queue.
 * 
 * @async
 * @function getQueueMeta
 * @param {string} Mod - The Mod identifier.
 * @param {string} Queue - The Queue identifier.
 * @returns {Promise<Object>} The meta document with properties such as resetAt, order, and allowPlayerWrites.
 */
async function getQueueMeta(Mod, Queue) {
  const { messagesMeta } = await getCollections();
  try {
    const meta = await messagesMeta.findOne({ Mod, Queue });
    if (meta) {
      meta.resetAt = meta.resetAt ? new Date(meta.resetAt) : new Date(0);
      logger.debug(`getQueueMeta: Retrieved meta for Mod: ${Mod} Queue: ${Queue}`);
      return meta;
    }
    logger.debug(`getQueueMeta: No meta found for Mod: ${Mod} Queue: ${Queue}, returning defaults`);
    return { Mod, Queue, ...defaultMeta };
  } catch (error) {
    logger.error(`getQueueMeta: Error retrieving meta for Mod: ${Mod} Queue: ${Queue}: ${error.message}`, { error });
    throw error;
  }
}

/**
 * Updates the meta document for a given Mod and Queue.
 * 
 * @async
 * @function updateQueueMeta
 * @param {string} Mod - The Mod identifier.
 * @param {string} Queue - The Queue identifier.
 * @param {Object} metaData - An object that may include 'order', 'allowPlayerWrites', and/or 'resetAt'.
 * @returns {Promise<Object>} The updated meta document.
 */
async function updateQueueMeta(Mod, Queue, metaData) {
  const { messagesMeta } = await getCollections();
  try {
    await messagesMeta.updateOne(
      { Mod, Queue },
      { $set: metaData },
      { upsert: true }
    );
    logger.debug(`updateQueueMeta: Updated meta for Mod: ${Mod} Queue: ${Queue}`, metaData);
    return await getQueueMeta(Mod, Queue);
  } catch (error) {
    logger.error(`updateQueueMeta: Error updating meta for Mod: ${Mod} Queue: ${Queue}: ${error.message}`, { error });
    throw error;
  }
}

/**
 * Retrieves a player's last-read pointer for a given Mod and Queue.
 * 
 * @async
 * @function getPlayerStatus
 * @param {string} Mod - The Mod identifier.
 * @param {string} Queue - The Queue identifier.
 * @param {string} playerGuid - The player's GUID.
 * @returns {Promise<Date>} The last-read timestamp or epoch (new Date(0)) if not found.
 */
async function getPlayerStatus(Mod, Queue, playerGuid) {
  const { playerStatus } = await getCollections();
  try {
    const status = await playerStatus.findOne({ Mod, Queue, playerGuid });
    logger.debug(`getPlayerStatus: Retrieved status for player ${playerGuid} in Mod: ${Mod} Queue: ${Queue}`);
    return status && status.lastRead ? new Date(status.lastRead) : new Date(0);
  } catch (error) {
    logger.error(`getPlayerStatus: Error retrieving status for player ${playerGuid} in Mod: ${Mod} Queue: ${Queue}: ${error.message}`, { error });
    throw error;
  }
}

/**
 * Updates (or inserts) a player's last-read pointer for a given Mod and Queue.
 * 
 * @async
 * @function updatePlayerStatus
 * @param {string} Mod - The Mod identifier.
 * @param {string} Queue - The Queue identifier.
 * @param {string} playerGuid - The player's GUID.
 * @param {Date} lastRead - The new last-read timestamp.
 * @returns {Promise<void>}
 */
async function updatePlayerStatus(Mod, Queue, playerGuid, lastRead) {
  const { playerStatus } = await getCollections();
  try {
    // Clear lastReadId: this setter is used for "catch up to now" with a
    // synthetic timestamp that has no associated message to tiebreak on.
    await playerStatus.updateOne(
      { Mod, Queue, playerGuid },
      { $set: { lastRead, lastReadId: null } },
      { upsert: true }
    );
    logger.debug(`updatePlayerStatus: Updated status for player ${playerGuid} in Mod: ${Mod} Queue: ${Queue} to ${lastRead}`);
  } catch (error) {
    logger.error(`updatePlayerStatus: Error updating status for player ${playerGuid} in Mod: ${Mod} Queue: ${Queue}: ${error.message}`, { error });
    throw error;
  }
}

/**
 * Inserts a new Message into the "Messages" collection.
 * 
 * @async
 * @function insertMessage
 * @param {string} Mod - The Mod identifier.
 * @param {string} Queue - The Queue identifier.
 * @param {string} Actor - The author of the Message, if Queue is only writeable by server this should only be "Server".
 * @param {any} Message - The Message payload.
 * @returns {Promise<ObjectId>} The inserted Message's ID.
 */
async function insertMessage(Mod, Queue, Actor, Message) {
  const { messages } = await getCollections();
  try {
    const doc = {
      Mod,
      Actor,
      Queue,
      Message,
      createdAt: new Date()
    };
    const result = await messages.insertOne(doc);
    logger.info(`insertMessage: Message inserted`, { Mod, Queue, Actor, insertedId: result.insertedId });
    return result.insertedId;
  } catch (error) {
    logger.error(`insertMessage: Error inserting message for Mod: ${Mod} Queue: ${Queue}: ${error.message}`, { error });
    throw error;
  }
}

/**
 * Reads Messages for a given Mod and Queue that have been created after a specified effective time.
 * 
 * @async
 * @function readMessages
 * @param {string} Mod - The Mod identifier.
 * @param {string} Queue - The Queue identifier.
 * @param {Date} effectiveTime - Only Messages with createdAt > effectiveTime are returned.
 * @param {number} sortOrder - 1 for ascending (FIFO) or -1 for descending (LIFO).
 * @param {number} limit - Maximum number of Messages to return (-1 for no limit).
 * @returns {Promise<Array>} An array of Message objects.
 */
async function readMessages(Mod, Queue, effectiveTime, sortOrder, limit) {
  const { messages } = await getCollections();
  try {
    const query = {
      Mod,
      Queue,
      createdAt: { $gt: effectiveTime }
    };
    let cursor = messages.find(query).sort({ createdAt: sortOrder });
    // Apply a reasonable maximum limit to prevent memory issues
    const effectiveLimit = limit === -1 ? 1000 : Math.min(limit, 1000);
    cursor = cursor.limit(effectiveLimit);
    const msgs = await cursor.toArray();
    logger.debug(`readMessages: Retrieved ${msgs.length} messages for Mod: ${Mod} Queue: ${Queue}`);
    return msgs;
  } catch (error) {
    logger.error(`readMessages: Error reading messages for Mod: ${Mod} Queue: ${Queue}: ${error.message}`, { error });
    throw error;
  }
}

// Atomically advance the player's read pointer from the position we observed
// (`status`) to `newest` via a compare-and-swap on the unique
// {Mod,Queue,playerGuid} doc. Returns true iff THIS caller won the transition;
// losers deliver no messages, so a batch is handed out exactly once. This is what
// stops two concurrent/overlapping /Messages/Read calls from both returning (and
// the game double-processing, e.g. double-granting) the same unread batch.
async function advanceReadPointer(playerStatus, key, status, newest) {
  const set = { lastRead: newest.createdAt, lastReadId: newest._id };
  if (!status) {
    // No pointer doc existed when we read: first read. The unique index means a
    // concurrent first-reader that inserted first makes this throw dup-key
    // (11000) -> we lost the race and deliver nothing.
    try {
      await playerStatus.insertOne({ ...key, ...set });
      return true;
    } catch (err) {
      if (err && err.code === 11000) return false;
      throw err;
    }
  }
  // Doc existed: advance only if the stored pointer is STILL exactly what we
  // observed (compare-and-swap). Absent fields on legacy docs are matched with
  // {$exists:false} / null so the CAS still works on pre-existing data.
  const casFilter = {
    ...key,
    lastRead: (status.lastRead !== undefined && status.lastRead !== null)
      ? status.lastRead
      : { $exists: false },
    lastReadId: (status.lastReadId !== undefined && status.lastReadId !== null)
      ? status.lastReadId
      : null
  };
  const res = await playerStatus.updateOne(casFilter, { $set: set });
  return res.matchedCount === 1;
}

/**
 * Reads messages and atomically updates the player's pointer in a single operation.
 * This prevents race conditions where multiple reads could return the same messages.
 * 
 * @async
 * @function readMessagesAndUpdatePointer
 * @param {string} Mod - The Mod identifier.
 * @param {string} Queue - The Queue identifier.
 * @param {string} playerGuid - The player's GUID (or "Server" for server reads).
 * @param {Date} resetAt - The queue's reset timestamp.
 * @param {number} sortOrder - 1 for ascending (FIFO) or -1 for descending (LIFO).
 * @param {number} limit - Maximum number of Messages to return (-1 for no limit).
 * @returns {Promise<Object>} An object containing { messages: Array, newPointer: Date }
 */
async function readMessagesAndUpdatePointer(Mod, Queue, playerGuid, resetAt, sortOrder, limit) {
  const { messages, playerStatus } = await getCollections();
  
  try {
    // Get the current player status and resolve the compound (time, _id) cursor.
    const status = await playerStatus.findOne({ Mod, Queue, playerGuid });
    const cursor0 = resolveCursor(status, resetAt);

    // Query for messages strictly after the cursor. Sort tiebreaks on _id in
    // the same direction so the pointer advance below is unambiguous.
    const query = buildAfterCursorQuery(Mod, Queue, cursor0.time, cursor0.id);

    // Always page in chronological (ascending) order so the read pointer advances
    // strictly forward and never skips unread messages. The old code sorted by
    // `sortOrder` and, for LIFO (descending), advanced the pointer to the NEWEST
    // message of the batch - permanently skipping every unread message older than
    // the batch whenever the unread count exceeded the limit (silent message loss).
    // For LIFO we reverse the returned page so the caller still sees newest-first
    // within each page; delivery stays complete across pages. (Newest-first WITH
    // skipping is skipToLatest / readLatestMessagesAndUpdatePointer.)
    const effectiveLimit = limit === -1 ? 1000 : Math.min(limit, 1000);
    let cursor = messages.find(query).sort({ createdAt: 1, _id: 1 }).limit(effectiveLimit);
    const msgs = await cursor.toArray();

    if (msgs.length === 0) {
      return { messages: [], newPointer: null };
    }

    // The chronological maximum of the page becomes the new pointer, so the next
    // read continues right after it with nothing skipped.
    const newest = msgs[msgs.length - 1];
    const newestMessageTime = newest.createdAt;

    const key = { Mod, Queue, playerGuid };
    const won = await advanceReadPointer(playerStatus, key, status, newest);
    if (!won) {
      // A concurrent/overlapping read already advanced past this batch and
      // delivered it. Deliver nothing so it isn't processed (rewarded) twice.
      logger.debug(`readMessagesAndUpdatePointer: lost pointer CAS for ${playerGuid}; returning empty`);
      return { messages: [], newPointer: null };
    }

    logger.debug(`readMessagesAndUpdatePointer: Read ${msgs.length} messages and updated pointer to ${newestMessageTime} for ${playerGuid}`);

    const ordered = sortOrder === -1 ? msgs.slice().reverse() : msgs;
    return { messages: ordered, newPointer: newestMessageTime };
  } catch (error) {
    logger.error(`readMessagesAndUpdatePointer: Error for Mod: ${Mod} Queue: ${Queue} player: ${playerGuid}: ${error.message}`, { error });
    throw error;
  }
}

/**
 * Reads the latest N messages from a queue, skipping older unread messages.
 * This is useful when a client wants to "catch up" to the latest messages without
 * processing older ones. The player's pointer is updated to skip all older messages.
 * 
 * @async
 * @function readLatestMessagesAndUpdatePointer
 * @param {string} Mod - The Mod identifier.
 * @param {string} Queue - The Queue identifier.
 * @param {string} playerGuid - The player's GUID (or "Server" for server reads).
 * @param {Date} resetAt - The queue's reset timestamp.
 * @param {number} limit - Maximum number of latest messages to return.
 * @returns {Promise<Object>} An object containing { messages: Array, newPointer: Date }
 */
async function readLatestMessagesAndUpdatePointer(Mod, Queue, playerGuid, resetAt, limit) {
  const { messages, playerStatus } = await getCollections();
  
  try {
    // Get the current player status and resolve the compound (time, _id) cursor.
    const status = await playerStatus.findOne({ Mod, Queue, playerGuid });
    const cursor0 = resolveCursor(status, resetAt);

    // Query for unread messages after the cursor, sorted newest first.
    const query = buildAfterCursorQuery(Mod, Queue, cursor0.time, cursor0.id);

    // Get the latest N messages (sorted by createdAt/_id descending = newest first)
    const effectiveLimit = Math.min(limit, 1000);
    const latestMsgs = await messages.find(query)
      .sort({ createdAt: -1, _id: -1 })
      .limit(effectiveLimit)
      .toArray();

    if (latestMsgs.length === 0) {
      // No messages, but update pointer to current time to skip any future old
      // messages. Clear lastReadId: the synthetic "now" timestamp has no
      // associated message, so there is nothing to tiebreak on.
      const now = new Date();
      await playerStatus.updateOne(
        { Mod, Queue, playerGuid },
        { $set: { lastRead: now, lastReadId: null } },
        { upsert: true }
      );
      return { messages: [], newPointer: now };
    }

    // The newest message is at index 0 (since sorted descending)
    const newestMessage = latestMsgs[0];

    // Compare-and-swap the pointer so two concurrent reads don't both deliver the
    // same latest batch; the loser delivers nothing.
    const key = { Mod, Queue, playerGuid };
    const won = await advanceReadPointer(playerStatus, key, status, newestMessage);
    if (!won) {
      logger.debug(`readLatestMessagesAndUpdatePointer: lost pointer CAS for ${playerGuid}; returning empty`);
      return { messages: [], newPointer: null };
    }
    const newestMessageTime = newestMessage.createdAt;

    // Reverse the array so messages are returned in chronological order (oldest of the N first)
    latestMsgs.reverse();
    
    logger.debug(`readLatestMessagesAndUpdatePointer: Read ${latestMsgs.length} latest messages and updated pointer to ${newestMessageTime} for ${playerGuid}`);
    
    return { messages: latestMsgs, newPointer: newestMessageTime };
  } catch (error) {
    logger.error(`readLatestMessagesAndUpdatePointer: Error for Mod: ${Mod} Queue: ${Queue} player: ${playerGuid}: ${error.message}`, { error });
    throw error;
  }
}

/**
 * Resets the Queue by updating its global reset pointer to the current time.
 * 
 * @async
 * @function resetQueue
 * @param {string} Mod - The Mod identifier.
 * @param {string} Queue - The Queue identifier.
 * @returns {Promise<Date>} The new reset timestamp.
 */
async function resetQueue(Mod, Queue) {
  const now = new Date();
  try {
    await updateQueueMeta(Mod, Queue, { resetAt: now });
    logger.info(`resetQueue: Queue reset`, { Mod, Queue, resetTime: now });
    return now;
  } catch (error) {
    logger.error(`resetQueue: Error resetting queue for Mod: ${Mod} Queue: ${Queue}: ${error.message}`, { error });
    throw error;
  }
}

/**
 * Deletes old messages from a queue to prevent unbounded growth.
 * 
 * @async
 * @function purgeOldMessages
 * @param {string} Mod - The Mod identifier.
 * @param {string} Queue - The Queue identifier.
 * @param {Date} olderThan - Delete messages older than this date.
 * @returns {Promise<number>} The number of messages deleted.
 */
async function purgeOldMessages(Mod, Queue, olderThan) {
  const { messages } = await getCollections();
  try {
    const result = await messages.deleteMany({
      Mod,
      Queue,
      createdAt: { $lt: olderThan }
    });
    logger.info(`purgeOldMessages: Deleted ${result.deletedCount} messages for Mod: ${Mod} Queue: ${Queue}`);
    return result.deletedCount;
  } catch (error) {
    logger.error(`purgeOldMessages: Error purging messages for Mod: ${Mod} Queue: ${Queue}: ${error.message}`, { error });
    throw error;
  }
}

/**
 * Gets message count for a queue (useful for monitoring).
 * 
 * @async
 * @function getQueueStats
 * @param {string} Mod - The Mod identifier.
 * @param {string} Queue - The Queue identifier.
 * @returns {Promise<Object>} Queue statistics.
 */
async function getQueueStats(Mod, Queue) {
  const { messages } = await getCollections();
  try {
    const count = await messages.countDocuments({ Mod, Queue });
    const oldest = await messages.findOne({ Mod, Queue }, { sort: { createdAt: 1 } });
    const newest = await messages.findOne({ Mod, Queue }, { sort: { createdAt: -1 } });
    return {
      count,
      oldestMessage: oldest ? oldest.createdAt : null,
      newestMessage: newest ? newest.createdAt : null
    };
  } catch (error) {
    logger.error(`getQueueStats: Error getting stats for Mod: ${Mod} Queue: ${Queue}: ${error.message}`, { error });
    throw error;
  }
}

module.exports = {
  getQueueMeta,
  updateQueueMeta,
  resetQueue,
  getPlayerStatus,
  updatePlayerStatus,
  insertMessage,
  readMessages,
  readMessagesAndUpdatePointer,
  readLatestMessagesAndUpdatePointer,
  purgeOldMessages,
  getQueueStats,
  // Exported for unit testing of the compound-cursor pagination logic.
  buildAfterCursorQuery,
  resolveCursor
};
