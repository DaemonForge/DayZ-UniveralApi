/**
 * Modded MissionGameplay providing client-side authentication and Discord integration.
 * 
 * Implements:
 * - Multi-layer JWT token renewal system (CRON, proactive, failure recovery)
 * - Aggressive startup retry for initial connection issues
 * - Discord link detection and avatar display
 * - CTRL+L hotkey for Discord integration (tap=link, hold=toggle avatar)
 */
modded class MissionGameplay extends MissionBase
{
	protected bool m_UFFirstRequest = true;  // Tracks if this is first auth request
	protected int m_StartupAuthRetries = 0;  // Counter for startup retry attempts
	
	// Variables used to track the state and hold time of the hotkey.
    private bool m_DiscordKeyDown = false;
    private float m_DiscordKeyDownTime = 0;
    private const float m_DiscordHoldThreshold = 650.0;  // ms to hold before triggering hide
    private bool m_HoldActionTriggered = false;
	
	/**
	 * Called when mission starts on client.
	 * Initializes 3-layer token renewal system and sets up Discord integration.
	 * 
	 * Token Renewal Strategy:
	 * 1. CRON: Primary renewal every 10 min (600s) - token expires at 15 min, giving 5 min buffer
	 * 2. PROACTIVE: GetAuthToken() checks if <4 min remaining, triggers renewal (catches cron failures)
	 * 3. FAILURE RECOVERY: OnAuthFailure() triggers renewal when API returns auth errors
	 * All renewal requests are rate-limited to 30s to prevent spam.
	 * 
	 * Startup Retries:
	 * - 5s, 15s, 30s, 60s retry schedule
	 * - Handles initial connection packet loss or timing issues
	 * 
	 * @note Initializes UFVideoPlayer and DiscordLoggedInWidget (client only)
	 */
	override void OnMissionStart(){
		UFLog.Info("MissionGameplay OnMissionStart");
		super.OnMissionStart();
		m_UF_Initialized = false;
		// Per-mission UF init gate: cleared so a server hop / soft reconnect
		// re-runs the status check + Discord fetch and re-fires UFrameworkReady.
		// (The mission is recreated per mission, but reset explicitly to match
		// m_UF_Initialized and stay correct if the engine ever reuses the instance.)
		m_UFSessionInitDispatched = false;

		// Clear the previous session's auth-request cooldowns on the 3_Game
		// singleton so this connection can request its token without being
		// rate-limited by the old session's stamps.
		UF().ResetSessionInit();

		// Request initial token
		UFLog.Debug("[Auth] Sending initial auth token request");
		UF().RequestAuthToken(m_UFFirstRequest);
		m_UFFirstRequest = false;
		
		// Token renewal strategy (3 layers of protection):
		// 1. CRON: Primary renewal every 10 min (600s) - token expires at 15 min, giving 5 min buffer
		// 2. PROACTIVE: GetAuthToken() checks if <4 min remaining, triggers renewal (catches cron failures)
		// 3. FAILURE RECOVERY: OnAuthFailure() triggers renewal when API returns auth errors
		// All renewal requests are rate-limited to 30s to prevent spam
		UF().Cron().runEndless(600, this, "RequestNewAuthToken", NULL);
		
		// DEBUG: Log token status every 60 seconds to watch token age
		UF().Cron().runEndless(60, this, "LogTokenStatus", NULL);

		// Refresh the cached Discord profile every 30 min so role changes
		// show up without a relog
		UF().Cron().runEndless(1800, this, "RefreshDiscordProfile", NULL);
		
		// Aggressive startup retry: Check at 5s, 15s, 30s, 60s if no token received
		// Initial connection can have packet loss or timing issues with server
		m_StartupAuthRetries = 0;
		// One queued timer at a time (StartupAuthRetry chains 15s, 30s, 60s itself): the call queue's
		// Remove(fn) in OnMissionFinish is only documented to drop "a specific call", so four queued
		// entries could leave three firing on this freed, non-Managed mission after an early disconnect.
		g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).CallLater(this.StartupAuthRetry, 5000, false);  // 5s
		
		#ifndef NO_GUI
		m_UFVideoPlayer = new UFVideoPlayer();
        m_DiscordLoggedInWidget = new DiscordLoggedInWidget();
		#endif
	}
	
	/**
	 * Called when mission ends on client.
	 * Cleans up CRON jobs and video player.
	 */
	override void OnMissionFinish(){
		UFLog.Info("MissionGameplay OnMissionFinish");
		super.OnMissionFinish();
		// Remove ALL cron jobs this mission registered in one call (RequestNewAuthToken,
		// LogTokenStatus, RefreshDiscordProfile, ReCheckDiscord, and anything added later) so a
		// new job can never be left ticking on this freed non-Managed mission. super's
		// RemoveAllWeak() is the broad net; this is the precise, self-documenting cleanup.
		UF().Cron().RemoveByTarget(this);
		// Cancel pending startup auth retries: they were scheduled on the SYSTEM queue (which
		// survives mission teardown) and would otherwise fire StartupAuthRetry on this freed
		// mission instance after a disconnect within the first 60s.
		g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).Remove(this.StartupAuthRetry);
		// Suppress in-flight REST responses that would land after teardown
		// (server transfer disconnect/reconnect window)
		UF().CancelAllPendingCalls();
		// Drop this server's token: StartupAuthRetry on the next server would otherwise run the
		// session init with it, and the real token arriving later could not re-run that init.
		UF().ClearClientAuth();
		// null (not force-delete): releases the ref so the destructor runs safely
		m_UFVideoPlayer = null;
		//Release the Discord widget too - the global ref would otherwise keep its
		//native widget tree alive in the main menu until the next mission start
		m_DiscordLoggedInWidget = null;
	}

	
	/**
	 * Called when framework is ready on client (after receiving auth token).
	 * Safe point to make authenticated API calls.
	 * 
	 * @note Dumps CRON jobs for debugging
	 */
	override void UFrameworkReady(){
		super.UFrameworkReady();
		UFLog.Info("MissionGameplay UFrameworkReady");
		// Dump cron jobs after framework is ready so we can see initial state
		UF().Cron().DebugDump();
	}
	
	/**
	 * CRON job - requests new auth token every 10 minutes.
	 * Primary token renewal mechanism (Layer 1 of 3).
	 * 
	 * @note Only runs on client (!IsServer)
	 * @note Logs current token status before renewal for debugging
	 * @note Called automatically by CRON system
	 */
	void RequestNewAuthToken(){
		if (!g_Game.IsServer()){
			// Log current token status before renewal attempt
			UFLog.Debug("[Cron] ========================================");
			UFLog.Debug("[Cron] RequestNewAuthToken CRON JOB FIRED");
			UFLog.Debug("[Cron] ========================================");
			if (UF().HasValidAuth()){
				UFLog.Debug("[Cron] Current token: Valid, SecsLeft=" + UF().GetTokenSecondsRemaining() + ", Suffix=..." + UF().GetTokenSuffix());
			} else {
				UFLog.Debug("[Cron] Current token: INVALID or missing");
			}
			UF().RequestAuthToken(false);
		}
	}
	
	/**
	 * DEBUG CRON job - logs token status every 60 seconds.
	 * Helps monitor token age and detect issues early.
	 * 
	 * Status levels:
	 * - OK: >300 seconds remaining
	 * - LOW: 240-300 seconds remaining
	 * - EXPIRING_SOON: 60-240 seconds remaining
	 * - CRITICAL: <60 seconds remaining
	 * - NO_VALID_TOKEN: No token or expired
	 */
	/**
	 * Watchdog CRON job - logs token status every 60 seconds AND triggers renewal
	 * if the token is in danger. This acts as Layer 1.5 between the 10-min cron
	 * renewal (Layer 1) and the per-request proactive check (Layer 2).
	 *
	 * If the token has less than 5 minutes left, the primary cron renewal should
	 * have already renewed it (it fires at 10 min = 5 min before expiry).
	 * If we're here with <5 min left, something went wrong - force a renewal.
	 */
	void LogTokenStatus(){
		if (!g_Game.IsServer()){
			if (UF().HasValidAuth()){
				int secsLeft = UF().GetTokenSecondsRemaining();
				string status = "OK";
				if (secsLeft < 60) status = "CRITICAL";
				else if (secsLeft < 240) status = "EXPIRING_SOON";
				else if (secsLeft < 300) status = "LOW";
				UFLog.Debug("[Auth] [STATUS] " + status + " SecsLeft=" + secsLeft + " Suffix=..." + UF().GetTokenSuffix());
				
				// WATCHDOG: If token has <5 min left, the 10-min cron should have renewed by now
				// Something likely went wrong (dropped RPC, clock drift, etc.) - trigger renewal
				if (secsLeft < 300 && secsLeft > 0) {
					UFLog.Info("[Auth] [WATCHDOG] Token has " + secsLeft + "s left - primary cron may have failed, triggering renewal");
					UF().RequestAuthToken(false);
				}
			} else {
				UFLog.Debug("[Auth] [STATUS] NO_VALID_TOKEN - requesting new token");
				UF().RequestAuthToken(true);
			}
		}
	}
	
	/**
	 * Startup failsafe - retries auth request if no valid token received.
	 * Scheduled at 5s, 15s, 30s, and 60s after mission start.
	 * 
	 * @note Handles initial connection packet loss or server timing issues
	 * @note Skips retry if valid token already received
	 * @note Uses forceFresh=true to bypass rate limiting during startup
	 */
	void StartupAuthRetry(){
		if (!g_Game.IsServer()){
			m_StartupAuthRetries++;

			// Already initialized this mission - nothing to do.
			if (UFSessionInitDispatched()){
				UFLog.Debug("[Auth] StartupAuthRetry #" + m_StartupAuthRetries + " - init already dispatched this mission, no retry needed");
				return;
			}

			// Chain the next attempt (5s, 15s, 30s, 60s after mission start) - see the schedule in OnInit.
			int nextDelay = 0;
			if (m_StartupAuthRetries == 1) nextDelay = 10000;
			else if (m_StartupAuthRetries == 2) nextDelay = 15000;
			else if (m_StartupAuthRetries == 3) nextDelay = 30000;
			if (nextDelay > 0) g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).CallLater(this.StartupAuthRetry, nextDelay, false);

			// A valid token is already cached but init hasn't run for THIS mission
			// (e.g. the token arrived during the connect phase, before this mission
			// existed, so UFramework's per-token notify hit the previous mission).
			// Run the init directly, now with the current server context.
			if (UF().HasValidAuth()){
				UFLog.Debug("[Auth] StartupAuthRetry #" + m_StartupAuthRetries + " - token present but init not dispatched, running init now");
				RunUFSessionInit();
				return;
			}

			// No token yet - request one; its arrival re-runs RunUFSessionInit.
			UFLog.Debug("[Auth] StartupAuthRetry #" + m_StartupAuthRetries + " - No valid token, requesting...");
			UF().RequestAuthToken(true);
		}
	}
    
	/**
	 * Called every frame to handle Discord integration hotkey (CTRL+L).
	 * 
	 * Hotkey Behavior:
	 * - TAP (press < 650ms): Opens Discord link URL for account linking
	 * - HOLD (press >= 650ms): Toggles Discord avatar visibility in UI
	 * 
	 * @param timeslice Time in seconds since last update
	 * 
	 * @note Only functions if UF().IsDiscordEnabled() returns true
	 * @note After link tap, schedules ReCheckDiscord CRON job (20 iterations, 30s interval)
	 */
    override void OnUpdate(float timeslice)
    {
        super.OnUpdate(timeslice);
        
        // Check whether both the CTRL key and the L key are pressed.
        // KeyCode.KC_LCONTROL represents CTRL (left or right if you wish, adjust if necessary).
        // KeyCode.KC_L represents the L key.
        UIManager ui = g_Game.GetUIManager();
        if (ui && (ui.GetMenu() || ui.IsMenuOpen(MENU_CHAT_INPUT)))
        {
            // Typing in chat or browsing a menu: a raw KeyState hotkey must not fire, and a press that
            // started before the menu opened must not turn into a tap (URL open) on release.
            m_DiscordKeyDown = false;
            m_DiscordKeyDownTime = 0;
            m_HoldActionTriggered = false;
            return;
        }
        bool isCtrlDown = (KeyState(KeyCode.KC_LCONTROL) > 0);
        bool isLDown = (KeyState(KeyCode.KC_L) > 0);
        bool isDiscordKeyPressed = isCtrlDown && isLDown;
        
        // When the key combination is pressed for the first time...
        if (!m_DiscordKeyDown && isDiscordKeyPressed)
        {
            m_DiscordKeyDown = true;
            m_DiscordKeyDownTime = 0;
        }
        
        // If the key remains pressed, accumulate the held time.
        if (m_DiscordKeyDown && isDiscordKeyPressed)
        {
            // timeslice is in seconds; convert to milliseconds.
            m_DiscordKeyDownTime += timeslice * 1000;
            
            // If the hold duration exceeds the threshold, hide the avatar.
            if (!m_HoldActionTriggered && m_DiscordKeyDownTime >= m_DiscordHoldThreshold && UF().IsDiscordEnabled())
            {
                if (GetDiscordLoggedInWidget())
                    GetDiscordLoggedInWidget().ToggleAvatar();
                m_HoldActionTriggered = true;
            }
        }
        
        // Detect key release: if we were tracking a key down but the combination is no longer pressed.
        if (m_DiscordKeyDown && !isDiscordKeyPressed)
        {
            // On release, if the hold time was less than the threshold, treat it as a tap.
            // Gate on IsDiscordEnabled() (like the hold branch) and null-guard the widget:
            // GetDiscordLoggedInWidget() returns null during the teardown window.
            if (m_DiscordKeyDownTime < m_DiscordHoldThreshold && UF().IsDiscordEnabled() && GetDiscordLoggedInWidget() && !GetDiscordLoggedInWidget().IsSet())
            {
                // Open the URL. This will not execute if the hotkey was held.
                g_Game.OpenURL(UF().ds().Link());
				UF().Cron().Remove(this, "ReCheckDiscord"); // one recheck job at a time, however many taps
				UF().Cron().runEndCount(30, 20, this, "ReCheckDiscord", NULL);
            }
            // Reset the key state tracking.
            m_DiscordKeyDown = false;
            m_DiscordKeyDownTime = 0;
            m_HoldActionTriggered = false;
        }
    }
	
	/**
	 * CRON job - rechecks if player has linked their Discord account.
	 * Called periodically after player opens Discord link.
	 * 
	 * @note Scheduled by OnUpdate after CTRL+L tap
	 * @note Runs 20 times at 30-second intervals (total 10 minutes)
	 * @note Auto-stops if Discord user is detected
	 * @note Queries API for updated Discord info via UF().ds().GetUser()
	 */
	void ReCheckDiscord(){
		if (GetDayZGame().DiscordUser()) return;
		UF().ds().GetUser(GetDayZGame().GetSteamId(), GetDayZGame(), "CBCacheDiscordInfo");
	}

	/**
	 * CRON job - refreshes the cached Discord profile every 30 minutes so
	 * role/name/avatar changes are picked up without a relog.
	 *
	 * @note Only refreshes already-linked players; unlinked players are handled
	 *       by the CTRL+L ReCheckDiscord flow so the connect prompt isn't
	 *       re-shown every 30 minutes
	 */
	void RefreshDiscordProfile(){
		if (g_Game.IsServer()) return;
		if (!UF().IsDiscordEnabled()) return;
		// Poll while we believe - or recently believed - the player is linked:
		// DiscordUser() covers the normal case; a set widget with a cleared cache
		// means a NOTSETUP response wiped it (unlink or transient DB blip), and
		// continuing to poll self-heals the blip and picks up a relink. A player
		// who was never linked this session matches neither, so the connect
		// prompt is never re-polled/re-shown
		if (GetDayZGame().DiscordUser() || (GetDiscordLoggedInWidget() && GetDiscordLoggedInWidget().IsSet())){
			UF().ds().GetUser(GetDayZGame().GetSteamId(), GetDayZGame(), "CBCacheDiscordInfo");
		}
	}
	
}