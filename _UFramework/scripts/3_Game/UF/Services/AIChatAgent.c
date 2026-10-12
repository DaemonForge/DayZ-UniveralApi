/**
 * UFAIChatAgent - base class for per-mod AI chat agents.
 *
 * Modders extend this class and:
 *   1) Override SystemInstructions() to return their system prompt
 *   2) Override RegisterTools(out array<autoptr UAIChatToolDef> tools) to register tool functions
 *   3) Define methods matching your tool names (framework calls them automatically)
 *   4) Call Chat(input, handler, handlerFn) to send messages with familiar callback pattern
 *
 * Basic Example (string params):
 *   class MyAI extends UFAIChatAgent {
 *       override string SystemInstructions(){ return "You are a helpful assistant."; }
 *       override void RegisterTools(out array<autoptr UAIChatToolDef> tools){
 *           tools.Insert(new UAIChatToolDef("Echo", "Echoes text back", {"text"}));
 *       }
 *       string Echo(string text){ return "Echo: " + text; }  // Called automatically!
 *   }
 *
 * Typed Example (int, float, vector, etc.):
 *   override void RegisterTools(out array<autoptr UAIChatToolDef> tools){
 *       // Create typed parameters
 *       autoptr array<autoptr UAIChatToolParam> teleportParams = new array<autoptr UAIChatToolParam>;
 *       teleportParams.Insert(new UAIChatToolParam("playerName", "string", "Name of the player"));
 *       teleportParams.Insert(new UAIChatToolParam("position", "vector", "Target position"));
 *       tools.Insert(UAIChatToolDef.CreateTyped("Teleport", "Teleport a player", teleportParams));
 *   }
 *   
 *   string Teleport(string playerName, string position){
 *       vector pos = UAIChatToolParams.Vec(position);  // "123.5 51.0 45.2" -> vector
 *       // ... teleport logic ...
 *       return "Teleported " + playerName + " to " + pos.ToString();
 *   }
 *
 * Supported parameter types: "string", "int", "float", "bool", "vector"
 *
 * Usage:
 *   autoptr MyAI ai = new MyAI();
 *   ai.Chat("Hello", this, "OnAIResponse");
 *
 *   void OnAIResponse(int cid, int status, string oid, string data){ ... }
 */
// A chat request queued while the session is still being created.
class UFAIChatPending : Managed {
    string Message;
    autoptr UFWeakRef Handler; // weak callback target; auto-nulled when a Managed handler dies (see UFWeakRef)
    string HandlerFn;
    void UFAIChatPending(string message, Class handler, string handlerFn){
        Message = message;
        Handler = new UFWeakRef(handler);
        HandlerFn = handlerFn;
    }
}

class UFAIChatAgent extends Managed {

    protected string m_ChatId;
    protected string m_KBId;
    protected bool m_Ready;
    protected bool m_IncludeHistory;
    protected int m_MaxHistory;
    protected autoptr array<autoptr UAIChatHistoryEntry> m_History;
    protected autoptr array<autoptr UAIChatContext> m_StaticContext;
    protected autoptr array<autoptr UAIChatToolDef> m_Tools;
    protected autoptr array<string> m_AllowedPlayers;

    // Chat requests queued while the session is being created. Queueing (instead of a single
    // pending slot) means concurrent Chat() calls before the session exists all get sent once
    // it is ready, and only ONE CreateSession is issued (m_Creating guard) instead of spawning a
    // duplicate session per call and dropping all but the last message.
    protected ref array<ref UFAIChatPending> m_PendingRequests;
    protected bool m_Creating;
    protected int m_CreateCid = -1; // in-flight Create request, -1 when none
    protected bool m_Sending = false; // one in-flight message per chat: the service answers a second concurrent send with 409 "Wait"
    protected int m_SendGeneration;   // UF().GetCancelGeneration() when the in-flight send started
    protected int m_HandlerDepth;     // nested user-callback depth (handlers run synchronously and may call Chat() again)
    protected int m_HandlerFrame;     // g_Game.GetTime() of the outermost callback: a throw that skipped the decrement heals next frame
    protected int m_CreateGeneration; // UF().GetCancelGeneration() when the in-flight Create was issued

