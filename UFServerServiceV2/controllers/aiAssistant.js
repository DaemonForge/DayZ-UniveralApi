// controllers/aiAssistant.js
//
// OpenAI retired the Assistants API (beta.assistants / beta.threads / runs) on
// 2026-08-26 (https://developers.openai.com/api/docs/assistants/whats-new). The
// routes that depended on it - Create, CreateThread, Send, FunctionReturn - now
// answer { Status: "NotSetup" } (the mod maps NotSetup to UF_NOTSETUP) instead of
// a 500 from a dead endpoint. Everything that only touches Mongo (registration
// listing/update/delete, thread history, message status) and the Responses-API
// based Summarize keep working so stored data stays readable and purgeable.
// New work belongs on /AI/Chat (Responses API, tools, JSON schema, KB).
const express = require('express');
const router = express.Router();
const aiAssistantModel = require('../models/aiAssistant');
const { pendingTtlMs, getSummaryById, updateChatSummaryStatus, createChatSummary } = require('../models/aiChat');
const { createClient, createResponse, isCompatMode, getDefaultModel, requestTimeoutMs } = require('../aiClient');

const { createLogger } = require('../utils');
const logger = createLogger(global.logger, 'aiAssistant'); // Winston-based logger

const ASSISTANTS_RETIRED = 'OpenAI Assistants API was retired on 2026-08-26; use /AI/Chat';
function retired(req, res) {
  logger.warn('Retired Assistants route called', { path: req.originalUrl });
  return res.status(200).json({ Status: "NotSetup", Error: ASSISTANTS_RETIRED });
}

// OpenAI client, created on first use (Summarize): the constructor throws without an API key
// outside compat mode, and the router guard already rejects every route while OPENAISTATUS
// is not Online, so a missing key never reaches this and a compat provider needs no key.
let openai;
function getOpenAI() {
  if (!openai) openai = createClient();
  return openai;
}

// Import authentication middlewares (adjust as needed)
const { requirePlayerOrServerAuth, requireServerAuth } = require('../auth/utils');

router.use((req, res, next) => {
  logger.debug('Global middleware checking OpenAI status...', { OPENAISTATUS: global.OPENAISTATUS });
  if (global.OPENAISTATUS === "Disabled") {
    logger.warn('OpenAI is disabled, AI Chat will not work', { status: global.OPENAISTATUS });
    return res.status(501).json({ Status: "Error", Error: "OpenAI is disabled" });
  }
  if (global.OPENAISTATUS === "Error") {
    logger.warn('OpenAI is in an error state, AI Chat will not work', { status: global.OPENAISTATUS });
    return res.status(501).json({ Status: "Error", Error: "OpenAI is in an error state" });
  }
  if (global.OPENAISTATUS !== "Online") {
    logger.warn('OpenAI is not online yet, AI Assistant will not work', { status: global.OPENAISTATUS });
    return res.status(503).json({ Status: "Error", Error: "OpenAI is not online" });
  }
  next();
});

/*
 * POST /AI/Assistant/Create
 * RETIRED with the OpenAI Assistants API: answers { Status: "NotSetup" }.
 */
router.post('/:Mod/Create', requireServerAuth, retired);

/*
 * POST /AI/Assistant/RegisterExisting
 * Body: { AssistantId, AssistantApiId, Mod, Name, Description, ResponseFormat (optional), Functions (optional) }
 * Returns: { Status, AssistantId }
 */
router.post('/:Mod/RegisterExisting', requireServerAuth, registerExistingAssistant);

/*
 * POST /AI/Assistant/:Mod/Get
 * URL Param: Mod
 * Returns: { Status, Assistants: [ { AssistantId, Name, Description }, ... ] }
 */
router.post('/:Mod/Get', requireServerAuth, getAssistants);

/*
 * POST /AI/Assistant/:Mod/Update/:AssistantId
 * Body: { Updates: { ... } }
 * Returns: { Status, Message }
 */
router.post('/:Mod/Update/:AssistantId', requireServerAuth, updateAssistant);

/*
 * POST /AI/Assistant/:Mod/Delete/:AssistantId
 * Body: { }
 * Returns: { Status, Message }
 */
router.post('/:Mod/Delete/:AssistantId', requireServerAuth, deleteAssistant);

