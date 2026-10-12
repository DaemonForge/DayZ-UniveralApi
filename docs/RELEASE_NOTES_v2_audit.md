# Release Notes - UF Server Service V2 release audit (October 2026)

Every operator- or modder-visible change from the V2 release audit, with the action it needs. Full references: [Service Configuration](ForOperators/02_ServiceConfiguration.md), the endpoint docs (`ForOperators/09`-`15`) and the [Error Codes Reference](ForOperators/22_Error_Codes_Reference.md).

## Upgrade checklist

1. **Back up** MongoDB (`mongodump --db DayZ`) and `config.json` before the first boot of this build. Indexes are rebuilt and retention TTLs delete old rows.
2. **`cpuCount`**: absent now means **1 worker**. Headless installs that relied on the old "all cores when unset" behaviour must set `"cpuCount": 0` (all cores) or an explicit number. `0`/negative = all cores. The Electron app is always one process. With Let's Encrypt enabled or a Discord bot token set, headless installs also run **one** worker (a warning is logged when `cpuCount` asks for more).
3. **`Discord.Restrict_Sign_Up_Countries`** is enforced for the first time (only with `Restrict_Sign_Up: true`). The old sample value `["CN"]` is an allow-list for China only: change it to `["blacklist", "CN"]` or `[]`. Codes are case-insensitive; `[]` = proxy/hosting check only.
4. **Discord linking now proves Steam ownership** (always on, no setting): players sign in to Steam in the browser first; a mismatch between the signed-in account and the link's Steam ID is refused. Steam assertions are single-use and must be under 5 minutes old; two short-lived cookies (`uf_ds_steam`, `uf_ds_state`) tie the flow to the browser. New error pages: `Restricted`, `Steam`, `SteamMismatch`, `Discord`, `Database`, `System` (see [Discord Templates](ForOperators/21_Discord_Templates.md)).
5. **Let's Encrypt + `Port` != 443**: the Discord OAuth `redirect_uri` is built from the browser's `Host` when its hostname is the LE domain (NAT 443->8443 keeps the port-less URL; a direct `:8443` listener keeps the port), otherwise from `LetsEncypt.Domain` plus `:<Port>`. Register the URL your players actually hit in the Discord developer portal.
6. **OpenAI Assistants API retired (2026-08-26)** - [developers.openai.com](https://developers.openai.com/api/docs/assistants/whats-new), [community notice](https://community.openai.com/t/assistants-api-beta-deprecation-august-26-2026-sunset/1354666). `/AI/Assistant` Create, CreateThread, Send and FunctionReturn answer HTTP 200 `{ "Status": "NotSetup", "Error": "OpenAI Assistants API was retired on 2026-08-26; use /AI/Chat" }`. The Mongo-only routes (RegisterExisting, Get, Update, Delete, GetThreadHistory, MsgStatus) and Summarize/SummaryStatus keep working. Migrate external callers to `/AI/Chat/Create` (`SystemMessage`, `JsonSchema`, `KBId`) + `/Send` with `Tools` + `/ToolResult` + `/MessageStatus` ([AI Features](ForOperators/15_AI_Features.md)). The DayZ mod has no Assistants client.
7. **Message queues: `AllowPlayerWrites` defaults to 0.** Queues that never had Meta posted no longer accept player writes. Post `POST /Messages/Meta/:Mod/:Queue { "Order": "FIFO", "AllowPlayerWrites": 1 }` (mod: `new UQueueMeta("FIFO", true)`) for queues players must write to. A denied player write is now HTTP 200 `{ "Status": "NoPerms" }` (`UF_UNAUTHORIZED`) instead of 403.
8. **Log retention is opt-in.** `LogRetentionDays` is `0` (keep forever) for every existing `config.json`; fresh installs get `30` from `sample-config.json`. Any value > 0 creates a TTL on `Logs.LoggedDateTime` that deletes **existing** entries older than the window within about a minute of boot. Same for the new `MessageRetentionDays` and `ChatRetentionDays` (both default 0).
9. **`IP` is honoured** by the HTTPS listener (and the Let's Encrypt port-80 listener). The default `"0.0.0.0"` still means every address, IPv4 and IPv6, as before; a specific address now binds only that address.
10. **V1 (Universal API) database upgrade.** V2 may be pointed at the V1 database. On first boot `Objects.Data` is renamed to `data` (logged `Migrated N V1 object document(s) ...`), unique indexes are built (duplicates collapse or fall back to non-unique with a warning), retention is applied. **V1 public player values (bare strings) are not carried over** - V2 returns them as a bare JSON string the mod cannot parse; re-save them with `PublicSave`. Update `@UFramework` on every game server at the same time. See [Upgrading from V1](ForOperators/01_Installation.md#upgrading-from-v1-universal-api).
11. **Rotate any `ServerAuth` key that was ever committed or pasted into a test script.** `test-ai-chat.js` carried a real-looking key in git history; it is removed from the tree but remains in history.
12. **Behind the ufapi proxy or your own reverse proxy, set `TrustProxyHeaders: true`** (the Linux installer does this for the proxy mode); a proxy on a public address must also be listed in the new `TrustedProxies` (the ufapi proxy host is added automatically). The built-in Cloudflare tunnel needs neither. Forwarding headers from any other peer are ignored, so clients can no longer spoof their IP past rate limits or the sign-up gate.

## config.json

| Key | Change |
|-----|--------|
| `SkipIndexCreation` | New, `false`. Indexes are verified on **every** boot (idempotent). Legacy `CreateIndexes` is ignored. |
| `LogRetentionDays` | New. `0` = keep; existing configs get `0`, fresh installs `30`. TTL on `Logs.LoggedDateTime`, changed in place via `collMod`. |
| `MessageRetentionDays` | New, `0`. TTL on `Messages.createdAt`. |
| `ChatRetentionDays` | New, `0`. TTL on `Chats.lastUpdated` and `ChatSummaries.createdAt`. |
| `cpuCount` | Absent -> 1; `<= 0` -> all cores; fractions floored. |
| `RequestLimitTTS` (15), `RequestLimitImages` (30) | Now documented; `/TTS/Generate` only (poll routes unthrottled) and `/Images/*`. |
| `TrustProxyHeaders` | Semantics tightened: forwarding headers are believed only from a **trusted peer** (loopback, private ranges, `TrustedProxies`); right-most `X-Forwarded-For`, then `CF-Connecting-IP`; IPv6 bucketed by /56; `RateLimitWhiteList` matches IPv4-mapped peers. The built-in tunnel implies loopback trust. |
| `TrustedProxies` | **New**, default `[]`: IPs / CIDRs / hostnames of reverse proxies on public addresses whose headers may be believed. The ufapi proxy host is added automatically in Proxy mode. |
| `MaxBodySize` | Applies to valid server keys only. Anonymous requests 64 KB, player tokens 1 MB (`/Logger` 64 KB). Compressed bodies rejected. |
| `ServerAuth` | Blank/non-string entries are dropped with their label (an empty string used to grant server auth to everyone). |
| `IP` | Honoured (see checklist). |
| `LogToFile` | `false` is honoured (console only). |
| `LogLevel`, `debug` | Now documented. `debug: 2` logs an 8-hex key fingerprint, never the key. Default level: `info` packaged, `debug` from source. |
| `OpenAIApi.RequestTimeoutSeconds` | New, `60` (one retry; was 600 s / 2 retries). |
| `OpenAIApi.SkipCheck` | New, `false`. `true` disables the 10-minute re-check; the boot check always runs and retries every minute while in `Error`. |
| `Translate` block | Now documented (`Type: "Microsoft"`, `Endpoint`, `SubscriptionKey`, `SubscriptionRegion`). |
| `ElevenLabs`, `UF_CONFIG_PATH` | Removed from the docs: never read by the service. |
| `sample-config.json` | No longer ships `CreateIndexes: false`, `LogToFile: false`, `CheckForNewVersion: false`; ships `LogRetentionDays: 30` and `Restrict_Sign_Up_Countries: []`. |

File handling: `config.json` is written atomically (temp + rename) and is **never regenerated**. An unreadable or unparsable file stops the service with `Could not parse existing config` instead of being replaced with defaults and a fresh `ServerAuth`. Cluster workers never write it.

## Process and operations

- Headless (`bin.js`): a listener that fails to bind exits with code 1 so systemd restarts it. Cluster workers are re-forked with exponential backoff (1 s to 30 s), never during shutdown. `UF_SAVE_PATH` is resolved to an absolute path. `PORT` overrides `Port`.
- Shutdown: modules register hooks (`utils.onShutdown`); SIGINT/SIGTERM await them (random pool flushed to `randomPool.json` atomically) before the Mongo pool closes.
- cloudflared gets its token through the `TUNNEL_TOKEN` environment variable (no longer visible in the process list).
- Unknown errors thrown inside a route answer JSON `{ "Status": "Error", "Error": "Server error" }` with HTTP 500 instead of an HTML stack page; `X-Powered-By` removed. Logger meta containing an `Error` is serialized with message/code/stack.
- One pooled MongoDB client for game requests (no per-request connections) with a **25 s** socket limit, inside the mod's 30 s read timeout; a request that stalls is cut there and answered instead of hanging past the game's deadline. Index builds, the V1 migration, the embedding backfill and the desktop Data Manager / Index Optimizer use a small separate maintenance connection without that limit. A database liveness probe that takes 5 s fails that one request but never closes the shared pool.
- Discord bot: login retried with backoff (max 60 s) unless the token is invalid; `/Status` `Discord` follows gateway events (`Online`/`Disconnected`); REST calls have a 10 s deadline, no retries, and rate-limit waits over 10 s are refused.
- OpenAI: 60 s timeout, 1 retry; status `Error` is re-tested every minute.
- Live AI check (needs an OpenAI key, costs a fraction of a cent): `OPENAI_API_KEY=... npm run check:ai-live` proves strict tool calls, the knowledge-base tool and JSON-schema replies against the real API. Run it once before release.
- Self-checks for source installs: `npm test` (offline suites), `npm run test:config`, `npm run test:indexes` (needs `UF_TEST_MONGO`), `npm run test:smoke` (needs `UF_TEST_MONGO`, optional `UF_TEST_PORT`).
- Linux installer (`install.sh`): sets `TrustProxyHeaders: true` for the tunnel and proxy modes; `--reconfigure` (and re-installing over an existing config) now **merges** the wizard-managed keys into the existing `config.json` instead of rewriting it from the template, so role gates, whitelist, `IP`, OpenAI provider settings, limits and retention survive; the template key set matches the service defaults.

## HTTP contract (all areas)

**General rule** (the mod treats every 4xx as an auth failure and renews its token): ordinary outcomes are HTTP 200 with a `Status` envelope (`Success`, `Empty`, `NotFound`, `NoPerms`, `NotSetup`, `Pending`, `Wait`, `Error`); 4xx only for auth (401), malformed requests (400), over-size bodies (413), `/ServerQuery` blocked hosts (403) and `/KB` lookups (404). The docs now describe this; several routes were changed to comply.

### Objects, Players, Globals, Query
- Not-found / denied / rejected outcomes are 200 + `Status` everywhere: Object `SetAccess`/`Delete` and Player `Delete` answer `{ "Status": "NotFound", ... }` (were 404 `{ error }`); a secure-object `Load` denial answers 200 with the caller's default body, exactly like a missing object (was 403); Player `Update`/`Transaction` with a missing `Element`/`Operation`/`Value` answer `Status: "Error"` (were 400); Player `Update` with an unknown operation answers `Status: "Error"` (was 500); the 201/203/204 codes in the old docs never existed.
- **Unknown `Operation`** on Update / Query-Update / Globals Update answers `Status: "Error"` instead of silently acting as `set`. Operation names are case-insensitive. `pullAll` with an empty/non-array value empties the field; a non-empty array removes those values.
- **`Value` wire format** (Update, Query/Update, Player Update, Globals Update): a JSON literal inside a string, decoded before storage (`"123"` -> number; strings must be JSON-quoted). Globals Update now decodes it too (bare numeric strings become numbers).
- **Globals Save replaces** the whole stored `Data` document atomically (was merge-by-key; removed keys used to live forever). A DB failure on Globals/Object Load is HTTP 500 (`UF_SERVERERROR`) instead of the default body. Globals/Object/Player `Transaction` require `Element` (`Status: "Error"` otherwise) and return the value this call produced; validated transactions need **both** `Min` and `Max` and an existing field (`NotFound` otherwise).
- **Reserved Player mod names** (`GUID`, `AUTH`, `Discord`, `Public`, `LastUpdate`, `_id`, `$...`, dotted forms) answer HTTP 400 on every `/Player/*/:GUID/:mod` route; `/Player/Query/Update/:mod` rejects the bare system names but still allows `Public.<mod>`.
- **Player Load** with a server key stores the posted default when nothing exists (like Object Load) and echoes it; `{}` -> `UF_EMPTY`.
- **`AllowClientWrite`** covers `/Object/Query/Update` for Objects of the URL mod only; Players query-updates from a player token answer `200 { "Status": "NoPerms" }`. A `Mod` key in a player's query body no longer overrides the URL mod.
- **Player Object queries**: capped at 500 results and 5 s (`maxTimeMS`); `MaxResults` counts only visible objects; a query that errors or times out answers `Error` (a database outage must not read as "no results"). `Query`/`OrderBy` that parse to non-objects are HTTP 400. `$where`/`$function`/`$accumulator` are rejected at any depth; player tokens also lose `$expr` on Query and Query/Update (400), and may only use simple `$regex` patterns: plain text, `^prefix`, `suffix$`, classes, alternation, bounded repeats and at most one `*`/`+`, up to 128 characters, `$options` limited to `i`, `m`, `s` (400 otherwise; server keys are unrestricted). `FixQuery` rewrites only field keys (`$elemMatch` and embedded-document values now work). `ReturnObject`/dotted return columns (`Public.<mod>`) are read by path.
- Concurrent first Object/Globals Loads all answer 200 with the one stored document (losers used to get a 500).
- **`/GetAuth/:GUID`** accepts a SteamID64 or a GUID; the token and the Players document always carry the hashed GUID; the response echoes the id as sent. A failed `Players.AUTH` bookkeeping write no longer yields `AUTH: "ERROR"`; the response never waits on the database.

### Messages
- Player write denial 200 `NoPerms` (was 403); non string/object player message 400; a player message of the other kind on a pinned queue 200 `Error`; player message > 64 KB 413; `AllowPlayerWrites` default 0. A queue's kind is pinned only by `Meta` (new optional `Kind`: `"string"`/`"object"`, `""` unpins, else 400) or by a server write - player writes never pin; `Stats` reports `Meta.kind`.
- Server read identity: a key with a unique, non-empty `ServerAuthLabels` label reads as that label (**keep labels unique and stable**; `02_ServiceConfiguration` no longer calls them reference-only); unlabelled or duplicate-labelled keys read as `Server:<key fingerprint>` and replay the queue since the upgrade once when rotated. Two servers polling one queue no longer compete.
- `createdAt`/`resetAt` are stamped by the MongoDB server (`$$NOW`, MongoDB 4.2+): keep service and DB clocks NTP-synced.
- ~2 s visibility lag after a write (no lost messages under concurrent writers); pages capped at 1000 messages / ~4 MB and the pointer advances only past delivered messages; `Limit -1` = 1000.
- LIFO orders each page newest-first but still drains oldest-unread first (documented; unchanged behaviour). `SkipToLatest` returns the latest N unread.
- `Purge` validates `OlderThanDays` (integer 1..36500, default 30; else 400). `Reset` returns `ResetAt` and deletes nothing. `Stats` and `Purge` are now documented. `Meta` requires both `Order` and `AllowPlayerWrites`.
- `/Messages/*` and `/Discord/*` are rate-limited by `RequestLimitQuery`.

### Discord
- `/Discord/Check` and `/Discord/CheckRole`: unlinked player -> `NotSetup` (was `NotFound`); failures -> 200 `{ "Status": "Error" }` (was 400 `{}`).
- Discord-side failures on every user/channel route -> 200 `NoPerms` / `NotFound` / `Error` (500 only when the client is not initialized or the DB fails). `Error` is always a string.
- `Channel/Messages` `Limit` capped at 100; read permission check is `ViewChannel` + `ReadMessageHistory`; `TimeStamp` is in seconds. `Channel/Send` from a player needs `ViewChannel` + `SendMessages` and cannot ping everyone/roles without `MentionEveryone`.
- `AddRole`/`RemoveRole`: `Role` must be a snowflake; unknown role -> `NotFound`, hierarchy -> `NoPerms`. `Mute`/`Kick`/`Move`/`SetNickname` answer 200 `NoPerms`/`NotFound`/`Error` when the guild is unavailable. A stored `Players.Discord.id` that is not a snowflake counts as not linked (`NotSetup`).
- OAuth state is a signed 10-minute token bound to an HttpOnly cookie; the authorize URL uses `discord.com`. Web pages limited to 20 requests / 60 s per IP; ip-api results cached 5 minutes.
- Templates: EJS templates are compiled on load and a broken one falls back to the built-in default; a failed template write no longer aborts boot; values inside scripts are emitted with `JSON.stringify`. Templates live in `UF_SAVE_PATH/templates`.
- The docs (13) now list the real POST-only routes, `Options`-nested Create/Invite fields, response keys (`Username`/`GlobalName`/`Avatar`, `oid`/`url`) and auth per route.

### AI
- `/AI/Chat`: `NoPerms` (was 403), `Wait` (was 409), `NotFound` (were 404/500), ToolResult state errors (were 400) are all HTTP 200 + envelope; Read/Delete "Chat not found" -> `NotFound`. `Send` `Message` must be a string <= 16384 chars (400 otherwise); `ToolResult` needs string `ToolCallId`/`Result` (400 otherwise); a `Result` over 16384 chars is 200 `Error`; only the caller class (server key or player token) that received the `ToolCall` may answer it (200 `NoPerms`). Stored history capped at `max(200, 2*MaxHistory)`. A `Pending` or `ToolCall` message older than max(5 min, 6 x `OpenAIApi.RequestTimeoutSeconds`) is reported as `Error`. Tool params `P1`..`P5` are always strings; `0`/`false` no longer arrive as `""`. JSON-mode replies are validated against the schema (3 attempts). A player's `Context` has no system priority (server keys keep it). `Summarize` returns the existing in-flight `SummaryId` instead of starting a second one. `Create` no longer caches/registers schema `$id`s (a repeated `$id` used to 400). `Tools` are ignored from player tokens (server keys only, at most 32, names `[A-Za-z0-9_-]{1,64}`; extra parameters beyond 5 and text over 1024 characters are trimmed with a warning in the service log); `Context` text is capped at 65536 characters; a blank or over-long `Message` is 200 `Error`; a message waiting on a `ToolCall` counts as busy (`Send` answers `Wait`).
- `/AI/Assistant`: see checklist item 6.
- Gate: `/AI/*` answers 501 while OpenAI is disabled/in error and 503 while the boot check runs.

### TTS, Images, KB
- `/TTS/Generate`: non-string `Message`/`Instructions` -> 400; `Message` > 2000 chars (player token; 4096 from a server key) or `Instructions` > 1000 chars -> 200 `{ "Status": "Error" }`; 10 generations per minute per player token on top of `RequestLimitTTS`. Cache holds compact MP3s (WAV is temporary); clips unused for 7 days and temp files older than 1 day are swept; job ids expire from Mongo after 24 h; a job still `Pending` after 10 min is reported as `Error`. `/TTS/Status` is POST. Identical concurrent requests share one OpenAI call.
- `/Images`: only `POST /Images/Download { ImageURL }` (server, base64 DDS text, 25 MB / 60 s cap) and `POST /Images/Discord/:GUID` (player or server, base64 DDS, 404 when unlinked; each avatar download has a 20 s deadline). The documented `/Images/Generate` never existed. Bundled ImageMagick/ffmpeg binaries are staged under `UF_SAVE_PATH/bin`.
- `/KB`: field names are lower camelCase (`kbId`, `name`, `content`, `query`, `limit`), responses are `{ Status, data }`; all routes documented. Legacy `.doc` is rejected (`.docx` only); PDF parsing uses pdf-parse 2. Chunking: 8000 max / 6000 recommended / 500 overlap. Embeddings are generated in batches of 32 and tagged with their model; search ignores chunks from another model and falls back to text search; `POST /KB/:kbId/regenerate-embeddings` re-embeds them. No Atlas vector index is created (an old `embedding_exists_idx` is dropped). `extractModel` empty = service default. The KB editor reassembles a document from its chunks without duplicating the overlap; a re-upload whose text extraction fails leaves the stored document untouched; `ensure-embeddings.js` refuses to run without a `config.json` (`UF_SAVE_PATH`); an install with a custom `OpenAIApi.EmbeddingModel` re-embeds every KB once at first boot.

### Utility
- `/Logger`: player entries bounded (16 KB each, 100 per `/Many`; 413 `TooLarge`); non-object `/One` and non-array `/Many` bodies -> 200 `Status: "Error"`; `[]` -> `Success`.
- `/Crypto`: `Values` is always an object; unknown symbols are `-1` (never `null`/`Infinity`); bulk lists capped at 200 for players; cold start up to 8 s; a body `From` list converts **into** the path currency (the inverse of `To`); 5 s rate-limit window; after 1 h without any upstream answer the response is `Error` `Price data unavailable` instead of stale prices.
- `/Random`: CSPRNG fallback over the full int32 range (-2147483648..2147483647).
- `/ServerQuery`: `Players`/`ServerVersion` populated again (gamedig 5); offline shape is `Status: "Offline"`, `GamePort: -1`; player tokens may not probe private/loopback addresses, IPv6 included (403), and may pass IP literals only (a hostname answers `Offline`; server keys may still use hostnames); invalid port 400; worst case ~16 s; 5 s rate-limit window.
- `/Translate` documented.

## Desktop app (Electron)

- Single-instance: launching the app again focuses the running window.
- Settings saves only the fields the form shows and merges them over `config.json`, so keys the UI does not expose survive. New fields: Skip DB Index Creation, Log/Message/Chat retention days, Worker Processes (`cpuCount`), OpenAI Request Timeout and Skip Periodic Check. The **Create DB Indexes** toggle is gone.
- The tray status probes the listener and the database directly instead of calling `/Status`.
- Data Manager lists player public data as `Players (Public)` and refuses to delete system fields.
- Mod Settings templates: `UF.loadGlobal()` resolves `null` for a missing global.

## Modders

- No mod-side wire change is required for this release. Behaviour changes a mod can observe: Globals `Save()` replaces the document; reserved Player mod names are rejected (`UF_CLIENTERROR`); queue player writes are off until Meta enables them and a denial is `UF_UNAUTHORIZED`; a player message of the wrong kind on a pinned queue is `UF_ERROR` (`UQueueMeta` has no Kind field - pin via the HTTP `Meta` route or a server write); LIFO semantics as documented; `Update()` with an unknown operation returns `UF_ERROR`; a secure-object `Load()` denial is `UF_EMPTY`.
- Known residual: `UFMsgCallbacks.c` parses a whole page at once, so a page mixing kinds still fails as a whole - the service now prevents mixed queues.

## Deliberately unchanged

Multi-core with Let's Encrypt or the Discord bot: the service now runs one worker whenever either is configured (a primary-owned certificate manager and bot would lift this); the client ignoring `UF_NOTFOUND` for the Discord cache; legacy discord v12 permission and channel-type names are still mapped by the service.
