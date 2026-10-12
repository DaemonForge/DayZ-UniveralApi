// models/aiAssistant.js
const { ObjectId } = require('mongodb');
const { createLogger, NormalizeToGUID } = require('../utils');
const { getDb } = require('./db');
const logger = createLogger(global.logger, 'db.aiAssistant');

// Collections on the shared pooled connection (models/db.js). A new MongoClient per
// call - the old code - opened and tore down a pool on every request.
async function getCollections() {
  const db = await getDb();
  return {
    assistants: db.collection("Assistants"),
    threads: db.collection("Threads")
  };
}

async function createAssistant(AssistantId, AssistantApiId, Mod, Name, Description, ResponseFormat = null, Functions = null) {
  const { assistants } = await getCollections();
  try {
    logger.info(`Creating assistant with AssistantId: ${AssistantId} for Mod: ${Mod}`);
    const existing = await assistants.findOne({ AssistantId, Mod });
    if (existing) {
      logger.warn(`Assistant with AssistantId ${AssistantId} already exists under Mod ${Mod}.`);
      return { success: false, Message: "Assistant with this ID already exists under this Mod." };
    }
    const assistantData = {
      AssistantId,
      AssistantApiId,
      Mod,
      Name,
      Description,
      ResponseFormat: ResponseFormat || null,
      Functions: Functions || [] // store function definitions dynamically
    };
    await assistants.insertOne(assistantData);
    logger.info(`Successfully created assistant with AssistantId: ${AssistantId}`);
    return { success: true, AssistantId };
  } catch (err) {
    logger.error("Error creating assistant", { error: err });
    throw err;
  }
}

async function registerExistingAssistant(AssistantId, AssistantApiId, Mod, Name, Description, ResponseFormat = null, Functions = null) {
  const { assistants } = await getCollections();
  try {
    logger.info(`Registering existing assistant with AssistantId: ${AssistantId} for Mod: ${Mod}`);
    const updateFields = {
      AssistantApiId,
      Name,
      Description,
      ResponseFormat: ResponseFormat || null,
      Functions: Functions || []
    };
    await assistants.updateOne({ AssistantId, Mod }, { $set: updateFields }, { upsert: true });
    logger.info(`Successfully registered assistant with AssistantId: ${AssistantId}`);
    return { success: true, AssistantId };
  } catch (err) {
    logger.error("Error registering assistant", { error: err });
    throw err;
  }
}

async function getAssistant(AssistantId, Mod) {
  const { assistants } = await getCollections();
  try {
    logger.info(`Retrieving assistant with AssistantId: ${AssistantId} for Mod: ${Mod}`);
    const assistant = await assistants.findOne({ AssistantId, Mod });
    logger.info(`Assistant retrieval ${assistant ? "succeeded" : "failed"}`);
    return assistant;
  } catch (err) {
    logger.error("Error retrieving assistant", { error: err });
    throw err;
  }
}

async function listAssistants(Mod) {
  const { assistants } = await getCollections();
  try {
    logger.info(`Listing assistants for Mod: ${Mod}`);
    const result = await assistants.find({ Mod }, { projection: { AssistantId: 1, Name: 1, Description: 1 } }).toArray();
    logger.info(`Found ${result.length} assistants for Mod: ${Mod}`);
    return result;
  } catch (err) {
    logger.error("Error listing assistants", { error: err });
    throw err;
  }
}

async function updateAssistant(AssistantId, Mod, updates) {
  const { assistants } = await getCollections();
  try {
    logger.info(`Updating assistant with AssistantId: ${AssistantId} for Mod: ${Mod}`);
    const updateFields = {};
    if (updates.Name) updateFields.Name = updates.Name;
    if (updates.Description) updateFields.Description = updates.Description;
    if (updates.ResponseFormat !== undefined) updateFields.ResponseFormat = updates.ResponseFormat;
    if (updates.AssistantApiId) updateFields.AssistantApiId = updates.AssistantApiId;
    if (updates.Functions !== undefined) updateFields.Functions = updates.Functions;
    const result = await assistants.updateOne({ AssistantId, Mod }, { $set: updateFields });
    if (result.modifiedCount > 0) {
      logger.info(`Assistant with AssistantId: ${AssistantId} updated successfully`);
      return true;
    } else {
      logger.warn(`No changes were made to assistant with AssistantId: ${AssistantId}`);
      return false;
    }
  } catch (err) {
    logger.error("Error updating assistant", { error: err });
    throw err;
  }
}

async function deleteAssistant(AssistantId, Mod) {
  const { assistants } = await getCollections();
  try {
    logger.info(`Deleting assistant with AssistantId: ${AssistantId} for Mod: ${Mod}`);
    const result = await assistants.deleteOne({ AssistantId, Mod });
    if (result.deletedCount > 0) {
      logger.info(`Assistant with AssistantId: ${AssistantId} deleted successfully`);
      return true;
    } else {
      logger.warn(`Assistant with AssistantId: ${AssistantId} was not found or already deleted`);
      return false;
    }
  } catch (err) {
    logger.error("Error deleting assistant", { error: err });
    throw err;
  }
}

