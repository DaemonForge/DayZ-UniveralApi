/**
 * Knowledge Base Controller
 * Handles KB management, document uploads, and search operations
 */

const express = require('express');
const router = express.Router();
const multer = require('multer');
const { createClient, createResponse, isCompatMode, getDefaultModel, getEmbeddingModel } = require('../aiClient');
const mammoth = require('mammoth');
// pdf-parse is lazy-loaded to avoid pdfjs-dist DOMMatrix polyfill crash at startup
let pdf;
const { createLogger } = require('../utils');
const logger = createLogger(global.logger, 'kb');

const { requireServerAuth } = require('../auth/utils');

const {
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
    regenerateEmbeddings,
    splitTextIntoChunks,
    EMBEDDING_DIMENSIONS,
    MAX_CHUNK_SIZE,
    RECOMMENDED_CHUNK_SIZE
} = require('../models/kb');

// Configure multer for file uploads (memory storage).
// Legacy binary .doc is not accepted: mammoth only reads the .docx zip format.
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 50 * 1024 * 1024, // 50MB max
    },
    fileFilter: (req, file, cb) => {
        const allowedTypes = [
            'text/plain',
            'text/markdown',
            'text/xml',
            'application/xml',
            'application/json',
            'application/pdf',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        ];
        const allowedExtensions = ['.txt', '.md', '.xml', '.json', '.pdf', '.docx'];

        const ext = file.originalname.toLowerCase().substring(file.originalname.lastIndexOf('.'));
        if (allowedTypes.includes(file.mimetype) || allowedExtensions.includes(ext)) {
            cb(null, true);
        } else {
            cb(new Error(`File type not allowed: ${file.mimetype} (${ext}). Supported: ${allowedExtensions.join(', ')}`));
        }
    }
});

// A rejected file (type or the 50 MB limit) is a bad request, not a server error.
const uploadSingleFile = (req, res, next) => upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ Status: 'Error', Error: err.message });
    next();
});

// OpenAI caps an embeddings request at 2,048 inputs and 300,000 tokens in total. Batches are
// cut by count AND by characters: documents chunked before MAX_CHUNK_SIZE was lowered still
// hold 22,000-char chunks, and dense text runs near one token per character.
const EMBEDDING_BATCH_SIZE = 32;
const EMBEDDING_BATCH_CHARS = 250000;

function batchTexts(texts) {
    const batches = [];
    let current = [];
    let chars = 0;
    for (const text of texts) {
        if (current.length > 0 && (current.length >= EMBEDDING_BATCH_SIZE || chars + text.length > EMBEDDING_BATCH_CHARS)) {
            batches.push(current);
            current = [];
            chars = 0;
        }
        current.push(text);
        chars += text.length;
    }
    if (current.length > 0) batches.push(current);
    return batches;
}

// Initialize OpenAI client
let openai = null;
function getOpenAI() {
    // Create the client when EITHER an ApiKey or a BaseURL is configured.
    // createClient() supports keyless compat providers (Ollama/vLLM) via a
    // placeholder key, so gating on ApiKey alone left embeddings/search dead on
    // those setups even though chat on the same config worked.
    if (!openai && (global.config.OpenAIApi?.ApiKey || global.config.OpenAIApi?.BaseURL)) {
        openai = createClient();
    }
    return openai;
}

/**
 * Generate embeddings for text using text-embedding-3-large
 * Includes retry logic for transient failures
 * @param {string|string[]} texts - Text(s) to embed
 * @param {number} maxRetries - Maximum retry attempts (default: 3)
 * @returns {Promise<number[][]>} Array of embedding vectors
 */
