/**
 * Class: UApiEndpoint
 * -------------------
 * A subclass of UFBaseEndpoint that defines several methods for interacting with
 * a server API. This class supports various endpoints including Steam server queries,
 * random number generation, cryptocurrency pricing and conversion, as well as API status checks.
 *
 * Methods:
 *
 * SteamQuery(string ip, string queryPort, Class cbInstance, string cbFunction, string oid = "", bool ReturnString = false)
 * -----------------------------------------------------------------------------------------------
 * Executes a Steam-based server query which returns a UFServerStatus object.
 *
 * Parameters:
 *   ip          - The IP address of the server.
 *   queryPort   - The query port as a string.
 *   cbInstance  - Callback instance to be notified upon query completion.
 *   cbFunction  - Name of the callback function.
 *   oid         - (Optional) An object identifier to help track the callback.
 *   ReturnString- (Optional) If true, the callback will return a string response.
 *
 * Returns:
 *   An integer callback id (cid). Returns -1 if there is an error (e.g., invalid parameters).
 *
 *
 * ServerQuery(string ip, string queryPort, Class cbInstance, string cbFunction, string oid = "")
 * -----------------------------------------------------------------------------------------------
 * Executes a server query to return a UFServerStatus object using a direct callback mechanism.
 * (Note: This method is marked "To Be removed".)
 *
 * Parameters:
 *   ip         - The IP address of the server.
 *   queryPort  - The query port as a string.
 *   cbInstance - Callback instance to be notified upon query completion.
 *   cbFunction - Name of the callback function.
 *   oid        - (Optional) An object identifier to help track the callback.
 *
 * Returns:
 *   An integer callback id (cid). Returns -1 if there is an error.
 *
 *
 * ServerQueryObj(string ip, string queryPort, Class cbInstance, string cbFunction, string oid = "")
 * -----------------------------------------------------------------------------------------------
 * Executes a server query and utilizes a nested callback structure to return a UFServerStatus object.
 *
 * Parameters:
 *   ip         - The IP address of the server.
 *   queryPort  - The query port as a string.
 *   cbInstance - Callback instance to be notified upon query completion.
 *   cbFunction - Name of the callback function.
 *   oid        - (Optional) An object identifier to help track the callback.
 *
 * Returns:
 *   An integer callback id (cid). Returns -1 if there is an error.
 *
 *
 * RandomNumbers(int count, Class cbInstance, string cbFunction, string oid = "", bool ReturnString = false)
 * -----------------------------------------------------------------------------------------------
 * Requests an array of random numbers and returns a URandomNumberResponse.
 *
 * Parameters:
 *   count       - The number of random numbers requested. Defaults to 4096 if -1.
 *   cbInstance  - Callback instance to be notified upon completion.
 *   cbFunction  - Name of the callback function.
 *   oid         - (Optional) An object identifier for the callback.
 *   ReturnString- (Optional) If true, the response is returned as a string.
 *
 * Returns:
 *   An integer callback id (cid). Returns -1 if there is an error (e.g., count is out of bounds).
 *
 *
 * CryptoPrice(string from, string to, Class cbInstance, string cbFunction, string oid = "", bool ReturnString = false)
 * -----------------------------------------------------------------------------------------------
 * Retrieves the market price for a cryptocurrency conversion and returns a UCryptoConvertResult.
 *
 * Parameters:
 *   from        - The source cryptocurrency.
 *   to          - The target cryptocurrency.
 *   cbInstance  - Callback instance to be notified upon query completion.
 *   cbFunction  - Name of the callback function.
 *   oid         - (Optional) An object identifier for the callback.
 *   ReturnString- (Optional) If true, the response is returned as a string.
 *
 * Returns:
 *   An integer callback id (cid). Returns -1 if there is an error.
 *
 *
 * CryptoConvert(string from, string to, float value, Class cbInstance, string cbFunction, string oid = "", bool ReturnString = false)
 * -----------------------------------------------------------------------------------------------
 * Converts a specified value from one cryptocurrency to another, returning a UCryptoConvertResult.
 *
 * Parameters:
 *   from        - The source cryptocurrency.
 *   to          - The target cryptocurrency.
 *   value       - The amount to be converted (must be greater than 0).
 *   cbInstance  - Callback instance to handle the conversion result.
 *   cbFunction  - Name of the callback function.
 *   oid         - (Optional) An object identifier for the callback.
 *   ReturnString- (Optional) If true, the response is returned as a string.
 *
 * Returns:
 *   An integer callback id (cid). Returns -1 if there is an error.
 *
 *
 * Crypto(TStringArray from, string to, Class cbInstance, string cbFunction, string oid = "", bool ReturnString = false)
 * -----------------------------------------------------------------------------------------------
 * Retrieves a map of live cryptocurrency market prices, returning a UCryptoResults object.
 *
 * Parameters:
 *   from        - An array of source cryptocurrencies.
 *   to          - The target cryptocurrency.
 *   cbInstance  - Callback instance to handle the market prices response.
 *   cbFunction  - Name of the callback function.
 *   oid         - (Optional) An object identifier for the callback.
 *   ReturnString- (Optional) If true, the response is returned as a string.
 *
 * Returns:
 *   An integer callback id (cid). Returns -1 if there is an error (e.g., empty source array or invalid target).
 *
 *
 * Status(Class cbInstance, string cbFunction, string oid = "", bool ReturnString = false)
 * -----------------------------------------------------------------------------------------------
 * Retrieves the API status details, including version number and other metadata, returning a UFStatus object.
 *
 * Parameters:
 *   cbInstance  - Callback instance to be notified upon retrieval of the status.
 *   cbFunction  - Name of the callback function.
 *   oid         - (Optional) An object identifier for the callback.
 *   ReturnString- (Optional) If true, the response is returned as a string.
 *
 * Returns:
 *   An integer callback id (cid). Returns -1 if there is an error.
 */
