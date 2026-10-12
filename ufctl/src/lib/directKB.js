/**
 * DirectKB – standalone MongoDB operations for KB management.
 *
 * A self-contained reimplementation of the subset of UFServerServiceV2/models/kb.js and
 * controllers/kb.js that ufctl needs. Chunking (8000/500), embedding batches (32 per
 * request, retried per batch), the `embeddingModel` stamp, OpenAIApi.BaseURL /
 * EmbeddingModel handling and the KB indexes match the service, so a document added
 * here is indistinguishable from one the service added.
 *
 * ponytail: this duplicates the service's constants and document shape. Both tools ship
 * as pkg binaries (Build/Service/install.sh), so there is no service source tree for
 * ufctl to require() at runtime; if that changes, replace this file with
 * require('<service>/models/kb') and delete the copy.
 *
 * Usage:
 *   const kb = require('./directKB')('mongodb://localhost:27017', 'DayZ',
 *                                   { apiKey: 'sk-...', baseURL: '', embeddingModel: '' });
 *   const result = await kb.addDocument('myKb', 'readme.md', content);
 */

'use strict';

const { MongoClient, ObjectId } = require('mongodb');

// models/kb.js: OpenAI embeds at most 8,192 tokens per input; 8,000 characters stays
// under that for any script (CJK and dense JSON/XML run near one token per character).
const MAX_CHUNK_SIZE          = 8000;
const OVERLAP_SIZE            = 500;
const EMBEDDING_DIMENSIONS    = 3072; // text-embedding-3-large
const DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-large';
// controllers/kb.js: OpenAI caps a request at 2,048 inputs / 300,000 tokens; 32 chunks of
// MAX_CHUNK_SIZE stay under that even at one token per character.
const EMBEDDING_BATCH_SIZE    = 32;

/**
 * Split text into chunks with overlap (models/kb.js splitTextIntoChunks). Never returns
 * an empty chunk: embeddings are assigned to chunks by position.
 */
function splitTextIntoChunks(text, maxSize = MAX_CHUNK_SIZE, overlap = OVERLAP_SIZE) {
    if (text.length <= maxSize) return [text];
    const chunks = [];
    let start = 0;
    while (start < text.length) {
        let end = Math.min(start + maxSize, text.length);
        if (end < text.length) {
            let bp = text.lastIndexOf('\n\n', end);
            if (bp > start + maxSize / 2) { end = bp + 2; }
            else {
                bp = text.lastIndexOf('. ', end);
                if (bp > start + maxSize / 2) { end = bp + 2; }
                else {
                    bp = text.lastIndexOf(' ', end);
                    if (bp > start + maxSize / 2) { end = bp + 1; }
                }
            }
        }
        const chunk = text.substring(start, end).trim();
        if (chunk.length > 0) chunks.push(chunk);
        start = end - overlap;
        if (start < 0) start = 0;
        if (start >= text.length || end >= text.length) break;
    }
    return chunks.length > 0 ? chunks : [text];
}

