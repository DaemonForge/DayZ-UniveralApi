/**
 * ufctl – Direct MongoDB access for index management.
 *
 * Mirrors the service model (models/indexManager.js) but is self-contained
 * so ufctl never requires service code at runtime.
 *
 * Factory usage:
 *   const idx = require('./directIndex')(dbUri, dbName);
 *   const collections = await idx.getCollections();
 */

'use strict';

const { MongoClient } = require('mongodb');

// Indexes the service creates on EVERY boot and relies on (utils.EnsureIndexes and
// models/kb.js createKBVectorIndex). Dropping one is at best undone at the next restart;
// for the unique ones it lets duplicate Players/Objects/Globals in meanwhile, after
// which the service can only rebuild a NON-unique index. $indexStats ops reset to 0 on
// every mongod restart, so "unused" is never evidence against these. Retention indexes
// are created without TTL when retention is 0, hence the plain single-field entries.
const SERVICE_INDEXES = {
    Players:              [{ GUID: 1 }, { GUID: 1, AUTH: 1 }, { 'Discord.id': 1 }],
    Objects:              [{ ObjectId: 1, Mod: 1 }],
    Globals:              [{ Mod: 1 }],
    Messages:             [{ Mod: 1, Queue: 1, createdAt: 1, _id: 1 }, { createdAt: 1 }],
    PlayerMessagesStatus: [{ Mod: 1, Queue: 1, playerGuid: 1 }],
    MessagesMeta:         [{ Mod: 1, Queue: 1 }],
    Chats:                [{ Mod: 1 }, { ChatId: 1 }, { 'Messages.MessageId': 1 }, { lastUpdated: 1 }],
    ChatSummaries:        [{ Mod: 1 }, { SummaryId: 1 }, { ChatId: 1 }, { createdAt: 1 }],
    Threads:              [{ Mod: 1 }],
    Logs:                 [{ LoggedDateTime: 1 }],
};
const KB_INDEX_NAMES = new Set(['documentId_idx', 'text_search_idx']);

/** True for _id_, unique and TTL indexes and everything in SERVICE_INDEXES / KB_* service indexes. */
function isServiceIndex(collectionName, idx) {
    if (idx.name === '_id_' || idx.unique || typeof idx.expireAfterSeconds === 'number') return true;
    if (collectionName.startsWith('KB_') && KB_INDEX_NAMES.has(idx.name)) return true;
    const key = JSON.stringify(idx.key);
    return (SERVICE_INDEXES[collectionName] || []).some(k => JSON.stringify(k) === key);
}

/** Common index row shape; `managed` marks indexes ufctl must not offer for dropping. */
function mapIndex(collectionName, idx, usage) {
    return {
        name: idx.name,
        key: idx.key,
        unique: idx.unique || false,
        sparse: idx.sparse || false,
        expireAfterSeconds: idx.expireAfterSeconds,
        fields: Object.keys(idx.key),
        managed: isServiceIndex(collectionName, idx),
        ...(usage === undefined ? {} : {
            usageStats: usage ? { ops: usage.accesses.ops, since: usage.accesses.since } : null,
        }),
    };
}

