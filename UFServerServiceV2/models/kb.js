/**
 * Knowledge Base (KB) Model
 * Handles all MongoDB operations for KB documents including:
 * - Vector embeddings (text-embedding-3-large by default, see aiClient.getEmbeddingModel)
 * - Vector search by in-application cosine similarity (works on self-managed MongoDB)
 * - Document management (CRUD)
 *
 * All access goes through the shared connection pool in models/db.js.
 */

const { ObjectId } = require('mongodb');
const { getDb, getMaintenanceDb } = require('./db');
const { getEmbeddingModel } = require('../aiClient');
const { createLogger } = require('../utils');
const logger = createLogger(global.logger, 'db.kb');

// Embedding dimensions for text-embedding-3-large
const EMBEDDING_DIMENSIONS = 3072;
// Chunks written before embeddingModel was stored were embedded with this model
// (the default of aiClient.getEmbeddingModel()).
const DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-large';
// OpenAI embeds at most 8,192 tokens per input. 8,000 characters stays under that for
// any script (CJK and dense JSON/XML run near one token per character; English is ~2k).
const MAX_CHUNK_SIZE = 8000; // Characters before we must split
const RECOMMENDED_CHUNK_SIZE = 6000; // Characters before we recommend splitting
const OVERLAP_SIZE = 500; // Character overlap when splitting

/**
 * The KB metadata collection
 */
async function getKBMetadataCollection() {
    return (await getDb()).collection("KBMetadata");
}

/**
 * A specific KB's chunk collection
 * @param {string} kbId - The KB identifier
 */
async function getKBCollection(kbId) {
    return (await getDb()).collection(`KB_${kbId}`);
}

// Chunks embedded with the model currently configured. Chunks without an embeddingModel
// field predate the field and were embedded with the default model.
function currentEmbeddingFilter() {
    const model = getEmbeddingModel();
    return model === DEFAULT_EMBEDDING_MODEL
        ? { embeddingModel: { $in: [model, null] } }
        : { embeddingModel: model };
}

// Chunks that need (re-)embedding: never embedded, or embedded with another model
// (a query vector from the current model is not comparable with them).
function staleEmbeddingFilter() {
    const model = getEmbeddingModel();
    const wrongModel = model === DEFAULT_EMBEDDING_MODEL
        ? { embeddingModel: { $nin: [model, null] } }
        : { embeddingModel: { $ne: model } };
    const arms = [{ embedding: null }, wrongModel];
    if (model === DEFAULT_EMBEDDING_MODEL) {
        // Unstamped legacy chunks are assumed to be the default model; one whose vector has the
        // wrong length was produced by another model and must be re-embedded, not skipped forever.
        arms.push({ embeddingModel: null, $expr: { $and: [{ $isArray: '$embedding' }, { $ne: [{ $size: '$embedding' }, EMBEDDING_DIMENSIONS] }] } });
    }
    return { $or: arms };
}

// Same test as currentEmbeddingFilter, for one chunk in hand and as an aggregation expression,
// so the UI's "embedded" badge agrees with what vectorSearch will actually use.
function isEmbeddedWithCurrentModel(chunk) {
    if (!chunk || chunk.embedding == null) return false;
    const model = getEmbeddingModel();
    const stamp = chunk.embeddingModel == null ? null : chunk.embeddingModel;
    return stamp === model || (stamp === null && model === DEFAULT_EMBEDDING_MODEL);
}

function embeddedWithCurrentModelExpr() {
    const model = getEmbeddingModel();
    const stamp = { $ifNull: ['$embeddingModel', null] };
    const modelMatches = model === DEFAULT_EMBEDDING_MODEL ? { $in: [stamp, [model, null]] } : { $eq: [stamp, model] };
    return { $and: [{ $ne: ['$embedding', null] }, modelMatches] };
}

// How far back in the already-stitched text a chunk's start can be: covers the current
// OVERLAP_SIZE and the 1,200-char overlap documents were split with before it was lowered.
const STITCH_TAIL_CHARS = 2400;

