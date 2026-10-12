// ============ TEMPLATED CALLBACKS ============

class UAIChatAgentCreateCB<Class T> extends UFCallbackBase {

    void UAIChatAgentCreateCB(Class instance, string function, string oid = ""){
        // instance is stored in parent's Instance field
    }
    
    protected UAIChatAgent<T> GetAgent(){
        UAIChatAgent<T> agent;
        Class.CastTo(agent, GetInstance());
        return agent;
    }

    override void OnSuccess(string jsonData, int cid){
        UAIChatAgent<T> agent = GetAgent();
        if (!agent) return;
        autoptr UAIChatCreateResponse resp = new UAIChatCreateResponse;
        string error;
        JsonSerializer js = new JsonSerializer();
        if (js.ReadFromString(resp, jsonData, error) && resp.ChatId != ""){
            agent.OnSessionCreated(resp.ChatId);
        } else {
            agent.OnSessionCreateFailed("Failed to parse ChatId from response: " + error);
        }
    }

    override void OnError(int errorCode, int cid){
        UAIChatAgent<T> agent = GetAgent();
        if (!agent) return;
        agent.OnSessionCreateFailed("Error code: " + errorCode);
    }
}

class UAIChatAgentSendCB<Class T> extends UFCallbackBase {
    protected autoptr UFWeakRef m_Handler; // see UFWeakRef in objectcallback.c
    protected string m_HandlerFn;
    protected string m_PendingMessageId;
    protected int m_Generation; // UF().GetCancelGeneration() when the poll was scheduled
    protected int m_PollRetries;
    protected int m_MaxPollRetries;
    protected int m_ToolCallDepth;
    static const int MAX_TOOL_CALL_DEPTH = 10;

    void UAIChatAgentSendCB(Class instance, string function, string oid = ""){
        // instance is stored in parent's Instance field
        m_PendingMessageId = "";
        m_PollRetries = 0;
        m_MaxPollRetries = 90; // Default, will be overridden from agent
        m_ToolCallDepth = 0;
        UAIChatAgent<T> agent = GetAgent();
        if (agent) {
            m_MaxPollRetries = agent.GetPollTimeout();
        }
    }
    
    void Init(Class handler, string handlerFn){
        m_Handler = new UFWeakRef(handler);
        m_HandlerFn = handlerFn;
    }
    
    void SetToolCallDepth(int depth){
        m_ToolCallDepth = depth;
    }
    
    // Direct callback to user when agent is unavailable - ensures callback always fires
    protected Class Handler(){
        if (!m_Handler) return NULL;
        return m_Handler.Get();
    }

    protected void CallHandlerDirect(int cid, int status){
        Class handler = Handler();
        if (!handler || m_HandlerFn == "") return;
        g_Game.GameScript.CallFunctionParams(handler, m_HandlerFn, NULL, new Param4<int, int, string, T>(cid, status, "", NULL));
    }
    
    protected UAIChatAgent<T> GetAgent(){
        UAIChatAgent<T> agent;
        Class.CastTo(agent, GetInstance());
        return agent;
    }