/*
 * POST /AI/Assistant/:Mod/CreateThread/:AssistantId
 * RETIRED with the OpenAI Assistants API: answers { Status: "NotSetup" }.
 */
router.post('/:Mod/CreateThread/:AssistantId', requireServerAuth, retired);

/*
 * POST /AI/Assistant/GetThreadHistory/:ThreadId
 * URL Param: ThreadId
 * Returns: { Status, Thread }
 */
router.post('/GetThreadHistory/:ThreadId', requirePlayerOrServerAuth, getThreadHistory);

/*
 * POST /AI/Assistant/Send/:ThreadId
 * RETIRED with the OpenAI Assistants API: answers { Status: "NotSetup" }.
 */
router.post('/Send/:ThreadId', requirePlayerOrServerAuth, retired);

/*
 * POST /AI/Assistant/MsgStatus/:MessageId
 * URL Param: MessageId
 * Returns:
 * - If processed, a JSON object with { Message, FunctionCall, FunctionArguments, FunctionReturn }.
 * - Otherwise, plain text message.
 */
router.post('/MsgStatus/:MessageId', requirePlayerOrServerAuth, checkMessageStatus);

/*
 * POST /AI/Assistant/Summarize/:ThreadId
 * URL Param: ThreadId
 * Returns: { Status, SummaryId, Error }
 * Initiates summary generation.
 */
router.post('/Summarize/:ThreadId', requireServerAuth, runSummarizeChat);

/*
 * POST /AI/Assistant/SummaryStatus/:SummaryId
 * URL Param: SummaryId
 * Returns: { Status, Summary, Error }
 * Checks the status of summary generation.
 */
router.post('/SummaryStatus/:SummaryId', requireServerAuth, getSummaryStatus);

/*
 * POST /AI/Assistant/FunctionReturn/:MessageId
 * RETIRED with the OpenAI Assistants API: answers { Status: "NotSetup" }.
 */
router.post('/FunctionReturn/:MessageId', requireServerAuth, retired);

/* ------------------- Endpoint Implementations --------------------- */

async function registerExistingAssistant(req, res) {
  try {
    const { Mod } = req.params;
    const { AssistantId, AssistantApiId, Name, Description, ResponseFormat, Functions } = req.body;
    logger.info(`[registerExistingAssistant] Request received`, { AssistantId, Mod });
    if (!AssistantId || !AssistantApiId || !Mod || !Name || !Description) {
      logger.warn('[registerExistingAssistant] Missing required fields', { AssistantId, AssistantApiId, Mod, Name });
      return res.status(400).json({ Status: "Error", Error: "AssistantId, AssistantApiId, Mod, Name, and Description are required" });
    }
    const result = await aiAssistantModel.registerExistingAssistant(AssistantId, AssistantApiId, Mod, Name, Description, ResponseFormat, Functions);
    logger.info(`[registerExistingAssistant] Existing assistant registered with ID ${AssistantId}`, { AssistantApiId, Mod });
    return res.status(200).json({ Status: "Success", AssistantId: result.AssistantId });
  } catch (err) {
    logger.error(`[registerExistingAssistant] Error: ${err.message}`, { error: err });
    return res.status(500).json({ Status: "Error", Error: "Failed to register assistant" });
  }
}

async function getAssistants(req, res) {
  try {
    const { Mod } = req.params;
    logger.info(`[getAssistants] Listing assistants`, { Mod });
    if (!Mod) {
      logger.warn('[getAssistants] Missing Mod parameter');
      return res.status(400).json({ Status: "Error", Error: "Mod is required" });
    }
    const assistants = await aiAssistantModel.listAssistants(Mod);
    logger.debug(`[getAssistants] Retrieved ${assistants.length} assistants`);
    if (!assistants || assistants.length === 0) {
      logger.info(`[getAssistants] No assistants found for Mod ${Mod}`);
      return res.status(200).json({ Status: "Empty", Assistants: [] });
    }
    return res.status(200).json({ Status: "Success", Assistants: assistants });
  } catch (err) {
    logger.error(`[getAssistants] Error: ${err.message}`, { error: err });
    return res.status(500).json({ Status: "Error", Error: "Failed to list assistants" });
  }
}

