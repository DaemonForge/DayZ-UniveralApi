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

const { BSON, ObjectId } = require('mongodb');
const { createLogger } = require('../utils');
const { getDb } = require('./db');
const logger = createLogger(global.logger, 'db.messages');

// Reads never pass a createdAt newer than now - LAG. createdAt is stamped by mongod ($$NOW) in
// the same operation that commits the document, so no writer can commit "in the past" after a
// stall; the lag covers the remaining gap between that stamp and the moment a concurrent reader
// can observe the row (measured without it: 6-35 lost per 5000 at 40 writers). The 3 s poll
// hides the lag. Service and DB hosts are assumed NTP-synced (createdAt is the DB clock, the
// horizon is the service clock). ponytail: a fixed 2 s; a config knob if a deployment ever
// sees multi-second replication/commit latency.
const VISIBILITY_LAG_MS = 2000;
const visibleBefore = () => new Date(Date.now() - VISIBILITY_LAG_MS);

// Per-page byte budget. A page of 1000 x 16 MB documents materialized by toArray() OOMs the
// worker and res.json() throws RangeError after the pointer already moved (messages lost).
// The first document is always included so the pointer keeps progressing.
const PAGE_MAX_BYTES = 4 * 1024 * 1024;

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
  // Player writes are opt-in through Meta (AllowPlayerWrites=1), as the docs and the mod's
  // UQueueMeta default already say. `true` here let any player token write into every queue
  // that never had Meta posted (server-only command/event queues included).
  allowPlayerWrites: false
};

/**
 * Builds a query matching messages strictly after a (createdAt, _id) cursor and
 * older than the visibility horizon.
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
 * @param {Date} [before] - Upper bound (exclusive); defaults to now - VISIBILITY_LAG_MS.
 * @returns {Object} A MongoDB filter.
 */
function buildAfterCursorQuery(Mod, Queue, time, cursorId, before = visibleBefore()) {
  if (!cursorId) {
    return { Mod, Queue, createdAt: { $gt: time, $lt: before } };
  }
  return {
    Mod,
    Queue,
    createdAt: { $lt: before },
    $or: [
      { createdAt: { $gt: time } },
      { createdAt: time, _id: { $gt: cursorId } }
    ]
  };
}

// Drains a find() cursor into a page, stopping once the budget is spent (the first document
// always ships). Breaking out of for-await closes the cursor, so nothing past the page is loaded.
async function takePage(cursor) {
  const page = [];
  let bytes = 0;
  for await (const doc of cursor) {
    bytes += BSON.calculateObjectSize(doc);
    if (page.length && bytes > PAGE_MAX_BYTES) break;
    page.push(doc);
  }
  return page;
}