async function generateEmbeddings(texts, maxRetries = 3) {
    const ai = getOpenAI();
    if (!ai) {
        logger.debug('generateEmbeddings: OpenAI API not configured');
        throw new Error('OpenAI API not configured');
    }

    const textsArray = Array.isArray(texts) ? texts : [texts];
    
    // Validate input
    if (textsArray.length === 0) {
        throw new Error('No texts provided for embedding');
    }
    
    // Callers assign result[i] to chunk i, so the result must have one vector per input.
    // An empty text cannot be embedded and must not be silently dropped (that shifted
    // every later vector onto the wrong chunk).
    const emptyIndex = textsArray.findIndex(t => typeof t !== 'string' || t.trim().length === 0);
    if (emptyIndex !== -1) {
        throw new Error(`Text #${emptyIndex} is empty and cannot be embedded`);
    }

    logger.info('generateEmbeddings: Starting embedding generation', {
        textCount: textsArray.length,
        totalChars: textsArray.reduce((sum, t) => sum + t.length, 0),
        dimensions: EMBEDDING_DIMENSIONS
    });

    const embeddingModel = getEmbeddingModel();
    const embedBatch = (input) => ai.embeddings.create({
        model: embeddingModel,
        input,
        // 'dimensions' is only valid for OpenAI's text-embedding-3 models;
        // custom/compat models return their native dimensions.
        ...(embeddingModel === 'text-embedding-3-large' ? { dimensions: EMBEDDING_DIMENSIONS } : {})
    });

    // Retried per batch, so a transient failure late in a large document does not
    // re-bill the batches that already succeeded.
    const embedBatchWithRetry = async (input) => {
        let lastError;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                const response = await embedBatch(input);
                logger.info('generateEmbeddings: Embeddings generated successfully', {
                    embeddingCount: response.data.length,
                    usage: response.usage,
                    attempt
                });
                return response.data.map(d => d.embedding);
            } catch (err) {
                lastError = err;

                // Check if it's a retryable error (rate limit, server error, timeout)
                const isRetryable = err.status === 429 || err.status >= 500 ||
                                    err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET';

                if (isRetryable && attempt < maxRetries) {
                    const delay = Math.min(1000 * Math.pow(2, attempt - 1), 10000); // Exponential backoff, max 10s
                    logger.warn('generateEmbeddings: Retrying after error', {
                        error: err.message,
                        attempt,
                        maxRetries,
                        retryDelay: delay
                    });
                    await new Promise(r => setTimeout(r, delay));
                } else {
                    logger.error('generateEmbeddings: Failed to generate embeddings', {
                        error: err.message,
                        stack: err.stack,
                        attempt,
                        isRetryable
                    });
                    throw err;
                }
            }
        }
        throw lastError;
    };

    const embeddings = [];
    for (const batch of batchTexts(textsArray)) {
        embeddings.push(...await embedBatchWithRetry(batch));
    }
    if (embeddings.length !== textsArray.length) {
        throw new Error(`Embedding provider returned ${embeddings.length} vectors for ${textsArray.length} inputs`);
    }
    return embeddings;
}

/**
 * Extract text content from uploaded file
 * @param {Buffer} buffer - File buffer
 * @param {string} filename - Original filename
 * @param {string} mimetype - File MIME type
 */
async function extractTextFromFile(buffer, filename, mimetype) {
    const ext = filename.toLowerCase().substring(filename.lastIndexOf('.'));
    
    try {
        switch (ext) {
            case '.txt':
            case '.md':
            case '.xml':
            case '.json':
                return buffer.toString('utf-8');
            
            case '.pdf': {
                // pdf-parse v2: a PDFParse class, not the v1 default function.
                if (!pdf) pdf = require('pdf-parse').PDFParse;
                const parser = new pdf({ data: buffer });
                try {
                    const { text } = await parser.getText({ pageJoiner: '\n' }); // default joiner stamps "-- 1 of N --" per page
                    return text;
                } finally {
                    await parser.destroy();
                }
            }

            case '.doc':
                throw new Error('legacy .doc is not supported, save the file as .docx');

            case '.docx': {
                const result = await mammoth.extractRawText({ buffer });
                return result.value;
            }

            default:
                // Try to read as text
                return buffer.toString('utf-8');
        }
    } catch (err) {
        logger.error('Failed to extract text from file', { filename, error: err.message });
        throw new Error(`Failed to extract text from ${filename}: ${err.message}`);
    }
}

