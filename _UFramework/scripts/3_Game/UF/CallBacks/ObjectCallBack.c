//This meathod has to be used for the template class to work, you can't have a template class that exends RestCallback

/**
 * UFRestCallBackBase
 * Base callback class for all REST API calls in Universal Framework.
 * Automatically clears callbacks via UF().ClearCallback() to prevent memory leaks.
 * All child callbacks inherit automatic cleanup behavior.
 */
class UFRestCallBackBase : RestCallback
{
	// Runtime call id - NonSerialized so configs extending this base don't leak
	// it into their saved JSON docs
	[NonSerialized()]
	int m_UFid = -1;
	
	/**
	 * Called when REST API call encounters an error
	 * @param errorCode The error code from the REST API
	 */
	override void OnError(int errorCode) {
		g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).Call(UF().ClearCallback, m_UFid, "UFRestCallBackBase::OnError code=" + errorCode);
	};
	
	/**
	 * Called when REST API call times out
	 */
	override void OnTimeout() {
		g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).Call(UF().ClearCallback, m_UFid, "UFRestCallBackBase::OnTimeout");
	};
	
	/**
	 * Called when REST API call succeeds
	 * @param data The response data as JSON string
	 * @param dataSize Size of the response data
	 */
	override void OnSuccess(string data, int dataSize) {
		g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).Call(UF().ClearCallback, m_UFid, "UFRestCallBackBase::OnSuccess");
	};

	/**
	 * Called when a FILE() request finishes writing to disk.
	 * FILE requests terminate here INSTEAD of OnSuccess - without this override
	 * the registered callback would never be cleared from the framework registry.
	 */
	override void OnFileCreated(string fileName, int dataSize) {
		g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).Call(UF().ClearCallback, m_UFid, "UFRestCallBackBase::OnFileCreated");
	};
	
	/**
	 * Sets the call ID for this callback
	 * @param cid The call ID assigned by the framework
	 */
	void SetId(int cid){
		m_UFid = cid;
	}
};

/**
 * UFCallback<T>
 * Template-based callback that automatically deserializes JSON responses into typed objects.
 * Handles status code parsing and authentication failures.
 * 
 * @tparam T The type to deserialize the response into
 * 
 * Usage:
 * @code
 * UF().db(OBJECT_DB).Load("MyMod", "player123", new UFCallback<PlayerData>(this, "OnPlayerLoaded"));
 * 
 * void OnPlayerLoaded(int cid, int status, string oid, PlayerData data) {
 *     if (status == UF_SUCCESS) {
 *         // Use data
 *     }
 * }
 * @endcode
 */
class UFCallback<Class T> extends UFCallbackBase {
	
	/**
	 * Called when REST request fails
	 * @param errorCode The error code from REST API
	 * @param cid The call ID
	 */
	override void OnError(int errorCode, int cid) {
		LogCallbackError("UFCallback", errorCode, cid);
		if (GetInstance() && Function != "") {
			Param4<int, int, string, T> p = new Param4<int, int, string, T>(cid, errorCode, OID, null);
			UFLog.Debug("" + GetInstance());
			UFLog.Debug("" + this);
			if (!g_Game.GameScript.CallFunctionParams(GetInstance(), Function, null, p)){ // returns bool; the old == -1 never fired
				UFLog.Err("[UFCallback] OnError dispatch FAILED cid=" + cid + " - function '" + Function + "' not found or signature mismatch on target instance");
			}
		} else {
			//Instance is a weak ref - if the target died before the response, the error was silently eaten
			UFLog.Err("[UFCallback] OnError dropped cid=" + cid + " fn='" + Function + "' - callback target instance is gone");
		}
	}

