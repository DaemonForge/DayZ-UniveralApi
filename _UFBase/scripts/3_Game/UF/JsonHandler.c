class UJSONHandler<Class T>
{
	protected static ref JsonSerializer m_Serializer = new JsonSerializer;
	
	static bool FromString(string stringData, out T data)
	{
		string error;
		if (!m_Serializer)
			m_Serializer = new JsonSerializer;
		
		if (stringData == "" || !m_Serializer.ReadFromString(data, stringData, error)) {
			// Was Error2(), which raises a Virtual Machine Exception + crash-log line on EVERY
			// failed parse. A parse failure here is a normal, recoverable outcome: the caller
			// checks this bool return and forwards UF_JSONERROR (see objectcallback.c OnSuccess,
			// which already logs a slice of the offending body). Logging quietly to the RPT
			// instead stops a bad/legacy document (e.g. a numeric ConfigVersion that can't coerce
			// to a script string) from spamming VM exceptions on every ~5s retry. Note: UFLog is
			// not usable here - it lives in _UFramework, which loads AFTER _UFBase.
			PrintToRPT("[UF] FromString parse failed: " + error);
			return false;
		}
		return true;
	}
	
	static string ToString(T data)
	{
		string stringData;
		if (!m_Serializer)
			m_Serializer = new JsonSerializer;

		if (!m_Serializer.WriteToString(data, false, stringData)) {
			Print(stringData);
			Error2("[UF] TO STRING", "Error Creating JSON from Data");
			return "{}";
		}
		
		return stringData;
	}
	
	static bool GetString(T data, out string stringData)
	{
		if (!m_Serializer)
			m_Serializer = new JsonSerializer;

		if (!m_Serializer.WriteToString(data, false, stringData)) {
			Print(stringData);
			Error2("[UF] GET STRING", "Error Creating JSON from Data");
			return false;
		}
		
		return true;
	}

	static void FromFile(string path, out T data)
	{
		if (!FileExist(path)) {
			Print("File At" + path + " could not be found");
			return;
		}

		FileHandle fh = OpenFile(path, FileMode.READ);
		string jsonData;
		string error;

		if (fh) {
			
			string line;
			while (FGets(fh, line) >= 0) { // a blank line returns 0, which ended the read early (vanilla JsonFileLoader loops on >= 0)
				jsonData = jsonData + "\n" + line;
			}

			CloseFile(fh);
			
			bool success = m_Serializer.ReadFromString(data, jsonData, error);
			
			if (error != "" || !success) {
				Error2("File At" + path + " could not be parsed",error);
			}
		} else {
			Error2("File At" + path + " could not be opened","");
		}
	}
	
	static void ToFile(string path, T data)
	{
		FileHandle fh = OpenFile(path, FileMode.WRITE);
			
		if (!fh) {
			Print("File At" + path + " could not be created");
			return;
		} 
		
		string jsonData;
		bool success = m_Serializer.WriteToString(data, true, jsonData);

		if (success && jsonData != string.Empty) {
			FPrintln(fh, jsonData);
		} else {
			Error2("File At" + path + " could not be saved","");
		}
		CloseFile(fh);
	}

};