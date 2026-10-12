/**
 * UDiscordUser class
 *
 * This class represents a Discord user and extends the StatusObject base class.
 *
 * Properties:
 * - id: A string representing the unique Discord user identifier.
 * - Username: The Discord user's display name.
 * - Discriminator: A string for differentiating users with the same username (commonly a numeric identifier).
 * - Avatar: A string representing the user's avatar identifier or URL.
 * - Roles: A dynamically allocated array (TStringArray) of role IDs assigned to the user.
 * - VoiceChannel: A string representing the identifier for the voice channel the user is connected to.
 *
 * Methods:
 * - HasRole(string roleid): Checks if the user has the specified role.
 *   - Returns true if the role is present in the Roles array; otherwise, returns false.
 */
class UDiscordUser extends StatusObject{
		
	string id;
	string GUID; // player GUID this record was resolved for (filled by the service); AddRole/RemoveRole need it, not the Discord id
	string Username;
	
	string GlobalName;
	string Avatar;
	
	autoptr TStringArray Roles;
	
	string VoiceChannel;
	
	bool HasRole(string roleid){
		if (!Roles) return false;
		return (Roles.Find(roleid) != -1);
	}
	
	int AddRole(string roleid){
		// The AddRole route is keyed by PLAYER GUID; sending the Discord snowflake here never matched anyone.
		if (GUID == "" || roleid == "") {
			Error("[UF] [UDiscordUser] Error: Cannot add role, player GUID unknown (service too old?) or role id empty");
			return -1;
		}

		return UF().ds().AddRole(GUID, roleid, this, "OnRoleAdded");
	}
	
	// Framework callbacks are dispatched with 4 args (cid, status, oid, data); the old 2-arg form never fired.
	void OnRoleAdded(int cid, int status, string oid, UDiscordUser user) {
		if (user && user.Status == "Success") {
			// Create a deep copy of the roles array to avoid pointer issues
			if (!Roles) {
				Roles = new TStringArray();
			} else {
				Roles.Clear();
			}
			
			if (user.Roles) {
				for (int i = 0; i < user.Roles.Count(); i++) {
					Roles.Insert(user.Roles.Get(i));
				}
			}
			
			UFLog.Debug("[UDiscordUser] Role added successfully for user: " + id);
		} else {
			Error("[UF] [UDiscordUser] Failed to add role for user: " + id + " Status: " + status); // user may be NULL on error
		}
	}
	
	int RemoveRole(string roleid){
		if (GUID == "" || roleid == "") {
			Error("[UF] [UDiscordUser] Error: Cannot remove role, player GUID unknown (service too old?) or role id empty");
			return -1;
		}

		return UF().ds().RemoveRole(GUID, roleid, this, "OnRoleRemoved");
	}
	
	void OnRoleRemoved(int cid, int status, string oid, UDiscordUser user) {
		if (user && user.Status == "Success") {
			// Create a deep copy of the roles array to avoid pointer issues
			if (!Roles) {
				Roles = new TStringArray();
			} else {
				Roles.Clear();
			}
			
			if (user.Roles) {
				for (int i = 0; i < user.Roles.Count(); i++) {
					Roles.Insert(user.Roles.Get(i));
				}
			}
			
			UFLog.Debug("[UDiscordUser] Role removed successfully for user: " + id);
		} else {
			Error("[UF] [UDiscordUser] Failed to remove role for user: " + id + " Status: " + status); // user may be NULL on error
		}
	}
}