/**
 * Reassemble a document from its (overlapping) chunks. Chunk i repeats the end of chunk i-1
 * (splitTextIntoChunks overlap), so a verbatim join duplicated that stretch in the editor and
 * saving it re-chunked the duplicate: a no-op save grew the document on every round trip.
 * The duplicate is found by locating the chunk's first characters inside the tail of the
 * text so far (verified over the whole overlap); when it is not there, the chunks were split
 * without overlap and are joined with a newline as before.
 * @param {string[]} contents - chunk texts in chunkIndex order
 */
function stitchChunks(contents) {
    let text = '';
    for (const item of contents) {
        const chunk = typeof item === 'string' ? item : item.content;
        if (text === '') { text = chunk; continue; }
        if (item && typeof item.overlapChars === 'number') {
            // Stamped at split time: exact, even for repetitive text the probe below mis-aligns.
            text += item.overlapChars > 0 ? chunk.slice(item.overlapChars) : '\n' + chunk;
            continue;
        }
        const tail = text.slice(-STITCH_TAIL_CHARS);
        const probe = chunk.slice(0, 200);
        let at = -1;
        for (let i = probe ? tail.lastIndexOf(probe) : -1; i !== -1; i = i === 0 ? -1 : tail.lastIndexOf(probe, i - 1)) {
            if (tail.slice(i) === chunk.slice(0, tail.length - i)) { at = i; break; }
        }
        text += at === -1 ? '\n' + chunk : chunk.slice(tail.length - at);
    }
    return text;
}

/**
 * Create a new KB
 * @param {string} kbId - Unique identifier for the KB
 * @param {string} name - Human-readable name
 * @param {string} description - Description of the KB
 * @param {object} options - Additional options (shorterAnswers, extractModel)
 */
async function createKB(kbId, name, description = '', options = {}) {
    const collection = await getKBMetadataCollection();
    // Validate kbId format (alphanumeric and underscores only)
    if (!/^[a-zA-Z0-9_]+$/.test(kbId)) {
        throw new Error('KB ID must contain only alphanumeric characters and underscores');
    }

    // Check if KB already exists
    const existing = await collection.findOne({ kbId });
    if (existing) {
        throw new Error(`KB with ID '${kbId}' already exists`);
    }

    const kbMetadata = {
        kbId,
        name,
        description,
        shorterAnswers: options.shorterAnswers || false,
        // Empty = decided at search time (gpt-5-mini on OpenAI, DefaultModel on a
        // compatible provider). A hard-coded 'gpt-5-mini' broke compat-mode KBs.
        extractModel: options.extractModel || '',
        documentCount: 0,
        createdAt: new Date(),
        updatedAt: new Date()
    };

    await collection.insertOne(kbMetadata);
    logger.info('KB created', { kbId, name });

    // Create the KB collection and its indexes
    await createKBVectorIndex(kbId);

    return kbMetadata;
}

/**
 * Create indexes for a KB collection
 * For self-managed MongoDB, we create standard indexes to support efficient queries
 * The actual vector similarity is computed in-application using cosine similarity
 * @param {string} kbId - The KB identifier
 */
async function createKBVectorIndex(kbId) {
    const collection = (await getMaintenanceDb()).collection(`KB_${kbId}`); // index builds: no 25 s limit
    const collectionName = collection.collectionName;

    // Drop the old { embedding: 1 } "existence" index. embedding is a 3072-element
    // array, so that was a 3072-key multikey index as large as the data itself: the
    // planner picked it for every vectorSearch (~7x slower) and every embedding write
    // paid for it (~4.6x slower). Nothing needs it: the stale-embedding lookup is a
    // rare admin query. 26 = NamespaceNotFound (new KB), 27 = IndexNotFound.
    try {
        await collection.dropIndex('embedding_exists_idx');
        logger.info('[KB] Dropped obsolete embedding_exists_idx', { collectionName });
    } catch (err) {
        if (err.code !== 26 && err.code !== 27) {
            logger.warn('[KB] Could not drop embedding_exists_idx', { collectionName, error: err.message });
        }
    }

    // Create index on documentId for efficient lookups and deduplication
    try {
        await collection.createIndex(
            { documentId: 1 },
            { name: "documentId_idx" }
        );
        logger.debug('[KB] DocumentId index created', { collectionName });
    } catch (err) {
        if (err.code !== 85) { // Ignore "index already exists" errors
            logger.warn('[KB] Could not create documentId index', { collectionName, error: err.message });
        }
    }

    // Create text index for fallback text search
    try {
        await collection.createIndex(
            { content: "text", name: "text", contextHint: "text" },
            { name: "text_search_idx" }
        );
        logger.info('[KB] Text search index created', { collectionName });
    } catch (err) {
        if (err.code !== 85) {
            logger.warn('[KB] Could not create text index', { collectionName, error: err.message });
        }
    }
}