	override void OnSuccess(string jsonData, int cid) {
		if (GetInstance() && Function != "") {
			autoptr T obj;
			if (UJSONHandler<T>.FromString(jsonData, obj)){
				int rstatus = UF_SUCCESS;
				StatusObject sobj;
				if (Class.CastTo(sobj, obj)){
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
							UF().OnAuthFailure(); // Trigger token renewal
							break;
						case "InvalidAuth":
							rstatus = UF_UNAUTHORIZED;
							UF().OnAuthFailure(); // Trigger token renewal
							break;
						case "NotSetup":
							rstatus = UF_NOTSETUP;
							break;
					}
				}
				if (!g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, T>(cid, rstatus, OID, obj))){
					UFLog.Err("[UFCallback] Dispatch FAILED cid=" + cid + " - function '" + Function + "' not found or signature mismatch on target instance");
				}
			} else {
				// Handled, recoverable outcome: we forward UF_JSONERROR and the caller (e.g. HAB's
				// CBLoadHaBGeneralConfig) runs its own retry/repair. Log LOUD at ERROR level but via
				// Log() not Err() - Err() calls Error2(), which raises a Virtual Machine Exception and
				// spams the crash log on every ~5s retry of a bad/legacy stored doc.
				UFLog.Log("[UFCallback] JSON parse failed cid=" + cid + " fn='" + Function + "' - forwarding UF_JSONERROR. Data: " + jsonData.Substring(0, Math.Min(200, jsonData.Length())), LOG_ERROR);
				g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, T>(cid, UF_JSONERROR, OID, NULL));
			}
		} else {
			//Instance is a weak ref - if the target died before the response, the data was silently eaten
			UFLog.Err("[UFCallback] OnSuccess dropped cid=" + cid + " fn='" + Function + "' - callback target instance is gone");
		}
	}
}

/**
 * UFCallbackLoader<T>
 * Template callback that loads JSON data directly into a pre-existing object instance.
 * Useful when you want to update an existing object rather than create a new one.
 * 
 * @tparam T The type of object to load data into
 * 
 * Usage:
 * @code
 * autoptr PlayerData myData = new PlayerData();
 * autoptr UFCallbackLoader<PlayerData> cb = new UFCallbackLoader<PlayerData>(this, "OnLoaded");
 * cb.SetObject(myData);
 * UF().db(OBJECT_DB).Load("MyMod", "player123", cb);
 * @endcode
 */
class UFCallbackLoader<Class T> extends UFCallbackBase {
	
	autoptr T obj;
	
	/**
	 * Sets the object instance that will receive the loaded JSON data
	 * @param object The object to populate with JSON data
	 */
	void SetObject(T object){
		obj = object;
	}
	
	/**
	 * Called when REST request fails
	 * @param errorCode The error code from REST API
	 * @param cid The call ID
	 */
	override void OnError(int errorCode, int cid) {
		LogCallbackError("UFCallbackLoader", errorCode, cid);
		if (GetInstance() && Function != "") {
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, T>(cid, errorCode, OID, NULL));
		}
	}
	
	/**
	 * Called when REST request succeeds
	 * Deserializes JSON into the pre-set object instance
	 * @param jsonData The JSON response string
	 * @param cid The call ID
	 */
	override void OnSuccess(string jsonData, int cid) {
		int rstatus = UF_JSONERROR;
		if (UJSONHandler<T>.FromString(jsonData, obj)){
			rstatus = UF_SUCCESS;
			StatusObject sobj;
			if (Class.CastTo(sobj, obj)){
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
						UF().OnAuthFailure(); // Trigger token renewal
						break;
					case "InvalidAuth":
						rstatus = UF_UNAUTHORIZED;
						UF().OnAuthFailure(); // Trigger token renewal
						break;
					case "NotSetup":
						rstatus = UF_NOTSETUP;
						break;
				}
			}
		}
		if (GetInstance() && Function != ""){
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, T>(cid, rstatus, OID, obj));
		}
	}
}

/**
 * UJSONCallback
 * Callback that returns raw JSON string instead of deserialized objects.
 * Use when you need direct access to JSON without automatic type conversion.
 * 
 * Callback signature: void OnCallback(int cid, int status, string oid, string jsonData)
 */
class UJSONCallback extends UFCallbackBase {
	
	/**
	 * Called when REST request fails
	 * @param errorCode The error code from REST API
	 * @param cid The call ID
	 */
	override void OnError(int errorCode, int cid) {
		LogCallbackError("UJSONCallback", errorCode, cid);
		if (GetInstance() && Function != ""){
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, string>(cid, errorCode, OID, "{}"));
		}
	}
	
	/**
	 * Called when REST request succeeds
	 * Returns raw JSON string without deserialization
	 * @param jsonData The JSON response string
	 * @param cid The call ID
	 */
	override void OnSuccess(string jsonData, int cid) {
		if (GetInstance() && Function != ""){
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, string>(cid, UF_SUCCESS, OID, jsonData));
		}
	}
}