/**
 * Use AI to extract relevant excerpts from search results (Shorter Answers feature)
 * Uses OpenAI Responses API
 * @param {string} query - The search query
 * @param {array} results - Search results with content
 * @param {string} model - Model to use for extraction (falls back to gpt-5-mini,
 *                         or the configured DefaultModel on compatible providers)
 */
async function extractRelevantExcerpts(query, results, model) {
    const ai = getOpenAI();
    if (!ai) {
        throw new Error('OpenAI API not configured');
    }
    // On a compatible provider a stored 'gpt-5-mini' (the old hard-coded default) does
    // not exist; use the configured DefaultModel instead.
    const useModel = isCompatMode()
        ? ((model && model !== 'gpt-5-mini') ? model : getDefaultModel())
        : (model || 'gpt-5-mini');

    const combinedContent = results.map((r, i) =>
        `[Document ${i + 1}: ${r.name}]\n${r.contextHint ? `Context: ${r.contextHint}\n` : ''}${r.content}`
    ).join('\n\n---\n\n');

    logger.debug('extractRelevantExcerpts: Starting AI extraction', {
        query,
        model: useModel,
        documentCount: results.length,
        combinedLength: combinedContent.length
    });

    try {
        const response = await createResponse(ai, {
            model: useModel,
            instructions: `You are a precise information extractor. Given a query and multiple document excerpts, extract ONLY the most relevant sentences or paragraphs that directly answer or relate to the query. Keep your response concise and focused. Include document names for attribution. If no relevant information is found, say "No relevant information found."`,
            input: `Query: ${query}\n\nDocuments:\n${combinedContent}`,
            // No temperature: gpt-5 / o-series reasoning models reject it with 400. Those
            // models also spend max_output_tokens on hidden reasoning first, so keep that
            // small for a plain extraction task (createResponse drops it in compat mode).
            ...(/^(gpt-5|o\d)/.test(useModel) ? { reasoning: { effort: 'low' } } : {}),
            max_output_tokens: 2000
        });

        const extracted = response.output_text || '';
        logger.debug('extractRelevantExcerpts: Extraction complete', { 
            extractedLength: extracted?.length,
            usage: response.usage
        });
        return extracted;
    } catch (err) {
        logger.error('Failed to extract excerpts', { error: err.message, stack: err.stack });
        // Return original content on failure
        logger.debug('extractRelevantExcerpts: Returning fallback content');
        return results.map(r => `[${r.name}]: ${r.content}`).join('\n\n');
    }
}

// ============ KB Management Routes ============

/**
 * List all KBs
 * GET /KB
 */
router.get('/', requireServerAuth, async (req, res) => {
    try {
        const kbs = await listKBs();
        res.json({ Status: 'Success', data: kbs });
    } catch (err) {
        logger.error('Failed to list KBs', { error: err.message });
        res.status(500).json({ Status: 'Error', Error: err.message });
    }
});

/**
 * Create a new KB
 * POST /KB
 * Body: { kbId, name, description?, shorterAnswers?, extractModel? }
 */
router.post('/', requireServerAuth, async (req, res) => {
    try {
        const { kbId, name, description, shorterAnswers, extractModel } = req.body;
        
        if (!kbId || !name) {
            return res.status(400).json({ Status: 'Error', Error: 'kbId and name are required' });
        }

        const kb = await createKB(kbId, name, description, { shorterAnswers, extractModel });
        res.status(200).json({ Status: 'Success', data: kb });
    } catch (err) {
        logger.error('Failed to create KB', { error: err.message });
        res.status(400).json({ Status: 'Error', Error: err.message });
    }
});

