/**
 * File: UFAIChatHandler.c
 * Description: Service class for managing AI Chat interactions
 */

/**
 * Template version of AI Chat Handler for typed responses
 * Requires JSON schema to properly parse responses into objects
 */
class UAIChatHandler<Class T> extends UAIChatHandlerBase 
{
	protected string m_JsonSchema;
	
	/**
	 * Constructor for UAIChatHandler with existing chat ID
	 * @param chatId Existing chat ID to connect to
	 * @param obj Instance to receive callbacks
	 * @param funcName Function name to call on response
	 * @param jsonSchema JSON schema for parsing responses (only required for server-side creation)
	 */
	void UAIChatHandler(string chatId, Class obj, string funcName, string jsonSchema = "")
	{
		if (chatId != "") {
			UFLog.Debug("[UAIChatHandler<T>] Created with existing ChatId: " + chatId);
		}
		m_ChatId = chatId;
		m_JsonSchema = jsonSchema;
		m_obj = new UFWeakRef(obj);
		m_funcName = funcName;
	}

	/**
	 * Create a new chat session with typed responses.
	 * Static factory instead of a second constructor: Enforce binds construction
	 * calls to the first-declared constructor, so a same-named create-constructor
	 * is unreachable (engine quirk - see dayz-modding-tool KB quirk #75).
	 * @param systemMessage Initial system prompt for the AI
	 * @param obj Instance to receive callbacks
	 * @param funcName Function name to call on response
	 * @param jsonSchema JSON schema for parsing responses (required)
	 * @param model Optional AI model to use
	 * @param maxHistory Optional maximum history to keep
	 * @param allowedPlayers Optional GUIDs/SteamID64s allowed to access this chat (NULL/empty = public)
	 * @param mod Optional owning mod name, enables per-mod data purge on the server
	 * @return Handler for the new chat; creation is async, messages sent before it completes are queued
	 */
	static UAIChatHandler<T> CreateNew(string systemMessage, Class obj, string funcName, string jsonSchema, string model = "", int maxHistory = -1, array<string> allowedPlayers = NULL, string mod = "")
	{
		UAIChatHandler<T> handler = new UAIChatHandler<T>("", obj, funcName, jsonSchema);
		handler.BeginCreate(systemMessage, jsonSchema, model, maxHistory, allowedPlayers, mod);
		return handler;
	}

	/**
	 * Kick off async chat creation on the server (used by CreateNew)
	 */
	protected void BeginCreate(string systemMessage, string jsonSchema, string model, int maxHistory, array<string> allowedPlayers, string mod)
	{
		UFLog.Debug("[UAIChatHandler<T>] Creating new chat session, Model: " + model + ", MaxHistory: " + maxHistory);

		if (jsonSchema == "") {
			Error("[UF] [UAIChatHandler] JSON schema is required for typed responses");
			return;
		}

		m_IsCreating = true;

		UFLog.Debug("[UAIChatHandler<T>] Calling Create endpoint, SchemaLen: " + jsonSchema.Length().ToString());
		// Create the chat with JSON response format
		m_LastCallId = UF().AI().Create(systemMessage, "JSON", jsonSchema, model, maxHistory, new UFCallback<UAIChatCreateResponse>(this, "OnChatCreated"), "", allowedPlayers, mod);
		m_CreateCid = m_LastCallId;
		if (m_LastCallId == -1) m_IsCreating = false; // the request never started; stay sendable (callers get -1 / "no chat ID")
		UFLog.Debug("[UAIChatHandler<T>] Create request sent, CID: " + m_LastCallId);
	}
	
	/**
	 * Send a message and process the typed response
	 * @param message Message content to send
	 * @param context Optional context information
	 * @return Call ID or -1 on error
	 */
	override int SendMessage(string message, array<autoptr UAIChatContext> context = NULL)
	{
		if (m_ChatId == "") {
			if (IsCreating()) {
				// Chat is being created, queue the message
				UFLog.Debug("[UAIChatHandler] Chat is being created, queuing message: " + message);
				QueueMessage(message, context);
				return 0;
			} else {
				Error("[UF] [UAIChatHandler] Cannot send message, no chat ID set");
				return -1;
			}
		}
		
		// Check if we need to queue this message
		if (QueueMessageIfNeeded(message, context)) {
			return 0; // Return dummy call ID for queued message
		}
		
		// Send the message immediately
		m_LastCallId = UF().AI().Send(m_ChatId, message, new UFAIMessageCallback<T>(this, "OnMessageResponse"), context);
		m_SendCid = m_LastCallId;
		
		// Start polling timer for this message
		if (m_PollingEnabled) {
			m_PendingMessageStartTime = g_Game.GetTime() / 1000;
		}
		
		return m_LastCallId;
	}
	
	/**
	 * Process message response callback
	 * @param status Response status code
	 * @param response The response object
	 * @param cid The call ID
	 */
	override void OnMessageResponse(int cid, int status, string oid, UAIChatMessageResponse response)
	{
		m_SendCid = -1;
		UFLog.Debug("[UAIChatHandler<T>] OnMessageResponse - Status: " + status + ", ChatId: " + m_ChatId);
		
		if (status != UF_SUCCESS) {
			UFLog.Err("[UF] [UAIChatHandler] Message response error" + ": " + "Status: " + status);
			g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, T>(cid, status, m_ChatId, null));
				
			// Move to the next message in queue if this one failed
			m_PendingMessageId = "";
			m_PendingMessageRetries = 0;
			ProcessMessageQueue();
			return;
		}
		