    // Strong handles to the in-flight polling callbacks. CALL_CATEGORY_SYSTEM CallLater does NOT
    // keep its bound target alive, so without a ref the poll callback is freed during the 1s delay
    // before ExecutePoll runs (dropping the poll / use-after-free). This is an ARRAY, not a single
    // slot, because multiple messages can poll concurrently (OnSessionCreated flushes every queued
    // request into its own poll chain) - a single slot let a second poll evict and free the first
    // while its CallLater timer was still outstanding. Each ExecutePoll removes only its own entry;
    // a mission teardown that clears the queue mid-poll leaks the currently pending set - a bounded
    // cost versus breaking every polled response.
    protected ref array<ref UFCallbackBase> m_PendingPollCallbacks;
    
    // Configurable poll timeout in seconds (default 90)
    protected int m_PollTimeout;

    void UFAIChatAgent(){
        m_Ready = false;
        m_IncludeHistory = true;
        m_MaxHistory = 25;
        m_KBId = "";
        m_PollTimeout = 90;
        m_Creating = false;
        m_PendingRequests = new array<ref UFAIChatPending>;
        m_PendingPollCallbacks = new array<ref UFCallbackBase>;
        m_History = new array<autoptr UAIChatHistoryEntry>;
        m_StaticContext = new array<autoptr UAIChatContext>;
        m_Tools = new array<autoptr UAIChatToolDef>;

        // Let subclass register tools
        RegisterTools(m_Tools);
    }
    
    // Called by polling callbacks to keep themselves alive during the CallLater delay.
    // Each concurrent poll adds/removes its OWN entry, so a second poll can't free the first.
    void AddPendingPollCallback(UFCallbackBase cb){
        if (cb) m_PendingPollCallbacks.Insert(cb);
    }
    void RemovePendingPollCallback(UFCallbackBase cb){
        if (cb) m_PendingPollCallbacks.RemoveItem(cb);
    }
    
    // Set the polling timeout in seconds (default 90). Call before Chat() or override in subclass.
    void SetPollTimeout(int seconds){
        m_PollTimeout = Math.Max(10, seconds); // Minimum 10 seconds
    }
    
    // Get the current poll timeout
    int GetPollTimeout(){
        return m_PollTimeout;
    }

    // ============ OVERRIDE HOOKS ============

    // Override to provide system instructions for this agent.
    string SystemInstructions(){ return ""; }

    // Override to register tool functions. Each tool name should match a method on your class.
    // Example: RegisterTools adds "GetPlayerHealth" -> you define: string GetPlayerHealth(string playerName)
    void RegisterTools(out array<autoptr UAIChatToolDef> tools){}

    // Override to provide dynamic context lines added to every message.
    array<string> ExtraContext(){ return NULL; }

    // Override to provide system context items (static knowledge, rules, etc).
    array<string> SystemContext(){ return NULL; }

    // Override to access or transform history before sending. Return the history entries.
    array<autoptr UAIChatHistoryEntry> GetHistory(){ return m_History; }

    // Override to specify the AI model to use. Return empty string for default (gpt-4o-mini).
    // Available models: "gpt-4o", "gpt-4o-mini", "gpt-4-turbo", "gpt-3.5-turbo", "o1", "o1-mini", "o3-mini"
    string GetModel(){ return ""; }

    // Override (or use SetAllowedPlayers) to restrict which players can access this chat session.
    // Accepts DayZ GUIDs or SteamID64s - the service normalizes SteamIDs to GUIDs.
    // Return NULL or an empty array for a public session (default).
    array<string> AllowedPlayers(){ return m_AllowedPlayers; }

    // Override to tag chat sessions with your mod name, enabling per-mod data purge on the server.
    string GetMod(){ return ""; }

    // ============ TOOL DISPATCH ============
    
