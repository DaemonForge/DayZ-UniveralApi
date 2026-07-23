/**
 * @class MissionBaseWorld
 * @brief Extended mission base class for Universal Framework initialization.
 * 
 * Handles UFramework initialization lifecycle in the mission context.
 * Provides hooks for mods to execute code after UFramework is ready.
 * 
 * @note This is a modded vanilla class - extends DayZ's MissionBaseWorld.
 * @note Override UFrameworkReady() in your mod to execute code after UF initializes.
 */
modded class MissionBaseWorld
{
	protected bool m_UF_Initialized = false;
	// Per-mission guard: true once THIS mission has kicked off the client UF init
	// (status check + Discord fetch). Distinct from m_UF_Initialized (which flips
	// only after the status check returns and UFrameworkReady fires) so a second
	// token arriving mid-init cannot dispatch the init twice.
	protected bool m_UFSessionInitDispatched = false;

	/**
	 * Checks if Universal Framework has completed initialization.
	 *
	 * @return True if UFrameworkReady() has been called, false otherwise.
	 * 
	 * @note Use this to check if UF is ready before accessing UF() singleton.
	 * 
	 * @usage
	 * if (GetMission().UFIsInitialized()) {
	 *     UF().db(OBJECT_DB).Load("MyMod", "data123", callback);
	 * }
	 */
	bool UFIsInitialized(){
		return m_UF_Initialized;
	}
	
	/**
	 * Internal callback when UFramework initialization token is received.
	 *
	 * @note Called by UFramework core - DO NOT call manually.
	 * @note Ensures UFrameworkReady() is only called once.
	 * @note Triggers the UFrameworkReady() hook for mod developers.
	 */
	void UFrameworkReadyTokenReceived(){
		UFLog.Debug("MissionBaseWorld - UFrameworkReadyTokenReceived");
		if (!UFIsInitialized()){
			m_UF_Initialized = true;
			this.UFrameworkReady();
		}
	}

	/**
	 * Runs the client-side per-connection UF init exactly once per mission: the
	 * web-service status check (which fires UFrameworkReady) and the Discord
	 * profile fetch. UFramework core calls this on EVERY client auth token; the
	 * m_UFSessionInitDispatched guard collapses that to once per mission.
	 *
	 * Because the mission object is recreated on every server hop / soft reconnect,
	 * this re-runs the init there even though the 3_Game UFramework singleton (and
	 * its cached token) survived the mission teardown - which the old
	 * process-lifetime gate in OnTokenReceived did not.
	 *
	 * @note Called by UFramework core (and the startup-retry backstop) - not manually.
	 */
	void RunUFSessionInit(){
		if (g_Game.IsServer()) return;
		if (m_UFSessionInitDispatched) return;
		m_UFSessionInitDispatched = true;
		UFLog.Info("[UAPI] Initial token received, initializing services");
		UF().api().Status(UF(), "CBStatusCheck");
		UF().ds().GetUser(GetDayZGame().GetSteamId(), GetDayZGame(), "CBCacheDiscordInfo");
	}

	/**
	 * @return True once this mission has dispatched its UF init (see RunUFSessionInit).
	 * @note Used by the startup auth-retry ladder to know when to stop.
	 */
	bool UFSessionInitDispatched(){
		return m_UFSessionInitDispatched;
	}
	
	/**
	 * Hook called when Universal Framework is fully initialized and ready.
	 *
	 * @note Override this in your mod to execute initialization code.
	 * @note Called once per mission start, after all UF systems are ready.
	 * @note At this point, UF() singleton is safe to use.
	 * 
	 * @usage
	 * modded class MissionBaseWorld {
	 *     override void UFrameworkReady() {
	 *         super.UFrameworkReady();
	 *         // Your mod initialization code here
	 *         UF().db(OBJECT_DB).Load("MyMod", "config", this, "OnConfigLoaded");
	 *     }
	 * }
	 */
	void UFrameworkReady(){
		UFLog.Debug("MissionBaseWorld - UFrameworkReady");
	
	}

}