		int ufStatus = UF_SUCCESS;
		if (response && response.Status) {
			switch (response.Status) {
				case "NotFound":
					ufStatus = UF_NOTFOUND;
					break;
				case "Error":
					ufStatus = UF_ERROR;
					break;
				case "Pending":
					ufStatus = UF_AI_PENDING;
					break;
				case "Wait":
					ufStatus = UF_AI_PROCESSING;
					break;
				case "Invalid":
					ufStatus = UF_CLIENTERROR;
					break;
				case "Timeout":
					ufStatus = UF_TIMEOUT;
					break;
			}
		}
		
		if (response && response.Status == "Success") {
			string jsonMessage = response.GetMessage();
			UFLog.Debug("[UAIChatHandler<T>] Response Success - Parsing JSON, Length: " + jsonMessage.Length().ToString());
			T typedResponse;
			
			// Parse JSON to the typed object
			if (jsonMessage != "") {
				string error;
				JsonSerializer js = new JsonSerializer();
				bool success = js.ReadFromString(typedResponse, jsonMessage, error);
				
				if (!success || error != "") {
					UFLog.Err("[UF] [UAIChatHandler] Failed to parse JSON response" + ": " + error);
					UFLog.Debug("[UAIChatHandler<T>] JSON Parse Error: " + error + ", Raw: " + jsonMessage.Substring(0, Math.Min(200, jsonMessage.Length())));
					g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, T>(cid, UF_JSONERROR, m_ChatId, null));
					
					// Move to the next message even if parsing failed
					m_PendingMessageId = "";
					m_PendingMessageRetries = 0;
					ProcessMessageQueue();
					return;
				}
				UFLog.Debug("[UAIChatHandler<T>] JSON parsed successfully");
			}
			
			// Message completed successfully
			m_PendingMessageId = "";
			m_PendingMessageRetries = 0;
			
			UFLog.Debug("[UAIChatHandler<T>] Calling user callback: " + m_funcName);
			// Call the callback with the parsed object
			g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, T>(cid, ufStatus, m_ChatId, typedResponse));
				
			// Process next message in queue
			ProcessMessageQueue();
		} else if (response && response.Status == "Pending" && m_PollingEnabled) {
			// Start polling for a pending message
			UFLog.Debug("[UAIChatHandler<T>] Response Pending - Starting poll, MessageId: " + response.MessageId);
			m_PendingMessageId = response.MessageId;
			m_PendingSendCid = cid;
			m_PendingMessageStartTime = g_Game.GetTime() / 1000;
			m_PendingMessageRetries = 0;
			EnsurePollingStarted();
		} else {
			// Status is Error or other, just pass along the status
			g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, T>(cid, ufStatus, m_ChatId, null));
				
			// Move to the next message in queue
			m_PendingMessageId = "";
			m_PendingMessageRetries = 0;
			ProcessMessageQueue();
		}
	}
}

/**
 * String version of AI Chat Handler for simpler text responses
 * Does not require JSON schema
 */
class UStringAIChatHandler extends UAIChatHandlerBase
{
	/**
	 * Constructor for UStringAIChatHandler with existing chat ID
	 * @param chatId Existing chat ID to connect to
	 * @param obj Instance to receive callbacks
	 * @param funcName Function name to call on response
	 */
	void UStringAIChatHandler(string chatId, Class obj, string funcName)
	{
		if (chatId != "") {
			UFLog.Debug("[UStringAIChatHandler] Created with existing ChatId: " + chatId);
		}
		m_ChatId = chatId;
		m_obj = new UFWeakRef(obj);
		m_funcName = funcName;
	}

	/**
	 * Create a new chat session with string responses.
	 * Static factory instead of a second constructor: Enforce binds construction
	 * calls to the first-declared constructor, so a same-named create-constructor
	 * is unreachable (engine quirk - see dayz-modding-tool KB quirk #75).
	 * @param systemMessage Initial system prompt for the AI
	 * @param obj Instance to receive callbacks
	 * @param funcName Function name to call on response
	 * @param model Optional AI model to use
	 * @param maxHistory Optional maximum history to keep
	 * @param allowedPlayers Optional GUIDs/SteamID64s allowed to access this chat (NULL/empty = public)
	 * @param mod Optional owning mod name, enables per-mod data purge on the server
	 * @return Handler for the new chat; creation is async, messages sent before it completes are queued
	 */
	static UStringAIChatHandler CreateNew(string systemMessage, Class obj, string funcName, string model = "", int maxHistory = -1, array<string> allowedPlayers = NULL, string mod = "")
	{
		UStringAIChatHandler handler = new UStringAIChatHandler("", obj, funcName);
		handler.BeginCreate(systemMessage, model, maxHistory, allowedPlayers, mod);
		return handler;
	}

	/**
	 * Kick off async chat creation on the server (used by CreateNew)
	 */
	protected void BeginCreate(string systemMessage, string model, int maxHistory, array<string> allowedPlayers, string mod)
	{
		UFLog.Debug("[UStringAIChatHandler] Creating new chat session, Model: " + model + ", MaxHistory: " + maxHistory);
		m_IsCreating = true;

		UFLog.Debug("[UStringAIChatHandler] Calling Create endpoint");
		// Create the chat with string response format.
		// UFCallback<UAIChatCreateResponse>, not <StatusObject>: OnChatCreated reads
		// response.ChatId, which a StatusObject deserialization would drop.
		m_LastCallId = UF().AI().Create(systemMessage, "string", "", model, maxHistory, new UFCallback<UAIChatCreateResponse>(this, "OnChatCreated"), "", allowedPlayers, mod);
		m_CreateCid = m_LastCallId;
		if (m_LastCallId == -1) m_IsCreating = false; // the request never started; stay sendable (callers get -1 / "no chat ID")
		UFLog.Debug("[UStringAIChatHandler] Create request sent, CID: " + m_LastCallId);
	}
	