    /**
     * Executes a tool by calling the method with the matching name.
     * The framework calls this automatically - you just define methods matching your tool names.
     * 
     * Example: If you register "GetPlayerHealth", define:
     *   string GetPlayerHealth(string playerName) { return "Health is 100%"; }
     * 
     * Supports 0-5 parameters. All parameters are strings.
     */
    string ExecuteTool(string toolName, string p1, string p2, string p3, string p4, string p5, int paramCount){
        string result = "";
        bool success = false;
        
        // Try to call the method by name with the appropriate number of parameters
        switch (paramCount) {
            case 0:
                success = GetGame().GameScript.CallFunctionParams(this, toolName, result, NULL);
                break;
            case 1:
                success = GetGame().GameScript.CallFunctionParams(this, toolName, result, new Param1<string>(p1));
                break;
            case 2:
                success = GetGame().GameScript.CallFunctionParams(this, toolName, result, new Param2<string, string>(p1, p2));
                break;
            case 3:
                success = GetGame().GameScript.CallFunctionParams(this, toolName, result, new Param3<string, string, string>(p1, p2, p3));
                break;
            case 4:
                success = GetGame().GameScript.CallFunctionParams(this, toolName, result, new Param4<string, string, string, string>(p1, p2, p3, p4));
                break;
            case 5:
                success = GetGame().GameScript.CallFunctionParams(this, toolName, result, new Param5<string, string, string, string, string>(p1, p2, p3, p4, p5));
                break;
        }
        
        if (!success) {
            Error2("[UF][AIChatAgent] ExecuteTool", "Method '" + toolName + "' not found or failed. Make sure you defined: string " + toolName + "(...)");
            return "Error: Tool '" + toolName + "' not implemented";
        }
        
        return result;
    }
    
    /**
     * Gets the parameter count for a registered tool.
     */
    bool HasTool(string toolName){
        foreach (autoptr UAIChatToolDef t : m_Tools){
            if (t && t.Name == toolName) return true;
        }
        return false;
    }

    int GetToolParamCount(string toolName){
        foreach (autoptr UAIChatToolDef tool : m_Tools){
            if (tool && tool.Name == toolName){
                return tool.ParamCount();
            }
        }
        return 0;
    }

    // ============ CONFIGURATION ============

    void SetIncludeHistory(bool includeHistory, int maxHistory = 25){
        m_IncludeHistory = includeHistory;
        m_MaxHistory = maxHistory;
    }

    /**
     * Sets the Knowledge Base ID for this agent.
     * When set, the agent will automatically have access to a KB search tool
     * that allows it to query the knowledge base for relevant information.
     * The KB must be created and configured on the service side.
     * @param kbId - The Knowledge Base ID to use
     */
    void SetKBId(string kbId){
        m_KBId = kbId;
    }

    /**
     * Gets the currently configured Knowledge Base ID.
     * @return The KB ID, or empty string if not set
     */
    string GetKBId(){
        return m_KBId;
    }

    /**
     * Restricts this agent's chat session to specific players.
     * Accepts DayZ GUIDs (player.GetIdentity().GetId()) or SteamID64s - mixed freely,
     * the service normalizes SteamIDs to GUIDs. NULL or empty = public session (default).
     * Call before Chat(); if the session already exists it is updated live.
     */
    void SetAllowedPlayers(array<string> players){
        m_AllowedPlayers = players;
        if (m_Ready && m_ChatId != ""){
            UF().AI().SetAccess(m_ChatId, players);
        }
    }

    void AddStaticContext(string description, array<string> items){
        if (description == "" || !items) return;
        autoptr UAIChatContext ctx = new UAIChatContext(description);
        foreach (string it : items){
            if (it != "") ctx.AddContext(it);
        }
        m_StaticContext.Insert(ctx);
    }

    // ============ MAIN API ============

    /**
     * Send a chat message. Callback signature: void handler(int cid, int status, string oid, string data)
     * If the session is not yet created, it will be created automatically.
     */
    void Chat(string input, Class handler, string handlerFn){
        autoptr UFAIChatAgent keepAlive = this; // handlers run synchronously below; one that drops its last ref must not free us before SendNext/FailPending return
        UFLog.Debug("[AIChatAgent] Chat - Input length: " + input.Length().ToString() + ", Ready: " + m_Ready.ToString() + ", KBId: " + m_KBId);
        
        if (!UF().IsOpenAIEnabled()){
            UFLog.Err("[UF][AIChatAgent] Chat: OpenAI service is not online"); // not Error2: raised a VM exception on every call for as long as the service was down
            CallHandlerError(handler, handlerFn, -1, "OpenAI service is not online");
            return;
        }

        if (!m_Ready){
            // Queue the request; only issue CreateSession once - concurrent Chat() calls share it.
            UFLog.Debug("[AIChatAgent] Chat - Session not ready, queueing request");
            if (m_Creating && m_CreateGeneration != UF().GetCancelGeneration()){
                // The create reply was dropped (CancelAllPendingCalls at mission teardown): the requests queued for it
                // may hold freed non-Managed handlers, so drop them like the m_Sending branch below does.
                m_Creating = false;
                m_PendingRequests.Clear();
            }
            m_PendingRequests.Insert(new UFAIChatPending(input, handler, handlerFn));
            if (!m_Creating || !UF().IsCallPending(m_CreateCid)){ // a create cancelled any other way must not wedge 'creating' either
                m_Creating = true;
                CreateSession();
            }
            return;
        }

        if (m_Sending && m_SendGeneration != UF().GetCancelGeneration()){
            // The in-flight reply was dropped by CancelAllPendingCalls (mission teardown): nothing else clears m_Sending.
            m_Sending = false;
            m_PendingRequests.Clear();
        }
        if (m_Sending){
            m_PendingRequests.Insert(new UFAIChatPending(input, handler, handlerFn));
            return;
        }
        SendMessage(input, handler, handlerFn);
    }

