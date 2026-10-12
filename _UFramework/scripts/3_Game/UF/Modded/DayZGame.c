/**
 * Modded DayZGame for Universal Framework Discord integration and CRON updates.
 * 
 * @note Handles Discord avatar caching, UI updates, and CRON system ticks
 */
modded class DayZGame extends CGame
{
	protected autoptr UDiscordUser m_discordUser;
	
	/**
	 * Gets cached Discord user info (client-side only).
	 * 
	 * @return UDiscordUser with Discord profile data, or NULL on server
	 * 
	 * @note Client-only - server must query Discord API directly
	 * @usage UDiscordUser discord = GetDayZGame().DiscordUser();
	 */
	UDiscordUser DiscordUser(){
		if (!IsClient()){
			Error2("[UF] DiscordInfo", "Can't get discord info from server you must request it from the api directly only client caches");
			return NULL;
		}
		return m_discordUser;
	}
	
	
	protected void CBCacheDiscordInfo(int cid, int status, string oid, UDiscordUser data){
		UFLog.Debug("[Discord] Attempting to Cache Discord info cid" + cid + " status: " + status);
		if (IsClient() && status == UF_SUCCESS){
			if (Class.CastTo(m_discordUser, data)){
				UFLog.Info("[Discord] Discord is set up and cached " + m_discordUser.GlobalName);
				// Allow one widget retry per fetch - the flag persists across
				// missions and refreshes, so re-arm it for this cycle
				m_UpdateDiscordWidgetShouldRetry = true;
				UF().ds().DownloadAvatar(GetDayZGame().GetSteamId()); //will use auth key to get the GUID
				g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).CallLater(this.UpdateDiscordLoggedInWidget, 1500, false);
			}
		}
		if (IsClient() && status == UF_NOTSETUP){
			// The service says this player is not linked - drop any stale cache
			// (it survives soft disconnects/server hops and would otherwise keep
			// the 30-min refresh polling and mods reading dead roles)
			m_discordUser = null;
			// Prompt only a widget that never showed profile data: at connect this
			// is the normal link prompt; mid-session (30-min refresh after an
			// unlink) it must not un-hide a widget the player toggled off
			if (UFConfig().PromptDiscordOnConnect >= 1 && GetDiscordLoggedInWidget() && !GetDiscordLoggedInWidget().IsSet()){
				UFLog.Debug("[Discord] Prompt on connect configured and no Discord info found");
				GetDiscordLoggedInWidget().Prompt(); // one-shot: the ReCheckDiscord cron would otherwise re-show a hidden prompt every 30s
			}
		}
	}
	
	protected bool m_UpdateDiscordWidgetShouldRetry = true;
	void UpdateDiscordLoggedInWidget(){ // public: the avatar download callback re-runs it once the new file is on disk
		UFLog.Debug("[Discord] UpdateDiscordLoggedInWidget");
		if (m_discordUser && GetDiscordLoggedInWidget()){
			// Only force visibility on this widget instance's first data load.
			// The 30-min profile refresh lands here too, and must not un-hide
			// a widget the player toggled off with CTRL+L
			if (!GetDiscordLoggedInWidget().IsSet()){
				GetDiscordLoggedInWidget().ShowAvatar();
			}
			if (FileExist("$saves:discordme.edds")){
				GetDiscordLoggedInWidget().UpdateData(m_discordUser.GlobalName, "$saves:discordme.edds");
				m_UpdateDiscordWidgetShouldRetry = false;
			} else {
				GetDiscordLoggedInWidget().UpdateData(m_discordUser.GlobalName, "_UFramework/images/discord.edds");
				if (m_UpdateDiscordWidgetShouldRetry){
					g_Game.GetCallQueue(CALL_CATEGORY_SYSTEM).CallLater(this.UpdateDiscordLoggedInWidget, 3500, false);
					m_UpdateDiscordWidgetShouldRetry = false;
				}
			}
		}
	}
	
	override void OnUpdate(bool doSim, float timeslice){
		super.OnUpdate(doSim, timeslice);
		if (UFramework.isGlobalInit()){
			UF().Cron().onUpdate();
		}
	}
	
	/**
	 * Gets the current player's Steam ID (client-side).
	 * 
	 * @return Steam ID string or "" if unavailable
	 * 
	 * @note Tries UserManager first, then PlayerIdentity as fallback
	 */
	string GetSteamId(){
		DayZPlayer player;
		if (GetUserManager() && GetUserManager().GetTitleInitiator()){
			return GetUserManager().GetTitleInitiator().GetUid();
		} else if (IsClient() && Class.CastTo(player, GetPlayer()) && player.GetIdentity() && player.GetIdentity().GetPlainId() != "" ){
			return player.GetIdentity().GetPlainId();
		} 
		return "";
	}
	
}