async function createThread(GUID, AssistantId, Mod, ThreadId) {
  const { assistants, threads } = await getCollections();
  try {
    logger.info(`Creating thread with ThreadId: ${ThreadId} for assistant: ${AssistantId} under Mod: ${Mod}`);
    const assistant = await assistants.findOne({ AssistantId, Mod });
    if (!assistant) {
      logger.warn(`Assistant with AssistantId ${AssistantId} not found for Mod ${Mod}`);
      throw new Error("Assistant not found or Mod mismatch");
    }
    const threadData = {
      ThreadId,
      // Stored normalised (SteamID64 -> DayZ GUID) so the owner check against the
      // player's token GUID (always normalised by the auth layer) matches.
      GUID: typeof GUID === 'string' && GUID ? NormalizeToGUID(GUID) : "",
      AssistantId,
      Mod,
      messages: [],
      ResponseFormat: assistant.ResponseFormat || {}
    };
    await threads.insertOne(threadData);
    logger.info(`Thread created with ThreadId: ${ThreadId}`);
    return { ThreadId };
  } catch (err) {
    logger.error("Error creating thread", { error: err });
    throw err;
  }
}

async function getThread(ThreadId) {
  const { threads } = await getCollections();
  try {
    logger.info(`Retrieving thread with ThreadId: ${ThreadId}`);
    const thread = await threads.findOne({ ThreadId });
    logger.info(`Thread retrieval ${thread ? "succeeded" : "failed"}`);
    return thread;
  } catch (err) {
    logger.error("Error retrieving thread", { error: err });
    throw err;
  }
}

async function getAssistantByThread(ThreadId) {
  const { assistants, threads } = await getCollections();
  try {
    logger.info(`Retrieving assistant for thread with ThreadId: ${ThreadId}`);
    const thread = await threads.findOne({ ThreadId });
    if (!thread) {
      logger.warn(`Thread with ThreadId ${ThreadId} not found`);
      throw new Error("Thread not found");
    }
    const assistant = await assistants.findOne({ AssistantId: thread.AssistantId, Mod: thread.Mod });
    logger.info(`Assistant retrieval by thread ${assistant ? "succeeded" : "failed"}`);
    return assistant;
  } catch (err) {
    logger.error("Error retrieving assistant by thread", { error: err });
    throw err;
  }
}

async function addMessageToThread(ThreadId, role, content, status = "Success") {
  const { threads } = await getCollections();
  try {
    logger.info(`Adding message to thread with ThreadId: ${ThreadId}`);
    const MessageId = new ObjectId().toString();
    const message = {
      messageId: MessageId,
      role,
      content,
      status,
      timestamp: new Date()
    };
    const result = await threads.updateOne(
      { ThreadId },
      { $push: { messages: message }, $set: { lastUpdated: new Date() } }
    );
    if (result.modifiedCount > 0) {
      logger.info(`Message added with MessageId: ${MessageId} to thread ${ThreadId}`);
      return MessageId;
    } else {
      logger.warn(`Failed to add message to thread with ThreadId: ${ThreadId}`);
      throw new Error("Failed to add message to thread");
    }
  } catch (err) {
    logger.error("Error adding message to thread", { error: err });
    throw err;
  }
}

async function updateMessageStatus(ThreadId, messageId, status, content = null) {
  const { threads } = await getCollections();
  try {
    logger.info(`Updating message status for MessageId: ${messageId} in thread: ${ThreadId}`);
    const updateFields = { "messages.$.status": status };
    if (content !== null) updateFields["messages.$.content"] = content;
    const result = await threads.updateOne({ ThreadId, "messages.messageId": messageId }, { $set: updateFields });
    if (result.modifiedCount > 0) {
      logger.info(`Message with MessageId ${messageId} updated successfully`);
      return true;
    } else {
      logger.warn(`No message updated for MessageId ${messageId} in thread ${ThreadId}`);
      return false;
    }
  } catch (err) {
    logger.error("Error updating message status", { error: err });
    throw err;
  }
}

async function getMessageById(MessageId) {
  const { threads } = await getCollections();
  try {
    logger.info(`Retrieving message with MessageId: ${MessageId}`);
    const thread = await threads.findOne(
      { "messages.messageId": MessageId },
      { projection: { ThreadId: 1, messages: { $elemMatch: { messageId: MessageId } } } }
    );
    if (!thread || !thread.messages || thread.messages.length === 0) {
      logger.warn(`Message with MessageId ${MessageId} not found`);
      return null;
    }
    logger.info(`Message with MessageId ${MessageId} retrieved successfully`);
    return { ThreadId: thread.ThreadId, message: thread.messages[0] };
  } catch (err) {
    logger.error("Error retrieving message by ID", { error: err });
    throw err;
  }
}

/**
 * summaryUpdated is stamped with the thread's lastUpdated AS OF THE SNAPSHOT that was
 * summarised, and lastUpdated is left alone, so a message that arrived during
 * summarisation keeps the thread ahead of its summary and the next Summarize regenerates.
 * @param {string} ThreadId
 * @param {string} Summary
 * @param {Date} snapshotLastUpdated - thread.lastUpdated captured when the transcript was read.
 */
async function saveChatSummary(ThreadId, Summary, snapshotLastUpdated) {
  const { threads } = await getCollections();
  try {
    logger.info(`Saving summary for thread with ThreadId: ${ThreadId}`);
    const result = await threads.updateOne(
      { ThreadId },
      { $set: { Summary, summaryUpdated: snapshotLastUpdated || new Date() } }
    );
    if (result.modifiedCount > 0) {
      logger.info(`Summary saved for thread with ThreadId: ${ThreadId}`);
      return true;
    } else {
      logger.warn(`Failed to save summary for thread with ThreadId: ${ThreadId}`);
      return false;
    }
  } catch (err) {
    logger.error("Error saving chat summary", { error: err });
    throw err;
  }
}

module.exports = {
  createAssistant,
  registerExistingAssistant,
  getAssistantByThread,
  getAssistant,
  listAssistants,
  updateAssistant,
  deleteAssistant,
  createThread,
  getThread,
  addMessageToThread,
  updateMessageStatus,
  getMessageById,
  saveChatSummary
};