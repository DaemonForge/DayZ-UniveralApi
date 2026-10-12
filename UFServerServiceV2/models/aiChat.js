const { ObjectId } = require('mongodb');
const { createLogger } = require('../utils');
const { getDb } = require('./db');
const { getDefaultModel, requestTimeoutMs } = require('../aiClient');
const logger = createLogger(global.logger, 'db.aiChat');

// A Pending placeholder (message or summary) or an unanswered ToolCall older than
// this belongs to a turn whose worker died mid-flight (restart, crash, Mongo outage
// in the catch) or to a tool call the mod gave up on: it is swept to Error instead
// of blocking the chat forever. Derived from the operator's request timeout so it
// always exceeds the worst legitimate turn (timeout x 2 SDK attempts x 3 retries =
// 6x), never below 5 minutes. Every final write is still a compare-and-set on
// status "Pending", so a swept placeholder is never overwritten by a late result
// (nobody is polling any more: the mod's poll budget is at most 300 s).
function pendingTtlMs() {
  return Math.max(5 * 60 * 1000, 6 * requestTimeoutMs());
}
// Statuses that make a chat "busy": a second Send (or a tool continuation) is not
// admitted while one is present. The mod agent holds m_Sending through a whole tool
// chain and expects exactly that.
const IN_FLIGHT = ["Pending", "ToolCall"];
// A ToolCall the mod never answers (agent died, MAX_TOOL_CALL_DEPTH, script error) is retired
// sooner than a Pending reply: the mod answers tool calls in seconds, and while one stands
// every Send on the chat gets Wait.
const TOOLCALL_TTL_MS = 90 * 1000;

// Stored-history cap per chat: MaxHistory only bounds what is REPLAYED to the
// model; without a cap on what is STORED, a busy public NPC $push-es its way to
// the 16 MB document limit and dies. Kept well above any MaxHistory so the
// replay window and the Pending/ToolCall tail are never trimmed. $slice needs an
// int32 integer: MaxHistory is validated at Create, but legacy documents may hold anything.
function storedCap(maxHistory) {
  const mh = Math.ceil(Number(maxHistory) || 0);
  return Math.min(20000, Math.max(200, 2 * mh));
}

/**
 * Returns the Chats/ChatSummaries collections on the shared pooled connection.
 * The returned client has a no-op close for backwards compatibility - callers
 * keep their `finally { await client.close(); }` without tearing down the pool.
 * @returns {Promise<{ client: { close: Function }, chats: Collection, chatSummaries: Collection }>}
 */
async function getCollections() {
  const db = await getDb();
  return { client: { close: () => {} }, chats: db.collection("Chats"), chatSummaries: db.collection("ChatSummaries") };
}

/**
 * Creates a new chat session.
 * @param {string} SystemMessage - The initial system prompt.
 * @param {string} ResponseFormat - "string" or "JSON"
 * @param {object|null} JsonSchema - Required if ResponseFormat is "JSON"
 * @param {string} Model - OpenAI Model to use.
 * @param {number} MaxHistory - Maximum number of Messages for context.
 * @param {string|null} KBId - Optional Knowledge Base ID for KB-enhanced chat.
 * @param {string|null} Mod - Optional owning mod name, used for per-mod data purge.
 * @returns {Promise<{ ChatId: string }>}
 */