/**
 * Get KB by ID
 * GET /KB/:kbId
 */
router.get('/:kbId', requireServerAuth, async (req, res) => {
    try {
        const { kbId } = req.params;
        const kb = await getKB(kbId);
        
        if (!kb) {
            return res.status(404).json({ Status: 'Error', Error: 'KB not found' });
        }

        res.json({ Status: 'Success', data: kb });
    } catch (err) {
        logger.error('Failed to get KB', { kbId: req.params.kbId, error: err.message });
        res.status(500).json({ Status: 'Error', Error: err.message });
    }
});

/**
 * Update KB settings
 * PUT /KB/:kbId
 * Body: { name?, description?, shorterAnswers?, extractModel? }
 */
router.put('/:kbId', requireServerAuth, async (req, res) => {
    try {
        const { kbId } = req.params;
        const updates = req.body;

        const success = await updateKB(kbId, updates);
        if (!success) {
            return res.status(404).json({ Status: 'Error', Error: 'KB not found' });
        }

        res.json({ Status: 'Success' });
    } catch (err) {
        logger.error('Failed to update KB', { kbId: req.params.kbId, error: err.message });
        res.status(500).json({ Status: 'Error', Error: err.message });
    }
});

/**
 * Delete KB
 * DELETE /KB/:kbId
 */
router.delete('/:kbId', requireServerAuth, async (req, res) => {
    try {
        const { kbId } = req.params;
        const success = await deleteKB(kbId);
        
        if (!success) {
            return res.status(404).json({ Status: 'Error', Error: 'KB not found' });
        }

        res.json({ Status: 'Success' });
    } catch (err) {
        logger.error('Failed to delete KB', { kbId: req.params.kbId, error: err.message });
        res.status(500).json({ Status: 'Error', Error: err.message });
    }
});

// ============ Document Management Routes ============

/**
 * List documents in a KB
 * GET /KB/:kbId/documents
 */
router.get('/:kbId/documents', requireServerAuth, async (req, res) => {
    try {
        const { kbId } = req.params;
        
        const kb = await getKB(kbId);
        if (!kb) {
            return res.status(404).json({ Status: 'Error', Error: 'KB not found' });
        }

        const documents = await listDocuments(kbId);
        res.json({ Status: 'Success', data: documents });
    } catch (err) {
        logger.error('Failed to list documents', { kbId: req.params.kbId, error: err.message });
        res.status(500).json({ Status: 'Error', Error: err.message });
    }
});

/**
 * Upload a document to KB
 * POST /KB/:kbId/documents
 * Multipart form: file, name?, contextHint?
 */
router.post('/:kbId/documents', requireServerAuth, uploadSingleFile, async (req, res) => {
    try {
        const { kbId } = req.params;
        const { name, contextHint } = req.body;
        
        const kb = await getKB(kbId);
        if (!kb) {
            return res.status(404).json({ Status: 'Error', Error: 'KB not found' });
        }

        if (!req.file) {
            return res.status(400).json({ Status: 'Error', Error: 'No file uploaded' });
        }

        // Extract text from file
        const content = await extractTextFromFile(
            req.file.buffer,
            req.file.originalname,
            req.file.mimetype
        );

        if (!content || content.trim().length === 0) {
            return res.status(400).json({ Status: 'Error', Error: 'No text content could be extracted from file' });
        }

        const docName = name || req.file.originalname;
        const ext = req.file.originalname.toLowerCase().substring(req.file.originalname.lastIndexOf('.'));
        const fileType = ext.replace('.', '');

        // Check size recommendations
        const charCount = content.length;
        const splitInfo = {
            charCount,
            needsSplit: charCount > MAX_CHUNK_SIZE,
            recommendSplit: charCount > RECOMMENDED_CHUNK_SIZE && charCount <= MAX_CHUNK_SIZE
        };

        // Add document (will be auto-split if needed)
        const result = await addDocument(kbId, docName, content, contextHint || '', fileType);

        // Generate embeddings for the chunks
        try {
            const chunks = splitTextIntoChunks(content);
            const embeddings = await generateEmbeddings(chunks);
            await updateDocumentEmbeddings(kbId, result.documentId, embeddings, result.chunkIds);
            result.hasEmbedding = true;
        } catch (embErr) {
            logger.warn('Failed to generate embeddings for document', { 
                documentId: result.documentId, 
                error: embErr.message 
            });
            result.hasEmbedding = false;
            result.embeddingError = embErr.message;
        }

        res.status(200).json({ 
            Status: 'Success', 
            data: result,
            splitInfo
        });
    } catch (err) {
        logger.error('Failed to upload document', { kbId: req.params.kbId, error: err.message });
        res.status(500).json({ Status: 'Error', Error: err.message });
    }
});