/**
* UFWeakRef
* Weak handle to a callback target that cannot dangle for Managed targets.
* The engine only auto-nulls weak pointers whose DECLARED type derives from Managed; a plain
* `Class`-typed pointer to a freed Managed object keeps pointing at freed memory, so a target
* (widget handler, entity, DB handler...) that died while a REST call was in flight was
* dispatched into after free. Non-Managed targets (Mission*, PluginBase, plain classes) have no
* engine tracking and still dangle - those owners must cancel their calls before they are freed.
*/
class UFWeakRef : Managed {
    protected Managed m_Managed; // engine nulls this when the target dies
    protected Class m_Raw;       // non-Managed target only; nothing in script can null this

    void UFWeakRef(Class target){
        if (!Class.CastTo(m_Managed, target)){
            m_Raw = target;
        }
    }

    Class Get(){
        if (m_Managed) return m_Managed;
        return m_Raw;
    }
}

/**
* UFCallbackBase
* Base class for all Universal Framework callbacks.
 * Stores callback instance, function name, and optional object ID (OID).
 * All template callbacks inherit from this class.
 */
class UFCallbackBase extends Managed{

	protected Class Instance; // kept for subclasses that read it directly; it can dangle - use GetInstance()
	protected autoptr UFWeakRef m_Target;
	protected string Function;
	protected string OID;

	/**
	 * Shared error logging for the typed callbacks: UF_EMPTY is a normal "no data"
	 * outcome and logs at Debug; real errors log at Err (Error2 -> crash log).
	 */
	protected void LogCallbackError(string prefix, int errorCode, int cid){
		if (errorCode == UF_EMPTY){
			UFLog.Debug(prefix + " OnError ErrorCode: " + UUtil.StatusToString(errorCode) + "(" + errorCode + ")" + " cid:" + cid);
		} else {
			UFLog.Err(prefix + " OnError ErrorCode: " + UUtil.StatusToString(errorCode) + "(" + errorCode + ")" + " cid:" + cid);
		}
	}
	
	/**
	 * Returns the callback instance
	 * @return Class The instance that will receive the callback
	 */
	protected Class GetInstance(){
		if (m_Target) return m_Target.Get();
		return Instance;
	}
	
	/**
	 * Constructor
	 * @param instance The object instance to call the callback function on
	 * @param function The name of the callback function
	 * @param oid Optional object identifier (e.g., player GUID, mod name)
	 */
	void UFCallbackBase(Class instance, string function, string oid = ""){
		Class.CastTo(Instance, instance);
		m_Target = new UFWeakRef(instance);
		Function = function;
		OID = oid;
	}
	
	/**
	 * Sets the object identifier if not already set
	 * @param oid The object identifier to set
	 */
	void SetOID(string oid){
		if (OID == "" && oid != ""){
			OID = oid;
		}
	}
	
	/**
	 * Returns the stored object identifier
	 * @return string The object ID (e.g., GUID, mod name)
	 */
	string GetOID(){
		return OID;
	}
	
	/**
	 * Called when REST request fails
	 * Must be overridden by child classes
	 * @param errorCode The error code from REST API
	 * @param cid The call ID
	 */
	void OnError(int errorCode, int cid) {
		Error2("[UF] Callback Error", "Error calling back OnError, not set up correctly CallId: " + cid);
	}
	
	/**
	 * Called when REST request succeeds
	 * Must be overridden by child classes
	 * @param jsonData The JSON response string
	 * @param cid The call ID
	 */
	void OnSuccess(string jsonData, int cid) {
		Error2("[UF] Callback Error", "Error calling back OnSuccess, not set up correctly CallId: " + cid);
	}
}

/**
 * UNestedCallBack
 * Wrapper callback that converts REST callback into UFCallbackBase callback.
 * Handles error code translation, timeout detection, and cancellation checks.
 * Automatically forwards results to the wrapped callback.
 */
class UNestedCallBack : UFRestCallBackBase
{
	protected autoptr UFCallbackBase m_CB;
	protected bool m_Done = false; // set on the first terminal event; also covers a NULL nested callback

	
	/**
	 * Returns the wrapped callback
	 * @return UFCallbackBase The nested callback instance
	 */
	protected UFCallbackBase GetCB(){
		return m_CB;
	}
	