class UApiEndpoint extends UFBaseEndpoint {
	
	/**
	 * Queries a game server via Steam query protocol.
	 * 
	 * @param ip Server IP address
	 * @param queryPort Server query port
	 * @param cbInstance Object to call callback on
	 * @param cbFunction Callback method name
	 * @param oid Optional object ID for callback context
	 * @param ReturnString If true, returns raw string instead of UFServerStatus object
	 * @return Call ID or -1 on error
	 * 
	 * @usage UF().api().SteamQuery("127.0.0.1", "27016", this, "OnServerStatus");
	 * @note Callback signature: void OnServerStatus(int cid, int status, string oid, UFServerStatus data)
	 */
	int SteamQuery(string ip, string queryPort, Class cbInstance, string cbFunction, string oid = "", bool ReturnString = false){
		if (!g_UFramework){
			UFLog.Err("[UF] g_UFramework is NULL - framework not ready");
			return -1;
		}
		int cid = -1;
		string endpoint = "ServerQuery/Status/" + ip + "/" + queryPort;
		
		autoptr UFRestCallBackBase DBCBX;
		if (cbInstance && cbFunction != "" && ReturnString){
			DBCBX = new UDBCallBack(cbInstance, cbFunction, cid, oid);
		} else if (cbInstance && cbFunction != ""){
			DBCBX = new UNestedCallBack(new UFCallback<UFServerStatus>(cbInstance, cbFunction, oid));
		}
		
		if (  ip && ip != "" && queryPort && queryPort != "" && DBCBX){
			autoptr RestCallback rcb = RestCallback.Cast(g_UFramework.RegisterCall(DBCBX, cid));
			Post(endpoint, "{}", rcb);
		} else {
			UFLog.Err("[Api] Error ServerQuery IP:" + ip + " Port:" + queryPort);
			cid = -1;
		}
		return cid;
	}
	
	/**
	 * Queries a game server via Steam query protocol (DEPRECATED - use SteamQuery instead).
	 * 
	 * @param ip Server IP address
	 * @param queryPort Server query port
	 * @param cbInstance Object to call callback on
	 * @param cbFunction Callback method name
	 * @param oid Optional object ID for callback context
	 * @return Call ID or -1 on error
	 * 
	 * @deprecated Use SteamQuery() instead - this method will be removed
	 * @note Returns raw callback string instead of typed object
	 */
	int ServerQuery(string ip, string queryPort, Class cbInstance, string cbFunction, string oid = ""){
		if (!g_UFramework){
			UFLog.Err("[UF] g_UFramework is NULL - framework not ready");
			return -1;
		}
		int cid = -1;
		string endpoint = "ServerQuery/Status/" + ip + "/" + queryPort;
		
		autoptr UFRestCallBackBase DBCBX;
		if (cbInstance && cbFunction != ""){
			DBCBX = new UDBCallBack(cbInstance, cbFunction, cid, oid);
		} else {
			DBCBX = new USilentCallBack();
		}
		
		if (  ip && ip != "" && queryPort && queryPort != "" && DBCBX){
			autoptr RestCallback rcb = RestCallback.Cast(g_UFramework.RegisterCall(DBCBX, cid));
			Post(endpoint, "{}", rcb);
		} else {
			UFLog.Err("[Api] Error ServerQuery IP:" + ip + " Port:" + queryPort);
			cid = -1;
		}
		return cid;
	}
	