module.exports = function createDirectKB(dbUri, dbName, openaiCfg) {
    const { apiKey = '', baseURL = '', embeddingModel = '' } = openaiCfg || {};
    const EMBEDDING_MODEL = embeddingModel || DEFAULT_EMBEDDING_MODEL;

    // ── OpenAI embeddings ────────────────────────────

    let _openai = null;
    function getOpenAI() {
        // Same rule as the service: a client when EITHER a key or a BaseURL is configured.
        // Keyless compat providers (Ollama, vLLM) get the placeholder key they ignore.
        if (!apiKey && !baseURL) return null;
        if (!_openai) {
            const OpenAI = require('openai');
            _openai = new OpenAI({
                apiKey: apiKey || 'not-needed',
                ...(baseURL ? { baseURL } : {}),
                timeout: 60000,
                maxRetries: 1, // retries are per batch below
            });
        }
        return _openai;
    }

    /**
     * Embed `texts` (none may be empty: splitTextIntoChunks never yields one) in batches
     * of EMBEDDING_BATCH_SIZE, retrying each batch up to maxRetries on transient errors.
     * Returns one vector per input, or null when no embedding provider is configured.
     */
    async function generateEmbeddings(texts, maxRetries = 3) {
        const ai = getOpenAI();
        if (!ai) return null;

        const embedBatch = (input) => ai.embeddings.create({
            model: EMBEDDING_MODEL,
            input,
            // 'dimensions' is only valid for OpenAI's text-embedding-3 models;
            // custom/compat models return their native dimensions.
            ...(EMBEDDING_MODEL === DEFAULT_EMBEDDING_MODEL ? { dimensions: EMBEDDING_DIMENSIONS } : {}),
        });

        const embedBatchWithRetry = async (input) => {
            let lastError;
            for (let attempt = 1; attempt <= maxRetries; attempt++) {
                try {
                    const response = await embedBatch(input);
                    return response.data.map(d => d.embedding);
                } catch (err) {
                    lastError = err;
                    const retryable = err.status === 429 || err.status >= 500
                        || err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET';
                    if (!retryable || attempt === maxRetries) throw err;
                    await new Promise(r => setTimeout(r, Math.min(1000 * Math.pow(2, attempt - 1), 10000)));
                }
            }
            throw lastError;
        };

        const embeddings = [];
        for (let start = 0; start < texts.length; start += EMBEDDING_BATCH_SIZE) {
            embeddings.push(...await embedBatchWithRetry(texts.slice(start, start + EMBEDDING_BATCH_SIZE)));
        }
        if (embeddings.length !== texts.length) {
            throw new Error(`Embedding provider returned ${embeddings.length} vectors for ${texts.length} inputs`);
        }
        return embeddings;
    }

    // ── helpers ──────────────────────────────────────

    async function connect() {
        const client = new MongoClient(dbUri);
        await client.connect();
        const db = client.db(dbName);
        return { client, db };
    }

    async function metaCollection() {
        const { client, db } = await connect();
        return { client, collection: db.collection('KBMetadata') };
    }

    async function kbCollection(kbId) {
        const { client, db } = await connect();
        const name = `KB_${kbId}`;
        return { client, collection: db.collection(name), name };
    }

    /**
     * Update the documentCount in KBMetadata.
     * Accepts an optional existing db handle to avoid opening a second connection.
     */
    async function updateDocumentCount(kbId, existingDb) {
        if (existingDb) {
            const col = existingDb.collection(`KB_${kbId}`);
            const meta = existingDb.collection('KBMetadata');
            const distinct = await col.distinct('documentId');
            await meta.updateOne(
                { kbId },
                { $set: { documentCount: distinct.length, updatedAt: new Date() } }
            );
            return;
        }
        const { client, db } = await connect();
        try {
            const col = db.collection(`KB_${kbId}`);
            const meta = db.collection('KBMetadata');
            const distinct = await col.distinct('documentId');
            await meta.updateOne(
                { kbId },
                { $set: { documentCount: distinct.length, updatedAt: new Date() } }
            );
        } finally {
            await client.close();
        }
    }

    // ── Indexes (same as models/kb.js createKBVectorIndex) ──

    /**
     * Ensure indexes on a KB collection.
     * Accepts an optional existing collection handle to avoid a new connection.
     */
    async function ensureKBIndexes(kbId, existingCollection) {
        let client = null;
        let col = existingCollection;
        if (!col) {
            const r = await kbCollection(kbId);
            client = r.client;
            col = r.collection;
        }
        try {
            // The service deliberately drops the old { embedding: 1 } "existence" index: a
            // 3072-key multikey index as large as the data that made every vectorSearch ~7x
            // and every embedding write ~4.6x slower. Mirror the drop so the two tools stop
            // flip-flopping it. 26 = NamespaceNotFound (new KB), 27 = IndexNotFound.
            try {
                await col.dropIndex('embedding_exists_idx');
            } catch (err) { if (err.code !== 26 && err.code !== 27) { /* ignore */ } }

            try {
                await col.createIndex({ documentId: 1 }, { name: 'documentId_idx' });
            } catch (err) { if (err.code !== 85) { /* ignore */ } }

            try {
                await col.createIndex(
                    { content: 'text', name: 'text', contextHint: 'text' },
                    { name: 'text_search_idx' }
                );
            } catch (err) { if (err.code !== 85) { /* ignore */ } }
        } finally {
            if (client) await client.close();
        }
    }

    // ── KB CRUD ──────────────────────────────────────

    async function listKBs() {
        const { client, collection } = await metaCollection();
        try {
            return await collection.find({}).toArray();
        } finally {
            await client.close();
        }
    }

    async function getKB(kbId) {
        const { client, collection } = await metaCollection();
        try {
            return await collection.findOne({ kbId });
        } finally {
            await client.close();
        }
    }

    async function createKB(kbId, name, description = '') {
        if (!/^[a-zA-Z0-9_]+$/.test(kbId)) {
            throw new Error('KB ID must contain only alphanumeric characters and underscores');
        }
        const { client, collection } = await metaCollection();
        try {
            const existing = await collection.findOne({ kbId });
            if (existing) throw new Error(`KB '${kbId}' already exists`);
            const doc = {
                kbId,
                name,
                description,
                shorterAnswers: false,
                // '' = decided by the service at search time (gpt-5-mini on OpenAI, the
                // configured DefaultModel on a compatible provider). A hard-coded model
                // name broke Shorter Answers on compat providers. `kb update --extract-model` sets one.
                extractModel: '',
                documentCount: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            };
            await collection.insertOne(doc);
            // Create indexes for the new KB collection
            await ensureKBIndexes(kbId);
            return doc;
        } finally {
            await client.close();
        }
    }

    async function deleteKB(kbId) {
        const { client, db } = await connect();
        try {
            try { await db.collection(`KB_${kbId}`).drop(); } catch { /* may not exist */ }
            const r = await db.collection('KBMetadata').deleteOne({ kbId });
            return r.deletedCount > 0;
        } finally {
            await client.close();
        }
    }

    // ── Document CRUD ────────────────────────────────

    async function listDocuments(kbId) {
        const { client, collection } = await kbCollection(kbId);
        try {
            return await collection.aggregate([
                {
                    $group: {
                        _id: '$documentId',
                        name:           { $first: '$name' },
                        contextHint:    { $first: '$contextHint' },
                        fileType:       { $first: '$fileType' },
                        totalChunks:    { $max: '$totalChunks' },
                        totalCharCount: { $sum: '$charCount' },
                        hasEmbedding:   { $min: { $cond: [{ $ne: ['$embedding', null] }, 1, 0] } },
                        createdAt:      { $first: '$createdAt' },
                        updatedAt:      { $max: '$updatedAt' },
                    },
                },
                {
                    $project: {
                        _id: 0,
                        documentId:  '$_id',
                        name:        1,
                        contextHint: 1,
                        fileType:    1,
                        chunks:      '$totalChunks',
                        charCount:   '$totalCharCount',
                        hasEmbedding: { $eq: ['$hasEmbedding', 1] },
                        createdAt: 1,
                        updatedAt: 1,
                    },
                },
                { $sort: { createdAt: -1 } },
            ]).toArray();
        } finally {
            await client.close();
        }
    }

    async function addDocument(kbId, name, content, contextHint = '', fileType = 'txt') {
        const { client, db } = await connect();
        try {
            const collection = db.collection(`KB_${kbId}`);
            const documentId = new ObjectId().toString();
            const chunks = splitTextIntoChunks(content);

            // On failure the chunks are stored unembedded (the service's boot check re-embeds
            // them) and the reason is returned, so the operator sees the real 400/401/model
            // error instead of "API key not configured".
            let embeddings = null;
            let embeddingError = getOpenAI() ? null : 'no OpenAIApi.ApiKey or BaseURL configured';
            if (!embeddingError) {
                try { embeddings = await generateEmbeddings(chunks); }
                catch (err) { embeddingError = err.message; }
            }

            const now = new Date();
            const docs = chunks.map((chunk, i) => ({
                documentId,
                chunkIndex: i,
                totalChunks: chunks.length,
                name,
                content: chunk,
                contextHint,
                fileType,
                charCount: chunk.length,
                embedding: embeddings ? embeddings[i] : null,
                // models/kb.js stamps the model so vectorSearch only compares comparable vectors
                ...(embeddings ? { embeddingModel: EMBEDDING_MODEL } : {}),
                createdAt: now,
                updatedAt: now,
            }));

            await collection.insertMany(docs);

            // Reuse the same connection for count update & index creation
            await updateDocumentCount(kbId, db);
            try { await ensureKBIndexes(kbId, collection); } catch { /* best effort */ }

            return {
                documentId,
                name,
                chunks: chunks.length,
                charCount: content.length,
                hasEmbedding: embeddings !== null,
                ...(embeddingError ? { embeddingError } : {}),
            };
        } finally {
            await client.close();
        }
    }

    async function deleteDocument(kbId, documentId) {
        const { client, db } = await connect();
        try {
            const r = await db.collection(`KB_${kbId}`).deleteMany({ documentId });
            await updateDocumentCount(kbId, db);
            return r.deletedCount > 0;
        } finally {
            await client.close();
        }
    }

    async function deleteAllDocuments(kbId) {
        const { client, db } = await connect();
        try {
            const r = await db.collection(`KB_${kbId}`).deleteMany({});
            await updateDocumentCount(kbId, db);
            return r.deletedCount;
        } finally {
            await client.close();
        }
    }

    /**
     * Update KB metadata fields.
     * Allowed: name, description, shorterAnswers, extractModel
     */
    async function updateKB(kbId, updates) {
        const { client, collection } = await metaCollection();
        try {
            const allowedFields = ['name', 'description', 'shorterAnswers', 'extractModel'];
            const sanitized = {};
            for (const field of allowedFields) {
                if (updates[field] !== undefined) {
                    sanitized[field] = updates[field];
                }
            }
            sanitized.updatedAt = new Date();
            const r = await collection.updateOne({ kbId }, { $set: sanitized });
            return r.modifiedCount > 0;
        } finally {
            await client.close();
        }
    }

    // ── public API ───────────────────────────────────

    return {
        listKBs,
        getKB,
        createKB,
        deleteKB,
        updateKB,
        listDocuments,
        addDocument,
        deleteDocument,
        deleteAllDocuments,
        ensureKBIndexes,
    };
};

module.exports.splitTextIntoChunks   = splitTextIntoChunks;
module.exports.MAX_CHUNK_SIZE        = MAX_CHUNK_SIZE;
module.exports.OVERLAP_SIZE          = OVERLAP_SIZE;
module.exports.EMBEDDING_BATCH_SIZE  = EMBEDDING_BATCH_SIZE;
module.exports.DEFAULT_EMBEDDING_MODEL = DEFAULT_EMBEDDING_MODEL;