/**
 * Add document from text content (for editing)
 * POST /KB/:kbId/documents/text
 * Body: { name, content, contextHint? }
 */
router.post('/:kbId/documents/text', requireServerAuth, async (req, res) => {
    try {
        const { kbId } = req.params;
        const { name, content, contextHint, fileType } = req.body;
        
        const kb = await getKB(kbId);
        if (!kb) {
            return res.status(404).json({ Status: 'Error', Error: 'KB not found' });
        }

        if (!name || !content) {
            return res.status(400).json({ Status: 'Error', Error: 'name and content are required' });
        }

        // Add document
        const result = await addDocument(kbId, name, content, contextHint || '', fileType || 'txt');

        // Generate embeddings
        try {
            const chunks = splitTextIntoChunks(content);
            const embeddings = await generateEmbeddings(chunks);
            await updateDocumentEmbeddings(kbId, result.documentId, embeddings, result.chunkIds);
            result.hasEmbedding = true;
        } catch (embErr) {
            logger.warn('Failed to generate embeddings', { error: embErr.message });
            result.hasEmbedding = false;
            result.embeddingError = embErr.message;
        }

        res.status(200).json({ Status: 'Success', data: result });
    } catch (err) {
        logger.error('Failed to add text document', { error: err.message });
        res.status(500).json({ Status: 'Error', Error: err.message });
    }
});

/**
 * Get document content
 * GET /KB/:kbId/documents/:documentId
 */
router.get('/:kbId/documents/:documentId', requireServerAuth, async (req, res) => {
    try {
        const { kbId, documentId } = req.params;
        
        const doc = await getDocument(kbId, documentId);
        if (!doc) {
            return res.status(404).json({ Status: 'Error', Error: 'Document not found' });
        }

        res.json({ Status: 'Success', data: doc });
    } catch (err) {
        logger.error('Failed to get document', { error: err.message });
        res.status(500).json({ Status: 'Error', Error: err.message });
    }
});

/**
 * Update document
 * PUT /KB/:kbId/documents/:documentId
 * Body: { name?, content?, contextHint? }
 */
router.put('/:kbId/documents/:documentId', requireServerAuth, async (req, res) => {
    try {
        const { kbId, documentId } = req.params;
        const { name, content, contextHint } = req.body;

        const result = await updateDocument(kbId, documentId, name, content, contextHint);

        // Regenerate embeddings if content changed
        if (result.needsEmbedding && content) {
            try {
                const chunks = splitTextIntoChunks(content);
                const embeddings = await generateEmbeddings(chunks);
                await updateDocumentEmbeddings(kbId, documentId, embeddings, result.chunkIds);
                result.hasEmbedding = true;
            } catch (embErr) {
                logger.warn('Failed to regenerate embeddings', { error: embErr.message });
                result.hasEmbedding = false;
                result.embeddingError = embErr.message;
            }
        }

        res.json({ Status: 'Success', data: result });
    } catch (err) {
        logger.error('Failed to update document', { error: err.message });
        res.status(500).json({ Status: 'Error', Error: err.message });
    }
});