	/**
	 * Queries a game server via Steam query protocol with typed callback.
	 * 
	 * @param ip Server IP address
	 * @param queryPort Server query port
	 * @param cbInstance Object to call callback on
	 * @param cbFunction Callback method name
	 * @param oid Optional object ID for callback context
	 * @return Call ID or -1 on error
	 * 
	 * @usage UF().api().ServerQueryObj("127.0.0.1", "27016", this, "OnServerData");
	 * @note Callback signature: void OnServerData(int cid, int status, string oid, UFServerStatus data)
	 * @note Prefer using SteamQuery() for consistency
	 */
	int ServerQueryObj(string ip, string queryPort, Class cbInstance, string cbFunction, string oid = ""){
		if (!g_UFramework){
			UFLog.Err("[UF] g_UFramework is NULL - framework not ready");
			return -1;
		}
		int cid = -1;
		string endpoint = "ServerQuery/Status/" + ip + "/" + queryPort;
		
		if (  ip && ip != "" && queryPort && queryPort != "" ){
			autoptr UNestedCallBack ncb = new UNestedCallBack(new UFCallback<UFServerStatus>(cbInstance, cbFunction, oid));
			autoptr RestCallback rcb = RestCallback.Cast(g_UFramework.RegisterCall(ncb, cid));
			Post(endpoint, "{}", rcb);
		} else {
			UFLog.Err("[Api] Error ServerQuery IP:" + ip + " Port:" + queryPort);
			cid = -1;
		}
		return cid;
	}
	
	/**
	 * Requests quantum random numbers from the API.
	 * 
	 * @param count Number of random numbers (1-4096, or -1 for default 4096)
	 * @param cbInstance Object to call callback on
	 * @param cbFunction Callback method name
	 * @param oid Optional object ID for callback context
	 * @param ReturnString If true, returns raw string instead of URandomNumberResponse
	 * @return Call ID or -1 on error
	 * 
	 * @usage UF().api().RandomNumbers(1000, this, "OnRandoms");
	 * @note Callback signature: void OnRandoms(int cid, int status, string oid, URandomNumberResponse data)
	 */
	int RandomNumbers(int count, Class cbInstance, string cbFunction, string oid = "", bool ReturnString = false){
		if (!g_UFramework){
			UFLog.Err("[UF] g_UFramework is NULL - framework not ready");
			return -1;
		}
		int cid = -1;
		string endpoint = "Random";
		if (count == -1){
			count = 4096;
		}
		autoptr UFRestCallBackBase DBCBX;
		if (cbInstance && cbFunction != "" && ReturnString){
			DBCBX = new UDBCallBack(cbInstance, cbFunction, cid, oid);
		} else if (cbInstance && cbFunction != ""){
			DBCBX = new UNestedCallBack(new UFCallback<URandomNumberResponse>(cbInstance, cbFunction, oid));
		}
		
		autoptr URandomNumberRequest randomreq = new URandomNumberRequest(count);
		
		if (  count > 0 && count <= 4096 && randomreq && DBCBX){
			autoptr RestCallback rcb = RestCallback.Cast(g_UFramework.RegisterCall(DBCBX, cid));
			Post(endpoint, randomreq.ToJson(), rcb);
		} else {
			Error2("[UF] [Api] Error Random", "Count: " +  count + " CID:" + cid);
			cid = -1;
		}
		return cid;
	}
	