/**
 * Ensure indexes exist for all KB collections
 * Call this on startup to ensure indexes are created for any KBs that existed before the index update
 */
async function ensureAllKBIndexes() {
    try {
        const kbs = await listKBs();
        logger.debug('[KB] Ensuring indexes for all KBs', { kbCount: kbs.length });

        for (const kb of kbs) {
            try {
                await createKBVectorIndex(kb.kbId);
            } catch (err) {
                logger.warn('[KB] Failed to ensure indexes for KB', { kbId: kb.kbId, error: err.message });
            }
        }

        logger.info('[KB] Index check complete for all KBs');
    } catch (err) {
        logger.error('[KB] Failed to ensure indexes', { error: err.message });
    }
}

/**
 * (Re-)embed every chunk of a KB that has no embedding or one from another model.
 * The single code path behind the REST regenerate route, the startup check and
 * ensure-embeddings.js.
 * @param {string} kbId - The KB identifier
 * @param {function} generateEmbeddingsFn - (texts[]) => Promise<number[][]> (from the controller)
 * @returns {Promise<{processed:number, failed:number, total:number}>} counts of documents
 */
async function regenerateEmbeddings(kbId, generateEmbeddingsFn) {
    const staleChunks = await getDocumentsMissingEmbeddings(kbId);

    // Group by documentId
    const byDoc = new Map();
    for (const chunk of staleChunks) {
        if (!byDoc.has(chunk.documentId)) byDoc.set(chunk.documentId, []);
        byDoc.get(chunk.documentId).push(chunk);
    }

    let processed = 0;
    let failed = 0;
    for (const [documentId, chunks] of byDoc) {
        try {
            chunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
            const embeddings = await generateEmbeddingsFn(chunks.map(c => c.content));
            await updateDocumentEmbeddings(kbId, documentId, embeddings, chunks.map(c => c._id));
            processed++;
            logger.info('[KB] Generated embeddings', { kbId, documentId, name: chunks[0]?.name, chunks: embeddings.length });
        } catch (err) {
            failed++;
            logger.error('[KB] Failed to generate embeddings for document', { kbId, documentId, name: chunks[0]?.name, error: err.message });
        }
    }
    return { processed, failed, total: byDoc.size };
}

/**
 * Ensure all documents in all KBs have embeddings
 * Call this on startup to generate missing embeddings
 * @param {function} generateEmbeddingsFn - Function to generate embeddings (passed from controller)
 */
async function ensureAllEmbeddings(generateEmbeddingsFn) {
    try {
        const kbs = await listKBs();
        logger.debug('[KB] Checking embeddings for all KBs', { kbCount: kbs.length });

        let totalMissing = 0;
        let totalFixed = 0;
        let totalFailed = 0;

        for (const kb of kbs) {
            try {
                const { processed, failed, total } = await regenerateEmbeddings(kb.kbId, generateEmbeddingsFn);
                totalMissing += total;
                totalFixed += processed;
                totalFailed += failed;
            } catch (err) {
                logger.error('[KB] Failed to check embeddings for KB', { kbId: kb.kbId, error: err.message });
            }
        }

        if (totalMissing === 0) {
            logger.info('[KB] All documents have embeddings');
        } else {
            logger.info('[KB] Embedding check complete', {
                totalMissing,
                fixed: totalFixed,
                failed: totalFailed
            });
        }

        return { totalMissing, fixed: totalFixed, failed: totalFailed };
    } catch (err) {
        logger.error('[KB] Failed to ensure embeddings', { error: err.message });
        return { error: err.message };
    }
}

/**
 * List all KBs
 */
