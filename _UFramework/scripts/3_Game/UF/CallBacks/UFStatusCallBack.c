/**
 * UFStatusCallBack
 *
 * Callback that parses a StatusObject response and dispatches it to the caller as
 * void MyCallback(int cid, int status, StatusObject data).
 *
 * Extends UFRestCallBackBase directly (not UDBCallBack): it owns its own typed
 * dispatch and relies on super only for registry cleanup. Extending UDBCallBack
 * previously caused a double dispatch (this class dispatched a StatusObject, then
 * super re-dispatched a raw string to the same function) and skipped the
 * cancellation gate.
 */
class UFStatusCallBack : UFRestCallBackBase
{
	protected Class Instance;
	protected string Function;
	protected string OID;

	void UFStatusCallBack(Class instance, string function, int id, string oid){
		Instance = instance;
		Function = function;
		// 'id' is -1 at construction; RegisterCall() stamps the real id into m_UFid via SetId().
		m_UFid = id;
		OID = oid;
	}

	protected void Dispatch(int status, StatusObject obj){
		if (Instance && Function != ""){
			g_Game.GameScript.CallFunctionParams(Instance, Function, NULL, new Param4<int, int, string, autoptr StatusObject>(m_UFid, status, OID, obj));
		}
	}

	override void OnError(int errorCode) {
		if (!UF().IsCallCanceled(m_UFid)){
			Dispatch(UF_ERROR, NULL);
		}
		super.OnError(errorCode);
	};

	override void OnTimeout() {
		if (!UF().IsCallCanceled(m_UFid)){
			Dispatch(UF_TIMEOUT, NULL);
		}
		super.OnTimeout();
	};

	override void OnSuccess(string data, int dataSize) {
		if (UF().IsCallCanceled(m_UFid)){
			super.OnSuccess(data, dataSize);
			return;
		}

		autoptr StatusObject obj;
		JsonSerializer js = new JsonSerializer();
		string error;
		js.ReadFromString(obj, data, error);
		if (error != ""){
			UFLog.Err("[UFStatusCallBack] Error: " + error);
		}

		if (!obj){
			Dispatch(UF_ERROR, NULL);
		} else if (obj.Status == "Success" || obj.Status == "Ok"){ // "Ok" will eventually be phased out
			Dispatch(UF_SUCCESS, obj);
		} else if (obj.Status == "NotFound" || obj.Status == "NotSetup"){
			Dispatch(UF_NOTFOUND, obj);
		} else {
			Dispatch(UF_ERROR, obj);
		}
		super.OnSuccess(data, dataSize);
	};
};
