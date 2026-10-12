class UFDLDiscordAvatarCallback : UFRestCallBackBase
{	
    string m_oid;
	
	void UFDLDiscordAvatarCallback(string oid){
		m_oid = oid;
	}
	
	override void OnError(int errorCode) {
		// A 4xx (CLIENTERROR) means the service has no avatar for this player
		// (404 NotFound) or rejected the request - a normal outcome, not a crash.
		// Log it quietly and keep the default discord icon. Reserve the loud Err
		// (which writes a crash dump) for genuine server/unknown/timeout failures.
		if (errorCode == ERestResultState.EREST_ERROR_CLIENTERROR){
			UFLog.Debug("[UFDLDiscordAvatarCallback] no avatar available for this player (client error " + errorCode + ") - keeping default discord icon");
		} else {
			UFLog.Err("[UFDLDiscordAvatarCallback] avatar download failed: " + UUtil.RestErrorToString(errorCode) + "(" + errorCode + ")");
		}
		super.OnError(errorCode);
	};
	override void OnTimeout() {
		UFLog.Err("[UFDLDiscordAvatarCallback] Save of a File Timeout");
		super.OnTimeout();
	};
	
	override void OnSuccess(string data, int dataSize) {
        // The image service returns short plain-text sentinels for the no-avatar /
        // error cases ("Error", "NotFound", "BadRequest"). Those are NOT base64 -
        // feeding them to DecodeBase64 wrote a corrupt .edds (a white/broken avatar)
        // and, on a non-multiple-of-4 length like "BadRequest", crashed the client.
        // A real EDDS avatar is thousands of chars, so anything this small is a failure.
        if (data && dataSize > 256 && data != "Error")
        {
			string filename =  "$saves:" + m_oid + ".edds";
			if (FileExist(filename)){
				DeleteFile(filename);
			}
        	UFLog.Debug("[UFDLDiscordAvatarCallback] Saving " + filename + " Size: " + dataSize);
            UUtil.SaveBase64ToFileSplit(data, filename);
            // The widget may already show the previous (other account's) file at this path - refresh it
            // once the split save has landed instead of waiting for the 30-minute profile refresh.
            g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).CallLater(g_Game.UpdateDiscordLoggedInWidget, 250, false);

			super.OnSuccess(data,dataSize);
			return
        }
        UFLog.Err("[UFDLDiscordAvatarCallback] no avatar image returned (size " + dataSize + ", body: '" + data + "') - keeping default discord icon");
		super.OnSuccess(data,dataSize);
	}

	
}