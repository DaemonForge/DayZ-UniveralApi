modded class Weapon_Base extends Weapon {
	
	override void OnUFSave(UEntityStore data){
		super.OnUFSave(data);
		
	}
	
	override void OnUFLoad(UEntityStore data){
		int i;
		super.OnUFLoad(data);
		Print("===========================================================================================================");
		Print("===========================================================================================================");
		Print("[UF] [INFO] Validating and Repairing the Weapon Unless this is just before a crash this was not the cause");
		Print("-----------------------------------------------------------------------------------------------------------");
			ValidateAndRepair();
			int dummy_version = int.MAX;
			PlayerBase parentPlayer = PlayerBase.Cast(GetHierarchyRootPlayer());
			if (!parentPlayer)
				dummy_version -= 1;
			ScriptReadWriteContext ctxdata = new ScriptReadWriteContext;
			OnStoreSave(ctxdata.GetWriteContext());
			OnStoreLoad(ctxdata.GetReadContext(), dummy_version);
			/*g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).CallLater(weap.ValidateAndRepair,100,false);*/
			// Restore ammo to ONLY the muzzle that was saved. SaveEntity (ItemStore.c)
			// captures the chambered round + internal-mag ammo for weap.GetCurrentMuzzle()
			// alone and stores that index as "m_CurrentMuzzle". The old loop pushed that
			// single saved round into EVERY muzzle, duplicating (or mis-loading) ammo on
			// multi-barrel weapons such as break-action double-barrels.
			int muzzleCount = GetMuzzleCount();
			int mi = data.GetInt("m_CurrentMuzzle");
			if (mi < 0 || mi >= muzzleCount) { mi = GetCurrentMuzzle(); }
			// Only restore into a valid muzzle. The replaced all-muzzle loop implicitly
			// no-op'd on a muzzle-less weapon; keep that safety so we can never push a
			// cartridge at an out-of-range index (GetCurrentMuzzle() is no better a
			// fallback when muzzleCount is 0).
			if (mi >= 0 && mi < muzzleCount)
			{
				if (data.m_ChamberedRound){
					UFLog.Debug("Pushing Round to Chamber");
					PushCartridgeToChamber(mi, data.m_ChamberedRound.dmg(), data.m_ChamberedRound.cartTypeName());
				}
				if (data.m_MagAmmo){
					for (i = 0; i < data.m_MagAmmo.Count(); i++){
						if (i > data.m_Quantity) {break;}
						PushCartridgeToInternalMagazine( mi, data.m_MagAmmo.Get(i).dmg(), data.m_MagAmmo.Get(i).cartTypeName());
					}
				}
			}
			SetStepZeroing(GetCurrentMuzzle(), data.GetInt("m_Zeroing"));
			SetZoom(data.GetFloat("m_Zoom"));
			DryFire(GetCurrentMuzzle());
		Print("===========================================================================================================");
		Print("===========================================================================================================");
			bool jammed;
			if (data.Read("m_IsJammed", jammed) && jammed){ // stored as "true"/"false" by Write(bool); GetInt read that as 0
				UFLog.Debug("Setting SetJammed");
				SetJammed(true);
			}
			if (data.m_FireModes){
				for (i = 0; i < data.m_FireModes.Count(); ++i)
				{
					SetCurrentMode(i, data.m_FireModes.Get(i));
				}
			}
		g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).Call(this.SendUFWeaponAfterLoadClient, data.m_QuickBarSlot);
	}
	
	void SendUFWeaponAfterLoadClient(int quickBarSlot){
		g_Game.RemoteObjectTreeDelete(this);
		g_Game.RemoteObjectTreeCreate(this);
		g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).Call(UFFixRemote, quickBarSlot);
	}
	
	void UFFixRemote(int quickBarSlot){
		//array<EntityAI> items = new array<EntityAI>;
		/*GetInventory().EnumerateInventory(InventoryTraversalType.PREORDER, items);
			if (items && items.Count() > 0){
				for (int i = 0; i < items.Count(); i++){
					EntityAI child_item = EntityAI.Cast(items.Get(i));
					if (child_item ){
						g_Game.RemoteObjectCreate(child_item);
					}
				}
			}*/
		if (quickBarSlot >= 0){
			PlayerBase HoldingPlayer;
			if (Class.CastTo(HoldingPlayer, GetHierarchyRootPlayer())){
				HoldingPlayer.SetQuickBarEntityShortcut(this, quickBarSlot);
			}
		}
		RPCSingleParam(155494166, new Param1<bool>( true ), true, NULL);
	}

	override void OnRPC(PlayerIdentity sender, int rpc_type, ParamsReadContext ctx)
	{
		super.OnRPC(sender, rpc_type, ctx);
		if (rpc_type == 155494166 && g_Game.IsClient()) {
			Param1<bool> data;
			if (ctx.Read(data))	{
				UFLog.Debug("OnRPC" + GetType());
				if (data.param1 && g_Game.IsClient()){
					UFWeaponAfterLoadClient();
				}
			}
		}
	}
	
	void UFWeaponAfterLoadClient(){
		int i;
		//if (!data){return;}
		if (!g_Game.IsMultiplayer() || g_Game.IsServer()){return;}
		Print("===========================================================================================================");
		Print("===========================================================================================================");
		Print("[UF] [INFO] Validating and Repairing the Weapon Unless this is just before a crash this was not the cause");
		Print("-----------------------------------------------------------------------------------------------------------");
			ValidateAndRepair();
			/*int dummy_version = int.MAX;
			PlayerBase parentPlayer = PlayerBase.Cast(GetHierarchyRootPlayer());
			if (!parentPlayer)
				dummy_version -= 1;
			ScriptReadWriteContext ctx = new ScriptReadWriteContext;
			OnStoreSave(ctx.GetWriteContext());
			OnStoreLoad(ctx.GetReadContext(), dummy_version);
			for (int mi = 0; mi < GetMuzzleCount(); ++mi)
			{
				if (data.m_ChamberedRound){
					Print("[UF] Pushing Round to Chamber");
					PushCartridgeToChamber(mi,  data.m_ChamberedRound.dmg(),  data.m_ChamberedRound.cartTypeName());
				}
				for (i = 0; i < data.m_MagAmmo.Count(); i++){
					if (i > data.m_Quantity) {break;}
					PushCartridgeToInternalMagazine( mi,  data.m_MagAmmo.Get(i).dmg(),  data.m_MagAmmo.Get(i).cartTypeName());
				}
			}
		//g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).Call(this.AfterStoreLoad);
		SetStepZeroing(GetCurrentMuzzle(), data.GetInt("Vanilla", "m_Zeroing"));
		SetZoom(data.GetFloat("Vanilla", "m_Zoom"));*/
		Print("===========================================================================================================");
		Print("===========================================================================================================");
			/*if (data.GetInt("Vanilla", "m_IsJammed") == 1){
				Print("Setting SetJammed");
				SetJammed(true);
			}
			if (data.m_FireModes){
				for (i = 0; i < data.m_FireModes.Count(); ++i)
				{
					SetCurrentMode(i, data.m_FireModes.Get(i));
				}
			}*/
	}
	
}