    // ============ INTERNAL ============

    protected void CreateSession(){
        UFLog.Debug("[AIChatAgent] CreateSession - Starting, KBId: " + m_KBId);
        UFAIChatEndpoint ai = UF().AI();
        int cid = ai.Create(SystemInstructions(), "string", "", GetModel(), m_MaxHistory, new UFAIChatAgentCreateCB(this, ""), m_KBId, AllowedPlayers(), GetMod());
        m_CreateCid = cid;
        m_CreateGeneration = UF().GetCancelGeneration();
        if (cid == -1){
            UFLog.Err("[UF][AIChatAgent] CreateSession: Failed to create AI chat session");
            FailPending("Failed to create session");
        } else {
            UFLog.Debug("[AIChatAgent] CreateSession - Request sent, CID: " + cid);
        }
    }

    void OnSessionCreated(string chatId){
        UFLog.Debug("[AIChatAgent] OnSessionCreated - ChatId: " + chatId + ", Pending: " + m_PendingRequests.Count());
        m_ChatId = chatId;
        m_Ready = true;
        m_Creating = false;

        SendNext(); // one at a time: flushing the whole queue made the service answer every message but the first with "Wait"
    }

    // Sends the oldest queued request if nothing is in flight.
    protected void SendNext(){
        if (m_Sending || !m_Ready || m_PendingRequests.Count() == 0) return;
        UFAIChatPending p = m_PendingRequests.Get(0);
        m_PendingRequests.RemoveOrdered(0);
        if (p) SendMessage(p.Message, p.Handler.Get(), p.HandlerFn);
        else SendNext();
    }

    void OnSessionCreateFailed(string error){
        UFLog.Debug("[AIChatAgent] OnSessionCreateFailed - Error: " + error);
        UFLog.Err("[UF][AIChatAgent] OnSessionCreateFailed: " + error);
        FailPending(error);
    }

    // Session creation failed: notify every queued request and clear the queue.
    protected void FailPending(string error){
        m_Creating = false;
        autoptr array<ref UFAIChatPending> failed = m_PendingRequests;
        m_PendingRequests = new array<ref UFAIChatPending>;
        foreach (UFAIChatPending p : failed){
            if (p) CallHandlerError(p.Handler.Get(), p.HandlerFn, -1, error);
        }
    }

    protected void SendMessage(string input, Class handler, string handlerFn){
        UFLog.Debug("[AIChatAgent] SendMessage - ChatId: " + m_ChatId + ", InputLen: " + input.Length().ToString());
        
        autoptr array<autoptr UAIChatContext> ctx = BuildContext();
        autoptr array<autoptr UAIToolDef> tools = BuildToolDefs();
        
        if (ctx) {
            UFLog.Debug("[AIChatAgent] SendMessage - Context blocks: " + ctx.Count().ToString());
        }
        if (tools) {
            UFLog.Debug("[AIChatAgent] SendMessage - Tools: " + tools.Count().ToString());
        }

        UFAIChatEndpoint ai = UF().AI();
        autoptr UFAIChatAgentSendCB cb = new UFAIChatAgentSendCB(this, "");
        cb.Init(handler, handlerFn);
        m_Sending = true; // before Send: a synchronous failure inside Send() clears it through OnMessageResponse
        m_SendGeneration = UF().GetCancelGeneration();
        int cid = ai.Send(m_ChatId, input, cb, ctx, tools);

        if (cid == -1){
            m_Sending = false;
            CallHandlerError(handler, handlerFn, -1, "Failed to send message");
            SendNext(); // keep draining: one bad message must not strand the rest of the queue
            return;
        }
        
        UFLog.Debug("[AIChatAgent] SendMessage - Sent, CID: " + cid);

        if (m_IncludeHistory){
            m_History.Insert(new UAIChatHistoryEntry("user", input));
            TrimHistory();
        }
    }

