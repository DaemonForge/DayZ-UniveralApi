/**
 * UFStatusCallBack
 *
 * Callback that parses a StatusObject response and dispatches it to the caller as
 * void MyCallback(int cid, int status, string oid, StatusObject data).
 *
 * Extends UFRestCallBackBase directly (not UDBCallBack): it owns its own typed
 * dispatch and relies on super only for registry cleanup. Extending UDBCallBack
 * previously caused a double dispatch (this class dispatched a StatusObject, then
 * super re-dispatched a raw string to the same function) and skipped the
 * cancellation gate.
 */
class UFStatusCallBack : UFRestCallBackBase
{
	protected autoptr UFWeakRef m_Target; // see UFWeakRef: a Class-typed weak pointer is never auto-nulled
	protected string Function;
	protected string OID;
	protected bool m_Done; // first terminal event wins - the engine may re-fire OnError (RetryCount > 1)

	void UFStatusCallBack(Class instance, string function, int id, string oid){
		m_Target = new UFWeakRef(instance);
		Function = function;
		// 'id' is -1 at construction; RegisterCall() stamps the real id into m_UFid via SetId().
		m_UFid = id;
		OID = oid;
	}

	protected void Dispatch(int status, StatusObject obj){
		Class inst = m_Target.Get();
		if (inst && Function != ""){
			g_Game.GameScript.CallFunctionParams(inst, Function, NULL, new Param4<int, int, string, autoptr StatusObject>(m_UFid, status, OID, obj));
		}
	}

	override void OnError(int errorCode) {
		if (m_Done) return; // terminal event already handled for this request (engine double-fire)
		m_Done = true;
		if (!UF().IsCallCanceled(m_UFid)){
			Dispatch(UF_ERROR, NULL);
		}
		super.OnError(errorCode);
	};

	override void OnTimeout() {
		if (m_Done) return; // terminal event already handled for this request (engine double-fire)
		m_Done = true;
		if (!UF().IsCallCanceled(m_UFid)){
			Dispatch(UF_TIMEOUT, NULL);
		}
		super.OnTimeout();
	};

	override void OnSuccess(string data, int dataSize) {
		if (m_Done) return; // terminal event already handled for this request (engine double-fire)
		m_Done = true;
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
		} else if (obj.Status == "NotSetup"){
			Dispatch(UF_NOTSETUP, obj); // was folded into UF_NOTFOUND; UF_NOTSETUP exists for exactly this
		} else if (obj.Status == "NotFound"){
			Dispatch(UF_NOTFOUND, obj);
		} else {
			Dispatch(UF_ERROR, obj);
		}
		super.OnSuccess(data, dataSize);
	};
};
