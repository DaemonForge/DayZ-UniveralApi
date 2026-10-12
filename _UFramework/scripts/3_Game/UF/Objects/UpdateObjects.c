class UUpdateData extends UFObject_Base {
	string Element;
	string Operation = UpdateOpts.SET; // set | push | pull | unset | mul | rename | pullAll
	string Value;
	
	void UUpdateData(string element, string value, string operation = UpdateOpts.SET){
		Element = element;
		Value = value;
		Operation = operation;
	}
	
	override string ToJson(){
		string jsonString = UJSONHandler<UUpdateData>.ToString(this);
		return jsonString;
	}
	
};
class UDBQueryUpdateResponse extends StatusObject {
	string Element;
	string Mod;
	int Count;
}

class UDBUpdateResponse extends UDBTransactionResponse {
}

class UDBTransactionResponse extends StatusObject {
    float Value; // the new value - or, on a refused bounded transaction, the current one (the Update routes never send it)
    string ID;
    string Element;
	string Mod;
}