module.exports = function createDirectIndex(dbUri, dbName) {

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
     * Lists all collections in the database.
     * @returns {Promise<string[]>}
     */
    async function getCollections() {
        const { client, db } = await connect();
        try {
            const collections = await db.listCollections().toArray();
            return collections.map(c => c.name).sort();
        } finally {
            await client.close();
        }
    }

    /**
     * Gets all indexes for a specific collection.
     * @param {string} collectionName
     * @returns {Promise<Array>}
     */
    async function getIndexes(collectionName) {
        const { client, db } = await connect();
        try {
            const indexes = await db.collection(collectionName).indexes();
            return indexes.map(idx => mapIndex(collectionName, idx));
        } finally {
            await client.close();
        }
    }

    /**
     * Gets all indexes for all collections.
     * @returns {Promise<Object>} { collectionName: [indexes] }
     */
    async function getAllIndexes() {
        const { client, db } = await connect();
        try {
            const collections = await db.listCollections().toArray();
            const result = {};
            for (const col of collections) {
                const indexes = await db.collection(col.name).indexes();
                result[col.name] = indexes.map(idx => mapIndex(col.name, idx));
            }
            return result;
        } finally {
            await client.close();
        }
    }

    /**
     * Gets index usage statistics via $indexStats aggregation.
     * @param {string} collectionName
     * @returns {Promise<Array>}
     */
    async function getIndexStats(collectionName) {
        const { client, db } = await connect();
        try {
            const collection = db.collection(collectionName);
            const stats = await collection.aggregate([{ $indexStats: {} }]).toArray();
            return stats;
        } catch (err) {
            // $indexStats may not be supported in all environments
            return [];
        } finally {
            await client.close();
        }
    }

    /**
     * Analyzes a collection — returns indexes, usage stats, and collection stats.
     * @param {string} collectionName
     * @returns {Promise<Object>}
     */
    async function analyzeCollection(collectionName) {
        const { client, db } = await connect();
        try {
            const collection = db.collection(collectionName);
            const indexes = await collection.indexes();
            let stats = [];
            try {
                stats = await collection.aggregate([{ $indexStats: {} }]).toArray();
            } catch { /* ignore */ }

            let collStats = {};
            try {
                collStats = await db.command({ collStats: collectionName });
            } catch { /* ignore */ }

            return {
                collection: collectionName,
                documentCount: collStats.count || 0,
                avgDocumentSize: collStats.avgObjSize || 0,
                totalSize: collStats.size || 0,
                indexCount: indexes.length,
                indexes: indexes.map(idx =>
                    mapIndex(collectionName, idx, stats.find(s => s.name === idx.name) || null)),
            };
        } finally {
            await client.close();
        }
    }

    /**
     * Creates an index on a collection.
     * @param {string} collectionName
     * @param {Object} indexSpec - e.g. { Mod: 1, OID: 1 }
     * @param {Object} options - e.g. { unique: true, background: true }
     * @returns {Promise<Object>} { success, indexName }
     */
    async function createIndex(collectionName, indexSpec, options = {}) {
        const { client, db } = await connect();
        try {
            // Validate collection exists
            const collections = await db.listCollections().toArray();
            const validNames = collections.map(c => c.name);
            if (!validNames.includes(collectionName)) {
                throw new Error(`Collection "${collectionName}" does not exist.`);
            }

            if (!indexSpec || typeof indexSpec !== 'object') {
                throw new Error('Invalid index specification.');
            }

            const fieldCount = Object.keys(indexSpec).length;
            if (fieldCount === 0) {
                throw new Error('Index must have at least one field.');
            }
            if (fieldCount > 10) {
                throw new Error('Index cannot have more than 10 fields (performance concern).');
            }

            const collection = db.collection(collectionName);
            const result = await collection.createIndex(indexSpec, options);
            return { success: true, indexName: result };
        } finally {
            await client.close();
        }
    }

    /**
     * Drops an index from a collection. Refuses _id_, unique, TTL and service-managed
     * indexes (see SERVICE_INDEXES).
     * ponytail: no --force; the wizard never offers these and mongosh exists for the rest.
     * @param {string} collectionName
     * @param {string} indexName
     * @returns {Promise<Object>} { success }
     */
    async function dropIndex(collectionName, indexName) {
        const { client, db } = await connect();
        try {
            const collection = db.collection(collectionName);
            const idx = (await collection.indexes()).find(i => i.name === indexName);
            if (!idx) {
                throw new Error(`Index "${indexName}" does not exist on ${collectionName}.`);
            }
            if (isServiceIndex(collectionName, idx)) {
                throw new Error(
                    `Refusing to drop ${collectionName}.${indexName}: it is _id_, unique, a TTL/retention index, ` +
                    'or one the service recreates on every boot.'
                );
            }
            await collection.dropIndex(indexName);
            return { success: true };
        } finally {
            await client.close();
        }
    }

    return {
        getCollections,
        getIndexes,
        getAllIndexes,
        getIndexStats,
        analyzeCollection,
        createIndex,
        dropIndex,
    };
};

module.exports.isServiceIndex = isServiceIndex;
