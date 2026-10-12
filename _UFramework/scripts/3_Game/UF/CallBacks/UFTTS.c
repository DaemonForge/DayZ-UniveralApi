/*
 * UFDownloadAudio Class:
 * -----------------------
 * Inherits from: UFRestCallBackBase
 *
 * Description:
 *   Handles the process of downloading and saving audio content.
 *   This class primarily validates and processes the base64 encoded data received from a REST call,
 *   saves it as an MP4 file in a designated saves directory, and logs success or error messages.
 *
 * Constructor:
 *   UFDownloadTTS(string oid)
 *     - Initializes the instance with a unique identifier (oid) that is later used to generate the filename.
 *
 * Overridden Methods:
 *   OnError(int errorCode)
 *     - Logs an error message indicating that the file save operation has failed,
 *       providing the error code for debugging.
 *     - Invokes the parent class’s OnError method to ensure further error handling.
 *
 *   OnTimeout()
 *     - Logs a timeout message indicating that the file save operation timed out.
 *     - Calls the parent class’s OnTimeout to allow for standard timeout processing.
 *
 *   OnSuccess(string data, int dataSize)
 *     - Validates that the incoming data is non-empty, of sufficient size, and not an error indicator.
 *     - Constructs a filename using the provided oid and a fixed ".mp4" extension.
 *     - Saves the base64 encoded file data using UUtil.SaveBase64ToFileSplit.
 *     - Logs a success message after saving the file.
 *     - Calls the parent class’s OnSuccess method for any additional processing.
 *     - If validation fails, logs an error message and delegates handling to the parent class.
 */
class UFDownloadTTS : UFRestCallBackBase
{
    string m_oid;
	
	void UFDownloadTTS(string oid){
		m_oid = oid;
	}
	
	override void OnError(int errorCode) {
		UFLog.Err("[UFDownloadAudio] Save of a File Failed errorCode: " + errorCode);
		
		super.OnError(errorCode);
	};
	override void OnTimeout() {
		UFLog.Err("[UFDownloadAudio] Save of a File Timeout");
		super.OnTimeout();
	};
	
	override void OnSuccess(string data, int dataSize) {
		// The service returns plain status words ("NotFound"/"Pending"/"Error") with HTTP 200
		// when the job isn't ready; only a real base64 file body should be saved.
        if (data && dataSize > 1 && data != "" && data != "Error" && data != "NotFound" && data != "Pending")
        {
			string filename =  "$saves:" + m_oid + ".mp4";
            UUtil.SaveBase64ToFileSplit(data, filename);
			UFLog.Debug("[UFDownloadAudio] File '" + filename + "' saved successfully.");

			super.OnSuccess(data,dataSize);
			return
        }
        UFLog.Err("[UFDownloadAudio] TTS download not saved - response was not a file (data: " + data + ")");
		super.OnSuccess(data,dataSize);
	}

	
}

/*
 * UDLTTSNestedCallback Class:
 * --------------------------------
 * Inherits from: UNestedCallBack
 *
 * Description:
 *   Serves as an intermediary callback handling nested responses for audio file operations.
 *   Specifically, it deals with additional validation and file saving when the async request
 *   returns a success response.
 *
 * Overridden Methods:
 *   OnSuccess(string data, int dataSize)
 *     - Checks if the original call has been canceled; if so, logs this event and calls the parent callback.
 *     - Validates the size and content of the data to ensure that it is not empty.
 *     - Constructs a filename using the oid from the associated primary callback.
 *     - Saves the base64 encoded data using UUtil.SaveBase64ToFile.
 *     - Logs a success message after saving the file.
 *     - Delegates further processing to the parent class’s OnSuccess method.
 */
class UDLTTSNestedCallback : UNestedCallBack
{
	override void OnSuccess(string data, int dataSize) {
		if (!m_CB){
			return; //terminal event already handled for this request (engine double-fire)
		}
		if (UF().IsCallCanceled(m_UFid)){
			UFLog.Debug("Call " + m_UFid + " not called as it was requested to be canceled - OnSuccess");
			super.OnSuccess(data, dataSize); // super drops the canceled response and clears the callback
			return;
		}
		// The service returns plain status words ("NotFound"/"Pending"/"Error") with HTTP 200
		// when the job isn't ready; only a real base64 file body should be saved. For anything
		// else, hand super an empty body so it forwards UF_EMPTY and clears the callback once -
		// never dispatch to GetCB() directly here or the caller fires twice.
		if (dataSize <= 1 || data == "" || data == "Error" || data == "NotFound" || data == "Pending"){
			super.OnSuccess("", 0);
			return;
		}
		string filename =  "$saves:" + GetCB().GetOID() + ".mp4";
        UUtil.SaveBase64ToFile(data, filename);
		UFLog.Debug("[UFDownloadTTS] File '" + filename + "' saved successfully.");

		super.OnSuccess(data,dataSize);
	}
}