async function updateAssistant(req, res) {
  try {
    const { AssistantId, Mod } = req.params;
    const Updates = req.body;
    logger.info(`[updateAssistant] Request received`, { AssistantId, Mod });
    if (!AssistantId || !Mod || !Updates) {
      logger.warn('[updateAssistant] Missing required fields', { AssistantId, Mod, Updates });
      return res.status(400).json({ Status: "Error", Error: "AssistantId, Mod, and Updates are required" });
    }
    const success = await aiAssistantModel.updateAssistant(AssistantId, Mod, Updates);
    if (!success) {
      logger.warn(`[updateAssistant] Failed to update assistant ${AssistantId}`);
      return res.status(200).json({ Status: "Error", Error: "Failed to update assistant" });
    }
    logger.info(`[updateAssistant] Assistant ${AssistantId} updated successfully`);
    return res.status(200).json({ Status: "Success", Message: "Assistant updated successfully" });
  } catch (err) {
    logger.error(`[updateAssistant] Error: ${err.message}`, { error: err });
    return res.status(500).json({ Status: "Error", Error: "Failed to update assistant" });
  }
}

async function deleteAssistant(req, res) {
  try {
    const { AssistantId, Mod } = req.params;
    logger.info(`[deleteAssistant] Request received`, { AssistantId, Mod });
    if (!AssistantId || !Mod) {
      logger.warn('[deleteAssistant] Missing AssistantId or Mod', { AssistantId, Mod });
      return res.status(400).json({ Status: "Error", Error: "AssistantId and Mod are required" });
    }
    const success = await aiAssistantModel.deleteAssistant(AssistantId, Mod);
    if (!success) {
      logger.warn(`[deleteAssistant] Assistant ${AssistantId} not found or already deleted`);
      return res.status(200).json({ Status: "NotFound", Error: "Assistant not found or already deleted" });
    }
    logger.info(`[deleteAssistant] Assistant ${AssistantId} deleted successfully`);
    return res.status(200).json({ Status: "Success", Error: "" });
  } catch (err) {
    logger.error(`[deleteAssistant] Error: ${err.message}`, { error: err });
    return res.status(500).json({ Status: "Error", Error: "Failed to delete assistant" });
  }
}

// Server auth is unrestricted; a player token may only act on threads it owns.
// Ownership is the GUID stored at thread creation (server-created threads pass the
// owning player's GUID). Fail closed when the owner GUID is empty/mismatched so one
// player can't read or post to another player's assistant conversation.
function mayAccessThread(req, ownerGuid) {
  return req.isServer || ownerGuid === req.GUID;
}

async function getThreadHistory(req, res) {
  try {
    const { ThreadId } = req.params;
    logger.debug(`[getThreadHistory] Retrieving history for ThreadId=${ThreadId}`);
    if (!ThreadId) {
      logger.warn('[getThreadHistory] Missing ThreadId');
      return res.status(400).json({ Status: "Error", Error: "ThreadId is required" });
    }
    const thread = await aiAssistantModel.getThread(ThreadId);
    // Ordinary outcomes are HTTP 200 + Status envelope: a 4xx makes the game client treat it as
    // UF_CLIENTERROR and renew its token (OnAuthFailure) instead of reading the Status word.
    if (!thread) {
      logger.warn(`[getThreadHistory] Thread ${ThreadId} not found`);
      return res.status(200).json({ Status: "NotFound", Error: "Thread not found" });
    }
    if (!mayAccessThread(req, thread.GUID)) {
      logger.warn(`[getThreadHistory] Player not permitted for thread`, { ThreadId, requester: req.GUID });
      return res.status(200).json({ Status: "NoPerms", Error: "Not permitted for this thread" });
    }
    logger.info(`[getThreadHistory] Retrieved thread history for ThreadId=${ThreadId}`);
    const { GUID, AssistantId, Mod, messages } = thread;
    return res.status(200).json({ Status: "Success", Thread: { GUID, AssistantId, Mod, Messages: messages } });
  } catch (err) {
    logger.error(`[getThreadHistory] Error: ${err.message}`, { error: err });
    return res.status(500).json({ Status: "Error", Error: "Failed to retrieve thread history" });
  }
}