    void OnMessageResponse(int cid, int status, string data, Class handler, string handlerFn){
        // Tool calls are now handled by native OpenAI function calling in the callback.
        // This method only receives final responses.
        UFLog.Debug("[AIChatAgent] OnMessageResponse - CID: " + cid + ", Status: " + status + ", DataLen: " + data.Length().ToString());
        
        if (m_IncludeHistory && data != "" && status == UF_SUCCESS){
            m_History.Insert(new UAIChatHistoryEntry("assistant", data));
            TrimHistory();
        }
        m_Sending = false;
        CallHandler(handler, handlerFn, cid, status, m_ChatId, data);
        SendNext(); // deliver the next queued request now that the chat is free
    }

    protected autoptr array<autoptr UAIChatContext> BuildContext(){
        autoptr array<autoptr UAIChatContext> ctx = new array<autoptr UAIChatContext>;

        // System context from override
        array<string> sysCtx = SystemContext();
        if (sysCtx && sysCtx.Count() > 0){
            autoptr UAIChatContext sys = new UAIChatContext("system");
            foreach (string s : sysCtx){
                if (s != "") sys.AddContext(s);
            }
            ctx.Insert(sys);
        }

        // Static context blocks
        foreach (autoptr UAIChatContext c : m_StaticContext){
            ctx.Insert(c);
        }

        // Extra dynamic context from override
        array<string> extra = ExtraContext();
        if (extra && extra.Count() > 0){
            autoptr UAIChatContext ex = new UAIChatContext("extra");
            foreach (string e : extra){
                if (e != "") ex.AddContext(e);
            }
            ctx.Insert(ex);
        }

        // Chat history with roles
        array<autoptr UAIChatHistoryEntry> history = GetHistory();
        if (m_IncludeHistory && history && history.Count() > 0){
            autoptr UAIChatContext hist = new UAIChatContext("conversation_history");
            foreach (autoptr UAIChatHistoryEntry h : history){
                if (h) hist.AddContext(h.Role + ": " + h.Message);
            }
            ctx.Insert(hist);
        }

        if (ctx.Count() == 0) return NULL;
        return ctx;
    }

    protected autoptr array<autoptr UAIToolDef> BuildToolDefs(){
        if (!m_Tools || m_Tools.Count() == 0) return NULL;
        autoptr array<autoptr UAIToolDef> defs = new array<autoptr UAIToolDef>;
        foreach (autoptr UAIChatToolDef t : m_Tools){
            if (!t || t.Name == "") continue;
            autoptr UAIToolDef toolDef = new UAIToolDef(t.Name, t.Description, t.GetParamNames(), t.GetParamTypes(), t.GetParamDescs());
            defs.Insert(toolDef);
        }
        if (defs.Count() == 0) return NULL;
        return defs;
    }

    protected void TrimHistory(){
        while (m_History.Count() > m_MaxHistory && m_MaxHistory > 0){
            m_History.RemoveOrdered(0);
        }
    }

    // ============ CALLBACK HELPERS ============

    protected void CallHandler(Class handler, string handlerFn, int cid, int status, string oid, string data){
        if (!handler || handlerFn == "") return;
        int now = g_Game.GetTime();
        if (now != m_HandlerFrame){
            m_HandlerFrame = now;
            m_HandlerDepth = 0;
        }
        if (m_HandlerDepth >= 8){ // ponytail: a handler retrying Chat() from its error callback recursed to a stack overflow; 8 levels is plenty
            UFLog.Err("[UF][AIChatAgent] Handler re-entered Chat() 8 levels deep from its own callback - dropping this callback");
            return;
        }
        // Synchronous, like UAIChatAgent<T>: a queued CallByName cannot be cancelled if the handler dies before next frame.
        m_HandlerDepth++;
        g_Game.GameScript.CallFunctionParams(handler, handlerFn, NULL, new Param4<int, int, string, string>(cid, status, oid, data));
        m_HandlerDepth--;
    }

    protected void CallHandlerError(Class handler, string handlerFn, int cid, string error){
        CallHandler(handler, handlerFn, cid, -1, "", error);
    }
}