async function createChat(SystemMessage, ResponseFormat, JsonSchema, Model, MaxHistory, KBId = null, AllowedPlayers = [], Mod = null) {
  const { client, chats } = await getCollections();
  try {
    logger.debug("Creating new chat session", { 
      SystemMessageLen: SystemMessage?.length,
      ResponseFormat,
      Model: Model || getDefaultModel(),
      MaxHistory: MaxHistory || 20,
      KBId: KBId || 'none'
    });
    
    // Append KB-awareness instructions if KB is enabled
    let enhancedSystemMessage = SystemMessage;
    if (KBId) {
      const kbInstructions = `

## Knowledge Base Instructions
You have access to a knowledge base tool called "__kb_search" that contains important information specific to this context. 

**IMPORTANT:** Before answering questions, ALWAYS use the __kb_search tool to look up relevant information from the knowledge base. This ensures your responses are accurate and based on the specific information available.

The knowledge base search will return relevant documents that you should use to formulate your response. Always prefer KB information over your general knowledge when answering questions.`;
      
      enhancedSystemMessage = SystemMessage + kbInstructions;
      logger.debug("KB instructions appended to system message", { 
        KBId, 
        originalLen: SystemMessage.length, 
        enhancedLen: enhancedSystemMessage.length 
      });
    }
    
    const chatData = {
      SystemMessage: enhancedSystemMessage,
      OriginalSystemMessage: SystemMessage, // Store original for reference
      ResponseFormat,
      JsonSchema: JsonSchema || {},
      // Resolve the operator's configured DefaultModel (via getDefaultModel) when
      // the caller didn't specify one, instead of hardcoding 'gpt-4o-mini' - that
      // hardcode broke every default-model chat on OpenAI-compatible providers
      // (Ollama/vLLM), which don't serve a model named gpt-4o-mini. Kept as a
      // resolved string (not null) because the send path calls Model.startsWith().
      Model: Model || getDefaultModel(),
      MaxHistory: MaxHistory || 20,
      KBId: KBId || null,
      AllowedPlayers: AllowedPlayers || [],
      Mod: Mod || null,
      Messages: [],
      createdAt: new Date(),
      lastUpdated: new Date()
    };
    const result = await chats.insertOne(chatData);
    const ChatId = result.insertedId.toString();
    await chats.updateOne({ _id: result.insertedId }, { $set: { ChatId } });
    logger.info(`Chat created successfully`, { ChatId, KBId: KBId || 'none' });
    return { ChatId };
  } catch (error) {
    logger.error(`Error creating chat: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Retrieves a chat session by ChatId.
 * @param {string} ChatId
 * @returns {Promise<object|null>}
 */
async function getChat(ChatId) {
  const { client, chats } = await getCollections();
  try {
    logger.info(`Retrieving chat with ChatId ${ChatId}`);
    const chat = await chats.findOne({ ChatId });
    logger.info(`Chat retrieved`, { ChatId, found: !!chat });
    return chat;
  } catch (error) {
    logger.error(`Error getting chat: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Retrieves only a chat's access control (AllowedPlayers) and MaxHistory, not its messages.
 * Used for permission checks where the full document is not needed.
 * @param {string} ChatId
 * @returns {Promise<{ AllowedPlayers?: string[], MaxHistory?: number }|null>} - Projected doc, or null if not found.
 */
async function getChatAccess(ChatId) {
  const { client, chats } = await getCollections();
  try {
    const chat = await chats.findOne({ ChatId }, { projection: { AllowedPlayers: 1, MaxHistory: 1 } });
    return chat;
  } catch (error) {
    logger.error(`Error getting chat access: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Replaces the AllowedPlayers list of a chat session.
 * @param {string} ChatId
 * @param {string[]} AllowedPlayers - Already-normalized GUIDs. Empty array = public.
 * @returns {Promise<boolean>} - True if the chat exists.
 */
async function setChatAccess(ChatId, AllowedPlayers) {
  const { client, chats } = await getCollections();
  try {
    logger.info(`Setting chat access for ChatId ${ChatId}`, { count: AllowedPlayers.length });
    const result = await chats.updateOne(
      { ChatId },
      { $set: { AllowedPlayers, lastUpdated: new Date() } }
    );
    return result.matchedCount > 0;
  } catch (error) {
    logger.error(`Error setting chat access: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

function newMessage(role, content, status) {
  return { MessageId: new ObjectId().toString(), role, content, status, timestamp: new Date() };
}

/**
 * Appends a new message to a chat session.
 * @param {string} ChatId
 * @param {string} role - "user" or "assistant"
 * @param {string} content - The message content.
 * @param {string} status - Initial status.
 * @param {number} [maxHistory] - The chat's MaxHistory, used to size the stored-history cap.
 * @param {boolean} [exclusive] - When true the message is appended only if no Pending message
 *   exists (the same gate as addUserTurn); returns null when blocked.
 * @returns {Promise<string|null>} - The generated MessageId (null only when exclusive and blocked).
 */
async function addMessageToChat(ChatId, role, content, status = "Success", maxHistory = 0, exclusive = false) {
  const { client, chats } = await getCollections();
  try {
    logger.info(`Adding a new message to chat ${ChatId}`, { role });
    const message = newMessage(role, content, status);
    const result = await chats.updateOne(
      { ChatId, ...(exclusive ? { "Messages.status": { $nin: IN_FLIGHT } } : {}) },
      { $push: { Messages: { $each: [message], $slice: -storedCap(maxHistory) } }, $set: { lastUpdated: new Date() } }
    );
    if (exclusive && result.matchedCount === 0) {
      logger.debug(`Chat ${ChatId} has an in-flight message; exclusive add blocked`);
      return null;
    }
    if (result.modifiedCount > 0) {
      logger.info(`Message added successfully with MessageId ${message.MessageId}`);
      return message.MessageId;
    } else {
      throw new Error("Failed to add message");
    }
  } catch (error) {
    logger.error(`Error adding message: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Starts a user turn: stores the user message AND the assistant's Pending
 * placeholder in ONE conditional update, so two simultaneous sends can never
 * both get in (the old read-then-two-pushes was a check-then-act race) and a
 * failed second push can never orphan the user message. A chat with an in-flight
 * message (Pending placeholder or an outstanding ToolCall) answers "blocked".
 * In-flight messages older than pendingTtlMs() are swept to Error first, so a
 * worker that died mid-turn or an abandoned tool call cannot block the chat forever.
 * @param {string} ChatId
 * @param {string} Message - The user's text (already validated by the controller).
 * @param {number} maxHistory - The chat's MaxHistory, used to size the stored-history cap.
 * @returns {Promise<{ ok: true, userMessageId: string, assistantMessageId: string }
 *                  | { ok: false, notFound?: boolean, pendingMessageId?: string }>}
 */
async function addUserTurn(ChatId, Message, maxHistory = 0) {
  const { client, chats } = await getCollections();
  try {
    const now = new Date();
    const cutoff = new Date(now.getTime() - pendingTtlMs());
    const toolCutoff = new Date(now.getTime() - TOOLCALL_TTL_MS);
    // Also retires ToolCalls the mod never answered, dropping the turn (tools/context) they carried.
    const stale = { $or: [
      { status: "Pending", timestamp: { $lte: cutoff } },
      { status: "ToolCall", timestamp: { $lte: toolCutoff } }
    ] };
    await chats.updateOne(
      { ChatId, Messages: { $elemMatch: stale } },
      {
        $set: { "Messages.$[m].status": "Error", "Messages.$[m].content": "Timed out", "Messages.$[m].timestamp": now },
        $unset: { "Messages.$[m].turn": "" }
      },
      { arrayFilters: [{ $or: [
        { "m.status": "Pending", "m.timestamp": { $lte: cutoff } },
        { "m.status": "ToolCall", "m.timestamp": { $lte: toolCutoff } }
      ] }] }
    );
    const userMsg = newMessage("user", Message, "Success");
    const placeholder = newMessage("assistant", "", "Pending");
    const result = await chats.updateOne(
      // 'Messages.status' $nin on an array path = "no element is in flight"
      { ChatId, "Messages.status": { $nin: IN_FLIGHT } },
      { $push: { Messages: { $each: [userMsg, placeholder], $slice: -storedCap(maxHistory) } }, $set: { lastUpdated: now } }
    );
    if (result.matchedCount > 0) {
      logger.info(`User turn added to chat ${ChatId}`, { userMessageId: userMsg.MessageId, assistantMessageId: placeholder.MessageId });
      return { ok: true, userMessageId: userMsg.MessageId, assistantMessageId: placeholder.MessageId };
    }
    const blocked = await chats.findOne({ ChatId }, { projection: { Messages: { $elemMatch: { status: { $in: IN_FLIGHT } } } } });
    if (!blocked) return { ok: false, notFound: true };
    return { ok: false, pendingMessageId: (blocked.Messages && blocked.Messages[0] && blocked.Messages[0].MessageId) || "" };
  } catch (error) {
    logger.error(`Error adding user turn: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Updates the status (and optionally the content) of a specific message.
 * Also updates the lastUpdated field of the parent chat.
 * @param {string} ChatId
 * @param {string} MessageId
 * @param {string} status - New status.
 * @param {string|null} content - Optional new content.
 * @param {string|null} expectStatus - When set, only transitions a message currently in this
 *   status (compare-and-set), so two concurrent ToolResult submits cannot both continue the chat.
 * @returns {Promise<boolean>}
 */
async function updateMessageStatus(ChatId, MessageId, status, content = null, expectStatus = null) {
  const { client, chats } = await getCollections();
  try {
    logger.info(`Updating message status for MessageId ${MessageId} in ChatId ${ChatId}`, { status });
    const now = new Date();
    const updateFields = {
      "Messages.$.status": status,
      "Messages.$.timestamp": now,
      lastUpdated: now
    };
    if (content !== null) updateFields["Messages.$.content"] = content;
    const result = await chats.updateOne(
      { ChatId, Messages: { $elemMatch: { MessageId, ...(expectStatus ? { status: expectStatus } : {}) } } },
      { $set: updateFields }
    );
    if (result.modifiedCount > 0) {
      logger.info(`Message status updated successfully for MessageId ${MessageId}`);
      return true;
    } else {
      logger.warn(`No message updated for MessageId ${MessageId}`);
      return false;
    }
  } catch (error) {
    logger.error(`Error updating message status: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Retrieves a specific message by its MessageId from any chat.
 * @param {string} MessageId
 * @returns {Promise<{ ChatId: string, message: object } | null>}
 */
async function getMessageById(MessageId) {
  const { client, chats } = await getCollections();
  try {
    logger.info(`Retrieving message with MessageId ${MessageId}`);
    const chat = await chats.findOne(
      { "Messages.MessageId": MessageId },
      { projection: { ChatId: 1, AllowedPlayers: 1, MaxHistory: 1, "Messages.$": 1 } }
    );
    if (!chat || !chat.Messages || chat.Messages.length === 0) {
      logger.warn(`Message not found for MessageId ${MessageId}`);
      return null;
    }
    logger.info(`Message retrieved for MessageId ${MessageId}`);
    return { ChatId: chat.ChatId, message: chat.Messages[0], AllowedPlayers: chat.AllowedPlayers, MaxHistory: chat.MaxHistory };
  } catch (error) {
    logger.error(`Error retrieving message: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Retrieves the full chat history.
 * @param {string} ChatId
 * @returns {Promise<object|null>}
 */
async function getChatHistory(ChatId) {
  const { client, chats } = await getCollections();
  try {
    logger.info(`Retrieving chat history for ChatId ${ChatId}`);
    const chat = await chats.findOne({ ChatId });
    logger.info(`Chat history retrieved for ChatId ${ChatId}`, { found: !!chat });
    return chat;
  } catch (error) {
    logger.error(`Error retrieving chat history: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Resets a chat session by clearing its Messages.
 * @param {string} ChatId
 * @returns {Promise<boolean>} - False only when the chat does not exist.
 */
async function resetChat(ChatId) {
  const { client, chats } = await getCollections();
  try {
    logger.info(`Resetting chat for ChatId ${ChatId}`);
    const result = await chats.updateOne(
      { ChatId },
      { $set: { Messages: [], Summary: "", lastUpdated: new Date() } }
    );
    if (result.matchedCount > 0) {
      logger.info(`Chat reset successfully for ChatId ${ChatId}`);
      return true;
    } else {
      logger.warn(`Chat reset found no document for ChatId ${ChatId}`);
      return false;
    }
  } catch (error) {
    logger.error(`Error resetting chat: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Deletes a chat session.
 * @param {string} ChatId
 * @returns {Promise<boolean>}
 */
async function deleteChat(ChatId) {
  const { client, chats, chatSummaries } = await getCollections();
  try {
    logger.info(`Deleting chat with ChatId ${ChatId}`);
    const result = await chats.deleteOne({ ChatId });
    // Cascade: remove any summaries for this chat so they aren't orphaned
    // (their Mod tag would keep them purgeable, but clean them up eagerly here).
    await chatSummaries.deleteMany({ ChatId });
    if (result.deletedCount > 0) {
      logger.info(`Chat deleted successfully for ChatId ${ChatId}`);
      return true;
    } else {
      logger.warn(`No chat found to delete for ChatId ${ChatId}`);
      return false;
    }
  } catch (error) {
    logger.error(`Error deleting chat: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Saves a summary to an existing chat session.
 * summaryUpdated is set to the chat's lastUpdated AS OF THE SNAPSHOT that was
 * summarised (not "now"), and lastUpdated is left alone: a message that arrived
 * while the model was summarising keeps lastUpdated ahead of summaryUpdated, so
 * the next Summarize regenerates instead of serving the stale summary as fresh.
 *
 * @param {string} ChatId - The unique identifier of the chat session.
 * @param {string} Summary - The summary text to be saved.
 * @param {Date} snapshotLastUpdated - chat.lastUpdated captured when the transcript was read.
 * @returns {Promise<boolean>} - Returns true if the update was successful.
 */
async function saveChatSummary(ChatId, Summary, snapshotLastUpdated) {
  const { client, chats } = await getCollections();
  try {
    logger.info(`Saving chat summary for ChatId ${ChatId}`);
    const result = await chats.updateOne(
      { ChatId },
      { $set: { Summary, summaryUpdated: snapshotLastUpdated || new Date() } }
    );
    if (result.modifiedCount > 0) {
      logger.info(`Chat summary saved for ChatId ${ChatId}`);
      return true;
    } else {
      logger.warn(`Chat summary not saved for ChatId ${ChatId}`);
      return false;
    }
  } catch (error) {
    logger.error(`Error saving chat summary: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

async function updateChatSummaryStatus(SummaryId, Status, Summary) {
  const { client, chatSummaries } = await getCollections();
  try {
    logger.info(`Updating chat summary status for SummaryId ${SummaryId}`, { Status });
    const date = new Date();
    const result = await chatSummaries.updateOne(
      { SummaryId },
      { $set: { Summary, Status, lastUpdated: date, summaryUpdated: date } }
    );
    if (result.modifiedCount > 0) {
      logger.info(`Chat summary status updated for SummaryId ${SummaryId}`);
      return true;
    } else {
      logger.warn(`No update performed for chat summary with SummaryId ${SummaryId}`);
      return false;
    }
  } catch (error) {
    logger.error(`Error updating chat summary status: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Claims the one in-flight summary slot of a chat/thread: returns the existing
 * Pending record when a summary is already being generated, otherwise inserts a
 * new "Pending" record. Repeated Summarize calls (any player on a public chat)
 * used to insert a record and start another full-transcript o3-mini call each.
 * The pre-check covers sequential spam; truly simultaneous calls are serialised
 * by the unique partial index { ChatId } on Status:"Pending" (EnsureIndexes),
 * whose duplicate-key error is turned into "existing" here.
 * Pending records older than pendingTtlMs() (crashed worker) are retired first.
 * @param {string} ChatId - The chat/thread session identifier the summary belongs to.
 * @param {string|null} Mod - Owning mod, copied from the parent chat/thread so summaries
 *   can be purged per-mod without depending on the parent still existing.
 * @returns {Promise<{ SummaryId: string, existing: boolean }>}
 */
async function createChatSummary(ChatId, Mod = null) {
  const { client, chatSummaries } = await getCollections();
  try {
    logger.info(`Creating chat summary for ChatId ${ChatId}`);
    const pendingFilter = { ChatId, Status: "Pending" };
    await chatSummaries.updateMany(
      { ...pendingFilter, createdAt: { $lte: new Date(Date.now() - pendingTtlMs()) } },
      { $set: { Status: "Error", Summary: "Timed out" } }
    );
    const inFlight = await chatSummaries.findOne(pendingFilter, { projection: { SummaryId: 1 } });
    if (inFlight) return { SummaryId: inFlight.SummaryId, existing: true };
    const _id = new ObjectId();
    const SummaryId = _id.toString();
    try {
      await chatSummaries.insertOne({ _id, SummaryId, ChatId, Mod: Mod || null, Status: "Pending", Summary: "", createdAt: new Date(), lastUpdated: new Date() });
    } catch (e) {
      if (e.code !== 11000) throw e; // anything but the unique partial index
      const winner = await chatSummaries.findOne(pendingFilter, { projection: { SummaryId: 1 } });
      if (!winner) throw e;
      logger.debug(`Concurrent summary already in flight for ChatId ${ChatId}`, { SummaryId: winner.SummaryId });
      return { SummaryId: winner.SummaryId, existing: true };
    }
    logger.info(`Chat summary created with SummaryId ${SummaryId}`);
    return { SummaryId, existing: false };
  } catch (error) {
    logger.error(`Error creating chat summary: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Retrieves a chat summary by its SummaryId.
 * @param {string} SummaryId
 * @returns {Promise<object|null>} - Returns the summary document or null if not found.
 */
async function getSummaryById(SummaryId) {
  const { client, chatSummaries } = await getCollections();
  try {
    logger.info(`Retrieving chat summary with SummaryId ${SummaryId}`);
    const summary = await chatSummaries.findOne({ SummaryId });
    logger.info(`Chat summary retrieved`, { SummaryId, found: !!summary });
    return summary;
  } catch (error) {
    logger.error(`Error retrieving chat summary: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Marks a placeholder as waiting for the mod to run a tool: status "ToolCall",
 * the model's text so far, the tool call itself, and the turn it belongs to.
 * The turn ({ tools, context } as sent with the original Send) is persisted so
 * the ToolResult continuation can offer the same tools and game context again -
 * without it, multi-step tool chains (GetPosition -> Teleport) were impossible.
 * @param {string} ChatId
 * @param {string} MessageId
 * @param {object} toolCall - { ToolCallId, ToolName, Arguments, P1..P5 }
 * @param {string} content - Any assistant text that accompanied the call.
 * @param {object} turn - { tools: OpenAI tool definitions, context: context message|null }
 * @returns {Promise<boolean>}
 */
async function updateMessageWithToolCall(ChatId, MessageId, toolCall, content = "", turn = null) {
  const { client, chats } = await getCollections();
  try {
    logger.info(`Updating message with tool call for MessageId ${MessageId}`, { toolCall });
    const now = new Date();
    const result = await chats.updateOne(
      // compare-and-set: a placeholder the TTL sweep already retired must not come back to life
      { ChatId, Messages: { $elemMatch: { MessageId, status: "Pending" } } },
      {
        $set: {
          "Messages.$.status": "ToolCall",
          "Messages.$.content": content,
          "Messages.$.toolCall": toolCall,
          "Messages.$.turn": turn,
          "Messages.$.timestamp": now,
          lastUpdated: now
        }
      }
    );
    return result.modifiedCount > 0;
  } catch (error) {
    logger.error(`Error updating message with tool call: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * Hands a tool result to a ToolCall message: status "ToolResult", content = the
 * result, and the persisted turn (tools/context) removed - it is only needed while
 * the call is outstanding, and keeping it on every answered call grew the document
 * by the Context size per tool round. Compare-and-set on status "ToolCall", so a
 * duplicate submit racing this one returns false.
 * @param {string} ChatId
 * @param {string} MessageId
 * @param {string} Result
 * @returns {Promise<boolean>}
 */
async function completeToolCall(ChatId, MessageId, Result) {
  const { client, chats } = await getCollections();
  try {
    const now = new Date();
    const result = await chats.updateOne(
      { ChatId, Messages: { $elemMatch: { MessageId, status: "ToolCall" } } },
      {
        $set: { "Messages.$.status": "ToolResult", "Messages.$.content": Result, "Messages.$.timestamp": now, lastUpdated: now },
        $unset: { "Messages.$.turn": "" }
      }
    );
    return result.modifiedCount > 0;
  } catch (error) {
    logger.error(`Error completing tool call: ${error.message}`, { error });
    throw error;
  } finally {
    await client.close();
  }
}

module.exports = {
  pendingTtlMs,
  storedCap,
  completeToolCall,
  createChatSummary,
  getSummaryById,
  updateChatSummaryStatus,
  saveChatSummary,
  createChat,
  getChat,
  getChatAccess,
  setChatAccess,
  addMessageToChat,
  addUserTurn,
  updateMessageStatus,
  updateMessageWithToolCall,
  getMessageById,
  getChatHistory,
  resetChat,
  deleteChat
};
