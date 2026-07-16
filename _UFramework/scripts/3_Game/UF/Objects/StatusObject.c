class StatusObject extends Managed {
	
    string Status =  "Pending"; //Success or Error
	string Error =  "Not an Error Object";
	
}


class UFStatus extends StatusObject {
	
    string Version =  "0.0.0";
	string Discord =  "Disabled";
	string OpenAI =  "Disabled";
	
	int CheckVersion(string version){
		if (version == Version){
			return 0;
		}
		TStringArray ModVerMap = {};
		TStringArray ApiVerMap = {};
		version.Split(".", ModVerMap);
		Version.Split(".", ApiVerMap);
		// Tolerate version strings that aren't exactly x.y.z (missing segments default to 0)
		// instead of indexing past the end of the split result and throwing.
		int ModMajor = 0; int ModMinor = 0; int ModPatch = 0;
		int ApiMajor = 0; int ApiMinor = 0; int ApiPatch = 0;
		if (ModVerMap.Count() > 0) ModMajor = ModVerMap.Get(0).ToInt();
		if (ModVerMap.Count() > 1) ModMinor = ModVerMap.Get(1).ToInt();
		if (ModVerMap.Count() > 2) ModPatch = ModVerMap.Get(2).ToInt();
		if (ApiVerMap.Count() > 0) ApiMajor = ApiVerMap.Get(0).ToInt();
		if (ApiVerMap.Count() > 1) ApiMinor = ApiVerMap.Get(1).ToInt();
		if (ApiVerMap.Count() > 2) ApiPatch = ApiVerMap.Get(2).ToInt();
		if (ModMajor > ApiMajor){
			return 3;
		} 
		if (ModMajor < ApiMajor){
			return -3;
		}
		if (ModMinor > ApiMinor){
			return 2;
		} 
		if (ModMinor < ApiMinor){
			return -2;
		} 
		if (ModPatch > ApiPatch){
			return 1;
		}
		if (ModPatch < ApiPatch){
			return -1;
		}
		return 0;
	}
	
}