async function listKBs() {
    const collection = await getKBMetadataCollection();
    return collection.find({}).toArray();
}

/**
 * Get KB metadata by ID
 * @param {string} kbId - The KB identifier
 */
async function getKB(kbId) {
    logger.debug('getKB: Looking up KB', { kbId });
    const collection = await getKBMetadataCollection();
    const kb = await collection.findOne({ kbId });
    logger.debug('getKB: Result', { kbId, found: !!kb, name: kb?.name });
    return kb;
}

/**
 * Update KB settings
 * @param {string} kbId - The KB identifier
 * @param {object} updates - Fields to update
 */
async function updateKB(kbId, updates) {
    const collection = await getKBMetadataCollection();
    const allowedFields = ['name', 'description', 'shorterAnswers', 'extractModel'];
    const sanitizedUpdates = {};
    for (const field of allowedFields) {
        if (updates[field] !== undefined) {
            sanitizedUpdates[field] = updates[field];
        }
    }
    sanitizedUpdates.updatedAt = new Date();

    const result = await collection.updateOne(
        { kbId },
        { $set: sanitizedUpdates }
    );
    return result.modifiedCount > 0;
}

/**
 * Delete a KB and all its documents
 * @param {string} kbId - The KB identifier
 */
async function deleteKB(kbId) {
    const db = await getDb();

    // Delete the KB collection
    const collectionName = `KB_${kbId}`;
    try {
        await db.collection(collectionName).drop();
        logger.info('KB collection dropped', { collectionName });
    } catch (dropErr) {
        // Collection might not exist
        logger.warn('Could not drop KB collection', { collectionName, error: dropErr.message });
    }

    // Delete the metadata entry
    const result = await db.collection("KBMetadata").deleteOne({ kbId });
    return result.deletedCount > 0;
}

/**
 * Split text into chunks with overlap. Never returns an empty chunk: embeddings are
 * assigned to chunks by position, and an empty text would be dropped by the embedder.
 * @param {string} text - The text to split
 * @param {number} maxSize - Maximum chunk size
 * @param {number} overlap - Overlap between chunks
 */
function splitTextIntoChunks(text, maxSize = MAX_CHUNK_SIZE, overlap = OVERLAP_SIZE) {
    return splitTextIntoChunksWithOverlap(text, maxSize, overlap).map((c) => c.content);
}

/**
 * Same split, but each chunk also carries overlapChars: how many of its leading characters
 * repeat the end of the previous stored chunk, so getDocument can reassemble the text exactly.
 * @returns {{content: string, overlapChars: number}[]}
 */
function splitTextIntoChunksWithOverlap(text, maxSize = MAX_CHUNK_SIZE, overlap = OVERLAP_SIZE) {
    if (text.length <= maxSize) {
        return [{ content: text, overlapChars: 0 }];
    }

    const chunks = [];
    let start = 0;
    let lastStoredEnd = -1;

    while (start < text.length) {
        let end = Math.min(start + maxSize, text.length);

        // Try to find a good break point (paragraph, sentence, or word boundary)
        if (end < text.length) {
            // Look for paragraph break
            let breakPoint = text.lastIndexOf('\n\n', end);
            if (breakPoint > start + maxSize / 2) {
                end = breakPoint + 2;
            } else {
                // Look for sentence break
                breakPoint = text.lastIndexOf('. ', end);
                if (breakPoint > start + maxSize / 2) {
                    end = breakPoint + 2;
                } else {
                    // Look for word break
                    breakPoint = text.lastIndexOf(' ', end);
                    if (breakPoint > start + maxSize / 2) {
                        end = breakPoint + 1;
                    }
                }
            }
        }

        const raw = text.substring(start, end);
        const chunk = raw.trim();
        if (chunk.length > 0) {
            const storedStart = start + (raw.length - raw.trimStart().length);
            const overlapChars = lastStoredEnd < 0 ? 0 : Math.max(0, Math.min(chunk.length, lastStoredEnd - storedStart));
            chunks.push({ content: chunk, overlapChars });
            lastStoredEnd = end - (raw.length - raw.trimEnd().length);
        }

        // Move start position, accounting for overlap
        start = end - overlap;
        if (start < 0) start = 0;

        // Prevent infinite loop
        if (start >= text.length) break;
        if (end >= text.length) break;
    }

    return chunks.length > 0 ? chunks : [text];
}