	/**
	 * Gets the current market price for cryptocurrency conversion.
	 * 
	 * @param from Source cryptocurrency symbol
	 * @param to Target cryptocurrency symbol
	 * @param cbInstance Object to call callback on
	 * @param cbFunction Callback method name
	 * @param oid Optional object ID for callback context
	 * @param ReturnString If true, returns raw string instead of UCryptoConvertResult
	 * @return Call ID or -1 on error
	 * 
	 * @usage UF().api().CryptoPrice("BTC", "USD", this, "OnPrice");
	 * @note Callback signature: void OnPrice(int cid, int status, string oid, UCryptoConvertResult data)
	 */
	int CryptoPrice(string from, string to, Class cbInstance, string cbFunction, string oid = "", bool ReturnString = false){
		if (!g_UFramework){
			UFLog.Err("[UF] g_UFramework is NULL - framework not ready");
			return -1;
		}
		int cid = -1;
		string endpoint = "Crypto/Price/" + from + "/" + to;
		autoptr UFRestCallBackBase DBCBX;
		if (cbInstance && cbFunction != "" && ReturnString){
			DBCBX = new UDBCallBack(cbInstance, cbFunction, cid, oid);
		} else if (cbInstance && cbFunction != "") {
			DBCBX = new UNestedCallBack(new UFCallback<UCryptoConvertResult>(cbInstance, cbFunction, oid));
		}
		
		if ( from && to && DBCBX){
			autoptr RestCallback rcb = RestCallback.Cast(g_UFramework.RegisterCall(DBCBX, cid));
			Post(endpoint, "{}", rcb);
		} else {
			Error2("[UF] [Api] Error Crypto Price", "From: " +  from + " To: " +  to + " CID:" + cid);
			cid = -1;
		}
		return cid;
	}
	
	/**
	 * Converts a cryptocurrency amount from one currency to another.
	 * 
	 * @param from Source cryptocurrency symbol
	 * @param to Target cryptocurrency symbol
	 * @param value Amount to convert (must be > 0)
	 * @param cbInstance Object to call callback on
	 * @param cbFunction Callback method name
	 * @param oid Optional object ID for callback context
	 * @param ReturnString If true, returns raw string instead of UCryptoConvertResult
	 * @return Call ID or -1 on error
	 * 
	 * @usage UF().api().CryptoConvert("BTC", "USD", 1.5, this, "OnConverted");
	 * @note Callback signature: void OnConverted(int cid, int status, string oid, UCryptoConvertResult data)
	 */
	int CryptoConvert(string from, string to, float value, Class cbInstance, string cbFunction, string oid = "", bool ReturnString = false){
		if (!g_UFramework){
			UFLog.Err("[UF] g_UFramework is NULL - framework not ready");
			return -1;
		}
		int cid = -1;
		string endpoint = "Crypto/Convert/" + from + "/" + to;
		autoptr UFRestCallBackBase DBCBX;
		if (cbInstance && cbFunction != "" && ReturnString){
			DBCBX = new UDBCallBack(cbInstance, cbFunction, cid, oid);
		} else if (cbInstance && cbFunction != "") {
			DBCBX = new UNestedCallBack(new UFCallback<UCryptoConvertResult>(cbInstance, cbFunction, oid));
		}
		
		autoptr UCryptoConvertRequest req = new UCryptoConvertRequest(value);
		
		if ( from && to && value > 0 && DBCBX){
			autoptr RestCallback rcb = RestCallback.Cast(g_UFramework.RegisterCall(DBCBX, cid));
			Post(endpoint, req.ToJson(), rcb);
		} else {
			Error2("[UF] [Api] Error Crypto Convert", "From: " +  from + " To: " +  to + " Value: " + value + " CID:" + cid);
			cid = -1;
		}
		return cid;
	}
	
	/**
	 * Gets live market prices for multiple cryptocurrencies.
	 * 
	 * @param from Array of source cryptocurrency symbols
	 * @param to Target cryptocurrency symbol
	 * @param cbInstance Object to call callback on
	 * @param cbFunction Callback method name
	 * @param oid Optional object ID for callback context
	 * @param ReturnString If true, returns raw string instead of UCryptoResults
	 * @return Call ID or -1 on error
	 * 
	 * @usage TStringArray cryptos = {"BTC", "ETH", "DOGE"};
	 *        UF().api().Crypto(cryptos, "USD", this, "OnPrices");
	 * @note Callback signature: void OnPrices(int cid, int status, string oid, UCryptoResults data)
	 */
	int Crypto(TStringArray from, string to, Class cbInstance, string cbFunction, string oid = "", bool ReturnString = false){
		if (!g_UFramework){
			UFLog.Err("[UF] g_UFramework is NULL - framework not ready");
			return -1;
		}
		int cid = -1;
		string endpoint = "Crypto/" + to;
		autoptr UFRestCallBackBase DBCBX;
		if (cbInstance && cbFunction != "" && ReturnString){
			DBCBX = new UDBCallBack(cbInstance, cbFunction, cid, oid);
		} else if (cbInstance && cbFunction != "") {
			DBCBX = new UNestedCallBack(new UFCallback<UCryptoResults>(cbInstance, cbFunction, oid));
		}
		
		if (!from || from.Count() == 0 || to == ""){
			Error2("[UF] [Api] Error Crypto", "'from' must be a non-empty array and 'to' a currency code"); // was dereferenced NULL twice below
			return -1;
		}
		autoptr UCryptoRequest req = new UCryptoRequest(from);

		if ( from && from.Count() > 0 && to && DBCBX){
			autoptr RestCallback rcb = RestCallback.Cast(g_UFramework.RegisterCall(DBCBX, cid));
			Post(endpoint, req.ToJson(), rcb);
		} else {
			Error2("[UF] [Api] Error Crypto", "From: " +  from.Count() + " To: " +  to + " CID:" + cid);
			cid = -1;
		}
		return cid;
	}
	
