modded class CarScript extends Car {

	override void OnUFSave(UEntityStore data) {
		super.OnUFSave(data);
		
		// Read the native tanks, not the script mirrors: OnFluidChanged only updates a mirror when
		// that fluid changes, so a never-touched tank was saved as 0.
		data.Write("UF_FuelL", GetFluidFraction(CarFluid.FUEL) * GetFluidCapacity(CarFluid.FUEL));
		data.Write("UF_CoolantL", GetFluidFraction(CarFluid.COOLANT) * GetFluidCapacity(CarFluid.COOLANT));
		data.Write("UF_OilL", GetFluidFraction(CarFluid.OIL) * GetFluidCapacity(CarFluid.OIL));
		data.Write("UF_BrakeL", GetFluidFraction(CarFluid.BRAKE) * GetFluidCapacity(CarFluid.BRAKE));
		
		m_EngineHealth = GetHealth01("Engine", "");
		data.Write("m_EngineHealth", m_EngineHealth);
		m_FuelTankHealth = GetHealth01("FuelTank", "");
		data.Write("m_FuelTankHealth", m_FuelTankHealth);
	}
	
	// Set an absolute fluid amount (litres) on the native tank via the Fill/Leak deltas.
	void UFSetFluid(CarFluid fluid, float amount){
		float current = GetFluidFraction(fluid) * GetFluidCapacity(fluid);
		if (amount > current) Fill(fluid, amount - current);
		else if (amount < current) Leak(fluid, current - amount);
	}

	override void OnUFLoad(UEntityStore data){
		super.OnUFLoad(data);
		
		// Reading into the script mirrors alone never touched the native tanks, so fluids were never restored.
		// Litres live under UF_*L keys: the legacy m_*Ammount keys held the mirrors (0 for an untouched tank) and would drain it.
		float amount;
		if (data.Read("UF_FuelL", amount)) UFSetFluid(CarFluid.FUEL, amount);
		if (data.Read("UF_CoolantL", amount)) UFSetFluid(CarFluid.COOLANT, amount);
		if (data.Read("UF_OilL", amount)) UFSetFluid(CarFluid.OIL, amount);
		if (data.Read("UF_BrakeL", amount)) UFSetFluid(CarFluid.BRAKE, amount);
		
		if (data.Read("m_EngineHealth", m_EngineHealth)){
			SetHealth01("Engine", "", m_EngineHealth);
		}
		if (data.Read("m_FuelTankHealth", m_FuelTankHealth)){
			SetHealth01("FuelTank", "", m_FuelTankHealth);
		}
	}

}