/**
 * UDBCallBack Class
 *
 * Simplified callback handler for database operations that returns raw JSON strings.
 * Used internally by database endpoints when the ReturnString parameter is true.
 *
 * This callback is simpler than UFCallback<T> as it doesn't perform JSON deserialization.
 * Instead, it passes the raw JSON string to the callback function, allowing the caller
 * to handle parsing manually if needed.
 *
 * Callback Function Signature:
 *   void MyCallback(int cid, int status, string oid, string jsonData)
 *
 * Parameters:
 *   - cid: The call identifier
 *   - status: Status code (UF_SUCCESS, UF_ERROR, UF_TIMEOUT, etc.)
 *   - oid: Object identifier (OID) provided when the call was made
 *   - jsonData: Raw JSON response string
 *
 * @see UFCallback for typed callback that auto-deserializes JSON
 */
class UDBCallBack : UFRestCallBackBase
{
	protected autoptr UFWeakRef m_Target; // see UFWeakRef: a Class-typed weak pointer is never auto-nulled
	protected string Function;
	protected string OID;
	protected bool m_MapStatus; // map a 200 {Status:...} envelope (Transaction/Update/QueryUpdate/Query/Delete/SetAccess); Load/Save bodies are the caller's own document
	protected bool m_Done; // first terminal event wins - the engine may re-fire OnError (RetryCount > 1)


	protected Class GetInstance(){
		if (!m_Target) return NULL;
		return m_Target.Get();
	}
	
	/**
	 * Constructor
	 *
	 * @param instance The object instance that contains the callback function
	 * @param function The name of the callback function to invoke
	 * @param id The call identifier for this request
	 * @param oid Object identifier to pass to the callback
	 */
	void UDBCallBack(Class instance, string function, int id, string oid, bool mapStatus = false){
		m_Target = new UFWeakRef(instance);
		m_MapStatus = mapStatus;
		Function = function;
		// 'id' is -1 at construction; RegisterCall() assigns the real call id into the
		// inherited m_UFid via SetId(). Everything below uses m_UFid so the cid delivered
		// to the callback (and the id cancellation is checked against) matches the id
		// RegisterCall() returned to the caller.
		m_UFid = id;
		OID = oid;
	}
	
	/**
	 * OnError
	 *
	 * Called when the database request fails with an error.
	 * Checks if the call was canceled before invoking the callback.
	 *
	 * @param errorCode The REST error code (ERestResultState)
	 */
	override void OnError(int errorCode) {
		if (m_Done) return; // terminal event already handled for this request (engine double-fire)
		m_Done = true;
		if (UF().IsCallCanceled(m_UFid)){
			UFLog.Debug("Call " + m_UFid + " not called as it was requested to be canceled - OnError " + UF().ErrorToString(errorCode));
			super.OnError(errorCode);
			return;
		}
		int rstatus = UF_SERVERERROR;
		if (errorCode == ERestResultState.EREST_ERROR_CLIENTERROR){
			rstatus = UF_CLIENTERROR; // every 4xx, not only 401 - no token renewal here
		}
		if (GetInstance() && Function != ""){
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, string>(m_UFid, rstatus, OID, "{}"));
		}
		super.OnError(errorCode);
	};
	
	/**
	 * OnTimeout
	 *
	 * Called when the database request times out.
	 * Checks if the call was canceled before invoking the callback.
	 */
	override void OnTimeout() {
		if (m_Done) return; // terminal event already handled for this request (engine double-fire)
		m_Done = true;
		if (UF().IsCallCanceled(m_UFid)){
			UFLog.Debug("Call " + m_UFid + " not called as it was requested to be canceled - OnTimeout");
			super.OnTimeout();
			return;
		}
		if (GetInstance() && Function != ""){
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, string>(m_UFid, UF_TIMEOUT, OID, "{}"));
		}
		super.OnTimeout();
	};
	
	/**
	 * OnSuccess
	 *
	 * Called when the database request succeeds.
	 * Checks if the call was canceled, then passes the raw JSON data to the callback.
	 * Returns UF_EMPTY if the response is empty (no data).
	 *
	 * @param data The raw JSON response string
	 * @param dataSize Size of the response data
	 */
	override void OnSuccess(string data, int dataSize) {
		if (m_Done) return; // terminal event already handled for this request (engine double-fire)
		m_Done = true;
		if (UF().IsCallCanceled(m_UFid)){
			UFLog.Debug("Call " + m_UFid + " not called as it was requested to be canceled - OnSuccess");
			super.OnSuccess(data, dataSize);
			return;
		}
		int rstatus = UF_SUCCESS;
		if (data == "{}" || data == "" || data == "{ }"){
			rstatus = UF_EMPTY;
		}
		autoptr StatusObject sobj;
		if (m_MapStatus && rstatus == UF_SUCCESS && UJSONHandler<StatusObject>.FromString(data, sobj)){
			// A refused bounded Transaction, an Update on a missing doc or an empty Query all arrive as
			// HTTP 200 with a Status envelope; reporting them as UF_SUCCESS let a shop hand over goods unpaid.
			rstatus = ParseStatusCode(sobj);
		}
		if (GetInstance() && Function != ""){
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, string>(m_UFid, rstatus, OID, data));
		}
		super.OnSuccess(data, dataSize);
	};
};