function toObjectId(id) {
    return typeof id === 'string' ? new ObjectId(id) : id;
}

/**
 * Add a document to a KB
 * @param {string} kbId - The KB identifier
 * @param {string} name - Document name
 * @param {string} content - Document text content
 * @param {string} contextHint - Optional context hint for retrieval
 * @param {string} fileType - Original file type (md, txt, pdf, etc.)
 * @param {array} embeddings - Pre-computed embeddings (optional, will be computed if not provided)
 * @returns {Promise<object>} includes chunkIds (in chunk order) for updateDocumentEmbeddings
 */
async function addDocument(kbId, name, content, contextHint = '', fileType = 'txt', embeddings = null) {
    const collection = await getKBCollection(kbId);
    const documentId = new ObjectId().toString();
    const charCount = content.length;
    const needsSplit = charCount > MAX_CHUNK_SIZE;
    const recommendSplit = charCount > RECOMMENDED_CHUNK_SIZE && charCount <= MAX_CHUNK_SIZE;

    // Split content if needed
    const chunks = needsSplit ? splitTextIntoChunksWithOverlap(content) : [{ content, overlapChars: 0 }];

    // If embeddings not provided, we'll need to generate them
    // This will be done by the controller which has access to OpenAI
    const documents = chunks.map((chunk, index) => ({
        documentId,
        chunkIndex: index,
        totalChunks: chunks.length,
        name,
        content: chunk.content,
        overlapChars: chunk.overlapChars,
        contextHint,
        fileType,
        charCount: chunk.content.length,
        embedding: embeddings ? embeddings[index] : null,
        ...(embeddings ? { embeddingModel: getEmbeddingModel() } : {}),
        createdAt: new Date(),
        updatedAt: new Date()
    }));

    const inserted = await collection.insertMany(documents);

    // Update document count in metadata
    await updateDocumentCount(kbId);

    logger.info('Document added to KB', {
        kbId,
        documentId,
        name,
        chunks: chunks.length,
        charCount
    });

    return {
        documentId,
        name,
        chunks: chunks.length,
        chunkIds: chunks.map((_, index) => inserted.insertedIds[index]),
        charCount,
        needsSplit,
        recommendSplit: recommendSplit && !needsSplit
    };
}

/**
 * Update document count in KB metadata
 */
async function updateDocumentCount(kbId) {
    const db = await getDb();
    const kbCollection = db.collection(`KB_${kbId}`);
    const metaCollection = db.collection("KBMetadata");

    // Count unique documentIds
    const distinctDocs = await kbCollection.distinct('documentId');
    const count = distinctDocs.length;

    await metaCollection.updateOne(
        { kbId },
        { $set: { documentCount: count, updatedAt: new Date() } }
    );
}

/**
 * Store embeddings on a document's chunks. embeddings[i] belongs to chunkIds[i], so a
 * stale writer (content edited while its embeddings were still being generated, or a
 * repair run overlapping an upload) matches nothing instead of a different chunk.
 * @param {string} kbId - The KB identifier
 * @param {string} documentId - The document ID
 * @param {array} embeddings - Array of embeddings, one per chunk
 * @param {array} chunkIds - _id of each embedded chunk (from addDocument/updateDocument/
 *                           getDocumentsMissingEmbeddings), in the same order
 */
async function updateDocumentEmbeddings(kbId, documentId, embeddings, chunkIds = null) {
    const collection = await getKBCollection(kbId);
    const embeddingModel = getEmbeddingModel();

    if (!chunkIds) {
        // ponytail: positional path for callers that pass no ids (main.js IPC); it is
        // what the ids fix, so move those callers over and drop this branch.
        const docs = await collection.find({ documentId, ...staleEmbeddingFilter() }, { projection: { _id: 1 } })
            .sort({ chunkIndex: 1 }).toArray();
        chunkIds = docs.map(d => d._id);
    }

    let updated = 0;
    for (let i = 0; i < chunkIds.length && i < embeddings.length; i++) {
        const result = await collection.updateOne(
            { _id: toObjectId(chunkIds[i]), documentId },
            { $set: { embedding: embeddings[i], embeddingModel, updatedAt: new Date() } }
        );
        updated += result.matchedCount;
    }

    logger.info('Document embeddings updated', { kbId, documentId, chunks: embeddings.length, updated });
    return true;
}

