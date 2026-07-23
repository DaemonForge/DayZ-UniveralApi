/**
 * Modded MissionBase providing Universal Framework initialization.
 * Base class for both server and client missions.
 * 
 * Initializes the framework singleton (UF()) and provides UFrameworkReady hook.
 */
modded class MissionBase extends MissionBaseWorld
{
	/**
	 * Constructor - initializes Universal Framework singleton.
	 * Calling UF() ensures framework is ready for use.
	 */
	void MissionBase()
	{
		UF();
	}
	
	/**
	 * Called when the Universal Framework is fully initialized and ready.
	 * Override this in your mod to perform initialization that requires framework services.
	 * 
	 * Server: Called immediately after framework init
	 * Client: Called after auth token is received from server
	 * 
	 * @usage
	 * override void UFrameworkReady() {
	 *     super.UFrameworkReady();
	 *     // Load mod data from database
	 *     UF().db(OBJECT_DB).Load("MyMod", "config", this, "OnConfigLoaded");
	 * }
	 * 
	 * @note ALWAYS call super.UFrameworkReady() first
	 * @note This is the earliest safe point to make API calls requiring authentication
	 */
	override void UFrameworkReady(){
		super.UFrameworkReady();
			UFLog.Info("MissionBase UFrameworkReady");
		//A Safe Place to start pulling datadown from the WebServer
		//(This will be called on init for the server, and after should be after the AuthToken Is received)

		//Don't forget to Super As
		//super.UFrameworkReady();

	}

	/**
	 * Safety net against the UCronManager use-after-free crash.
	 *
	 * Cron stores non-Managed targets (the client MissionGameplay and any mission-scoped
	 * non-Managed manager) as a plain weak pointer that Enforce does NOT auto-null. If such a
	 * target is freed without Cron().Remove(), the entry dangles and the next cron tick faults
	 * at cronmanager.c CallByName -> client crash on logout / server transfer / alt-tab.
	 *
	 * Every mission teardown routes through here (each subclass OnMissionFinish calls super),
	 * and `this` is still alive at this point, so purging all weak-target jobs now guarantees
	 * no session-scoped weak pointer survives into the post-free ticks - for every current and
	 * future registrant, without each mission layer having to remember its own Remove(). All
	 * server-side cron targets are Managed, so on the server this is a harmless no-op.
	 */
	override void OnMissionFinish(){
		super.OnMissionFinish();
		if (UF() && UF().Cron()){
			UF().Cron().RemoveAllWeak();
		}
	}
}