    override void OnSuccess(string jsonData, int cid){
        UFLog.Debug("[UAIChatAgentSendCB<T>] OnSuccess - CID: " + cid + ", DataLen: " + jsonData.Length().ToString());
        UAIChatAgent<T> agent = GetAgent();
        if (!agent) {
            CallHandlerDirect(cid, UF_ERROR);
            return;
        }
        
        // First try to parse as tool call response
        autoptr UAIChatToolCallResponse toolResp = new UAIChatToolCallResponse;
        string error;
        JsonSerializer js = new JsonSerializer();
        
        if (js.ReadFromString(toolResp, jsonData, error) && toolResp && toolResp.Status == "ToolCall"){
            // Handle tool call
            UFLog.Debug("[UAIChatAgentSendCB<T>] Tool call detected: " + toolResp.ToolName + ", Depth: " + m_ToolCallDepth);
            m_ToolCallDepth++;
            if (m_ToolCallDepth > MAX_TOOL_CALL_DEPTH){
                UFLog.Debug("[UAIChatAgentSendCB<T>] Max tool call depth exceeded!");
                agent.OnMessageResponse(cid, UF_ERROR, NULL, "Maximum tool call depth reached", Handler(), m_HandlerFn);
                return;
            }
            
            if (!agent.HasTool(toolResp.ToolName)){
                // Never dispatch an unregistered name: the model could otherwise invoke any zero-arg method on the agent.
                SubmitToolResultAndContinue(toolResp.MessageId, toolResp.ToolCallId, "Error: unknown tool '" + toolResp.ToolName + "'", cid);
                return;
            }
            // Get param count for this tool and execute it
            int paramCount = agent.GetToolParamCount(toolResp.ToolName);
            UFLog.Debug("[UAIChatAgentSendCB<T>] Executing tool: " + toolResp.ToolName + ", ParamCount: " + paramCount);
            string toolResult = agent.ExecuteTool(toolResp.ToolName, toolResp.P1, toolResp.P2, toolResp.P3, toolResp.P4, toolResp.P5, paramCount);
            UFLog.Debug("[UAIChatAgentSendCB<T>] Tool result length: " + toolResult.Length().ToString());
            
            // Submit the result back to continue the conversation
            SubmitToolResultAndContinue(toolResp.MessageId, toolResp.ToolCallId, toolResult, cid);
            return;
        }
        
        // Not a tool call - parse as regular message response
        UFLog.Debug("[UAIChatAgentSendCB<T>] Parsing as regular message response");
        autoptr UAIChatMessageResponse resp = new UAIChatMessageResponse;
        if (!js.ReadFromString(resp, jsonData, error) || !resp){
            UFLog.Debug("[UAIChatAgentSendCB<T>] Failed to parse response: " + error);
            agent.OnMessageResponse(cid, UF_JSONERROR, NULL, "Failed to parse response", Handler(), m_HandlerFn);
            return;
        }
        
        UFLog.Debug("[UAIChatAgentSendCB<T>] Response status: " + resp.Status + ", MessageId: " + resp.MessageId);
        // Handle different status responses
        if (resp.Status == "Success"){
            // Parse the Message field (AI's JSON response) into type T
            string aiMessage = resp.Message;
            autoptr T typedResponse;
            if (UJSONHandler<T>.FromString(aiMessage, typedResponse)){
                agent.OnMessageResponse(cid, UF_SUCCESS, typedResponse, aiMessage, Handler(), m_HandlerFn);
            } else {
                UFLog.Log("[UF][UAIChatAgentSendCB<T>] Failed to parse AI response into type T: " + aiMessage, LOG_ERROR); // recoverable (forwarded as UF_JSONERROR); Error2 raises a VM exception
                agent.OnMessageResponse(cid, UF_JSONERROR, NULL, aiMessage, Handler(), m_HandlerFn);
            }
        } else if (resp.Status == "Pending" || resp.Status == "Wait"){
            // Start or continue polling
            // Only update MessageId if the response contains one - poll responses may not include it
            if (resp.MessageId != "") {
                m_PendingMessageId = resp.MessageId;
            }
            m_PollRetries++;
            UFLog.Debug("[UAIChatAgentSendCB<T>] " + resp.Status + " - MessageId: " + m_PendingMessageId + ", Retry: " + m_PollRetries + "/" + m_MaxPollRetries);
            if (m_PollRetries > m_MaxPollRetries){
                UFLog.Debug("[UAIChatAgentSendCB<T>] Max poll retries exceeded, timing out");
                agent.OnMessageResponse(cid, UF_TIMEOUT, NULL, "", Handler(), m_HandlerFn);
                return;
            }
            // Create a NEW callback for polling IMMEDIATELY - don't use CallLater on 'this'
            // because 'this' will be deleted after OnSuccess returns (UNestedCallBack cleanup).
            // The new callback will schedule its own delayed poll.
            autoptr UAIChatAgentSendCB<T> pollCB = new UAIChatAgentSendCB<T>(agent, "");
            pollCB.Init(Handler(), m_HandlerFn);
            pollCB.SetPollState(m_PendingMessageId, m_PollRetries, m_ToolCallDepth, m_MaxPollRetries);
            pollCB.ScheduleDelayedPoll(agent, cid);
        } else if (resp.Status == "NotFound"){
            UFLog.Debug("[UAIChatAgentSendCB<T>] NotFound status received");
            agent.OnMessageResponse(cid, UF_NOTFOUND, NULL, "", Handler(), m_HandlerFn);
        } else if (resp.Status == "ToolCall"){
            // Should have been caught above, but handle edge case
            UFLog.Debug("[UAIChatAgentSendCB<T>] Unexpected ToolCall status in message response");
            agent.OnMessageResponse(cid, UF_ERROR, NULL, "Unexpected ToolCall status", Handler(), m_HandlerFn);
        } else {
            // Error or unknown status
            UFLog.Debug("[UAIChatAgentSendCB<T>] Error or unknown status: " + resp.Status);
            agent.OnMessageResponse(cid, UF_ERROR, NULL, "", Handler(), m_HandlerFn);
        }
    }
    
