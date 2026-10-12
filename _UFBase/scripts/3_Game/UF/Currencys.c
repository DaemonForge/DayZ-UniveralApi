class UCurrencyValue extends Managed {
	protected string m_TypeClass = "";
	protected int m_Value = 0;
	
	void UCurrencyValue(string itemType, int value){
		m_TypeClass = itemType;
		m_Value = value;
	}

	string TypeClass(){
		return m_TypeClass;
	}
	
	int Value(){
		return m_Value;
	}
}



typedef array<autoptr UCurrencyValue> UCurrencyBase;

class UCurrency extends UCurrencyBase{

	protected static autoptr map<string, autoptr UCurrency> m_UCurrencysMap = new map<string, autoptr UCurrency>;
	
	static UCurrency GetCurrency(string key){
		return m_UCurrencysMap.Get(key);
	}

	//Returns the currency only if it is registered with at least one denomination, NULL otherwise
	static UCurrency GetConfigured(string key){
		UCurrency currency = m_UCurrencysMap.Get(key);
		if (!currency || currency.Count() < 1){
			return NULL;
		}
		return currency;
	}

	static int GetLastIndex(string key){
		UCurrency currency = m_UCurrencysMap.Get(key);
		if (!currency){
			return -1; //unregistered key - callers loop downward from this, so -1 is a safe no-op
		}
		return currency.Count() - 1;
	}

	static int GetLowestDenominationValue(string key){
		UCurrency currency = m_UCurrencysMap.Get(key);
		if (!currency || currency.Count() < 1){
			return 0; //unregistered key - don't null-deref for external callers
		}
		return currency.LowestDenominationValue();
	}
	
	static UCurrency Register(string key, TStringIntMap currency){
		autoptr UCurrency uCurrency = new UCurrency;
		uCurrency.Create(currency);
		m_UCurrencysMap.Set(key, uCurrency);
		return uCurrency;
	}
	
	static UCurrency InsertNew(string key, array<autoptr UCurrencyValue> values){
		autoptr UCurrency uCurrency = new UCurrency;
		for (int i = 0; i < values.Count(); i++){
			UCurrencyValue value = UCurrencyValue.Cast(values.Get(i));
			if (!value || value.Value() <= 0) continue; // a non-positive denomination makes LowestDenominationValue() 0 and breaks change-making
			autoptr UCurrencyValue v = new UCurrencyValue(value.TypeClass(), value.Value());
			uCurrency.Insert( v );
		}
		m_UCurrencysMap.Set(key, uCurrency);
		return uCurrency;
	}
	
	static int GetAmount(UCurrencyValue MoneyObj, int amount){
		if (MoneyObj && MoneyObj.Value() > 0){ // a 0-valued denomination must not divide by zero
			return Math.Floor(amount / MoneyObj.Value());
		} 
		return 0;
	}
	
	static void UDebug(){
		UFLog.Debug("UCurrency Debug Start ---------");
		for (int i = 0; i < m_UCurrencysMap.Count(); i++){
			UFLog.Debug("- - - - - - - - - - -");
			UFLog.Debug("" + m_UCurrencysMap.GetKey(i));
			UFLog.Debug("" + m_UCurrencysMap.GetElement(i));
			m_UCurrencysMap.GetElement(i).Debug();
			UFLog.Debug("- - - - - - - - - - -");
		}
		UFLog.Debug("UCurrency Debug End  ---------");
	}
	
	protected bool m_IsSorted = false;
	protected bool m_CanUseRuined = true;
	
	void SetCanUseRuined(bool state = true){
		m_CanUseRuined = state;
	}
	
	bool CanUseRuined(){
		return m_CanUseRuined;
	}
	
	void SortCurrency(){
		if (m_IsSorted) return;
		array<autoptr UCurrencyValue> StartingValues =  new array<autoptr UCurrencyValue>;
		array<autoptr UCurrencyValue> SortedMoneyValues = new array<autoptr UCurrencyValue>;
		
		for (int h = 0; h < Count(); h++){
			StartingValues.Insert(Get(h));
		}
		while (StartingValues.Count() > 0){
			UCurrencyValue HighestValue = StartingValues.Get(0);
			for (int i = 1; i < StartingValues.Count(); i++){
				if (StartingValues.Get(i).Value() > HighestValue.Value()){
					HighestValue = StartingValues.Get(i);
				}
			}
			SortedMoneyValues.Insert(HighestValue);
			StartingValues.RemoveItem(HighestValue);
		}
		if (StartingValues.Count() == 1){
			SortedMoneyValues.Insert(StartingValues.Get(0));
		}
		Clear();
		for (int j = 0; j < SortedMoneyValues.Count(); j++){
			Insert(SortedMoneyValues.Get(j));
		}
		m_IsSorted = true;
	}
	
	
	UCurrencyValue GetHighestDenomination(int amount){
		SortCurrency();
		int LastIndex = Count() - 1;
		for (int i = 0; i < Count(); i++){
			if (GetAmount(this.Get(i), amount) > 0){
				return this.Get(i);
			}
		}
		return NULL;
	}
	
	string GetTypeClass(int idx){
		return this.Get(idx).TypeClass();
	}
	
	int GetValue(int idx){
		return this.Get(idx).Value();
	}
	
	
	void Add(string typeName, int value){
		if (value <= 0){
			UFLog.Err("[UF] UCurrency: ignoring non-positive denomination " + typeName);
			return;
		}
		Insert(new UCurrencyValue(typeName, value));
		m_IsSorted = false;
	}
	
	void Create(TStringIntMap values){
		if (!values) return;
		for (int i = 0; i < values.Count(); i++){
			Add( values.GetKey(i), values.GetElement(i));
		}
		SortCurrency();
	}
	int LastIndex(){
		return this.Count() - 1;
	}
	int LowestDenominationValue(){
		SortCurrency();
		return this.Get(LastIndex()).Value();
	}
	UCurrencyValue LowestDenomination(){
		SortCurrency();
		return this.Get(LastIndex());
	}
}