	/**
	 * Send a message and process the string response
	 * @param message Message content to send
	 * @param context Optional context information
	 * @return Call ID or -1 on error
	 */
	override int SendMessage(string message, array<autoptr UAIChatContext> context = NULL)
	{
		if (m_ChatId == "") {
			if (IsCreating()) {
				// Chat is being created, queue the message
				UFLog.Debug("[UStringAIChatHandler] Chat is being created, queuing message: " + message);
				QueueMessage(message, context);
				return 0;
			} else {
				Error("[UF] [UStringAIChatHandler] Cannot send message, no chat ID set");
				return -1;
			}
		}
		
		// Check if we need to queue this message
		if (QueueMessageIfNeeded(message, context)) {
			return 0; // Return dummy call ID for queued message
		}
		
		// Send the message immediately
		m_LastCallId = UF().AI().Send(m_ChatId, message, new UFAIMessageCallback<string>(this, "OnMessageResponse"), context);
		m_SendCid = m_LastCallId;
		
		// Start polling timer for this message
		if (m_PollingEnabled) {
			m_PendingMessageStartTime = g_Game.GetTime() / 1000;
		}
		
		return m_LastCallId;
	}
	
	/**
	 * Process message response callback
	 * @param status Response status code
	 * @param response The response object
	 */
	override void OnMessageResponse(int cid, int status, string oid, UAIChatMessageResponse response)
	{
		m_SendCid = -1;
		UFLog.Debug("[UStringAIChatHandler] OnMessageResponse - Status: " + status + ", ChatId: " + m_ChatId);
		
		if (status != UF_SUCCESS) {
			UFLog.Err("[UF] [UStringAIChatHandler] Message response error" + ": " + "Status: " + status);
			g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, string>(cid, status, m_ChatId, ""));
				
			// Move to the next message in queue if this one failed
			m_PendingMessageId = "";
			m_PendingMessageRetries = 0;
			ProcessMessageQueue();
			return;
		}
		
		int ufStatus = UF_SUCCESS;
		if (response && response.Status) {
			switch (response.Status) {
				case "NotFound":
					ufStatus = UF_NOTFOUND;
					break;
				case "Error":
					ufStatus = UF_ERROR;
					break;
				case "Pending":
					ufStatus = UF_AI_PENDING;
					break;
				case "Wait":
					ufStatus = UF_AI_PROCESSING;
					break;
				case "Invalid":
					ufStatus = UF_CLIENTERROR;
					break;
				case "Timeout":
					ufStatus = UF_TIMEOUT;
					break;
			}
		}
		
		if (response && response.Status == "Pending" && m_PollingEnabled) {
			// Start polling for a pending message
			UFLog.Debug("[UStringAIChatHandler] Response Pending - Starting poll, MessageId: " + response.MessageId);
			m_PendingMessageId = response.MessageId;
			m_PendingSendCid = cid;
			m_PendingMessageStartTime = g_Game.GetTime() / 1000;
			m_PendingMessageRetries = 0;
			EnsurePollingStarted();
			return;
		}
		
		// Message completed successfully or failed with an error
		if (response) {
			UFLog.Debug("[UStringAIChatHandler] Response Status: " + response.Status + ", MsgLen: " + response.GetMessage().Length().ToString());
		}
		m_PendingMessageId = "";
		m_PendingMessageRetries = 0;
		
		if (response && response.Status == "Success"){
			UFLog.Debug("[UStringAIChatHandler] Success - Calling user callback: " + m_funcName);
		// Pass the status and message string to the callback
			g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, string>(cid, ufStatus, m_ChatId, response.GetMessage() ));
		} else {
			// Non-success status (Error/Timeout/Invalid/NotFound/Wait) or missing response:
			// still notify the caller with the computed ufStatus so it never hangs waiting
			// for a callback. Mirrors the typed UAIChatHandler<T> handler's else branch.
			g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, string>(cid, ufStatus, m_ChatId, ""));
		}
		// Process next message in queue
		ProcessMessageQueue();
	}
}

/**
 * Base class for AI Chat Handler with common functionality
 */
class UAIChatHandlerBase extends Managed
{
	protected string m_ChatId;
	protected autoptr UFWeakRef m_obj; // see UFWeakRef in objectcallback.c
	protected string m_funcName;
	protected int m_LastCallId = -1;
	protected string m_PendingMessageId;
	protected string m_PendingSummaryId;
	protected bool m_PollingEnabled = true; // Send always answers "Pending": with polling off no reply ever reached the caller unless SetPolling(true) was called
	protected int m_PollingFrequency = 1;
	protected bool m_IsCreating = false;
	protected string m_CreateCallbackFunc;
	protected bool m_IsPollingActive = false;
	protected int m_PendingMessageStartTime = 0;
	protected int m_PendingSummaryStartTime = 0;
	protected int m_PendingMessageRetries = 0;
	protected int m_PendingSummaryRetries = 0;
	protected int m_StatusCheckCid = -1;  // in-flight MessageStatus request, -1 when none
	protected int m_SummaryCheckCid = -1; // in-flight SummaryStatus request, -1 when none
	protected int m_CreateCid = -1;       // in-flight Create request, -1 when none
	protected int m_SendCid = -1;         // in-flight Send request (its reply sets m_PendingMessageId), -1 when none
	protected int m_PendingSendCid = -1;  // Send cid of the message being polled: its reply/timeout reports this, not the poll's cid
	
	// Message queue system
	protected autoptr array<autoptr UAIChatQueuedMessage> m_MessageQueue;
	protected bool m_IsProcessingQueue = false;
	