/**
 * List documents in a KB
 * @param {string} kbId - The KB identifier
 */
async function listDocuments(kbId) {
    const collection = await getKBCollection(kbId);
    // Get unique documents with their metadata
    const pipeline = [
        {
            $group: {
                _id: "$documentId",
                name: { $first: "$name" },
                contextHint: { $first: "$contextHint" },
                fileType: { $first: "$fileType" },
                totalChunks: { $max: "$totalChunks" },
                totalCharCount: { $sum: "$charCount" },
                hasEmbedding: { $min: { $cond: [embeddedWithCurrentModelExpr(), 1, 0] } },
                createdAt: { $first: "$createdAt" },
                updatedAt: { $max: "$updatedAt" }
            }
        },
        {
            $project: {
                _id: 0,
                documentId: "$_id",
                name: 1,
                contextHint: 1,
                fileType: 1,
                chunks: "$totalChunks",
                charCount: "$totalCharCount",
                hasEmbedding: { $eq: ["$hasEmbedding", 1] },
                createdAt: 1,
                updatedAt: 1
            }
        },
        { $sort: { createdAt: -1 } }
    ];

    return collection.aggregate(pipeline).toArray();
}

/**
 * Get a document by ID (all chunks)
 * @param {string} kbId - The KB identifier
 * @param {string} documentId - The document ID
 */
async function getDocument(kbId, documentId) {
    const collection = await getKBCollection(kbId);
    const chunks = await collection.find({ documentId }).sort({ chunkIndex: 1 }).toArray();
    if (chunks.length === 0) return null;

    // Combine chunks for full content (without repeating the chunk overlap)
    const fullContent = stitchChunks(chunks);

    return {
        documentId,
        name: chunks[0].name,
        content: fullContent,
        contextHint: chunks[0].contextHint,
        fileType: chunks[0].fileType,
        chunks: chunks.length,
        charCount: fullContent.length,
        hasEmbedding: chunks.every(isEmbeddedWithCurrentModel),
        createdAt: chunks[0].createdAt,
        updatedAt: chunks[chunks.length - 1].updatedAt
    };
}

/**
 * Update a document
 * @param {string} kbId - The KB identifier
 * @param {string} documentId - The document ID
 * @param {string} name - New name (optional)
 * @param {string} content - New content (optional)
 * @param {string} contextHint - New context hint (optional)
 * @returns {Promise<object>} with needsEmbedding and, when content changed, the new chunkIds
 */
async function updateDocument(kbId, documentId, name = null, content = null, contextHint = null) {
    const collection = await getKBCollection(kbId);
    if (content !== null) {
        // Content changed - delete old chunks and re-add. Preserve the existing
        // metadata for any field the caller didn't provide, so a content-only
        // update doesn't reset name to 'Untitled' and wipe contextHint/fileType/
        // createdAt (the old code ignored the original document entirely).
        const existing = await collection.find({ documentId }).sort({ chunkIndex: 1 }).limit(1).toArray();
        const prev = existing[0] || {};
        const resolvedName = name !== null ? name : (prev.name || 'Untitled');
        const resolvedHint = contextHint !== null ? contextHint : (prev.contextHint || '');
        const resolvedFileType = prev.fileType || 'txt';
        const resolvedCreatedAt = prev.createdAt || new Date();

        // NOTE: delete+insert is not atomic on a standalone MongoDB (no
        // multi-doc transaction); a crash between the two loses the document.
        await collection.deleteMany({ documentId });

        const chunks = splitTextIntoChunksWithOverlap(content);

        const documents = chunks.map((chunk, index) => ({
            documentId,
            chunkIndex: index,
            totalChunks: chunks.length,
            name: resolvedName,
            content: chunk.content,
            overlapChars: chunk.overlapChars,
            contextHint: resolvedHint,
            fileType: resolvedFileType,
            charCount: chunk.content.length,
            embedding: null, // Will need to regenerate embeddings
            createdAt: resolvedCreatedAt,
            updatedAt: new Date()
        }));

        const inserted = await collection.insertMany(documents);
        return { documentId, needsEmbedding: true, chunks: chunks.length, chunkIds: chunks.map((_, index) => inserted.insertedIds[index]) };
    } else {
        // Only updating metadata
        const updateFields = { updatedAt: new Date() };
        if (name !== null) updateFields.name = name;
        if (contextHint !== null) updateFields.contextHint = contextHint;

        await collection.updateMany(
            { documentId },
            { $set: updateFields }
        );
        return { documentId, needsEmbedding: false };
    }
}