    protected void SubmitToolResultAndContinue(string messageId, string toolCallId, string result, int cid){
        UFLog.Debug("[UAIChatAgentSendCB<T>] SubmitToolResultAndContinue - MessageId: " + messageId + ", ToolCallId: " + toolCallId);
        UAIChatAgent<T> agent = GetAgent();
        if (!agent) {
            CallHandlerDirect(cid, UF_ERROR);
            return;
        }
        
        // Create a callback that continues with the same handler
        autoptr UAIChatAgentSendCB<T> continueCB = new UAIChatAgentSendCB<T>(agent, "");
        continueCB.Init(Handler(), m_HandlerFn);
        continueCB.SetToolCallDepth(m_ToolCallDepth);
        
        // Submit the tool result
        UFAIChatEndpoint ai = UF().AI();
        if (ai.SubmitToolResult(messageId, toolCallId, result, continueCB) == -1) agent.OnMessageResponse(cid, UF_ERROR, NULL, "SubmitToolResult request failed", Handler(), m_HandlerFn); // -1 = no callback will ever fire
    }
    
    void SetPollState(string messageId, int pollRetries, int toolCallDepth, int maxRetries = 90){
        m_PendingMessageId = messageId;
        m_PollRetries = pollRetries;
        m_ToolCallDepth = toolCallDepth;
        m_MaxPollRetries = maxRetries;
    }
    
    // Schedule a delayed poll using the agent to hold our reference
    void ScheduleDelayedPoll(UAIChatAgent<T> agent, int cid){
        UFLog.Debug("[UAIChatAgentSendCB<T>] ScheduleDelayedPoll - CID: " + cid + ", MessageId: " + m_PendingMessageId);
        // Store a reference to prevent garbage collection until CallLater fires
        agent.AddPendingPollCallback(this);
        m_Generation = UF().GetCancelGeneration();
        GetGame().GetCallQueue(CALL_CATEGORY_SYSTEM).CallLater(ExecutePoll, 1000, false, cid);
    }
    
    protected void ExecutePoll(int cid){
        UFLog.Debug("[UAIChatAgentSendCB<T>] ExecutePoll - CID: " + cid + ", MessageId: " + m_PendingMessageId);
        // The agent's pending list may hold our only strong ref (the call queue holds none):
        // RemovePendingPollCallback below must not free this object while it is still executing.
        autoptr UAIChatAgentSendCB<T> keepAlive = this;
        UAIChatAgent<T> agent = GetAgent();
        
        // Clear the agent's reference to us since we're about to make the API call
        if (agent) {
            agent.RemovePendingPollCallback(this);
        }
        
        if (m_Generation != UF().GetCancelGeneration()) {
            // CancelAllPendingCalls ran while we sat in the CallLater gap (no cid registered, so it could not
            // cancel us): drop silently, like a cancelled REST call - the handler may be a freed non-Managed mission.
            UFLog.Debug("[UAIChatAgentSendCB<T>] ExecutePoll - calls were cancelled, dropping poll chain");
            return;
        }
        if (!agent) {
            UFLog.Debug("[UAIChatAgentSendCB<T>] ExecutePoll - Agent is null, failing safely");
            CallHandlerDirect(cid, UF_ERROR);
            return;
        }
        
        if (m_PendingMessageId == "") {
            UFLog.Debug("[UAIChatAgentSendCB<T>] ExecutePoll - MessageId is empty, failing safely");
            agent.OnMessageResponse(cid, UF_ERROR, NULL, "No message ID to poll", Handler(), m_HandlerFn); // through the agent so m_Sending is reset
            return;
        }
        
        UFAIChatEndpoint ai = UF().AI();
        // 'this' will be wrapped in UNestedCallBack and deleted after the call completes
        // That's fine - OnSuccess will create a new callback for the next poll if needed
        if (ai.MessageStatus(m_PendingMessageId, this) == -1) agent.OnMessageResponse(cid, UF_ERROR, NULL, "MessageStatus request failed", Handler(), m_HandlerFn); // -1 = no callback will ever fire
    }

    override void OnError(int errorCode, int cid){
        UFLog.Debug("[UAIChatAgentSendCB<T>] OnError - CID: " + cid + ", ErrorCode: " + errorCode);
        UAIChatAgent<T> agent = GetAgent();
        if (!agent) {
            // Agent gone but we still need to notify the handler
            CallHandlerDirect(cid, errorCode);
            return;
        }
        agent.OnMessageResponse(cid, errorCode, NULL, "", Handler(), m_HandlerFn);
    }
}
