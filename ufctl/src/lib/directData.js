/**
 * ufctl – Direct MongoDB access for mod data management.
 *
 * Mirrors the service model (models/modData.js) but is self-contained
 * so ufctl never requires service code at runtime.
 *
 * Factory usage:
 *   const data = require('./directData')(dbUri, dbName);
 *   const mods = await data.scanInstalledMods();
 */

'use strict';

const { MongoClient } = require('mongodb');

// System/backend collections to exclude from mod management
const SYSTEM_MODS = new Set([
    'AUTH', 'auth', 'Auth',
    'System', 'system', 'SYSTEM',
    'UniversalApiStatus', 'universalapistatus',
    // Player-document identity fields and the public-data container. Without
    // these, `ufctl data delete GUID` / `LastUpdate` / `Public` would $unset the
    // field from EVERY player via updateMany({}, ...) - orphaning records or
    // wiping all mods' public data in one command. Mirrors models/modData.js.
    'GUID', 'guid', 'LastUpdate', 'lastupdate', '_id',
    'Public', 'public',
]);

// Player-document system fields, matched on the FIRST path segment (the service's
// models/player.js isReservedPlayerMod). Catches `Discord` (the OAuth link: deleting it
// unlinks every player), dotted bypasses like `Discord.id` / `Public.MyMod`, and `$`
// operator names, none of which the exact-match set above sees.
const RESERVED_PLAYER_MOD = /^(GUID|AUTH|Discord|Public|LastUpdate|_id)(\.|$)|^\$/;

function isReservedMod(name) {
    return typeof name !== 'string' || name === '' || SYSTEM_MODS.has(name) || RESERVED_PLAYER_MOD.test(name);
}