/*
 * UDLTTSCallback Class:
 * -------------------------
 * Inherits from: UFCallbackBase
 *
 * Description:
 *   Provides callback functionality that integrates with the game’s scripting engine.
 *   It formats and forwards responses from audio file operations to specified game script functions.
 *
 * Overridden Methods:
 *   OnError(int errorCode, int cid)
 *     - If there is a valid target instance and function defined,
 *       invokes the designated game script function, passing:
 *         - Callback id (cid)
 *         - Error code
 *         - Object identifier (OID)
 *         - A literal "Error" string.
 *
 *   OnSuccess(string jsonData, int cid)
 *     - If a valid instance and function exist,
 *       invokes the game script function with:
 *         - Callback id (cid)
 *         - A success constant (UF_SUCCESS)
 *         - Object identifier (OID)
 *         - A literal "Success" string.
 */
class UDLTTSCallback : UFCallbackBase {
	
	override void OnError(int errorCode, int cid) {
		if (GetInstance() && Function != ""){
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, string>(cid, errorCode, OID, "Error"));
		}
	}
		
	override void OnSuccess(string jsonData, int cid) {
		// Download body is the audio file itself; the job id is the OID TTSDownload stored on us.
		// (The TTSId parse that used to live here belongs to the Generate callback below.)
		if (GetInstance() && Function != ""){
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, string>(cid, UF_SUCCESS, OID, "Success"));
		}
	}
}

class UTTSStatusCallback : UFCallbackBase {
	
	override void OnError(int errorCode, int cid) {
		if (GetInstance() && Function != ""){
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, string>(cid, errorCode, OID, "Error"));
		}
	}
		
	override void OnSuccess(string jsonData, int cid) {
		int rstatus = UF_JSONERROR;
		StatusObject obj;
		if (GetInstance() && Function != ""){
			if (UJSONHandler<StatusObject>.FromString(jsonData, obj)){
				if (obj){
					switch (obj.Status) {
						case "Success": // the job is finished and TTSDownload will work; used to fall through as UF_JSONERROR
							rstatus = UF_SUCCESS;
							break;
						case "Pending": // still generating - poll again
							rstatus = UF_AI_PENDING;
							break;
						case "NotFound":
							rstatus = UF_NOTFOUND;
							break;
						case "Empty":
							rstatus = UF_EMPTY;
							break;
						case "Error":
							rstatus = UF_ERROR;
							break;
						case "NoAuth":
							rstatus = UF_UNAUTHORIZED;
							break;
						case "NotSetup":
							rstatus = UF_NOTSETUP;
							break;
					}
					g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, string>(cid, rstatus, OID, obj.Status));
					return;
				}
			}
		}
		OnError(rstatus, cid);
	}
}

class UGenTTSCallback : UFCallbackBase {
	
	override void OnError(int errorCode, int cid) {
		if (GetInstance() && Function != ""){
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, string>(cid, errorCode, OID, "Error"));
		}
	}
		
	override void OnSuccess(string jsonData, int cid) {
		if (GetInstance() && Function != ""){
			// The Generate response ({"TTSId": jobId}) carries the only copy of the job id.
			// Forward it as the audioId (3rd param), which the caller feeds to TTSStatus/TTSDownload.
			string ttsId = "";
			autoptr UTTSStatus resp;
			if (UJSONHandler<UTTSStatus>.FromString(jsonData, resp) && resp){
				ttsId = resp.TTSId;
			}
			int rstatus = UF_SUCCESS;
			if (ttsId == ""){
				rstatus = UF_ERROR;
			}
			g_Game.GameScript.CallFunctionParams(GetInstance(), Function, NULL, new Param4<int, int, string, string>(cid, rstatus, ttsId, "Success"));
		}
	}
}