	/**
	 * Generates text-to-speech audio using OpenAI TTS.
	 * 
	 * @param voiceID Voice to use: alloy, ash, ballad, coral, echo, fable, onyx, nova, sage, shimmer, verse
	 * @param msg UTTSMessage object with text and options
	 * @param cbInstance Object to call callback on
	 * @param cbFunction Callback method name
	 * @return Call ID or -1 on error
	 * 
	 * @usage auto msg = new UTTSMessage("Hello world");
	 *        UF().api().TTSGenerate(UTTSVoice.NOVA, msg, this, "OnTTSReady");
	 * @note See UTTSVoice constants for valid voice IDs
	 */
	int TTSGenerate(string voiceID, UTTSMessage msg, Class cbInstance, string cbFunction  ){
		if (!g_UFramework){
			UFLog.Err("[UF] g_UFramework is NULL - framework not ready");
			return -1;
		}
		int cid = -1;
		string endpoint = "TTS/Generate/" + voiceID;
		
		if (voiceID != "" && msg){
			autoptr UNestedCallBack ncb = new UNestedCallBack(new UGenTTSCallback(cbInstance, cbFunction, voiceID));
			autoptr RestCallback rcb = RestCallback.Cast(g_UFramework.RegisterCall(ncb, cid));
			Post(endpoint, msg.ToJson(), rcb);
		} else {
			Error2("[UF] [Api] TTSGenerate - Play Audio", " voiceID: " +  voiceID);
			cid = -1;
		}
		return cid;
	}
	
	/**
	 * Checks the generation status of a TTS audio request.
	 * 
	 * @param ttsId The TTS ID returned from TTSGenerate
	 * @param cbInstance Object to call callback on
	 * @param cbFunction Callback method name
	 * @return Call ID or -1 on error
	 * 
	 * @usage UF().api().TTSStatus(ttsId, this, "OnTTSStatus");
	 */
	int TTSStatus(string ttsId, Class cbInstance, string cbFunction ){
		if (!g_UFramework){
			UFLog.Err("[UF] g_UFramework is NULL - framework not ready");
			return -1;
		}
		int cid = -1;
		string endpoint = "TTS/Status/" + ttsId;
		
		if (ttsId != ""){
			autoptr UNestedCallBack ncb = new UNestedCallBack(new UTTSStatusCallback(cbInstance, cbFunction, ttsId));
			autoptr RestCallback rcb = RestCallback.Cast(g_UFramework.RegisterCall(ncb, cid));
			Post(endpoint, "{}", rcb);
		} else {
			Error2("[UF] [Api] TTSStatus", " ttsId: " +  ttsId);
			cid = -1;
		}
		return cid;
	}
	
	/**
	 * Downloads TTS audio file to client (fire-and-forget).
	 * 
	 * @param ttsId The TTS ID from successful TTSGenerate
	 * @return Call ID or -1 on error
	 * 
	 * @usage UF().api().TTSDownload(ttsId);
	 * @note Client-only - returns -1 on server
	 */
	int TTSDownload(string ttsId){
		if (g_Game.IsDedicatedServer()) {
			Error2("[UF] TTSDownload Called from Server", " TTSid: " + ttsId);
			return -1;
		}
		if (!g_UFramework){
			UFLog.Err("[UF] g_UFramework is NULL - framework not ready");
			return -1;
		}
		int cid = -1;
		string endpoint = "TTS/Download/" + ttsId;
		
		if (ttsId != ""){
			autoptr UFRestCallBackBase ncb = new UFDownloadTTS(ttsId);
			autoptr RestCallback rcb = RestCallback.Cast(g_UFramework.RegisterCall(ncb, cid));
			Post(endpoint, "{}", rcb);
		} else {
			Error2("[UF] [Api] TTSDownload - Play Audio", " ttsId: " +  ttsId);
			cid = -1;
		}
		return cid;
	}
	
