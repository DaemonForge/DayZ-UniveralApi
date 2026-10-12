# Error Codes & Messages Reference

This document provides a comprehensive reference for error messages you may encounter in the UF Server Service logs and DayZ server logs (RPT).

---

## UF Server Service Errors (Node.js)

These errors appear in the service logs (`%APPDATA%\ufserverservice\logs\` or `/var/lib/ufserverservice/logs/`) or the console.

### WebServer & Connectivity

| Log Message | Meaning | Solution |
|-------------|---------|----------|
| `RateLimit reached - possible DDoS attack or need to increase request limit` | A client (server or player) is making too many API requests in a short time (logged once per window with the client IP). | Check your mod's loops. Increase `RequestLimit*` values in `config.json` if legitimate traffic; whitelist your game server's IP. |
| `[WebServer] Bad Request` | The API received malformed JSON or invalid data. | Check the client code sending the request. Ensure `content-type` is `application/json`. |
| `[WebServer] Request error` | A route threw; the client got HTTP 500 `{ "Status": "Error" }` (or the 4xx named in the entry). | Read the `error` field; report it if it repeats. |
| `[WebServer] HTTPS server error` / `[WebServer] Server error` | Failed to start the HTTPS listener (port in use, no privilege for 443, bad certificate). Headless installs **exit with code 1** so systemd restarts them. | Check `Port`/`IP` and certificate paths in `config.json`. Free the port or use 8443. |
| `[WebServer] HTTP server error` | The port-80 ACME listener (Let's Encrypt) failed to bind. | Free port 80 or disable Let's Encrypt. |
| `[App] Worker died, restarting` | A clustered worker process crashed; it is re-forked after the logged `retryInMs` backoff (1 s up to 30 s). | Review previous error logs for the cause (e.g., Out of Memory). |
| `Could not parse existing config "config.json"` / `Unable to read existing config` | `config.json` exists but is invalid JSON or unreadable. The service **stops** and never overwrites it. | Fix the JSON (`python -m json.tool config.json`) or restore a backup, then restart. |
| `Ignoring non-string LetsEncrypt hostname` / `LetsEncrypt disabled: no valid hostnames` | `LetsEncypt.Domain`/`AltNames` failed validation. | Use public RFC-1123 host names. |

### Database (MongoDB)

| Log Message | Meaning | Solution |
|-------------|---------|----------|
| `MongoDB connection error` | Service cannot connect to MongoDB. | Ensure MongoDB is running. Check `DBServer` connection string. Verify firewall allows port 27017. |
| `Index creation skipped: database unavailable` | Boot index check could not reach MongoDB. | Same as above; indexes are retried on the next boot. |
| `Index creation skipped (SkipIndexCreation is set)` | Operator opt-out. | Expected. |
| `Database indexes verified` / `Database indexes verified with N failure(s)` | End of the boot index check. | Read the preceding `Failed to create index <name>` lines. |
| `Could not create UNIQUE index on <name>; falling back to a non-unique index` | Existing rows violate a unique key (e.g. duplicate `Objects {ObjectId, Mod}` or `Players.GUID`). | De-duplicate the collection (and drop the existing index), then restart. |
| `Removed N duplicate <name> document(s) so the unique index can be built` | Legacy duplicate rows in `PlayerMessagesStatus`/`MessagesMeta` were collapsed. | Informational (one-time, on upgrade). |
| `Migrated N V1 object document(s) to the V2 field layout` | One-time V1 (`Data`) to V2 (`data`) rename of the `Objects` collection. | Informational. See [Upgrading from V1](01_Installation.md#upgrading-from-v1-universal-api). |

### AI & Knowledge Base

| Log Message | Meaning | Solution |
|-------------|---------|----------|
| `Error: OpenAI API Key is invalid or not configured, AI Chat will not work` | The boot connectivity test failed; `/Status` shows `OpenAI: Error` and `/AI/*` answers 501. Re-tested every minute. | Check `OpenAIApi.ApiKey`/`BaseURL`/`DefaultModel`, quota and outbound network. |
| `[KB] Could not create text index` | The fallback text index could not be created. | Check MongoDB permissions; vector search still works. |
| `Failed to generate embeddings for document` | The embeddings call failed; the document is stored without embeddings. | Check `OpenAIApi.ApiKey`/`EmbeddingModel` and quotas, then `POST /KB/:kbId/regenerate-embeddings` (or the KB Manager's regenerate action). |
| `Retired Assistants route called` | A client called `/AI/Assistant` Create/CreateThread/Send/FunctionReturn. | Migrate to `/AI/Chat` ([AI Features](15_AI_Features.md#ai-assistant-endpoints-retired)). |

### Discord

| Log Message | Meaning | Solution |
|-------------|---------|----------|
| `Steam sign-in response rejected` | The Steam OpenID return did not verify. | Player should retry the link from the game; check that `LetsEncypt.Domain`/`Port` match the public URL. |
| `Sign-up refused by country list` / `Sign-up refused - proxy/hosting ip` | `Restrict_Sign_Up` gate refused the player. | Expected; review `Restrict_Sign_Up_Countries`. |
| `Rejected reserved mod name` | A `/Player/*` call used `GUID`, `AUTH`, `Discord`, `Public`, `LastUpdate` or `_id` as the mod name. | Rename the mod namespace. |

### Authentication

| Log Message | Meaning | Solution |
|-------------|---------|----------|
| `AUTH ERROR` | Failed to generate a player token. | Check `ServerAuth[0]` exists and MongoDB is reachable. |

---

## Mod / SDK Errors (DayZ Server RPT)

These errors appear in your DayZ server's `.RPT` log file or script log, prefixed with `[UF]`.

### Core System

| Error Message | Meaning | Solution |
|---------------|---------|----------|
| `[UF] Webservice is outdated and should be updated right away` | The backend service version is older than the mod version. | Update the UF Server Service (run installer or script). |
| `[UF] [Api] UniversalRest.Post called with invalid token` | The server authentication key is missing or incorrect. | Check `_UFramework/UFramework.json`. Ensure `ServerAuth` matches a key in service `config.json`. |
| `[UF] Failed to create Query Results` | Database query returned invalid structure. | Check if service is online. Verify DB operation (Save/Load) parameters. |

### Discord Integration

| Error Message | Meaning | Solution |
|---------------|---------|----------|
| `[UF] [UDiscordUser] Error: Cannot add role, user ID is invalid` | Attempted to role a player who hasn't linked Discord. | Check `CanAddRole()` or `HasDiscord()` before calling `AddRole`. |
| `[UF] [UDiscordUser] Failed to add role for user: ... Error: ...` | Discord API refused the request. | Bot role might be too low in hierarchy. Bot might be missing "Manage Roles" permission. |

### AI Chat

| Error Message | Meaning | Solution |
|---------------|---------|----------|
| `[UF] [UAIChatHandler] JSON schema is required for typed responses` | You used `UAIChatAgent<T>` but didn't provide a schema. | Override `GetJsonSchema()` in your agent class. |
| `[UF] [UAIChatHandler] Cannot send message, no chat ID set` | Attempted to chat before session was created. | Ensure `StartSession()` or `Chat()` (which calls Create) completes before sending options. |
| `[UF] [UAIChatHandlerBase] SendMessage not implemented in base class` | Using the abstract base class directly. | Use `UFAIChatAgent` or `UAIChatAgent<T>` instead. |

### Weapons & Items (Informational)

| Message | Meaning | Solution |
|---------|---------|----------|
| `[UF] [INFO] Validating and Repairing the Weapon...` | The mod detected a weapon in an invalid state (glitched) and fixed it. | **Not an error.** This prevents server crashes. Ignore it unless it spams. |
| `[UF] Pushing Round to Chamber` | Weapon logic fixing chamber state. | Normal operation of the fix system. |

---

## HTTP Status Codes

When using the REST API directly. Ordinary outcomes (not found, empty, denied by a business rule, upstream down) are **HTTP 200 with a `Status` field**; the DayZ mod treats every 4xx as an authentication failure and renews its token, so 4xx is reserved for auth and malformed requests.

| Code | Meaning | Where |
|------|---------|-------|
| `200` | OK | Everything that is not an auth/malformed-request/server failure. Check `Status`: `Success`, `Empty`, `NotFound`, `NoPerms`, `NotSetup`, `Pending`, `Wait`, `ToolCall`, `Error` |
| `400` | Bad Request | Invalid JSON body, missing required fields, invalid Query JSON or disallowed operator, reserved mod name, invalid access rules |
| `401` | Unauthorized | Missing or invalid `Auth-Key`, expired player token |
| `403` | Forbidden | Only `/ServerQuery` for a player token probing a private address |
| `404` | Not Found | Only `/KB/*` (unknown KB/document) and `/Images/Discord/:GUID` (no linked avatar) |
| `413` | Payload Too Large | Body over the caller's size tier (64 KB anonymous / 1 MB player / `MaxBodySize` server), player log entry > 16 KB or batch > 100, player queue message > 64 KB |
| `429` | Too Many Requests | Rate limit exceeded (`{ "Status": "Error", "Error": "RateLimited" }`) |
| `500` | Server Error | Database or unexpected failure (`{ "Status": "Error", "Error": "Server error" }` from the generic handler, `{ "error": "..." }` on some data routes) |
| `501` | Not Implemented | Unknown route (`Requested bad URL`), or `/AI/*` while OpenAI is disabled/in error |
| `503` | Service Unavailable | `/AI/*` while the OpenAI boot check has not finished |

`Status` to mod callback mapping: `Success`/no Status -> `UF_SUCCESS`, `Empty` or `{}` -> `UF_EMPTY`, `NotFound` -> `UF_NOTFOUND`, `NoPerms`/`NoAuth` -> `UF_UNAUTHORIZED`, `NotSetup` -> `UF_NOTSETUP`, `Error` -> `UF_ERROR`; HTTP 4xx -> `UF_CLIENTERROR` (+ token renewal), 5xx -> `UF_SERVERERROR`.

## Tags
`operators`, `errors`, `status-codes`, `reference`, `troubleshooting`, `doc-usage`