/**
 * Delete document
 * DELETE /KB/:kbId/documents/:documentId
 */
router.delete('/:kbId/documents/:documentId', requireServerAuth, async (req, res) => {
    try {
        const { kbId, documentId } = req.params;
        
        const success = await deleteDocument(kbId, documentId);
        if (!success) {
            return res.status(404).json({ Status: 'Error', Error: 'Document not found' });
        }

        res.json({ Status: 'Success' });
    } catch (err) {
        logger.error('Failed to delete document', { error: err.message });
        res.status(500).json({ Status: 'Error', Error: err.message });
    }
});

/**
 * Regenerate embeddings for documents missing them (or embedded with another model)
 * POST /KB/:kbId/regenerate-embeddings
 */
router.post('/:kbId/regenerate-embeddings', requireServerAuth, async (req, res) => {
    try {
        const { kbId } = req.params;
        const { processed, failed, total } = await regenerateEmbeddings(kbId, generateEmbeddings);
        if (total === 0) {
            return res.json({ Status: 'Success', message: 'All documents have embeddings', processed: 0 });
        }
        res.json({ Status: 'Success', processed, failed, total });
    } catch (err) {
        logger.error('Failed to regenerate embeddings', { error: err.message });
        res.status(500).json({ Status: 'Error', Error: err.message });
    }
});

// ============ Search Routes ============

/**
 * Search KB for relevant documents
 * POST /KB/:kbId/search
 * Body: { query, limit?, useShorterAnswers? }
 */
router.post('/:kbId/search', requireServerAuth, async (req, res) => {
    try {
        const { kbId } = req.params;
        const { query, limit = 5, useShorterAnswers } = req.body;
        
        logger.info('KB search request received', { kbId, query: query?.substring(0, 100), limit });

        if (!query) {
            logger.debug('KB search rejected: no query provided');
            return res.status(400).json({ Status: 'Error', Error: 'query is required' });
        }

        const kb = await getKB(kbId);
        if (!kb) {
            logger.debug('KB search rejected: KB not found', { kbId });
            return res.status(404).json({ Status: 'Error', Error: 'KB not found' });
        }
        
        logger.debug('KB found for search', { kbId, kbName: kb.name, shorterAnswers: kb.shorterAnswers });

        const results = await searchKB(kbId, query, limit);

        // Apply shorter answers if enabled
        const shouldUseShorterAnswers = useShorterAnswers !== undefined ? useShorterAnswers : kb.shorterAnswers;
        logger.debug('Shorter answers setting', { shouldUseShorterAnswers, hasResults: results.length > 0 });
        
        if (shouldUseShorterAnswers && results.length > 0) {
            logger.debug('Extracting shorter answers from results');
            const extractedContent = await extractRelevantExcerpts(query, results, kb.extractModel);
            logger.debug('Shorter answers extraction complete', { extractedLength: extractedContent?.length });
            return res.json({
                Status: 'Success',
                data: {
                    results,
                    extractedContent,
                    shorterAnswers: true
                }
            });
        }

        res.json({ 
            Status: 'Success', 
            data: {
                results,
                shorterAnswers: false
            }
        });
    } catch (err) {
        logger.error('Failed to search KB', { kbId: req.params.kbId, error: err.message });
        res.status(500).json({ Status: 'Error', Error: err.message });
    }
});

/**
 * Vector search with text-search fallback. The fallback runs when the vector path
 * throws (no API key, provider down) AND when it finds nothing: a KB whose documents
 * all failed to embed, or were embedded with another model, used to answer [].
 */