/**
 * Delete a document
 * @param {string} kbId - The KB identifier
 * @param {string} documentId - The document ID
 */
async function deleteDocument(kbId, documentId) {
    const collection = await getKBCollection(kbId);
    const result = await collection.deleteMany({ documentId });

    // Update document count
    await updateDocumentCount(kbId);

    return result.deletedCount > 0;
}

/**
 * Compute cosine similarity between two vectors
 * @param {number[]} a - First vector
 * @param {number[]} b - Second vector
 * @returns {number} Cosine similarity (0 to 1)
 */
function cosineSimilarity(a, b) {
    if (!a || !b || a.length !== b.length) return 0;

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
        dotProduct += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }

    const magnitude = Math.sqrt(normA) * Math.sqrt(normB);
    return magnitude === 0 ? 0 : dotProduct / magnitude;
}

/**
 * Vector search for relevant documents using in-application cosine similarity
 * Works with self-managed MongoDB without requiring Atlas Search.
 * Returns [] when no chunk is comparable with the query (none embedded, or all embedded
 * with another model) so the caller can fall back to text search.
 * @param {string} kbId - The KB identifier
 * @param {array} queryEmbedding - The query embedding vector
 * @param {number} limit - Maximum results to return
 */
async function vectorSearch(kbId, queryEmbedding, limit = 5) {
    logger.info('[KB] Vector search starting', { kbId, limit, embeddingLength: queryEmbedding?.length });
    const collection = await getKBCollection(kbId);
    try {
        // Score pass: only ids and vectors leave the database. The content (up to
        // MAX_CHUNK_SIZE per chunk) is fetched for the top hits only.
        // ponytail: full scan of the KB's vectors per query; cache them per kbId if KBs grow past a few thousand chunks.
        const docs = await collection.find(
            { embedding: { $ne: null }, ...currentEmbeddingFilter() },
            { projection: { _id: 1, documentId: 1, embedding: 1 } }
        ).toArray();

        logger.info('[KB] Fetched documents for similarity', { kbId, docCount: docs.length });

        if (docs.length === 0) {
            logger.warn('[KB] No documents with embeddings found', { kbId });
            return [];
        }

        let dimensionMismatches = 0;
        const scoredDocs = [];
        for (const doc of docs) {
            if (!Array.isArray(doc.embedding) || doc.embedding.length !== queryEmbedding.length) {
                dimensionMismatches++; // not comparable; scoring it would return it at random
                continue;
            }
            scoredDocs.push({ _id: doc._id, documentId: doc.documentId, score: cosineSimilarity(queryEmbedding, doc.embedding) });
        }

        if (dimensionMismatches > 0) {
            logger.warn('[KB] Embedding dimension mismatch: chunks embedded with other dimensions than the current EmbeddingModel were skipped. Run regenerate-embeddings to re-embed them.', {
                kbId,
                mismatchedChunks: dimensionMismatches,
                totalChunks: docs.length,
                queryDimensions: queryEmbedding?.length
            });
        }

        if (scoredDocs.length === 0) return [];

        // Sort by score descending
        scoredDocs.sort((a, b) => b.score - a.score);

        // Deduplicate by documentId, keeping highest scoring chunk
        const seen = new Set();
        const top = [];
        for (const result of scoredDocs) {
            if (!seen.has(result.documentId)) {
                seen.add(result.documentId);
                top.push(result);
                if (top.length >= limit) break;
            }
        }

        // Content pass for the winners only
        const rows = await collection.find(
            { _id: { $in: top.map(t => t._id) } },
            { projection: { documentId: 1, name: 1, content: 1, contextHint: 1, chunkIndex: 1 } }
        ).toArray();
        const byId = new Map(rows.map(r => [r._id.toString(), r]));
        const deduped = top
            .map(t => {
                const row = byId.get(t._id.toString());
                return row && {
                    documentId: row.documentId,
                    name: row.name,
                    content: row.content,
                    contextHint: row.contextHint,
                    chunkIndex: row.chunkIndex,
                    score: t.score
                };
            })
            .filter(Boolean); // a chunk deleted between the two passes

        logger.info('[KB] Vector search complete', {
            kbId,
            dedupedCount: deduped.length,
            topScores: deduped.slice(0, 3).map(r => ({ doc: r.name, score: r.score?.toFixed(4) }))
        });
        return deduped;
    } catch (err) {
        logger.error('[KB] Vector search failed', { kbId, error: err.message, stack: err.stack });
        throw err;
    }
}