/* ======================================================================
   checkMessageStatus
   POST /AI/Assistant/MsgStatus/:MessageId
   Returns: Structured JSON if message content is JSON, otherwise plain text.
===================================================================== */
async function checkMessageStatus(req, res) {
  try {
    const { MessageId } = req.params;
    logger.info('[checkMessageStatus] Request received', { MessageId });
    if (!MessageId) {
      logger.warn('[checkMessageStatus] Missing MessageId.');
      return res.status(400).json({ Status: "Error", Error: "MessageId is required" });
    }
    const result = await aiAssistantModel.getMessageById(MessageId);
    logger.debug('[checkMessageStatus] Retrieved message from DB', { result });
    if (!result || !result.message) {
      logger.info('[checkMessageStatus] Message not found', { MessageId });
      return res.status(200).json({ Status: "Empty", Message: "" });
    }
    // Ownership: a player token may only read messages from its own thread.
    if (!req.isServer) {
      const ownerThread = await aiAssistantModel.getThread(result.ThreadId);
      if (!ownerThread || !mayAccessThread(req, ownerThread.GUID)) {
        logger.warn('[checkMessageStatus] Player not permitted for message thread', { MessageId, requester: req.GUID });
        return res.status(200).json({ Status: "NoPerms", Error: "Not permitted for this message" });
      }
    }
    const { message } = result;
    let responsePayload = {
      Status: message.status,
      Message: "",
      FunctionCall: "",
      FunctionArguments: ""
    };
    try {
      logger.debug('[checkMessageStatus] Attempting to parse message.content as JSON', { content: message.content });
      const parsedContent = JSON.parse(message.content);
      if (parsedContent && typeof parsedContent === "object" && parsedContent.FunctionCall !== undefined) {
        responsePayload = {
          Status: message.status,
          Message: parsedContent.Message || "",
          FunctionCall: parsedContent.FunctionCall || "",
          FunctionArguments: parsedContent.FunctionArguments || ""
        };
        logger.debug('[checkMessageStatus] Parsed structured content successfully', { responsePayload });
      } else {
        responsePayload.Message = message.content;
        logger.debug('[checkMessageStatus] No structured content found; using plain text.');
      }
    } catch (e) {
      logger.debug('[checkMessageStatus] Failed to parse JSON; returning plain text', { content: message.content });
      responsePayload.Message = message.content;
    }
    
    // Optionally, you can add logic here to monitor the ActiveRunId if needed.
    return res.status(200).json(responsePayload);
  } catch (err) {
    logger.error('[checkMessageStatus] Error occurred', { error: err });
    return res.status(500).json({ Status: "Error", Error: "Failed to check message status" });
  }
}

/**
 * POST /AI/Assistant/Summarize/:ThreadId
 * Initiates summary generation for a thread.
 */
