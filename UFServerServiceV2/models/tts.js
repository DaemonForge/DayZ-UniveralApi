/*
  models/tts.js

  TTS job store on the shared MongoDB pool (models/db.js getDb()).
    - createJob() inserts a minimal job document (the message itself is only stored hashed).
    - updateJob() and getJob() update and retrieve only key fields.
    - Jobs expire after 24 h through the TTL index on ttsJobs {createdAt:1} that
      utils.EnsureIndexes creates at boot (the mod downloads within seconds of Success,
      and the base64 MP4 in each finished job is the bulk of the collection).
*/

const { ObjectId } = require('mongodb');
const crypto = require('crypto');
const { getDb } = require('./db');
const { createLogger } = require('../utils');
const logger = createLogger(global.logger, 'db.TTS');

// Processing is in-process and fire-and-forget: a restart or a hung ffmpeg leaves the job
// Pending forever and the documented poll loop never ends. Report such jobs as Error.
const PENDING_STALE_MS = 10 * 60 * 1000; // above the worst legitimate job (OpenAI call + three 120 s ffmpeg steps)

async function audioJobs() {
  return (await getDb()).collection("ttsJobs");
}

/**
 * Creates a new audio job and returns its ID.
 * @param {string} voiceId
 * @param {string} message
 * @param {string} instructions
 * @param {number} staticLevel - 0.0 .. 1.0
 * @param {string} visualMode - "line" or "none"
 * @returns {Promise<string>}
 */
async function createJob(voiceId, message, instructions, staticLevel, visualMode) {
  const collection = await audioJobs();
  const _id = new ObjectId();
  const jobData = {
    _id,
    jobId: _id.toString(),
    voiceId,
    messageHash: crypto.createHash('sha512').update(voiceId + message + instructions).digest('hex'), // stored hashed for privacy
    staticLevel,
    visualMode,
    status: 'Pending',
    createdAt: new Date()
  };
  try {
    await collection.insertOne(jobData);
    logger.info("Audio job created", { jobId: jobData.jobId });
    return jobData.jobId;
  } catch (error) {
    logger.error("Error creating audio job", { error: error.message });
    throw error;
  }
}

/**
 * Updates an existing audio job.
 * @param {string} jobId
 * @param {object} updateObj
 */
async function updateJob(jobId, updateObj) {
  const collection = await audioJobs();
  await collection.updateOne({ _id: new ObjectId(jobId) }, { $set: updateObj });
}

/**
 * Retrieves key details of an audio job by its ID: jobId, status, file, error, createdAt.
 * A job still Pending after PENDING_STALE_MS is reported as Error (see above).
 * @param {string} jobId
 * @returns {Promise<object|null>}
 */
async function getJob(jobId) {
  const collection = await audioJobs();
  const projection = { jobId: 1, status: 1, file: 1, error: 1, createdAt: 1 };
  const job = await collection.findOne({ _id: new ObjectId(jobId) }, { projection });
  if (job && job.status === 'Pending' && job.createdAt && Date.now() - job.createdAt.getTime() > PENDING_STALE_MS) {
    return { ...job, status: 'Error', error: 'Job did not finish (service restarted or encoder hung)' };
  }
  return job;
}

module.exports = { createJob, updateJob, getJob, PENDING_STALE_MS };
