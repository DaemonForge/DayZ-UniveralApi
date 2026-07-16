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
    socketTimeoutMS: 45000
  });
  await client.connect();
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
    try {
      await _db.command({ ping: 1 });
      _lastCheck = Date.now();
      return _db;
    } catch (e) {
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

module.exports = { getDb, closeDb };