async function runSummarizeChat(req, res) {
  try {
    const { ThreadId } = req.params;
    logger.info(`[runSummarizeChat] Request received`, { ThreadId });
    if (!ThreadId) {
      logger.warn('[runSummarizeChat] Missing ThreadId');
      return res.status(400).json({ Status: "Error", SummaryId: "", Summary: "", Error: "ThreadId is required" });
    }
    const thread = await aiAssistantModel.getThread(ThreadId);
    if (!thread) {
      logger.warn(`[runSummarizeChat] Thread ${ThreadId} not found`);
      return res.status(200).json({ Status: "NotFound", SummaryId: "", Summary: "", Error: "Thread not found" });
    }
    if (thread.Summary !== undefined && thread.Summary !== "") {
      let timeDif = thread.lastUpdated - thread.summaryUpdated;
      if (timeDif <= 1) {
        logger.info(`[runSummarizeChat] Existing summary is up-to-date for ThreadId=${ThreadId}`);
        return res.status(200).json({ Status: "Success", SummaryId: "", Summary: thread.Summary, Error: "" });
      }
    }
    // Tag the summary with the thread's mod so it is purged with the mod's data
    // (thread summaries live in the same ChatSummaries collection as chat summaries).
    // One model run per thread at a time (same guard as /AI/Chat/Summarize).
    const { SummaryId, existing } = await createChatSummary(ThreadId, thread.Mod);
    if (existing) {
      return res.status(200).json({ Status: "Pending", SummaryId, Summary: "", Error: "" });
    }
    logger.info(`[runSummarizeChat] Created summary record ${SummaryId} for ThreadId=${ThreadId}`);
    res.status(200).json({ Status: "Pending", SummaryId, Summary: "", Error: "" });
    
    // Asynchronous summary processing.
    (async () => {
      try {
        logger.debug(`[runSummarizeChat] Starting summary generation for SummaryId=${SummaryId}`);
        let conversationText = thread.SystemMessage ? thread.SystemMessage + "\n" : "";
        thread.messages.forEach(msg => {
          conversationText += `${msg.role}: ${msg.content}\n`;
        });
        logger.debug(`[runSummarizeChat] Built conversation text: ${conversationText.substring(0,100)}...`);
        // Route through createResponse so the summary also works against
        // OpenAI-compatible providers (which don't implement the Responses API);
        // it drops the non-portable `reasoning` field in compat mode. Use the
        // configured DefaultModel there instead of the OpenAI-only 'o3-mini'.
        const summaryResponse = await createResponse(getOpenAI(), {
          model: isCompatMode() ? getDefaultModel() : 'o3-mini',
          reasoning: { effort: "medium" },
          instructions: 'You are tasked with summarizing a conversation between an NPC (an AI in DayZ Standalone) and a player to create a concise, historically accurate record for internal memory management. This summary will replace storing the full conversation, so it must capture essential details while preserving the unique tone and immersion of the interaction. Follow these guidelines: ...',
          input: `Summarize the following conversation:\n\n"${conversationText}"`
        }, { timeout: 2 * requestTimeoutMs(), maxRetries: 0 }); // whole-transcript reasoning call: longer deadline, one attempt
        const summaryText = (summaryResponse.output_text || '').trim();
        logger.info(`[runSummarizeChat] Summary generated: ${summaryText.substring(0,50)}...`, { SummaryId });
        await updateChatSummaryStatus(SummaryId, "Success", summaryText);
        logger.info(`[runSummarizeChat] Updated summary record ${SummaryId} with Success status`);
        // Stamp with the transcript's lastUpdated, not "now" (see models/aiAssistant.js saveChatSummary).
        await aiAssistantModel.saveChatSummary(ThreadId, summaryText, thread.lastUpdated);
        logger.info(`[runSummarizeChat] Saved summary for ThreadId=${ThreadId}`);
      } catch (err) {
        logger.error(`[runSummarizeChat] Error during summary generation: ${err.message}`, { error: err, ThreadId, SummaryId });
        await updateChatSummaryStatus(SummaryId, "Error", err.message);
      }
    })();
  } catch (err) {
    logger.error(`[runSummarizeChat] Error: ${err.message}`, { error: err });
    return res.status(500).json({ Status: "Error", Error: "Failed to initiate summary generation", Summary: "" });
  }
}

async function getSummaryStatus(req, res) {
  try {
    const { SummaryId } = req.params;
    logger.debug(`[getSummaryStatus] Received request for SummaryId=${SummaryId}`);
    if (!SummaryId) {
      logger.warn('[getSummaryStatus] Missing SummaryId');
      return res.status(400).json({ Status: "Error", Error: "SummaryId is required", Summary: "" });
    }
    const summaryRecord = await getSummaryById(SummaryId);
    if (!summaryRecord || !summaryRecord.Status) {
      logger.warn(`[getSummaryStatus] Summary record not found for SummaryId=${SummaryId}`);
      return res.status(200).json({ Status: "NotFound", Error: "Summary not found", Summary: "" });
    }
    const { Status, Summary } = summaryRecord;
    logger.info(`[getSummaryStatus] Returning summary status for SummaryId=${SummaryId}: ${Status}`);
    if (Status === "Success" || Status === "Error") {
      return res.status(200).json({ Status, Summary: Summary || "", Error: "" });
    }
    // A summary whose worker died mid-run would otherwise poll as Pending forever.
    if (Status === "Pending" && Date.now() - new Date(summaryRecord.createdAt).getTime() > pendingTtlMs()) {
      return res.status(200).json({ Status: "Error", Summary: "", Error: "Summary generation timed out" });
    }
    return res.status(200).json({ Status });
  } catch (err) {
    logger.error(`[getSummaryStatus] Error: ${err.message}`, { error: err });
    return res.status(500).json({ Status: "Error", Error: "Failed to retrieve summary status", Summary: "" });
  }
}


/* ------------------- End of Updated Endpoints --------------------- */

module.exports = router;