/**
 * models/modData.js
 * 
 * This module provides functions to scan all MongoDB collections for installed mods
 * and delete mod-specific data across the database.
 * 
 * Collections scanned:
 * - Objects: Standard mod data storage
 * - Players (subdocuments): Nested mod data within player documents (not full player records)
 * - Messages: Message queue system
 * - MessagesMeta: Message queue metadata
 * - PlayerMessagesStatus: Player message status tracking
 * - Chats: AI chat sessions (messages embedded)
 * - ChatSummaries: summaries of chats and assistant threads (tagged with their parent's Mod)
 * - Threads: OpenAI assistant threads (messages embedded)
 * - Assistants: OpenAI assistant registrations (DB records only — the remote
 *   OpenAI assistant objects referenced by AssistantApiId are NOT deleted;
 *   orphaned AssistantApiIds are logged and returned for manual cleanup)
 *
 * Note: Globals are managed separately via the Globals Editor and are not included here.
 */

const { createLogger } = require('../utils');
const { getDb } = require('./db');
const logger = createLogger(global.logger, 'db.modData');

/**
 * Scans all collections and returns a map of mod names with their data counts
 * @returns {Promise<Array>} Array of mod objects with name and collection counts
 */
async function scanInstalledMods() {
  try {
    const db = await getDb();
    
    if (!db) {
      throw new Error('Database connection not available');
    }
    
    const modMap = new Map();

    // System/backend collections to exclude from mod management
    const SYSTEM_MODS = new Set(['AUTH', 'auth', 'Auth', 'System', 'system', 'SYSTEM', 'UniversalApiStatus', 'universalapistatus']);

    // Helper to add or update mod counts
    const addModData = (modName, collection, count) => {
      // Filter out system mods
      if (SYSTEM_MODS.has(modName)) {
        return;
      }
      
      if (!modMap.has(modName)) {
        modMap.set(modName, {
          modName: modName,
          collections: {},
          totalDocuments: 0
        });
      }
      const modData = modMap.get(modName);
      modData.collections[collection] = count;
      modData.totalDocuments += count;
    };

    // 1. Scan Objects collection
    try {
      const objectsCollection = db.collection("Objects");
      const objectsMods = await objectsCollection.aggregate([
        { $group: { _id: "$Mod", count: { $sum: 1 } } }
      ]).toArray();
      
      for (const mod of objectsMods) {
        if (mod._id) {
          addModData(mod._id, 'Objects', mod.count);
        }
      }
      logger.debug(`Scanned Objects: found ${objectsMods.length} mods`);
    } catch (err) {
      logger.warn('Failed to scan Objects collection', { error: err.message });
    }

    // 2. Scan Players collection for nested mod data
    try {
      const playersCollection = db.collection("Players");
      const players = await playersCollection.find({}, { projection: { GUID: 1 } }).toArray();
      
      for (const player of players) {
        // Each player document can have multiple mod subdocuments
        const playerDoc = await playersCollection.findOne({ GUID: player.GUID });
        if (playerDoc) {
          // Iterate over all keys in the player document
          for (const key of Object.keys(playerDoc)) {
            // Skip system fields (these are not mod subdocuments)
            if (key === '_id' || key === 'GUID' || key === 'LastUpdate' || key === 'Public') continue;
            
            // Count this as a player-mod subdocument entry
            // Note: "Players" refers to subdocuments within player records, not full player documents
            if (!modMap.has(key)) {
              addModData(key, 'Players (subdocuments)', 0);
            }
            const modData = modMap.get(key);
            modData.collections['Players (subdocuments)'] = (modData.collections['Players (subdocuments)'] || 0) + 1;
            modData.totalDocuments += 1;
          }
        }
      }
      logger.debug(`Scanned Players: found ${players.length} player documents`);
    } catch (err) {
      logger.warn('Failed to scan Players collection', { error: err.message });
    }

    // 3. Scan Messages collection
    try {
      const messagesCollection = db.collection("Messages");
      const messagesMods = await messagesCollection.aggregate([
        { $group: { _id: "$Mod", count: { $sum: 1 } } }
      ]).toArray();
      
      for (const mod of messagesMods) {
        if (mod._id) {
          addModData(mod._id, 'Messages', mod.count);
        }
      }
      logger.debug(`Scanned Messages: found ${messagesMods.length} mods`);
    } catch (err) {
      logger.warn('Failed to scan Messages collection', { error: err.message });
    }

    // 4. Scan MessagesMeta collection
    try {
      const messagesMetaCollection = db.collection("MessagesMeta");
      const messagesMetaMods = await messagesMetaCollection.aggregate([
        { $group: { _id: "$Mod", count: { $sum: 1 } } }
      ]).toArray();
      
      for (const mod of messagesMetaMods) {
        if (mod._id) {
          addModData(mod._id, 'MessagesMeta', mod.count);
        }
      }
      logger.debug(`Scanned MessagesMeta: found ${messagesMetaMods.length} mods`);
    } catch (err) {
      logger.warn('Failed to scan MessagesMeta collection', { error: err.message });
    }

    // 5. Scan PlayerMessagesStatus collection
    try {
      const playerMessagesStatusCollection = db.collection("PlayerMessagesStatus");
      const playerMessagesStatusMods = await playerMessagesStatusCollection.aggregate([
        { $group: { _id: "$Mod", count: { $sum: 1 } } }
      ]).toArray();
      
      for (const mod of playerMessagesStatusMods) {
        if (mod._id) {
          addModData(mod._id, 'PlayerMessagesStatus', mod.count);
        }
      }
      logger.debug(`Scanned PlayerMessagesStatus: found ${playerMessagesStatusMods.length} mods`);
    } catch (err) {
      logger.warn('Failed to scan PlayerMessagesStatus collection', { error: err.message });
    }

    // 6. Scan Chats collection (AI chat sessions; messages are embedded)
    try {
      const chatsCollection = db.collection("Chats");
      const chatsMods = await chatsCollection.aggregate([
        { $group: { _id: "$Mod", count: { $sum: 1 } } }
      ]).toArray();

      for (const mod of chatsMods) {
        if (mod._id) {
          addModData(mod._id, 'Chats', mod.count);
        }
      }
      logger.debug(`Scanned Chats: found ${chatsMods.length} mods`);
    } catch (err) {
      logger.warn('Failed to scan Chats collection', { error: err.message });
    }

    // 7. Scan ChatSummaries collection (summaries of chats and assistant threads)
    try {
      const chatSummariesCollection = db.collection("ChatSummaries");
      const chatSummariesMods = await chatSummariesCollection.aggregate([
        { $group: { _id: "$Mod", count: { $sum: 1 } } }
      ]).toArray();

      for (const mod of chatSummariesMods) {
        if (mod._id) {
          addModData(mod._id, 'ChatSummaries', mod.count);
        }
      }
      logger.debug(`Scanned ChatSummaries: found ${chatSummariesMods.length} mods`);
    } catch (err) {
      logger.warn('Failed to scan ChatSummaries collection', { error: err.message });
    }

    // 8. Scan Threads collection (OpenAI assistant threads; messages are embedded)
    try {
      const threadsCollection = db.collection("Threads");
      const threadsMods = await threadsCollection.aggregate([
        { $group: { _id: "$Mod", count: { $sum: 1 } } }
      ]).toArray();

      for (const mod of threadsMods) {
        if (mod._id) {
          addModData(mod._id, 'Threads', mod.count);
        }
      }
      logger.debug(`Scanned Threads: found ${threadsMods.length} mods`);
    } catch (err) {
      logger.warn('Failed to scan Threads collection', { error: err.message });
    }

    // 9. Scan Assistants collection (OpenAI assistant registrations, keyed by capitalized Mod)
    try {
      const assistantsCollection = db.collection("Assistants");
      const assistantsMods = await assistantsCollection.aggregate([
        { $group: { _id: "$Mod", count: { $sum: 1 } } }
      ]).toArray();

      for (const mod of assistantsMods) {
        if (mod._id) {
          addModData(mod._id, 'Assistants', mod.count);
        }
      }
      logger.debug(`Scanned Assistants: found ${assistantsMods.length} mods`);
    } catch (err) {
      logger.warn('Failed to scan Assistants collection', { error: err.message });
    }

    // Convert map to array and sort by mod name
    const modsArray = Array.from(modMap.values()).sort((a, b) => 
      a.modName.localeCompare(b.modName)
    );

    logger.info(`Scan complete: found ${modsArray.length} installed mods`);
    return modsArray;

  } catch (err) {
    logger.error('Failed to scan installed mods', { error: err.message, stack: err.stack });
    throw err;
  }
}