async function searchKB(kbId, query, limit) {
    let results = [];
    try {
        logger.debug('searchKB: Generating query embedding', { kbId, queryLength: query.length });
        const [queryEmbedding] = await generateEmbeddings(query);
        logger.debug('searchKB: Embedding generated, performing vector search', { kbId, embeddingDimensions: queryEmbedding?.length });
        results = await vectorSearch(kbId, queryEmbedding, limit);
        logger.info('searchKB: Vector search completed', { kbId, resultCount: results.length });
    } catch (embErr) {
        logger.warn('Vector search failed, using text search', { kbId, error: embErr.message });
    }
    if (results.length === 0) {
        results = await textSearch(kbId, query, limit);
        logger.info('searchKB: Text search fallback completed', { kbId, resultCount: results.length });
    }
    return results;
}

/**
 * Internal search endpoint for AI Chat tool integration
 * This bypasses auth for internal use
 */
async function internalKBSearch(kbId, query, limit = 5) {
    logger.info('internalKBSearch called', { kbId, query: query?.substring(0, 100), limit });

    const kb = await getKB(kbId);
    if (!kb) {
        logger.debug('internalKBSearch: KB not found', { kbId });
        return { error: 'KB not found' };
    }
    logger.debug('internalKBSearch: KB found', { kbId, kbName: kb.name, shorterAnswers: kb.shorterAnswers });

    const results = await searchKB(kbId, query, limit);

    if (kb.shorterAnswers && results.length > 0) {
        logger.debug('internalKBSearch: Extracting shorter answers', { kbId, extractModel: kb.extractModel });
        const extractedContent = await extractRelevantExcerpts(query, results, kb.extractModel);
        logger.debug('internalKBSearch: Shorter answers extraction complete', { kbId, extractedLength: extractedContent?.length });
        return {
            results,
            extractedContent,
            shorterAnswers: true
        };
    }

    logger.info('internalKBSearch: Returning results', { kbId, resultCount: results.length, shorterAnswers: false });
    return {
        results,
        shorterAnswers: false
    };
}

/**
 * Get list of available OpenAI chat models
 * @returns {Promise<Array<{id: string, name: string}>>} List of models
 */
async function listOpenAIModels() {
    const ai = getOpenAI();
    if (!ai) {
        logger.debug('listOpenAIModels: OpenAI API not configured');
        throw new Error('OpenAI API not configured');
    }

    try {
        logger.debug('listOpenAIModels: Fetching models from OpenAI');
        const response = await ai.models.list();
        
        // Filter for chat-compatible models and sort
        const chatModels = [];
        for await (const model of response) {
            // Include gpt and o1/o3/o4 models, exclude embedding/whisper/tts/dall-e models
            if ((model.id.includes('gpt') || model.id.match(/^o[0-9]/)) && 
                !model.id.includes('embedding') && 
                !model.id.includes('whisper') && 
                !model.id.includes('tts') && 
                !model.id.includes('dall-e') &&
                !model.id.includes('realtime') &&
                !model.id.includes('audio') &&
                !model.id.includes('transcribe') &&
                !model.id.includes('search') &&
                !model.id.includes('instruct')) {
                chatModels.push({
                    id: model.id,
                    name: model.id
                });
            }
        }

        // Sort: prioritize mini models, then by name
        chatModels.sort((a, b) => {
            const aIsMini = a.id.includes('mini');
            const bIsMini = b.id.includes('mini');
            if (aIsMini && !bIsMini) return -1;
            if (!aIsMini && bIsMini) return 1;
            return a.id.localeCompare(b.id);
        });

        logger.debug('listOpenAIModels: Found models', { count: chatModels.length });
        return chatModels;
    } catch (err) {
        logger.error('listOpenAIModels: Failed to fetch models', { error: err.message });
        throw err;
    }
}

module.exports = router;
module.exports.internalKBSearch = internalKBSearch;
module.exports.generateEmbeddings = generateEmbeddings;
module.exports.extractTextFromFile = extractTextFromFile;
module.exports.batchTexts = batchTexts; // for test-media.js
module.exports.listOpenAIModels = listOpenAIModels;