	/**
	* True while a Create request is genuinely in flight. A create whose callback was dropped
	* (cancelled at mission teardown) used to leave m_IsCreating true forever: nothing was ever
	* sent again and the queue grew without bound.
	*/
	protected bool IsCreating()
	{
		if (m_IsCreating && m_CreateCid != -1 && !UF().IsCallPending(m_CreateCid)) {
			UFLog.Debug("[UAIChatHandlerBase] Create call " + m_CreateCid + " is no longer pending - clearing stuck creating state");
			m_IsCreating = false;
			m_CreateCid = -1;
			ClearQueue(); // the chat will never exist: queued messages can never be sent (same as OnChatCreated's failure branch)
		}
		return m_IsCreating;
	}

	/**
	* Set polling configuration
	 * @param enabled Whether polling is enabled
	 * @param frequency How often to poll (in seconds)
	 */
	void SetPolling(bool enabled, int frequency = 1)
	{
		m_PollingEnabled = enabled;
		m_PollingFrequency = Math.Max(1, frequency);
		
		if (!m_PollingEnabled) {
			StopPolling();
		} else if ((m_PendingMessageId != "" || m_PendingSummaryId != "") && !m_IsPollingActive) {
			StartPolling();
		}
	}
	
	/**
	 * Directly queue a message (used for messages before chat is created)
	 */
	protected void QueueMessage(string message, array<autoptr UAIChatContext> context = NULL)
	{
		// Initialize queue if needed
		if (!m_MessageQueue) {
			m_MessageQueue = new array<autoptr UAIChatQueuedMessage>;
		}
		
		// Create and add queued message object
		UAIChatQueuedMessage queuedMsg = new UAIChatQueuedMessage(message, context);
		m_MessageQueue.Insert(queuedMsg);
	}
	
	/**
	 * Adds a message to the queue if there's already a pending message
	 * @param message Message to queue
	 * @param context Optional context for the message
	 * @return true if message was queued, false if sent immediately
	 */
	protected bool QueueMessageIfNeeded(string message, array<autoptr UAIChatContext> context = NULL)
	{
		// Initialize queue if needed
		if (!m_MessageQueue) {
			m_MessageQueue = new array<autoptr UAIChatQueuedMessage>;
		}
		
		// If we're busy with another message, queue this one.
		// NOTE: m_IsProcessingQueue is deliberately NOT part of this guard. It is set
		// true by ProcessMessageQueue() around the synchronous dequeue-then-SendMessage;
		// including it here re-queued the very message the drain was trying to send,
		// deadlocking the queue and pinning IsBusy() forever. m_PendingMessageId and
		// m_IsCreating (re-checked in ProcessMessageQueue before the send) are the real
		// busy signals.
		if (m_PendingMessageId != "" || IsCreating() || (m_SendCid != -1 && UF().IsCallPending(m_SendCid))) { // a Send whose reply is still in flight is busy too: the service answers a concurrent second send with 409
			UFLog.Debug("[UAIChatHandlerBase] Queuing message: " + message);
			
			// Create and add queued message object
			UAIChatQueuedMessage queuedMsg = new UAIChatQueuedMessage(message, context);
			m_MessageQueue.Insert(queuedMsg);
			
			return true; // Message was queued
		}
		
		return false; // No need to queue, can send immediately
	}
	
	/**
	 * Process the next message in queue if any
	 */
	protected void ProcessMessageQueue()
	{
		int queueCount = 0;
		if (m_MessageQueue) queueCount = m_MessageQueue.Count();
		UFLog.Debug("[UAIChatHandlerBase] ProcessMessageQueue - QueueCount: " + queueCount + ", IsCreating: " + m_IsCreating + ", PendingMsgId: " + m_PendingMessageId);
		// Skip if no queue or it's empty
		if (!m_MessageQueue || m_MessageQueue.Count() == 0) {
			m_IsProcessingQueue = false;
			UFLog.Debug("[UAIChatHandlerBase] ProcessMessageQueue - Queue empty, stopping processing");
			
			// Stop polling if no more pending operations
			if (m_PendingMessageId == "" && m_PendingSummaryId == "") {
				StopPolling();
			}
			return;
		}
		
		// Skip if we're still waiting for a response or chat is still being created
		if (m_PendingMessageId != "" || IsCreating() || (m_SendCid != -1 && UF().IsCallPending(m_SendCid))) { // a Send whose reply is still in flight is busy too: the service answers a concurrent second send with 409
			return;
		}
		
		m_IsProcessingQueue = true;

		// Send the next message. A synchronous failure (Send returned -1: empty text, OpenAI off) is reported to
		// the caller, who was told 0 ("queued"); OnMessageResponse then re-enters here for the rest of the queue.
		if (m_MessageQueue.Count() == 0) { // IsCreating() above may have self-healed and dropped the queue
			m_IsProcessingQueue = false;
			return;
		}
		UAIChatQueuedMessage nextMsg = m_MessageQueue[0];
		m_MessageQueue.RemoveOrdered(0);
		UFLog.Debug("[UAIChatHandlerBase] Processing queued message: " + nextMsg.message);
		if (SendMessage(nextMsg.message, nextMsg.context) == -1) {
			OnMessageResponse(0, UF_ERROR, m_ChatId, NULL);
		}
	}
	
	/**
	 * Make sure polling is started if needed but not already running
	 */
	protected void EnsurePollingStarted()
	{
		if (m_PollingEnabled && !m_IsPollingActive) {
			StartPolling();
		}
	}
	
	/**
	 * Start polling for pending operations
	 */
	protected void StartPolling()
	{
		if (!m_PollingEnabled || m_IsPollingActive) return;
		
		// Register with the cron system to poll periodically
		UFLog.Debug("[UAIChatHandlerBase] Starting polling with frequency: " + m_PollingFrequency);
		UF().Cron().runEndless(m_PollingFrequency, this, "PollPendingOperations", NULL);
		m_IsPollingActive = true;
	}
	