// Loads the reader's pointer doc. Server pointers moved from the label ("Server"/"<label>") to
// a per-key id; on a key's first read under the new id, seed it from the legacy doc so an
// upgraded install continues where it was instead of replaying the whole queue since resetAt.
async function loadStatus(playerStatus, key, legacyGuid) {
  const status = await playerStatus.findOne(key);
  if (status || !legacyGuid) return status;
  const legacy = await playerStatus.findOne({ ...key, playerGuid: legacyGuid });
  if (!legacy) return null;
  try {
    await playerStatus.insertOne({ ...key, lastRead: legacy.lastRead, lastReadId: legacy.lastReadId || null });
  } catch (err) {
    if (err.code !== 11000) throw err; // a concurrent first read seeded it: use theirs
  }
  return playerStatus.findOne(key);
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
      logger.debug(`getQueueMeta: Retrieved meta for Mod: ${Mod} Queue: ${Queue}`);
      // Defaults fill whatever a partial upsert left out: a Reset on a queue that never had
      // Meta stored {resetAt} alone, and order/allowPlayerWrites came back undefined.
      return { Mod, Queue, ...defaultMeta, ...meta, resetAt: meta.resetAt ? new Date(meta.resetAt) : new Date(0) };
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
 * First server write on an unpinned queue: pins its message kind atomically. Two concurrent
 * server writes of different kinds both see "unpinned"; the conditional update lets only one win.
 * @returns {Promise<string>} the kind that holds after the call (compare with yours).
 */
async function pinQueueKind(Mod, Queue, kind) {
  const { messagesMeta } = await getCollections();
  await messagesMeta.updateOne({ Mod, Queue }, { $setOnInsert: { kind } }, { upsert: true });
  await messagesMeta.updateOne({ Mod, Queue, kind: { $in: [null, kind] } }, { $set: { kind } });
  return (await getQueueMeta(Mod, Queue)).kind;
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
    // Pipeline upsert so createdAt is the DB server's clock at commit time ($$NOW), not a Node
    // timestamp taken before a possibly stalled insert. $literal keeps "$x" strings and user
    // objects from being read as aggregation expressions.
    const _id = new ObjectId();
    await messages.updateOne(
      { _id },
      [{ $set: { Mod: { $literal: Mod }, Actor: { $literal: Actor }, Queue: { $literal: Queue }, Message: { $literal: Message }, createdAt: '$$NOW' } }],
      { upsert: true }
    );
    logger.info(`insertMessage: Message inserted`, { Mod, Queue, Actor, insertedId: _id });
    return _id;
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
 * @param {string} [legacyGuid] - Pre-upgrade pointer id to seed from on first read (servers).
 * @returns {Promise<Object>} An object containing { messages: Array, newPointer: Date }
 */
async function readMessagesAndUpdatePointer(Mod, Queue, playerGuid, resetAt, sortOrder, limit, legacyGuid) {
  const { messages, playerStatus } = await getCollections();

  try {
    // Get the current player status and resolve the compound (time, _id) cursor.
    const status = await loadStatus(playerStatus, { Mod, Queue, playerGuid }, legacyGuid);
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
    const msgs = await takePage(messages.find(query).sort({ createdAt: 1, _id: 1 }).limit(effectiveLimit));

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
 * @param {string} [legacyGuid] - Pre-upgrade pointer id to seed from on first read (servers).
 * @returns {Promise<Object>} An object containing { messages: Array, newPointer: Date }
 */
async function readLatestMessagesAndUpdatePointer(Mod, Queue, playerGuid, resetAt, limit, legacyGuid) {
  const { messages, playerStatus } = await getCollections();

  try {
    // Get the current player status and resolve the compound (time, _id) cursor.
    const status = await loadStatus(playerStatus, { Mod, Queue, playerGuid }, legacyGuid);
    const cursor0 = resolveCursor(status, resetAt);

    // Query for unread messages after the cursor, sorted newest first.
    const query = buildAfterCursorQuery(Mod, Queue, cursor0.time, cursor0.id);

    // Get the latest N messages (sorted by createdAt/_id descending = newest first). The byte
    // budget trims the OLDEST of the N, which this mode skips anyway.
    const effectiveLimit = Math.min(limit, 1000);
    const latestMsgs = await takePage(messages.find(query)
      .sort({ createdAt: -1, _id: -1 })
      .limit(effectiveLimit));

    if (latestMsgs.length === 0) {
      // No messages, but update pointer to the visibility horizon to skip any
      // future old messages. Clear lastReadId: the synthetic timestamp has no
      // associated message, so there is nothing to tiebreak on.
      const now = visibleBefore();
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
  const { messagesMeta } = await getCollections();
  try {
    // Same clock as createdAt (DB server, $$NOW) so "everything existing is read" is exact.
    await messagesMeta.updateOne({ Mod, Queue }, [{ $set: { resetAt: '$$NOW' } }], { upsert: true });
    const { resetAt } = await getQueueMeta(Mod, Queue);
    logger.info(`resetQueue: Queue reset`, { Mod, Queue, resetTime: resetAt });
    return resetAt;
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
  visibleBefore,
  // Exported for unit testing of the compound-cursor pagination logic.
  buildAfterCursorQuery,
  resolveCursor,
  VISIBILITY_LAG_MS,
  PAGE_MAX_BYTES
};
