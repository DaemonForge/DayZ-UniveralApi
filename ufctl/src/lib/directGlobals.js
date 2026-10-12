/**
 * ufctl – Direct MongoDB access for the Globals collection.
 *
 * Mirrors the service model (models/global.js) but is self-contained
 * so ufctl never requires service code at runtime.
 *
 * Return convention for setParam / transactionGlobal (same as the service):
 *   the new value   – the write happened (null is a legitimate stored value)
 *   undefined       – the module has no Globals document (nothing was written)
 *
 * Factory usage:
 *   const globals = require('./directGlobals')(dbUri, dbName);
 *   const list = await globals.listGlobals();
 */

'use strict';

const { MongoClient } = require('mongodb');

/** Walk a dotted path ("Stats.Kills") through an object; undefined when absent. */
function getByPath(obj, dotted) {
    return dotted.split('.').reduce((cur, key) => (cur == null ? undefined : cur[key]), obj);
}

module.exports = function createDirectGlobals(dbUri, dbName) {

    // ────────────────────────────────────────────────
    // Helpers
    // ────────────────────────────────────────────────

    async function connect() {
        const client = new MongoClient(dbUri);
        await client.connect();
        const db = client.db(dbName);
        const collection = db.collection('Globals');
        return { client, db, collection };
    }

    function normalizeId(id) {
        if (id && typeof id === 'object' && typeof id.toHexString === 'function') {
            return id.toHexString();
        }
        if (id === undefined || id === null) return '';
        return String(id);
    }

    // ────────────────────────────────────────────────
    // Public API
    // ────────────────────────────────────────────────

    /**
     * List all global documents – returns [ { id, mod } ].
     */
    async function listGlobals() {
        const { client, collection } = await connect();
        try {
            const docs = await collection
                .find({}, { projection: { Mod: 1 } })
                .sort({ Mod: 1 })
                .toArray();
            return docs.map(doc => ({
                id:  normalizeId(doc._id),
                mod: doc.Mod || '',
            }));
        } finally {
            await client.close();
        }
    }

    /**
     * Get the full global document for a module.
     * Returns { id, mod, data } or null.
     */
    async function getGlobal(mod) {
        const { client, collection } = await connect();
        try {
            const doc = await collection.findOne({ Mod: mod });
            if (!doc) return null;
            return {
                id:   normalizeId(doc._id),
                mod:  doc.Mod,
                data: doc.Data ?? {},
            };
        } finally {
            await client.close();
        }
    }

    /**
     * Set / replace the Data payload for a module (upsert).
     * Returns true on success.
     */
    async function setGlobal(mod, data) {
        const { client, collection } = await connect();
        try {
            const result = await collection.updateOne(
                { Mod: mod },
                { $set: { Mod: mod, Data: data } },
                { upsert: true },
            );
            return (result.matchedCount === 1 || result.upsertedCount === 1);
        } finally {
            await client.close();
        }
    }

    /**
     * Set a single parameter inside Data. Supports dotted paths (e.g. "Stats.Kills").
     * Returns the stored value as read back (may be null), or undefined when the module
     * has no Globals document. Type preservation against the existing field lives in
     * commands/globals.js so it applies to the API backend too.
     */
    async function setParam(mod, element, value) {
        const { client, collection } = await connect();
        try {
            const field = 'Data.' + element;
            const doc = await collection.findOneAndUpdate(
                { Mod: mod },
                { $set: { [field]: value } },
                { returnDocument: 'after', projection: { [field]: 1 } },
            );
            if (!doc) return undefined;
            return getByPath(doc.Data, element);
        } finally {
            await client.close();
        }
    }

    /**
     * Atomic increment on a numeric field inside Data.
     * Returns the new value, or undefined when the module has no Globals document.
     * A non-numeric stored value makes MongoDB reject the $inc (the error propagates).
     */
    async function transactionGlobal(mod, element, amount) {
        const { client, collection } = await connect();
        try {
            const field = 'Data.' + element;
            const doc = await collection.findOneAndUpdate(
                { Mod: mod },
                { $inc: { [field]: amount } },
                { returnDocument: 'after', projection: { [field]: 1 } },
            );
            if (!doc) return undefined;
            return getByPath(doc.Data, element);
        } finally {
            await client.close();
        }
    }

    /**
     * Delete the global document for a module.
     * Returns true if a document was removed.
     */
    async function deleteGlobal(mod) {
        const { client, collection } = await connect();
        try {
            const result = await collection.deleteOne({ Mod: mod });
            return result.deletedCount === 1;
        } finally {
            await client.close();
        }
    }

    return {
        listGlobals,
        getGlobal,
        setGlobal,
        setParam,
        transactionGlobal,
        deleteGlobal,
    };
};

module.exports.getByPath = getByPath;