	/**
	 * Stop polling for pending operations
	 */
	protected void StopPolling()
	{
		if (!m_IsPollingActive) return;
		
		UFLog.Debug("[UAIChatHandlerBase] Stopping polling");
		if (g_UFramework) g_UFramework.Cron().Remove(this, "PollPendingOperations"); // may run from the destructor at shutdown
		m_IsPollingActive = false;
	}
	
	/**
	 * Poll for any pending operations
	 */
	void PollPendingOperations()
	{
		int queueCount = 0;
		if (m_MessageQueue) queueCount = m_MessageQueue.Count();
		UFLog.Debug("[UAIChatHandlerBase] PollPendingOperations - PendingMsgId: " + m_PendingMessageId + ", PendingSummaryId: " + m_PendingSummaryId + ", QueueCount: " + queueCount);
		// Check for messages that exceed the timeout limit
		int currentTime = g_Game.GetTime() / 1000;
		
		// Check pending message timeout
		if (m_PendingMessageId != "") {
			int messageElapsedTime = currentTime - m_PendingMessageStartTime;
			if (messageElapsedTime > UF_AI_CHAT_MAX_POLL_TIME) {
				// Message timed out
				UFLog.Err("[UF] [UAIChatHandlerBase] Message timed out after" + ": " + "" + messageElapsedTime + " seconds");
				
				// Drop the status check still in flight: its late reply would otherwise be applied to the NEXT message.
				if (m_StatusCheckCid != -1){ UF().RequestCallCancel(m_StatusCheckCid); m_StatusCheckCid = -1; }
				// Subclass OnMessageResponse: typed Param4, clears pending state, drains the queue.
				OnMessageResponse(m_PendingSendCid, UF_TIMEOUT, m_ChatId, NULL);
				return;
			}
			
			CheckPendingMessage();
		}
		
		// Check pending summary timeout
		if (m_PendingSummaryId != "") {
			int summaryElapsedTime = currentTime - m_PendingSummaryStartTime;
			if (summaryElapsedTime > UF_AI_CHAT_MAX_POLL_TIME) {
				// Summary timed out
				UFLog.Err("[UF] [UAIChatHandlerBase] Summary timed out after" + ": " + "" + summaryElapsedTime + " seconds");
				
				if (m_SummaryCheckCid != -1){ UF().RequestCallCancel(m_SummaryCheckCid); m_SummaryCheckCid = -1; } // drop the in-flight summary check
				// Treat as an error and move on
				m_PendingSummaryId = "";
				m_PendingSummaryRetries = 0;
				
				// Notify the callback of timeout
				g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, string>(m_LastCallId, UF_TIMEOUT, m_ChatId, "Summary operation timed out after " + summaryElapsedTime + " seconds"));
				return;
			}
			
			CheckPendingSummary();
		}
		