	/**
	 * Downloads TTS audio file to client with callback notification.
	 * 
	 * @param ttsId The TTS ID from successful TTSGenerate
	 * @param cbInstance Object to call callback on
	 * @param cbFunction Callback method name
	 * @return Call ID or -1 on error
	 * 
	 * @usage UF().api().TTSDownload(ttsId, this, "OnDownloaded");
	 * @note Client-only - returns -1 on server
	 */
	int TTSDownload(string ttsId, Class cbInstance, string cbFunction){
		if (g_Game.IsDedicatedServer()) {
			Error2("[UF] TTSDownload Called from Server", " TTSid: " + ttsId);
			return -1;
		}
		if (!g_UFramework){
			UFLog.Err("[UF] g_UFramework is NULL - framework not ready");
			return -1;
		}
		int cid = -1;
		string endpoint = "TTS/Download/" + ttsId;
		
		if (ttsId != ""){
			autoptr UFRestCallBackBase ncb = new UDLTTSNestedCallback(new UDLTTSCallback(cbInstance, cbFunction, ttsId));
			autoptr RestCallback rcb = RestCallback.Cast(g_UFramework.RegisterCall(ncb, cid));
			Post(endpoint, "{}", rcb);
		} else {
			Error2("[UF] [Api] TTSDownload - Play Audio", " ttsId: " +  ttsId);
			cid = -1;
		}
		return cid;
	}
	
	/**
	 * Downloads (if needed) and plays TTS audio.
	 * 
	 * @param ttsId The TTS ID from successful TTSGenerate
	 * @return Call ID or -1 on error/already playing
	 * 
	 * @usage UF().api().TTSPlay(ttsId);
	 * @note Client-only - returns -1 on server
	 * @note Auto-downloads if file not already cached
	 */
	int TTSPlay(string ttsId){
		if (g_Game.IsDedicatedServer()) {
			Error2("[UF] PlayTTS Called from Server", " TTSid: " + ttsId);
			return -1;
		}
		if (!GetUFVideoPlayer()){
			Error2("[UF] PlayTTS Called But GetUFVideoPlayer is null", " TTSid: " + ttsId);
			return -1;
		}
		if (FileExist("$saves:" + ttsId + ".mp4")){
			UFLog.Debug("PlayTTS ttsId already downloaded");
			GetUFVideoPlayer().AddToQueue(ttsId); // plays now when idle, otherwise queues behind the current clip instead of dropping it
			return -1;
		}
		return TTSDownload(ttsId, GetUFVideoPlayer(), "UCBHandlePlay");
	}
	
	/**
	 * Gets API service status, version, and capabilities.
	 * 
	 * @param cbInstance Object to call callback on
	 * @param cbFunction Callback method name
	 * @param oid Optional object ID for callback context
	 * @param ReturnString If true, returns raw string instead of UFStatus object
	 * @return Call ID or -1 on error
	 * 
	 * @usage UF().api().Status(this, "OnStatus");
	 * @note Callback signature: void OnStatus(int cid, int status, string oid, UFStatus data)
	 * @note UFStatus contains version, Discord/OpenAI availability, error status
	 */
	int Status(Class cbInstance, string cbFunction, string oid = "", bool ReturnString = false){
		if (!g_UFramework){
			UFLog.Err("[UF] g_UFramework is NULL - framework not ready");
			return -1;
		}
		int cid = -1;
		
		autoptr UFRestCallBackBase DBCBX;
		if (cbInstance && cbFunction != "" && ReturnString){
			DBCBX = new UDBCallBack(cbInstance, cbFunction, cid, oid);
		} else if (cbInstance && cbFunction != ""){
			DBCBX = new UNestedCallBack(new UFCallback<UFStatus>(cbInstance, cbFunction, oid));
		} else {
			DBCBX = new USilentCallBack();
		}
		
		autoptr RestCallback rcb = RestCallback.Cast(g_UFramework.RegisterCall(DBCBX, cid));
		Post("Status", "{}", rcb);
		return cid;
	}
}