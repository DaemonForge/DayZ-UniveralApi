// models/db.js
// Shared MongoDB connection pool for the model modules. One client, reused
// across requests, with automatic reconnection on error/close.
const { MongoClient } = require("mongodb");
const { createLogger } = require('../utils');
const logger = createLogger(global.logger, 'db.pool');

let _client = null;
let _db = null;
let _connectionPromise = null;
let _lastCheck = 0;

// Re-verify liveness with a ping at most this often. The old code pinged on
// EVERY getDb() call, doubling the round-trips of every pooled DB operation.
const CHECK_INTERVAL_MS = 5000;

/**
 * Opens a new pool and publishes it to the module handles.
 * @returns {Promise<Object>} the MongoDB database instance
 */
async function connect() {
  const client = new MongoClient(global.config.DBServer, {
    maxPoolSize: 10,
    minPoolSize: 2,
    maxIdleTimeMS: 60000,
    serverSelectionTimeoutMS: 5000,
    // Game requests: the mod gives up after 30 s, so a stalled operation must fail inside that.
    // Index builds and other long maintenance work use getMaintenanceDb() instead.
    socketTimeoutMS: 25000
  });
  try {
    await client.connect();
  } catch (e) {
    // A failed connect leaves topology monitors alive; without this every reconnect attempt leaks one.
    await client.close().catch(() => {});
    throw e;
  }
  _client = client;
  _db = client.db(global.config.DB);
  _lastCheck = Date.now();
  logger.info("MongoDB connection pool established");
  // Log-only handlers. They intentionally do NOT null the shared handles: doing
  // so asynchronously could clobber an in-flight reconnect. A dead pool is
  // detected by the ping in getDb() instead, which reconnects under a single-flight guard.
  client.on('error', (err) => logger.error("MongoDB connection error", { error: err.message }));
  client.on('close', () => logger.warn("MongoDB connection closed"));
  return _db;
}

/**
 * Tears down a dead client so its sockets don't leak, but only if it is still
 * the current one (so concurrent callers don't double-close or clobber a fresh
 * pool another caller already established). The synchronous check-and-null runs
 * before any await, so exactly one caller wins.
 */
async function resetPool(oldClient) {
  if (!oldClient || _client !== oldClient) return;
  _client = null;
  _db = null;
  try { await oldClient.close(); } catch (_) { /* already broken */ }
}

/**
 * Gets the shared MongoDB database handle, connecting on first use.
 * @async
 * @returns {Promise<Object>} MongoDB database instance
 */
async function getDb() {
  // A (re)connect is already in flight - everyone waits for the same one.
  if (_connectionPromise) {
    await _connectionPromise;
    return _db;
  }

  if (_db) {
    // Skip the ping round-trip if we verified liveness very recently.
    if (Date.now() - _lastCheck < CHECK_INTERVAL_MS) {
      return _db;
    }
    const client = _client;
    let timedOut = false;
    try {
      // A black-holed server would otherwise hold the route for socketTimeoutMS (25 s); a
      // liveness probe gets 5 s. A query that stalls mid-flight is cut at socketTimeoutMS.
      await Promise.race([
        _db.command({ ping: 1 }),
        new Promise((_, reject) => setTimeout(() => { timedOut = true; reject(new Error('ping timed out')); }, 5000).unref())
      ]);
      _lastCheck = Date.now();
      return _db;
    } catch (e) {
      // The timer also fires when every pooled connection is busy with slow queries: fail THIS
      // caller fast but leave the pool alone - closing it kills the healthy in-flight operations
      // and reports already-applied writes as errors (the mod then retries them). A dead server
      // is noticed by the driver's own monitor; only a ping the driver itself rejected resets.
      if (timedOut) throw e;
      logger.warn("MongoDB connection lost, reconnecting...", { error: e.message });
      await resetPool(client);
      // fall through to the single-flight reconnect below
    }
  }

  // Single-flight connect: the check-and-assign is synchronous, so concurrent
  // callers share one connect() rather than each opening a client.
  if (!_connectionPromise) {
    _connectionPromise = connect().finally(() => { _connectionPromise = null; });
  }
  await _connectionPromise;
  return _db;
}

/**
 * Closes the shared connection and resets pool state. Safe to call when
 * nothing is open (used on graceful shutdown).
 * @async
 * @returns {Promise<void>}
 */
async function closeDb() {
  if (_client) {
    try {
      await _client.close();
      logger.info("MongoDB connection pool closed");
    } catch (err) {
      logger.error("Error closing MongoDB connection", { error: err.message });
    }
  }
  _client = null;
  _db = null;
  _connectionPromise = null;
}

// Index builds, V1 migrations, embedding backfills and desktop admin scans can legitimately run
// for minutes: a small separate pool without the game pool's 25 s socket limit.
let _maintClient = null;
let _maintPromise = null;
function getMaintenanceDb() {
  if (!_maintPromise) {
    const client = new MongoClient(global.config.DBServer, {
      maxPoolSize: 2,
      minPoolSize: 0,
      maxIdleTimeMS: 60000,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 0
    });
    _maintPromise = client.connect().then(
      () => { _maintClient = client; return client.db(global.config.DB); },
      async (e) => { _maintPromise = null; await client.close().catch(() => {}); throw e; }
    );
  }
  return _maintPromise;
}

const closeGameDb = closeDb;
async function closeAll() {
  await closeGameDb();
  const maint = _maintClient;
  _maintClient = null;
  _maintPromise = null;
  if (maint) await maint.close().catch(() => {});
}

module.exports = { getDb, getMaintenanceDb, closeDb: closeAll };