		// Stop polling if nothing left to check
		if (m_PendingMessageId == "" && m_PendingSummaryId == "" && (!m_MessageQueue || m_MessageQueue.Count() == 0)) {
			StopPolling();
		}
	}
	
	/**
	 * Check the status of a pending message
	 */
	protected void CheckPendingMessage()
	{
		if (m_PendingMessageId == "") return;
		// One status request at a time: a late reply to an older poll must not clear the next message's pending id.
		if (m_StatusCheckCid != -1 && UF().IsCallPending(m_StatusCheckCid)) return;

		UFLog.Debug("[UAIChatHandlerBase] CheckPendingMessage - MessageId: " + m_PendingMessageId + ", Elapsed: " + ((g_Game.GetTime() / 1000) - m_PendingMessageStartTime) + "s");
		m_LastCallId = UF().AI().MessageStatus(m_PendingMessageId, new UFCallback<UAIChatMessageResponse>(this, "OnMessageStatusUpdate"));
		m_StatusCheckCid = m_LastCallId;
	}
	
	/**
	 * Setup notification for when chat is created 
	 * @param callbackFunc Function to call on chat creation completion
	 */
	void NotifyOnCreated(string callbackFunc = "")
	{
		m_CreateCallbackFunc = callbackFunc;
	}
	
	/**
	 * Check message status update
	 * @param status The status code
	 * @param response The status response
	 */
	void OnMessageStatusUpdate(int cid, int status, string oid, UAIChatMessageResponse response)
	{
		if (cid != m_StatusCheckCid) return; // stale or superseded reply (after Cancel/Reset/timeout) must not complete the current message
		m_StatusCheckCid = -1;
		UFLog.Debug("[UAIChatHandlerBase] OnMessageStatusUpdate - Status: " + status + ", PendingId: " + m_PendingMessageId + ", Retries: " + m_PendingMessageRetries);
		
		if (status != UF_SUCCESS) {
			UFLog.Err("[UF] [UAIChatHandlerBase] Message status error" + ": " + "Status: " + status);
			
			// Increment retry counter
			m_PendingMessageRetries++;
			UFLog.Debug("[UAIChatHandlerBase] Status check failed, retry: " + m_PendingMessageRetries + "/" + UF_AI_CHAT_MAX_RETRIES);
			
			// If we've reached the retry limit, fail the message
			if (m_PendingMessageRetries >= UF_AI_CHAT_MAX_RETRIES) {
				UFLog.Err("[UF] [UAIChatHandlerBase] Message status check failed after" + ": " + "" + m_PendingMessageRetries + " retries");
				
				// The subclass OnMessageResponse dispatches with its own Param4<...,T>, clears the pending
				// state and drains the queue (a string Param4 never matched a typed handler's callback).
				OnMessageResponse(m_PendingSendCid, UF_ERROR, m_ChatId, NULL);
			}
			
			return;
		}
		
		// Reset retry counter on successful status check
		m_PendingMessageRetries = 0;
		
		if (response.Status != "Pending") {
			// Message processing finished
			string oldMessageId = m_PendingMessageId;
			m_PendingMessageId = "";
			
			// Forward the final status to the message handler
			int replyCid = cid; // explicit CheckMessageStatus with nothing polled: its own cid
			if (oldMessageId != "") replyCid = m_PendingSendCid;
			OnMessageResponse(replyCid, status, oldMessageId, response);
		}
	}
	
	/**
	 * Check the status of a pending summary
	 */
	int CheckPendingSummary()
	{
		if (m_PendingSummaryId == "") return -1;
		if (m_SummaryCheckCid != -1 && UF().IsCallPending(m_SummaryCheckCid)) return m_SummaryCheckCid; // one status request at a time

		m_LastCallId = UF().AI().SummaryStatus(m_PendingSummaryId, new UFCallback<UAIChatSummaryResponse>(this, "OnSummaryStatusUpdate"));
		m_SummaryCheckCid = m_LastCallId;
		return m_LastCallId;
	}
	
	/**
	 * Handle summary status update
	 * @param status The status code
	 * @param response The summary response
	 */
	void OnSummaryStatusUpdate(int cid, int status, string oid, UAIChatSummaryResponse response)
	{
		if (cid != m_SummaryCheckCid) return; // stale or superseded reply must not complete the current summary
		m_SummaryCheckCid = -1;
		if (status != UF_SUCCESS) {
			UFLog.Err("[UF] [UAIChatHandlerBase] Summary status error" + ": " + "Status: " + status);
			
			// Increment retry counter
			m_PendingSummaryRetries++;
			
			// If we've reached the retry limit, fail the summary
			if (m_PendingSummaryRetries >= UF_AI_CHAT_MAX_RETRIES) {
				UFLog.Err("[UF] [UAIChatHandlerBase] Summary status check failed after" + ": " + "" + m_PendingSummaryRetries + " retries");
				
				// Clear pending state and move on
				m_PendingSummaryId = "";

				// Notify the callback of network error (reset the retry counter AFTER the message is built)
				g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, string>(m_LastCallId, UF_ERROR, m_ChatId, "Network error after " + m_PendingSummaryRetries + " retries"));
				m_PendingSummaryRetries = 0;
			}
			
			return;
		}
		
		// Reset retry counter on successful status check
		m_PendingSummaryRetries = 0;
		
		if (response.Status != "Pending") {
			// Summary generation finished
			m_PendingSummaryId = "";
			
			// If no other pending operations, stop polling
			if (m_PendingMessageId == "" && (!m_MessageQueue || m_MessageQueue.Count() == 0)) {
				StopPolling();
			}
			
			int ufStatus = UF_SUCCESS;
			if (response.Status) {
				switch (response.Status) {
					case "Error":
						ufStatus = UF_ERROR;
						break;
					case "Invalid":
						ufStatus = UF_CLIENTERROR;
						break;
				}
			}
			
			// Call back with the summary
			// ponytail: summaries go out as a string Param4, which only matches UStringAIChatHandler callbacks;
			// a typed UAIChatHandler<T> must pass its own callback to Summarize().
			g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, string>(m_LastCallId, ufStatus, m_ChatId, response.GetSummary()));
		}
	}
	
	/**
	 * Explicitly check a specific message status
	 * @param messageId The message ID to check
	 * @return Call ID or -1 on error
	 */
	int CheckMessageStatus(string messageId)
	{
		if (messageId == "") {
			Error("[UF] [UAIChatHandlerBase] Cannot check message status, no message ID provided");
			return -1;
		}
		
		if (m_PendingMessageId != "" && messageId != m_PendingMessageId) {
			Error("[UF] [UAIChatHandlerBase] Cannot check message " + messageId + " while " + m_PendingMessageId + " is pending");
			return -1;
		}
		m_LastCallId = UF().AI().MessageStatus(messageId, new UFCallback<UAIChatMessageResponse>(this, "OnMessageStatusUpdate"));
		m_StatusCheckCid = m_LastCallId;
		return m_LastCallId;
	}
	
	/**
	 * Explicitly check a specific summary status
	 * @param summaryId The summary ID to check
	 * @return Call ID or -1 on error
	 */
	int CheckSummaryStatus(string summaryId)
	{
		if (summaryId == "") {
			Error("[UF] [UAIChatHandlerBase] Cannot check summary status, no summary ID provided");
			return -1;
		}
		
		m_LastCallId = UF().AI().SummaryStatus(summaryId, new UFCallback<UAIChatSummaryResponse>(this, "OnSummaryStatusUpdate"));
		m_SummaryCheckCid = m_LastCallId;
		return m_LastCallId;
	}
	
	/**
	 * Handle chat creation callback
	 * @param status Response status code
	 * @param response The response object
	 */
	// Internal callbacks use the framework's 4-arg (cid, status, oid, data) dispatch; the old
	// 2-arg signatures never matched, so none of these handlers ever fired.
	void OnChatCreated(int cid, int status, string oid, UAIChatCreateResponse response)
	{
		UFLog.Debug("[UAIChatHandlerBase] OnChatCreated - Status: " + status);
		m_IsCreating = false;

		if (status != UF_SUCCESS || !response || response.Status != "Success") {
			UFLog.Err("[UF] [UAIChatHandlerBase] Failed to create chat" + ": " + "Status: " + status);
			if (response) UFLog.Debug("[UAIChatHandlerBase] Chat creation failed - ResponseStatus: " + response.Status + ", Error: " + response.Error);
			
			// Clear all queued messages since the chat creation failed
			if (m_MessageQueue) {
				int dropped = m_MessageQueue.Count();
				UFLog.Debug("[UAIChatHandlerBase] Failing " + dropped + " queued messages due to creation failure");
				m_MessageQueue.Clear();
				int failStatus = status;
				if (failStatus == UF_SUCCESS) failStatus = UF_ERROR; // 200 with a non-Success body
				for (int i = 0; i < dropped; i++) {
					OnMessageResponse(0, failStatus, m_ChatId, NULL); // subclass dispatch with its typed Param4; queued callers got 0 from SendMessage
				}
			}
			
			// Notify client about creation failure if callback is set
			if (m_CreateCallbackFunc != "") {
				g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_CreateCallbackFunc, NULL, new Param4<int, int, string, bool>(m_LastCallId, status, "", false));
			}
			return;
		}
		
		// Store the chat ID for future operations
		m_ChatId = response.ChatId;
		UFLog.Debug("[UAIChatHandlerBase] Chat created with ID: " + m_ChatId);
		
		// Notify client about creation success if callback is set
		if (m_CreateCallbackFunc != "") {
			g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_CreateCallbackFunc, NULL, new Param4<int, int, string, bool>(m_LastCallId, UF_SUCCESS, m_ChatId, true));
		}
		
		// Process any messages that were queued before the chat was created
		if (m_MessageQueue && m_MessageQueue.Count() > 0) {
			ProcessMessageQueue();
		}
	}
	
	/**
	 * Send a message in this chat
	 * Must be implemented by derived classes
	 * @param message Message content to send
	 * @param context Optional context information
	 * @return Call ID or -1 on error
	 */
	int SendMessage(string message, array<autoptr UAIChatContext> context = NULL)
	{
		Error("[UF] [UAIChatHandlerBase] SendMessage not implemented in base class");
		return -1;
	}
	
	/**
	 * Reset the chat (clear history)
	 * @return Call ID or -1 on error
	 */
	int Reset()
	{
		if (m_ChatId == "") {
			Error("[UF] [UAIChatHandlerBase] Cannot reset, no chat ID set");
			return -1;
		}
		
		// Clear any pending messages and state
		if (m_MessageQueue) {
			m_MessageQueue.Clear();
		}
		
		m_PendingMessageId = "";
		m_PendingSummaryId = "";
		m_IsProcessingQueue = false;
		m_StatusCheckCid = -1;  // their late replies are dropped by the cid check
		m_SummaryCheckCid = -1;
		
		StopPolling();
		
		m_LastCallId = UF().AI().Reset(m_ChatId);
		return m_LastCallId;
	}
	
	/**
	 * Replace the allowed players list for this chat (server only).
	 * Accepts DayZ GUIDs or SteamID64s - the service normalizes SteamIDs to GUIDs.
	 * An empty array makes the chat public.
	 * @return Call ID or -1 on error
	 */
	int SetAccess(array<string> allowedPlayers)
	{
		if (m_ChatId == "") {
			Error("[UF] [UAIChatHandlerBase] Cannot set access, no chat ID set");
			return -1;
		}

		m_LastCallId = UF().AI().SetAccess(m_ChatId, allowedPlayers);
		return m_LastCallId;
	}

	/**
	 * Delete the chat entirely
	 * @return Call ID or -1 on error
	 */
	int Delete()
	{
		if (m_ChatId == "") {
			Error("[UF] [UAIChatHandlerBase] Cannot delete, no chat ID set");
			return -1;
		}
		
		// Clear any pending messages and state
		if (m_MessageQueue) {
			m_MessageQueue.Clear();
		}
		
		m_PendingMessageId = "";
		m_PendingSummaryId = "";
		m_IsProcessingQueue = false;
		m_StatusCheckCid = -1;  // their late replies are dropped by the cid check
		m_SummaryCheckCid = -1;
		
		StopPolling();
		
		m_LastCallId = UF().AI().Delete(m_ChatId);
		return m_LastCallId;
	}
	
	/**
	 * Generate a summary of the chat
	 * @return Call ID or -1 on error
	 */
	int Summarize(UFCallbackBase callback = NULL)
	{
		if (m_ChatId == "") {
			Error("[UF] [UAIChatHandlerBase] Cannot summarize, no chat ID set");
			return -1;
		}
		
		if (callback) {
			// External callback provided, just pass it through
			m_LastCallId = UF().AI().Summarize(m_ChatId, callback);
		} else {
			// Use internal callback and polling
			m_LastCallId = UF().AI().Summarize(m_ChatId, new UFCallback<UAIChatSummaryResponse>(this, "OnSummarizeResponse"));
		}
		
		return m_LastCallId;
	}
	
	/**
	 * Process summarize response
	 */
	void OnSummarizeResponse(int cid, int status, string oid, UAIChatSummaryResponse response)
	{
		if (status != UF_SUCCESS) {
			UFLog.Err("[UF] [UAIChatHandlerBase] Summarize error" + ": " + "Status: " + status);
			g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, string>(m_LastCallId, status, m_ChatId, ""));
			return;
		}
		
		int ufStatus = UF_SUCCESS;
		if (response && response.Status) {
			switch (response.Status) {
				case "Error":
					ufStatus = UF_ERROR;
					break;
				case "Pending":
					ufStatus = UF_AI_PENDING;
					break;
				case "Wait":
					ufStatus = UF_AI_PROCESSING;
					break;
				case "Invalid":
					ufStatus = UF_CLIENTERROR;
					break;
				case "Timeout":
					ufStatus = UF_TIMEOUT;
					break;
			}
		}
		
		if (response && response.Status == "Pending" && m_PollingEnabled) {
			// Store the summary ID and start polling
			m_PendingSummaryId = response.SummaryId;
			m_PendingSummaryStartTime = g_Game.GetTime() / 1000;
			m_PendingSummaryRetries = 0;
			EnsurePollingStarted();
		} else if (response && response.Status == "Success") {
			// Success or error, just pass it through
			g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, string>(m_LastCallId, ufStatus, m_ChatId, response.GetSummary()));
		} else {
			// Pending with polling off, or an error status: still tell the caller instead of going silent
			g_Game.GameScript.CallFunctionParams(m_obj.Get(), m_funcName, NULL, new Param4<int, int, string, string>(m_LastCallId, ufStatus, m_ChatId, ""));
		}
	}
	
	/**
	 * Get the chat history
	 * @return Call ID or -1 on error
	 */
	int GetHistory(UFCallbackBase callback)
	{
		if (m_ChatId == "") {
			Error("[UF] [UAIChatHandlerBase] Cannot get history, no chat ID set");
			return -1;
		}
		
		m_LastCallId = UF().AI().Read(m_ChatId, callback);
		return m_LastCallId;
	}
	
	/**
	 * Get the chat ID
	 * @return The chat ID
	 */
	string GetChatId()
	{
		return m_ChatId;
	}
	
	/**
	 * Get the number of messages in the queue
	 * @return Number of messages waiting to be sent
	 */
	int GetQueueCount()
	{
		if (!m_MessageQueue) {
			return 0;
		}
		return m_MessageQueue.Count();
	}
	
	/**
	 * Cancel the last call and stop polling
	 */
	void Cancel()
	{
		if (g_UFramework) { // may run at shutdown after the singleton is gone; RequestCallCancel ignores -1 and finished calls
			g_UFramework.RequestCallCancel(m_LastCallId);
			g_UFramework.RequestCallCancel(m_SendCid);        // m_LastCallId may since have been overwritten (SetAccess/Summarize/GetHistory)
			g_UFramework.RequestCallCancel(m_StatusCheckCid); // ...or by the summary check of the same poll tick
			g_UFramework.RequestCallCancel(m_SummaryCheckCid);
		}
		m_LastCallId = -1;
		// Abandon the in-flight work like Reset() does: a pending id left set queued every later SendMessage forever.
		m_PendingMessageId = "";
		m_PendingSummaryId = "";
		m_SendCid = -1;
		m_StatusCheckCid = -1;
		m_SummaryCheckCid = -1;
		ClearQueue(); // queued messages belong to the cancelled conversation (Reset() drops them too)

		StopPolling();
	}
	
	/**
	 * Clear the message queue without sending any messages
	 */
	void ClearQueue()
	{
		if (m_MessageQueue) {
			m_MessageQueue.Clear();
		}
		m_IsProcessingQueue = false;
	}
	
	/**
	 * Check if this chat is currently busy with an async operation
	 * @return True if busy, false otherwise
	 */
	bool IsBusy()
	{
		return IsCreating() || (m_SendCid != -1 && UF().IsCallPending(m_SendCid)) || m_PendingMessageId != "" || m_PendingSummaryId != "" || m_IsProcessingQueue || (m_MessageQueue && m_MessageQueue.Count() > 0);
	}
	
	/**
	 * Abstract message response handler
	 * Must be implemented by derived classes
	 * @param status Response status code
	 * @param response The response object 
	 * @param cid The call ID
	 */
	void OnMessageResponse(int cid, int status, string oid, UAIChatMessageResponse response)
	{
		// To be implemented by derived classes
	}
	
	/**
	 * Destructor to clean up
	 */
	void ~UAIChatHandlerBase()
	{
		// Clear pending states
		m_PendingMessageId = "";
		m_PendingSummaryId = "";
		
		// Stop all polling
		StopPolling();
		
		// Cancel any pending requests
		if (g_UFramework) { // may run at shutdown after the singleton is gone; RequestCallCancel ignores -1 and finished calls
			g_UFramework.RequestCallCancel(m_LastCallId);
			g_UFramework.RequestCallCancel(m_SendCid);        // m_LastCallId may since have been overwritten (SetAccess/Summarize/GetHistory)
			g_UFramework.RequestCallCancel(m_StatusCheckCid); // ...or by the summary check of the same poll tick
			g_UFramework.RequestCallCancel(m_SummaryCheckCid);
		}
		m_LastCallId = -1;
		
		// Clear the message queue
		if (m_MessageQueue) {
			m_MessageQueue.Clear();
			m_MessageQueue = NULL;
		}
	}
}

