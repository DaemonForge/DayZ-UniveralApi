/**
 * One-time script to ensure all KB documents have embeddings
 *
 * Run with: node ensure-embeddings.js
 *   Set UF_SAVE_PATH to the directory holding config.json when it is not the current
 *   directory (same as bin.js; Electron installs point it at the app's userData folder).
 *
 * Finds every KB chunk without an embedding, or embedded with a model other than the
 * configured EmbeddingModel, and (re-)embeds it. Same code path as the service's startup
 * check and POST /KB/:kbId/regenerate-embeddings (models/kb.js ensureAllEmbeddings).
 *
 * This runs independently of the server.
 */

const path = require('path');
const fs = require('fs');

// Initialize globals needed by modules
global.SAVEPATH = path.resolve(process.env.UF_SAVE_PATH || './') + path.sep;

// Refuse to run without the service's config: configLoader would otherwise write a brand-new
// default config.json (new ServerAuth, default DBServer/DB) and a logs/ folder right here,
// and this script would silently "repair" an empty default database.
const configPath = path.join(global.SAVEPATH, 'config.json');
if (!fs.existsSync(configPath)) {
    console.error(`No config.json found at ${configPath}.\nRun this script from the service's data directory, or set UF_SAVE_PATH to it (Electron installs: the app's userData folder).`);
    process.exit(1);
}

// Initialize logger
const logModule = require('./log');
global.logger = logModule.initializeLogger();

// Load config
global.config = require('./configLoader');

const kbModel = require('./models/kb');
const kbController = require('./controllers/kb');
const { closeDb } = require('./models/db');

const colors = {
    reset: '\x1b[0m',
    green: '\x1b[32m',
    red: '\x1b[31m',
    yellow: '\x1b[33m',
    cyan: '\x1b[36m',
    dim: '\x1b[2m'
};

function log(msg, color = 'reset') {
    console.log(`${colors[color]}${msg}${colors.reset}`);
}

async function main() {
    log('\n╔══════════════════════════════════════════╗', 'cyan');
    log('║   ENSURE ALL KB EMBEDDINGS               ║', 'cyan');
    log('║   One-time embedding generation script   ║', 'cyan');
    log('╚══════════════════════════════════════════╝', 'cyan');

    try {
        log(`\nConfig: ${path.join(global.SAVEPATH, 'config.json')}`, 'dim');
        log('\n1. Listing all Knowledge Bases...', 'dim');
        const kbs = await kbModel.listKBs();

        if (kbs.length === 0) {
            log('No Knowledge Bases found.', 'yellow');
            await closeDb();
            process.exit(0);
        }

        log(`Found ${kbs.length} KB(s):`, 'green');
        kbs.forEach(kb => log(`  - ${kb.kbId}: ${kb.name} (${kb.documentCount} docs)`, 'dim'));

        log('\n2. Embedding documents that are missing or stale...', 'dim');
        const result = await kbModel.ensureAllEmbeddings(kbController.generateEmbeddings);
        if (result.error) {
            throw new Error(result.error);
        }

        // Summary
        log('\n========================================', 'cyan');
        log('SUMMARY', 'cyan');
        log('========================================', 'cyan');

        if (result.totalMissing === 0) {
            log('✓ All documents in all KBs have embeddings!', 'green');
        } else {
            log(`Documents needing embeddings: ${result.totalMissing}`, 'yellow');
            log(`Successfully embedded: ${result.fixed}`, 'green');
            if (result.failed > 0) {
                log(`Failed: ${result.failed} (see the service log for the per-document error)`, 'red');
            }
        }

        log('\n✓ Done!', 'green');
        await closeDb();
        process.exit(result.failed > 0 ? 1 : 0);

    } catch (err) {
        log(`\n✗ Error: ${err.message}`, 'red');
        console.error(err.stack);
        await closeDb();
        process.exit(1);
    }
}

main();