	/**
	 * Constructor
	 * @param cb The UFCallbackBase to wrap and forward results to
	 */
	void UNestedCallBack(UFCallbackBase cb){
		m_CB = cb;
		m_UFid = -1;
	}
	
	/**
	 * Called when REST API call encounters an error
	 * Translates REST error codes to UF status codes and forwards to nested callback
	 * @param errorCode The REST error code
	 */
	override void OnError(int errorCode) {
		if (m_Done){
			return; //terminal event already handled for this request (engine double-fire)
		}
		m_Done = true; // a NULL nested callback (Update/Transaction given no cb) used to return here and never clear the registry entry
		UFLog.Debug("[UNestedCallBack] OnError - CID: " + m_UFid + ", ErrorCode: " + errorCode);
		if (UF().IsCallCanceled(m_UFid)){
			UFLog.Debug("Call " + m_UFid + " not called as it was requested to be canceled - OnError " + UF().ErrorToString(errorCode));
			m_CB = NULL;
			super.OnError(errorCode);
			return;
		}
		int rstatus = UF_SERVERERROR;
		if (errorCode == ERestResultState.EREST_ERROR_CLIENTERROR){
			rstatus = UF_CLIENTERROR; // every 4xx lands here, not only 401 - no renewal (GetAuthToken renews expired/expiring tokens)
		}
		UFLog.Debug("[UNestedCallBack] Forwarding OnError to callback, status: " + rstatus);
		if (m_CB) GetCB().OnError(rstatus, m_UFid);
		m_CB = NULL;
		super.OnError(errorCode);
	};
	
	/**
	 * Called when REST API call times out
	 * Forwards UF_TIMEOUT status to nested callback
	 */
	override void OnTimeout() {
		if (m_Done){
			return; //terminal event already handled for this request (engine double-fire)
		}
		m_Done = true; // a NULL nested callback (Update/Transaction given no cb) used to return here and never clear the registry entry
		UFLog.Debug("[UNestedCallBack] OnTimeout - CID: " + m_UFid);
		if (UF().IsCallCanceled(m_UFid)){
			UFLog.Debug("Call " + m_UFid + " not called as it was requested to be canceled - OnTimeout");
			m_CB = NULL;
			super.OnTimeout();
			return;
		}
		
		UFLog.Debug("[UNestedCallBack] Forwarding OnTimeout to callback");
		if (m_CB) GetCB().OnError(UF_TIMEOUT, m_UFid);
		m_CB = NULL;
		super.OnTimeout();
	};
	
	/**
	 * Called when REST API call succeeds
	 * Validates data and forwards to nested callback
	 * @param data The response data
	 * @param dataSize Size of the response data
	 */
	override void OnSuccess(string data, int dataSize) {
		if (m_Done){
			return; //terminal event already handled for this request (engine double-fire)
		}
		m_Done = true; // a NULL nested callback (Update/Transaction given no cb) used to return here and never clear the registry entry
		if (UF().IsCallCanceled(m_UFid)){
			//Info not Debug: a canceled-and-dropped response is invisible at DebugLevel INFO otherwise,
			//making "response arrived but was canceled" indistinguishable from "response never arrived"
			UFLog.Info("Call " + m_UFid + " response dropped - canceled before completion (OnSuccess)");
			m_CB = NULL;
			super.OnSuccess(data, dataSize);
			return;
		}
		if (dataSize <= 0 || data == "{}" || data == "" || data == "{ }"){
			//Stays Debug: UF_EMPTY is a normal "no data" outcome on every mod's first-time loads,
			//and it still surfaces to the caller as status 204 - promoting it would bill every
			//consumer an extra Logger POST per empty load for no added signal
			UFLog.Debug("[UNestedCallBack] Empty data for cid=" + m_UFid + ", forwarding as UF_EMPTY");
			if (m_CB) GetCB().OnError(UF_EMPTY, m_UFid);
			m_CB = NULL;
			super.OnSuccess(data, dataSize);
			return;
		}
		if (UFLog.IsDebug()){
			//Guarded: the substring+concat would otherwise be built on every successful REST response
			UFLog.Debug("[UNestedCallBack] Forwarding OnSuccess to callback, data: " + data.Substring(0, Math.Min(200, data.Length())));
		}
		if (m_CB) GetCB().OnSuccess(data, m_UFid);
		m_CB = NULL;
		super.OnSuccess(data, dataSize);
	};
};
