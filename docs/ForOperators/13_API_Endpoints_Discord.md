# API Endpoints - Discord

All endpoints share the base URL `https://<ServerIP>:<Port>/Discord`. Every API route is **POST** (the DayZ mod's REST client is POST-only); the only GET routes are the browser pages of the linking flow (`/Discord/:steamId`, `/Discord/login/:steamId`, `/Discord/steam`, `/Discord/callback`).

**Rate Limit**: `RequestLimitQuery` (default 400 per 10 s) for the API routes; the browser pages are limited to 20 requests per 60 s per IP. Discord REST calls have a 10 s deadline and no retries; a rate-limit wait over 10 s is refused (`Error`).

**Gate**: while the bot is not online every API route answers HTTP 200 `{ "Status": "NotSetup", "Error": "Discord Disabled" }` (not configured) or `{ "Status": "Error", "Error": "Discord Pending|Disconnected|Error" }`.

**Status values**: every route answers HTTP 200 with a `Status`:

| Status | Meaning |
|--------|---------|
| `Success` | Done |
| `NotSetup` | The player has not linked a Discord account (or Discord is not configured; a stored `Discord.id` that is not a Discord snowflake counts as not linked) |
| `NotFound` | Linked, but the user/role/channel does not exist in the guild (Discord errors 10003/10004/10007/10008/10011/10013/40032) |
| `NoPerms` | The bot (or, for player calls, the player) lacks the Discord permission (50001/50013) |
| `Error` | Any other failure; `Error` is a string |

HTTP 401 only for a missing/invalid auth key; HTTP 500 only when the Discord client is not initialized or the database fails.

**GUID**: every `:GUID` accepts a DayZ GUID or a SteamID64 (normalized).

---

## Player Management

### POST /AddRole/:GUID
Adds a Discord role to a player.
- **Auth**: Server
- **Body**: `{ "Role": "ROLE_ID" }` (must be a snowflake id)
- **Response** (same shape for RemoveRole and Get):
  ```json
  {
      "GUID": "...",
      "Status": "Success",
      "Error": "",
      "Roles": ["ROLE_ID_1", "ROLE_ID_2"],
      "VoiceChannel": "VOICE_CHANNEL_ID",
      "id": "DISCORD_USER_ID",
      "Username": "user",
      "GlobalName": "Display Name",
      "Avatar": "https://cdn.discordapp.com/avatars/..."
  }
  ```
  `NotFound` when the role does not exist in the guild, `NoPerms` when the bot's role is below it.

### POST /RemoveRole/:GUID
Removes a Discord role from a player.
- **Auth**: Server
- **Body**: `{ "Role": "ROLE_ID" }`
- **Response**: as AddRole.

### POST /Get/:GUID
Gets Discord information for a player, including their roles and current voice channel.
- **Auth**: Player or Server
- **Body**: `{}`
- **Response**: as AddRole (`Roles`, `VoiceChannel`, `id`, `Username`, `GlobalName`, `Avatar`).

### POST /Check/:GUID
Checks whether a player has linked their Discord account. No auth required (used by game clients before login).
- **Response**: `{ "Status": "Success", "Error": "" }` linked; `{ "Status": "NotSetup", ... }` not linked; `{ "Status": "Error", "Error": "..." }` lookup failed.

### POST /CheckRole/:GUID/:ROLEID
Checks whether a player has a specific role. No auth required.
- **Response**: `{ "Status": "Success", "Error": "" }` has the role; `{ "Status": "NotFound", "Error": "User does not have role" }` linked but without it (or not in the guild); `{ "Status": "NotSetup" }` not linked; `{ "Status": "Error" }` failure.

### POST /SetNickname/:GUID
Sets the player's nickname in the Discord server.
- **Auth**: Server
- **Body**: `{ "Nickname": "New Name" }` (non-empty)
- **Response**: `{ "Status": "Success" | "NotSetup" | "NoPerms" | "Error", "Error": "" }` (`NoPerms` for the owner or a higher role, `Error` for an over-long name). When the guild is unavailable (bot removed, wrong `Guild_Id`) this and the voice routes answer 200 `NoPerms`/`NotFound`/`Error`, never a 4xx.

### POST /Send/:GUID
Sends a Direct Message (DM) to the player's Discord account.
- **Auth**: Server
- **Body**: `{ "Message": "Hello from the server!" }` (`Message` is a string)
- **Response**: `{ "Status": "Success", "Error": "", "oid": "MESSAGE_ID" }`; `Status: "Error"` with `Cannot send messages to this user, they may have dm's blocked` when DMs are closed; `NotSetup` when not linked.

## Voice Management

### POST /Mute/:GUID
Mutes or unmutes the player in their current voice channel.
- **Auth**: Server
- **Body**: `{ "State": 1 }` (`1` = mute, anything else = unmute)
- **Response**: `{ "Status": "Success" | "NotFound" | "NoPerms" | "NotSetup" | "Error", "Error": "" }` (`NotFound`: player is not in a voice channel).

### POST /Kick/:GUID
Kicks the player from their current voice channel.
- **Auth**: Server
- **Body**: `{ "Text": "Optional reason" }`
- **Response**: as Mute.

### POST /Move/:GUID/:ChannelID
Moves the player to a different voice channel.
- **Auth**: Server
- **URL Parameters**: `GUID` - player; `ChannelID` - target voice channel id.
- **Response**: `{ "Status": "Success" | "Error" (channel missing) | "NotFound" (not in voice) | "NoPerms" (player may not join it) | "NotSetup", "Error": "" }`.

### POST /GetChannel/:GUID
Gets the ID of the voice channel the player is currently in.
- **Auth**: Player or Server
- **Response**: `{ "Status": "Success", "Error": "", "oid": "CHANNEL_ID" }`; `{ "Status": "NotFound", "oid": "" }` when not in a channel; `NotSetup` when not linked.

## Channel Management

### POST /Channel/Create
Creates one channel.
- **Auth**: Server
- **Body**:
  ```json
  {
      "Name": "New Channel",
      "Options": {
          "type": "voice",
          "parent": "CATEGORY_ID",
          "topic": "",
          "userLimit": 5,
          "position": -1,
          "rateLimitPerUser": -1,
          "nsfw": false,
          "permissionOverwrites": [
              { "id": "ROLE_OR_USER_ID", "allow": ["ViewChannel"], "deny": ["SendMessages"] }
          ]
      }
  }
  ```
  `type` is `text` (default), `voice`, `category`, `news`/`announcement`, `stage` or `forum` (or the numeric discord.js `ChannelType`). Empty strings and negative numbers mean "unset"; overwrite permission names accept discord.js v14 names (`ViewChannel`) and the legacy `VIEW_CHANNEL` form; an overwrite without `type` is resolved to role or member automatically.
- **Response**: `{ "Status": "Success", "Error": "", "oid": "NEW_CHANNEL_ID" }` (`oid: "0"` on failure).

### POST /Channel/Edit/:ChannelID
Edits an existing channel.
- **Auth**: Server
- **Body**: `{ "Reason": "Roleplay purpose", "Options": { "name": "New Name", "userLimit": 10, ... } }` (same `Options` keys as Create)
- **Response**: `{ "Status": "Success" | "NotFound" | "NoPerms" | "Error", "Error": "", "oid": "CHANNEL_ID" }`.

### POST /Channel/Delete/:ChannelID
Deletes a channel.
- **Auth**: Server
- **Body**: `{ "Reason": "optional" }`
- **Response**: as Edit.

### POST /Channel/Send/:ChannelID
Sends a message to a channel.
- **Auth**: Player or Server. A player must be linked and have `ViewChannel` + `SendMessages` in that channel; players cannot ping `@everyone`/`@here`/roles unless they hold `MentionEveryone`.
- **Body**: `{ "Message": "Message content" }` (sent as plain text)
- **Response**: `{ "Status": "Success", "Error": "", "oid": "MESSAGE_ID" }`; `NoPerms` (`oid: "0"`) when the player lacks permission; `NotFound` when the channel (or the player's Discord member) is not found.

### POST /Channel/Messages/:ChannelID
Fetches recent messages from a channel.
- **Auth**: Player or Server. A player must be linked and have `ViewChannel` + `ReadMessageHistory` in that channel.
- **Body**: `{ "Limit": 50, "Before": "MESSAGE_ID", "After": "MESSAGE_ID" }` - `Limit` is capped at 100; `Before`/`After` are optional snowflakes.
- **Response**:
  ```json
  {
      "Status": "Success",
      "Error": "",
      "Messages": [
          {
              "id": "MSG_ID",
              "AuthorId": "DISCORD_USER_ID",
              "AuthorGUID": "linked player GUID or empty",
              "AuthorName": "server nickname / display name",
              "RepliedTo": "MSG_ID or empty",
              "Embed": { "...first embed or null..." },
              "Content": "Hello",
              "ChannelId": "CHANNEL_ID",
              "TimeStamp": 1736607000
          }
      ]
  }
  ```
  `TimeStamp` is in **seconds**. `Messages` is `[]` on `NoPerms` / `NotFound` / `Error`.

### POST /Channel/Invite/:ChannelID
Creates an invite link for a channel.
- **Auth**: Server
- **Body**:
  ```json
  {
      "Options": { "maxAge": 86400, "maxUses": 1, "unique": true, "reason": "API requested invite" }
  }
  ```
  Defaults: `maxAge` 86400 s, `maxUses` 0 (unlimited), `unique` true.
- **Response**: `{ "Status": "Success", "Error": "", "oid": "INVITE_CODE", "url": "https://discord.gg/INVITE_CODE" }`; `Status: "Error"` for channel types that cannot be invited to; `NotFound` for an unknown channel.

## Tags
`operators`, `api`, `endpoints`, `discord`, `integration`, `reference`, `doc-usage`