/**
 * Callback class for AI chat message responses
 */
class UFAIMessageCallback<Class T> extends UFCallbackBase
{
	
	
	override void OnSuccess(string jsonData, int cid)
	{
		autoptr UAIChatMessageResponse response;
		string error;
		
		JsonSerializer js = new JsonSerializer();
		bool success = js.ReadFromString(response, jsonData, error);
		int rstatus = UF_JSONERROR;
		if (!success || error != "") {
			UFLog.Err("[UF] [UFAIMessageCallback] Failed to parse response" + ": " + error);
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, UAIChatMessageResponse>(cid, UF_JSONERROR, OID, null));
			return;
		}
			rstatus = UF_SUCCESS;
			StatusObject sobj;
			if (Class.CastTo(sobj, response)){
				switch (sobj.Status) {
					case "NotFound":
						rstatus = UF_NOTFOUND;
						break;
					case "Empty":
						rstatus = UF_EMPTY;
						break;
					case "Error":
						rstatus = UF_ERROR;
						break;
					case "NoPerms":
						rstatus = UF_UNAUTHORIZED;
						break;
					case "NoAuth":
						rstatus = UF_UNAUTHORIZED;
						break;
					case "InvalidAuth":
						rstatus = UF_UNAUTHORIZED;
						break;
					case "NotSetup":
						rstatus = UF_NOTSETUP;
						break;
				}
			}
		
		g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, UAIChatMessageResponse>(cid, rstatus, response.GetMessageId(), response));
	}
	
	override void OnError(int errorCode, int cid)
	{
		UFLog.Err("[UF] [UFAIMessageCallback] Error" + ": " + "Code: " + errorCode);
		g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, UAIChatMessageResponse>(cid, errorCode, OID, null));
	}
} 