/**
 * Text search fallback
 * @param {string} kbId - The KB identifier
 * @param {string} query - Search query
 * @param {number} limit - Maximum results
 */
async function textSearch(kbId, query, limit = 5) {
    logger.info('[KB] Text search starting', { kbId, query, limit });
    const collection = await getKBCollection(kbId);
    let results = [];

    // First try $text search (requires text index)
    try {
        results = await collection
            .find({ $text: { $search: query } })
            .project({
                documentId: 1,
                name: 1,
                content: 1,
                contextHint: 1,
                chunkIndex: 1,
                score: { $meta: "textScore" }
            })
            .sort({ score: { $meta: "textScore" } })
            .limit(limit * 2)
            .toArray();
        logger.debug('[KB] $text search succeeded', { kbId, rawCount: results.length });
    } catch (textErr) {
        // Fallback to regex search if no text index
        logger.warn('[KB] $text search failed, using regex fallback', { kbId, error: textErr.message });

        // Build regex pattern from query words
        const words = query.split(/\s+/).filter(w => w.length > 2);
        if (words.length > 0) {
            const regexPattern = words.map(w => `(?=.*${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`).join('');
            results = await collection
                .find({ content: { $regex: regexPattern, $options: 'i' } })
                .project({
                    documentId: 1,
                    name: 1,
                    content: 1,
                    contextHint: 1,
                    chunkIndex: 1
                })
                .limit(limit * 2)
                .toArray();
            logger.info('[KB] Regex search completed', { kbId, rawCount: results.length });
        }
    }

    // Deduplicate by documentId
    const seen = new Set();
    const deduped = [];
    for (const result of results) {
        if (!seen.has(result.documentId)) {
            seen.add(result.documentId);
            deduped.push(result);
            if (deduped.length >= limit) break;
        }
    }

    logger.info('[KB] Text search complete', { kbId, query, resultCount: deduped.length });
    return deduped;
}

/**
 * Chunks missing an embedding, or embedded with a model other than the configured one
 * (returned without the embedding field).
 * @param {string} kbId - The KB identifier
 */
async function getDocumentsMissingEmbeddings(kbId) {
    const collection = (await getMaintenanceDb()).collection(`KB_${kbId}`); // full scan at boot: no 25 s limit
    return collection.find(staleEmbeddingFilter(), { projection: { embedding: 0 } }).toArray();
}

module.exports = {
    createKB,
    listKBs,
    getKB,
    updateKB,
    deleteKB,
    addDocument,
    updateDocumentEmbeddings,
    listDocuments,
    getDocument,
    updateDocument,
    deleteDocument,
    vectorSearch,
    textSearch,
    getDocumentsMissingEmbeddings,
    regenerateEmbeddings,
    ensureAllKBIndexes,
    ensureAllEmbeddings,
    splitTextIntoChunks,
    splitTextIntoChunksWithOverlap,
    stitchChunks,
    staleEmbeddingFilter,
    currentEmbeddingFilter,
    EMBEDDING_DIMENSIONS,
    DEFAULT_EMBEDDING_MODEL,
    MAX_CHUNK_SIZE,
    RECOMMENDED_CHUNK_SIZE,
    OVERLAP_SIZE
};