/**
 * Deletes all data for a specific mod across all collections
 * @param {string} modName - The name of the mod to delete
 * @returns {Promise<Object>} Summary of deleted documents by collection
 */
async function deleteModData(modName) {
  try {
    if (!modName || typeof modName !== 'string') {
      throw new Error('Mod name is required and must be a string');
    }

    // System/backend fields to protect from deletion. GUID/LastUpdate/_id are the
    // player-document identity fields scanInstalledMods() also treats as system:
    // without them here, deleteModData('GUID') would $unset GUID from EVERY player
    // via updateMany({}, ...), destroying all player lookups.
    const SYSTEM_MODS = new Set([
      'AUTH', 'auth', 'Auth', 'System', 'system', 'SYSTEM',
      'UniversalApiStatus', 'universalapistatus',
      'GUID', 'guid', 'LastUpdate', 'lastupdate', '_id',
      'Public', 'public'
    ]);

    if (SYSTEM_MODS.has(modName)) {
      throw new Error('Cannot delete system/backend data. AUTH, System, the Public data container, and player identity fields (GUID/LastUpdate) are protected.');
    }

    const db = await getDb();
    const deleteSummary = {
      modName: modName,
      collections: {},
      totalDeleted: 0,
      errors: []
    };

    logger.info(`Starting deletion of mod data for: ${modName}`);

    // 1. Delete from Objects collection
    try {
      const objectsCollection = db.collection("Objects");
      const objectsResult = await objectsCollection.deleteMany({ Mod: modName });
      deleteSummary.collections['Objects'] = objectsResult.deletedCount;
      deleteSummary.totalDeleted += objectsResult.deletedCount;
      logger.debug(`Deleted ${objectsResult.deletedCount} documents from Objects`);
    } catch (err) {
      logger.error('Failed to delete from Objects', { modName, error: err.message });
      deleteSummary.errors.push({ collection: 'Objects', error: err.message });
    }

    // 2. Delete from Players collection (CAREFUL - only remove the mod subdocument, not the entire player)
    try {
      const playersCollection = db.collection("Players");
      const updateSpec = { $unset: { [modName]: "" } };
      const playersResult = await playersCollection.updateMany({}, updateSpec);
      deleteSummary.collections['Players (subdocuments)'] = playersResult.modifiedCount;
      deleteSummary.totalDeleted += playersResult.modifiedCount;
      logger.debug(`Removed ${modName} subdocument from ${playersResult.modifiedCount} players`);
    } catch (err) {
      logger.error('Failed to delete from Players', { modName, error: err.message });
      deleteSummary.errors.push({ collection: 'Players (subdocuments)', error: err.message });
    }

    // 3. Delete from Messages collection
    try {
      const messagesCollection = db.collection("Messages");
      const messagesResult = await messagesCollection.deleteMany({ Mod: modName });
      deleteSummary.collections['Messages'] = messagesResult.deletedCount;
      deleteSummary.totalDeleted += messagesResult.deletedCount;
      logger.debug(`Deleted ${messagesResult.deletedCount} documents from Messages`);
    } catch (err) {
      logger.error('Failed to delete from Messages', { modName, error: err.message });
      deleteSummary.errors.push({ collection: 'Messages', error: err.message });
    }

    // 4. Delete from MessagesMeta collection
    try {
      const messagesMetaCollection = db.collection("MessagesMeta");
      const messagesMetaResult = await messagesMetaCollection.deleteMany({ Mod: modName });
      deleteSummary.collections['MessagesMeta'] = messagesMetaResult.deletedCount;
      deleteSummary.totalDeleted += messagesMetaResult.deletedCount;
      logger.debug(`Deleted ${messagesMetaResult.deletedCount} documents from MessagesMeta`);
    } catch (err) {
      logger.error('Failed to delete from MessagesMeta', { modName, error: err.message });
      deleteSummary.errors.push({ collection: 'MessagesMeta', error: err.message });
    }

    // 5. Delete from PlayerMessagesStatus collection
    try {
      const playerMessagesStatusCollection = db.collection("PlayerMessagesStatus");
      const playerMessagesStatusResult = await playerMessagesStatusCollection.deleteMany({ Mod: modName });
      deleteSummary.collections['PlayerMessagesStatus'] = playerMessagesStatusResult.deletedCount;
      deleteSummary.totalDeleted += playerMessagesStatusResult.deletedCount;
      logger.debug(`Deleted ${playerMessagesStatusResult.deletedCount} documents from PlayerMessagesStatus`);
    } catch (err) {
      logger.error('Failed to delete from PlayerMessagesStatus', { modName, error: err.message });
      deleteSummary.errors.push({ collection: 'PlayerMessagesStatus', error: err.message });
    }

    // 6. Delete from Chats collection (AI chat sessions)
    try {
      const chatsResult = await db.collection("Chats").deleteMany({ Mod: modName });
      deleteSummary.collections['Chats'] = chatsResult.deletedCount;
      deleteSummary.totalDeleted += chatsResult.deletedCount;
      logger.debug(`Deleted ${chatsResult.deletedCount} documents from Chats`);
    } catch (err) {
      logger.error('Failed to delete from Chats', { modName, error: err.message });
      deleteSummary.errors.push({ collection: 'Chats', error: err.message });
    }

    // 7. Delete from ChatSummaries collection (summaries of chats and threads;
    // each carries its parent's Mod, set at creation in aiChat.js createChatSummary)
    try {
      const chatSummariesResult = await db.collection("ChatSummaries").deleteMany({ Mod: modName });
      deleteSummary.collections['ChatSummaries'] = chatSummariesResult.deletedCount;
      deleteSummary.totalDeleted += chatSummariesResult.deletedCount;
      logger.debug(`Deleted ${chatSummariesResult.deletedCount} documents from ChatSummaries`);
    } catch (err) {
      logger.error('Failed to delete from ChatSummaries', { modName, error: err.message });
      deleteSummary.errors.push({ collection: 'ChatSummaries', error: err.message });
    }

    // 8. Delete from Threads collection (OpenAI assistant threads)
    try {
      const threadsCollection = db.collection("Threads");
      const threadsResult = await threadsCollection.deleteMany({ Mod: modName });
      deleteSummary.collections['Threads'] = threadsResult.deletedCount;
      deleteSummary.totalDeleted += threadsResult.deletedCount;
      logger.debug(`Deleted ${threadsResult.deletedCount} documents from Threads`);
    } catch (err) {
      logger.error('Failed to delete from Threads', { modName, error: err.message });
      deleteSummary.errors.push({ collection: 'Threads', error: err.message });
    }

    // 9. Delete from Assistants collection (DB registrations only)
    // The remote OpenAI assistant objects (AssistantApiId) are intentionally NOT deleted:
    // the per-assistant delete endpoint doesn't delete them either, and
    // registerExistingAssistant means the remote object may be externally owned or shared.
    // Orphaned AssistantApiIds are logged and returned so an operator can clean them up
    // in the OpenAI dashboard if desired.
    try {
      const assistantsCollection = db.collection("Assistants");
      const orphaned = await assistantsCollection
        .find({ Mod: modName }, { projection: { AssistantApiId: 1 } })
        .toArray();
      const assistantsResult = await assistantsCollection.deleteMany({ Mod: modName });
      deleteSummary.collections['Assistants'] = assistantsResult.deletedCount;
      deleteSummary.totalDeleted += assistantsResult.deletedCount;
      logger.debug(`Deleted ${assistantsResult.deletedCount} documents from Assistants`);
      const orphanedApiIds = orphaned.map(a => a.AssistantApiId).filter(Boolean);
      if (orphanedApiIds.length > 0) {
        deleteSummary.orphanedOpenAIAssistants = orphanedApiIds;
        logger.warn(`Deleted ${assistantsResult.deletedCount} assistant registration(s) for ${modName}; the remote OpenAI assistants were NOT deleted and are now orphaned`, { AssistantApiIds: orphanedApiIds });
      }
    } catch (err) {
      logger.error('Failed to delete from Assistants', { modName, error: err.message });
      deleteSummary.errors.push({ collection: 'Assistants', error: err.message });
    }

    // Note: Globals collection is NOT deleted - it has its own dedicated editor

    logger.info(`Deletion complete for ${modName}`, {
      totalDeleted: deleteSummary.totalDeleted,
      errors: deleteSummary.errors.length
    });

    return deleteSummary;

  } catch (err) {
    logger.error('Failed to delete mod data', { modName, error: err.message, stack: err.stack });
    throw err;
  }
}

module.exports = {
  scanInstalledMods,
  deleteModData
};