module.exports = function createDirectData(dbUri, dbName) {

    // ────────────────────────────────────────────────
    // Helpers
    // ────────────────────────────────────────────────

    async function connect() {
        const client = new MongoClient(dbUri);
        await client.connect();
        const db = client.db(dbName);
        return { client, db };
    }

    // ────────────────────────────────────────────────
    // Public API
    // ────────────────────────────────────────────────

    /**
     * Scans all collections and returns a list of installed mods with data counts.
     * @returns {Promise<Array>} [{ modName, collections: { name: count }, totalDocuments }]
     */
    async function scanInstalledMods() {
        const { client, db } = await connect();
        try {
            const modMap = new Map();

            const addModData = (modName, collection, count) => {
                if (isReservedMod(modName)) return;
                if (!modMap.has(modName)) {
                    modMap.set(modName, {
                        modName,
                        collections: {},
                        totalDocuments: 0,
                    });
                }
                const entry = modMap.get(modName);
                entry.collections[collection] = count;
                entry.totalDocuments += count;
            };

            // 1. Objects
            try {
                const coll = db.collection('Objects');
                const mods = await coll.aggregate([
                    { $group: { _id: '$Mod', count: { $sum: 1 } } }
                ]).toArray();
                for (const m of mods) { if (m._id) addModData(m._id, 'Objects', m.count); }
            } catch { /* skip */ }

            // 2. Players — mod subdocuments
            try {
                const coll = db.collection('Players');
                const players = await coll.find({}, { projection: {} }).toArray();
                for (const player of players) {
                    for (const key of Object.keys(player)) {
                        if (isReservedMod(key)) continue;
                        if (!modMap.has(key)) addModData(key, 'Players (subdocuments)', 0);
                        const entry = modMap.get(key);
                        if (entry) {
                            entry.collections['Players (subdocuments)'] =
                                (entry.collections['Players (subdocuments)'] || 0) + 1;
                            entry.totalDocuments += 1;
                        }
                    }
                }
            } catch { /* skip */ }

            // 3. Messages
            try {
                const coll = db.collection('Messages');
                const mods = await coll.aggregate([
                    { $group: { _id: '$Mod', count: { $sum: 1 } } }
                ]).toArray();
                for (const m of mods) { if (m._id) addModData(m._id, 'Messages', m.count); }
            } catch { /* skip */ }

            // 4. MessagesMeta
            try {
                const coll = db.collection('MessagesMeta');
                const mods = await coll.aggregate([
                    { $group: { _id: '$Mod', count: { $sum: 1 } } }
                ]).toArray();
                for (const m of mods) { if (m._id) addModData(m._id, 'MessagesMeta', m.count); }
            } catch { /* skip */ }

            // 5. PlayerMessagesStatus
            try {
                const coll = db.collection('PlayerMessagesStatus');
                const mods = await coll.aggregate([
                    { $group: { _id: '$Mod', count: { $sum: 1 } } }
                ]).toArray();
                for (const m of mods) { if (m._id) addModData(m._id, 'PlayerMessagesStatus', m.count); }
            } catch { /* skip */ }

            // 6. Chats (AI chat sessions; messages are embedded)
            try {
                const coll = db.collection('Chats');
                const mods = await coll.aggregate([
                    { $group: { _id: '$Mod', count: { $sum: 1 } } }
                ]).toArray();
                for (const m of mods) { if (m._id) addModData(m._id, 'Chats', m.count); }
            } catch { /* skip */ }

            // 7. ChatSummaries (summaries of chats and assistant threads)
            try {
                const coll = db.collection('ChatSummaries');
                const mods = await coll.aggregate([
                    { $group: { _id: '$Mod', count: { $sum: 1 } } }
                ]).toArray();
                for (const m of mods) { if (m._id) addModData(m._id, 'ChatSummaries', m.count); }
            } catch { /* skip */ }

            // 8. Threads (OpenAI assistant threads; messages are embedded)
            try {
                const coll = db.collection('Threads');
                const mods = await coll.aggregate([
                    { $group: { _id: '$Mod', count: { $sum: 1 } } }
                ]).toArray();
                for (const m of mods) { if (m._id) addModData(m._id, 'Threads', m.count); }
            } catch { /* skip */ }

            // 9. Assistants (OpenAI assistant registrations, keyed by capitalized Mod)
            try {
                const coll = db.collection('Assistants');
                const mods = await coll.aggregate([
                    { $group: { _id: '$Mod', count: { $sum: 1 } } }
                ]).toArray();
                for (const m of mods) { if (m._id) addModData(m._id, 'Assistants', m.count); }
            } catch { /* skip */ }

            return Array.from(modMap.values()).sort((a, b) =>
                a.modName.localeCompare(b.modName)
            );
        } finally {
            await client.close();
        }
    }

    /**
     * Deletes all data for a specific mod across all collections.
     * @param {string} modName
     * @returns {Promise<Object>} { modName, collections: { name: deletedCount }, totalDeleted, errors }
     */
    async function deleteModData(modName) {
        if (isReservedMod(modName)) {
            throw new Error('Cannot delete system/backend data. AUTH, System, the Discord link, the Public data container, and player identity fields (GUID/LastUpdate/_id) are protected, including dotted paths under them.');
        }

        const { client, db } = await connect();
        try {
            const summary = {
                modName,
                collections: {},
                totalDeleted: 0,
                errors: [],
            };

            // 1. Objects
            try {
                const result = await db.collection('Objects').deleteMany({ Mod: modName });
                summary.collections['Objects'] = result.deletedCount;
                summary.totalDeleted += result.deletedCount;
            } catch (err) {
                summary.errors.push({ collection: 'Objects', error: err.message });
            }

            // 2. Players — only remove the mod subdocument, NOT the player
            try {
                const result = await db.collection('Players').updateMany(
                    {},
                    { $unset: { [modName]: '' } }
                );
                summary.collections['Players (subdocuments)'] = result.modifiedCount;
                summary.totalDeleted += result.modifiedCount;
            } catch (err) {
                summary.errors.push({ collection: 'Players (subdocuments)', error: err.message });
            }

            // 3. Messages
            try {
                const result = await db.collection('Messages').deleteMany({ Mod: modName });
                summary.collections['Messages'] = result.deletedCount;
                summary.totalDeleted += result.deletedCount;
            } catch (err) {
                summary.errors.push({ collection: 'Messages', error: err.message });
            }

            // 4. MessagesMeta
            try {
                const result = await db.collection('MessagesMeta').deleteMany({ Mod: modName });
                summary.collections['MessagesMeta'] = result.deletedCount;
                summary.totalDeleted += result.deletedCount;
            } catch (err) {
                summary.errors.push({ collection: 'MessagesMeta', error: err.message });
            }

            // 5. PlayerMessagesStatus
            try {
                const result = await db.collection('PlayerMessagesStatus').deleteMany({ Mod: modName });
                summary.collections['PlayerMessagesStatus'] = result.deletedCount;
                summary.totalDeleted += result.deletedCount;
            } catch (err) {
                summary.errors.push({ collection: 'PlayerMessagesStatus', error: err.message });
            }

            // 6. Chats (AI chat sessions)
            try {
                const result = await db.collection('Chats').deleteMany({ Mod: modName });
                summary.collections['Chats'] = result.deletedCount;
                summary.totalDeleted += result.deletedCount;
            } catch (err) {
                summary.errors.push({ collection: 'Chats', error: err.message });
            }

            // 7. ChatSummaries (summaries of chats and threads; each carries its parent's Mod)
            try {
                const result = await db.collection('ChatSummaries').deleteMany({ Mod: modName });
                summary.collections['ChatSummaries'] = result.deletedCount;
                summary.totalDeleted += result.deletedCount;
            } catch (err) {
                summary.errors.push({ collection: 'ChatSummaries', error: err.message });
            }

            // 8. Threads (OpenAI assistant threads)
            try {
                const result = await db.collection('Threads').deleteMany({ Mod: modName });
                summary.collections['Threads'] = result.deletedCount;
                summary.totalDeleted += result.deletedCount;
            } catch (err) {
                summary.errors.push({ collection: 'Threads', error: err.message });
            }

            // 9. Assistants — DB registrations only. The remote OpenAI assistant
            // objects (AssistantApiId) are NOT deleted (ufctl has no OpenAI key,
            // and the registration may point at an externally owned assistant).
            // Orphaned AssistantApiIds are returned for manual cleanup.
            try {
                const coll = db.collection('Assistants');
                const orphaned = await coll
                    .find({ Mod: modName }, { projection: { AssistantApiId: 1 } })
                    .toArray();
                const result = await coll.deleteMany({ Mod: modName });
                summary.collections['Assistants'] = result.deletedCount;
                summary.totalDeleted += result.deletedCount;
                const orphanedApiIds = orphaned.map(a => a.AssistantApiId).filter(Boolean);
                if (orphanedApiIds.length > 0) {
                    summary.orphanedOpenAIAssistants = orphanedApiIds;
                }
            } catch (err) {
                summary.errors.push({ collection: 'Assistants', error: err.message });
            }

            return summary;
        } finally {
            await client.close();
        }
    }

    return {
        scanInstalledMods,
        deleteModData,
    };
};
