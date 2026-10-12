# Universal Framework - Service Configuration

This document details all configuration options in the UF Server Service `config.json` file.

> **[!] Windows Users:**
> Do NOT edit `config.json` manually unless necessary.
> Use the **Settings** menu in the System Tray application:
> **Right-click Tray Icon -> Options -> Settings**
> This ensures syntax validity and applies changes correctly.

## Configuration File Locations

| Platform | Location |
|----------|----------|
| Windows | `%APPDATA%\ufserverservice\config.json` |
| Linux | `/etc/ufserverservice/config.json` (the installer symlinks it to `/var/lib/ufserverservice/config.json`) |

## How the File Is Handled

- The service reads `config.json` on every start, fills in missing keys with defaults and writes the normalized file back **atomically** (temp file + rename). The file is never left half-written.
- An existing `config.json` is **never regenerated**. If it cannot be read or is not valid JSON, the service stops with a clear error (`Could not parse existing config "config.json" ...`) instead of replacing it with defaults and a fresh `ServerAuth`. Fix the JSON (or restore a backup) and restart.
- Only the first install creates the file (from `sample-config.json`). Cluster workers never write it.
- Upgrading? Read [Release Notes - V2 audit](../RELEASE_NOTES_v2_audit.md) for the keys whose defaults changed.

## Complete Configuration Reference

### Database Settings

```json
{
    "DBServer": "mongodb://localhost:27017",
    "DB": "DayZ",
    "SkipIndexCreation": false
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `DBServer` | string | `"mongodb://localhost:27017"` | MongoDB connection string. Format: `mongodb://[username:password@]host[:port]` |
| `DB` | string | `"DayZ"` | Name of the MongoDB database to use |
| `SkipIndexCreation` | boolean | `false` | Skip the index verification that runs on every boot. Leave `false`; set `true` only if you manage indexes yourself |

**Notes:**
- If MongoDB requires authentication: `"mongodb://username:password@localhost:27017"`
- For MongoDB Atlas (cloud): `"mongodb+srv://username:password@cluster.mongodb.net"`
- Indexes are verified (and created if missing) on **every** boot; the operation is idempotent and cheap once they exist. See [MongoDB Guide](04_MongoDB.md#index-creation) for the list.
- The legacy `CreateIndexes` key is **ignored** (old builds flipped it to `false` after the first run, so it could not tell "operator said no" from "already ran once"). It may still appear in the file; it does nothing.
- Pointing V2 at a V1 (Universal API) database works - see [Upgrading from V1](01_Installation.md#upgrading-from-v1-universal-api).

### Server Settings

```json
{
    "IP": "0.0.0.0",
    "Port": 443
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `IP` | string | `"0.0.0.0"` | Address the HTTPS listener binds to (and the port-80 ACME listener when Let's Encrypt is enabled). `"0.0.0.0"` (default) = every address, IPv4 and IPv6; `"::"` = the same; `"127.0.0.1"` = loopback only (behind a local reverse proxy or the Cloudflare tunnel) |
| `Port` | number | `443` | Port number for the HTTPS server. The `PORT` environment variable overrides it |

**Port Considerations:**
- Port 443 is the standard HTTPS port (requires admin/root privileges)
- Use port 8443 if running as a non-privileged user
- Ensure your firewall allows inbound connections on this port
- DayZ mod config must specify the correct port in the ServerURL
- A specific address (for example a LAN IP or `"127.0.0.1"`) binds only that address

### Authentication

```json
{
    "ServerAuth": [
        "your-randomly-generated-token-here"
    ],
    "ServerAuthLabels": [
        "MainServer"
    ]
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `ServerAuth` | string[] | `[]` (auto-generated) | Array of valid authentication tokens. Each DayZ server needs one of these tokens |
| `ServerAuthLabels` | string[] | `[]` | Label per auth token. A **unique, non-empty** label is that server's identity in logs and as its message-queue read pointer: keep it unique and stable. Unlabelled or duplicate-labelled keys use a per-key id instead, so rotating such a key replays its queues once |

**Token Generation:**
- On first run, a random 48-character token is automatically generated
- Tokens can contain: `A-Z`, `a-z`, `0-9`, and special characters: `-.!~`
- Each DayZ server using this service should have its own token for identification
- Blank or non-string entries are **dropped** at load (with their label). An empty-string entry used to grant server access to unauthenticated requests
- The first key (`ServerAuth[0]`) also signs player tokens and the Discord link state; rotating it logs every player out for up to 15 minutes
- Rotate any key that was ever pasted into a script, a ticket or a commit

**Multiple Servers Example:**
```json
{
    "ServerAuth": [
        "abc123...",
        "xyz789..."
    ],
    "ServerAuthLabels": [
        "US-East-Server",
        "EU-West-Server"
    ]
}
```

### Rate Limiting and Request Size

```json
{
    "RequestLimit": 500,
    "RequestLimitQuery": 400,
    "RequestLimitStatus": 100,
    "RequestLimitServerQuery": 200,
    "RequestLimitTranslate": 200,
    "RequestLimitLogger": 500,
    "RequestLimitCrypto": 150,
    "RequestLimitTTS": 15,
    "RequestLimitImages": 30,
    "RateLimitWhiteList": ["127.0.0.1"],
    "TrustProxyHeaders": false,
    "MaxBodySize": "32mb"
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `RequestLimit` | number | `500` | Global limit, every request, per 10-second window |
| `RequestLimitQuery` | number | `400` | `/Object/Query*`, `/Player/Query*`, `/Messages/*`, `/Discord/*` (API routes) per 10 s |
| `RequestLimitStatus` | number | `100` | `/Status` per 10 s |
| `RequestLimitServerQuery` | number | `200` | `/ServerQuery/*` per **5 s** |
| `RequestLimitTranslate` | number | `200` | `/Translate` per 10 s |
| `RequestLimitLogger` | number | `500` | `/Logger/*` per 10 s |
| `RequestLimitCrypto` | number | `150` | `/Crypto/*` per **5 s** |
| `RequestLimitTTS` | number | `15` | `/TTS/Generate` per 10 s (the poll routes `/TTS/Status` and `/TTS/Download` are not throttled by it). Player tokens are additionally capped at 10 generations per minute per player |
| `RequestLimitImages` | number | `30` | `/Images/*` per 10 s |
| `RateLimitWhiteList` | string[] | `["127.0.0.1"]` | Client IPs exempt from every limiter (exact match; IPv4 clients on a dual-stack listener match their plain IPv4 form) |
| `TrustProxyHeaders` | boolean | `false` | Derive the client IP from proxy headers. Headers are believed only when the direct peer is a **trusted proxy**: loopback, a private range (10/8, 172.16/12, 192.168/16, fc00::/7) or an entry in `TrustedProxies`. Set `true` behind the ufapi proxy or your own reverse proxy; the built-in Cloudflare tunnel implies it (cloudflared connects from loopback). |
| `TrustedProxies` | string[] | `[]` | Extra proxies whose forwarding headers are believed: IPs, CIDRs (`"203.0.113.0/24"`) or hostnames (resolved every 10 min). The ufapi proxy host is added automatically when `Proxy.subdomain` is set. A reverse proxy on a public address must be listed here or its headers are ignored. |
| `MaxBodySize` | string | `"32mb"` | Maximum request body for requests carrying a **valid server key** (e.g. `"64mb"` to restore the old limit) |

**How the client IP is determined:**
- The socket peer address, with the IPv4-mapped `::ffff:` prefix stripped.
- With `TrustProxyHeaders: true` (or the built-in tunnel enabled) **and** a trusted peer: the **right-most** `X-Forwarded-For` entry (the one the proxy appended), else `CF-Connecting-IP`. From any other peer the headers are ignored and the socket address is used, so a direct client cannot spoof its way past rate limits or the sign-up country gate.
- IPv6 clients share one bucket per /56 prefix.
- Limits are per process: with `cpuCount > 1` each worker keeps its own counters.
- A throttled request gets HTTP 429 with body `{ "Status": "Error", "Error": "RateLimited" }`.

**Request body size tiers** (compressed bodies are not accepted):

| Caller | Limit |
|--------|-------|
| No auth key | 64 KB |
| Player token | 1 MB (`/Logger/*` stays at 64 KB) |
| Valid server key | `MaxBodySize` |

Over-size bodies are answered with HTTP 413 `{ "Status": "Error", "Error": "TooLarge" }`; unparsable JSON with HTTP 400.

**When to Adjust:**
- Increase limits for high-population servers
- Add your DayZ server's IP to `RateLimitWhiteList` if hitting rate limits
- The service logs `RateLimit reached - possible DDoS attack or need to increase request limit` (with the IP) once per window when a limit trips
- **Behind a reverse proxy?** Set `TrustProxyHeaders: true` and, unless the proxy sits on loopback or a private address, list it in `TrustedProxies`; otherwise every request appears to come from the proxy's IP and rate limiting throttles all players together. The built-in Cloudflare tunnel needs neither (loopback peer, trusted automatically); the Linux installer sets `TrustProxyHeaders` for the tunnel and proxy modes.

### SSL/TLS Certificates

```json
{
    "Certificate": "",
    "CertificateKey": ""
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `Certificate` | string | `""` | Path to SSL certificate file (.crt or .pem) |
| `CertificateKey` | string | `""` | Path to SSL private key file (.key) |

**Notes:**
- If both are empty, the service generates a per-install self-signed certificate
- Self-signed certificates work fine for DayZ server communication
- If the two paths are accidentally swapped, the service detects which file is the private key and corrects for it
- For custom certificates, provide absolute paths to both files
- See [SSL/HTTPS Configuration](06_SSL_HTTPS.md) for Let's Encrypt setup

### Let's Encrypt (Automatic SSL)

```json
{
    "LetsEncypt": {
        "Enabled": false,
        "Domain": "yourdomain.com",
        "Email": "admin@yourdomain.com",
        "AltNames": []
    }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `Enabled` | boolean | `false` | Enable Let's Encrypt automatic certificate management |
| `Domain` | string | `""` | Primary domain name (must be publicly accessible) |
| `Email` | string | `""` | Email for Let's Encrypt notifications |
| `AltNames` | string[] | `[]` | Additional domain names (Subject Alternative Names) |

**Requirements for Let's Encrypt:**
- Domain must point to this server's public IP
- Port 80 must be accessible for ACME challenges (the service binds it on `IP`)
- HTTPS is served on `Port` (443 recommended)
- Cannot use localhost or internal IP addresses
- The Discord OAuth redirect URI is built from `Domain` and, when `Port` is not 443, includes the port: `https://<Domain>:<Port>/discord/callback`. Register exactly that URL in the Discord developer portal

### Discord Integration

```json
{
    "Discord": {
        "Client_Id": "",
        "Client_Secret": "",
        "Bot_Token": "",
        "Guild_Id": "",
        "AllowToReRegister": false,
        "Restrict_Sign_Up": false,
        "Required_Role": "",
        "BlackList_Role": "",
        "Restrict_Sign_Up_Countries": []
    }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `Client_Id` | string | `""` | Discord OAuth2 Application Client ID |
| `Client_Secret` | string | `""` | Discord OAuth2 Application Client Secret |
| `Bot_Token` | string | `""` | Discord Bot Token |
| `Guild_Id` | string | `""` | Discord Server (Guild) ID for operations |
| `AllowToReRegister` | boolean | `false` | Allow players to re-link their Discord accounts. Linking always starts with a Steam sign-in that must match the link's Steam ID (no switch) |
| `Restrict_Sign_Up` | boolean | `false` | Enable the sign-up gate: IP geolocation, proxy/hosting detection and the country list |
| `Required_Role` | string | `""` | Role ID required to complete Discord linking |
| `BlackList_Role` | string | `""` | Role ID that prevents Discord linking |
| `Restrict_Sign_Up_Countries` | string[] | `[]` | Country codes for the sign-up gate (case-insensitive) |

**Sign-up gate (`Restrict_Sign_Up: true`):**
- Connections from proxy/hosting IP ranges are refused (`ValidationError` page); then the country list is applied
- First element `"blacklist"` inverts the list (block listed countries): `["blacklist", "CN"]` blocks China
- Without `"blacklist"`, only listed countries are allowed: `["US", "CA", "GB"]`
- `[]` applies the proxy/hosting check only
- Earlier builds never enforced this list. If you copied the old sample value `["CN"]`, that is now an **allow-list for China only** - change it to `["blacklist", "CN"]` or `[]`

See [Discord Setup](05_Discord.md) for complete setup instructions.

### OpenAI Integration

```json
{
    "OpenAIApi": {
        "ApiKey": "",
        "BaseURL": "",
        "DefaultModel": "",
        "EmbeddingModel": "",
        "enablePromptProtection": true,
        "RequestTimeoutSeconds": 60,
        "SkipCheck": false
    }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `ApiKey` | string | `""` | API key for OpenAI (or the compatible provider when `BaseURL` is set) |
| `BaseURL` | string | `""` | Optional OpenAI-compatible API base URL. Empty = OpenAI |
| `DefaultModel` | string | `""` | Default chat model. Empty = `gpt-4o-mini`. Set this when using `BaseURL` |
| `EmbeddingModel` | string | `""` | Embedding model for Knowledge Bases. Empty = `text-embedding-3-large` |
| `enablePromptProtection` | boolean | `true` | Enable safeguards against prompt injection |
| `RequestTimeoutSeconds` | number | `60` | Per-request timeout for every OpenAI call (one retry). Raise it for slow self-hosted models |
| `SkipCheck` | boolean | `false` | `true` disables the 10-minute connectivity re-check. The boot-time check always runs; while it reports `Error` the service retries every minute |

**Notes:**
- Get an API key from https://platform.openai.com/api-keys
- API usage incurs costs based on token usage
- Leave empty to disable AI features
- The OpenAI **Assistants API was retired on 2026-08-26**; the `/AI/Assistant` Create/CreateThread/Send/FunctionReturn routes answer `NotSetup`. Use `/AI/Chat` (see [AI Features](15_AI_Features.md))

#### OpenAI-Compatible Providers (Open-Source Models)

Set `BaseURL` to use any OpenAI-compatible provider (Vultr Serverless Inference, Cloudflare Workers AI, Ollama, vLLM, etc.). When `BaseURL` is set, the service talks to the provider via the standard Chat Completions API instead of OpenAI's Responses API.

Examples:

| Provider | BaseURL | Example DefaultModel |
|----------|---------|----------------------|
| Vultr | `https://api.vultrinference.com/v1` | `llama-3.3-70b-instruct-fp8` |
| Cloudflare Workers AI | `https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` |
| Ollama (local) | `http://localhost:11434/v1` | `llama3.1` (ApiKey can be any placeholder) |

Compatible-provider limitations:
- `DefaultModel` must be set to a model your provider serves (OpenAI model names won't exist there). Chats can still override the model per-chat.
- Knowledge Bases require the provider to offer an `/embeddings` endpoint; set `EmbeddingModel` accordingly. Changing the embedding model makes existing KB embeddings unusable until documents are re-embedded (embedding dimensions must match) - use the KB Manager's regenerate action or `POST /KB/:kbId/regenerate-embeddings`.
- JSON response format is enforced via prompting and validation retries rather than provider-side structured output.
- OpenAI TTS voices require real OpenAI.
- Tool/function calling requires a model that supports it.

### Translation (Microsoft Translator)

```json
{
    "Translate": {
        "Type": "Microsoft",
        "Endpoint": "https://api.cognitive.microsofttranslator.com/translate",
        "SubscriptionKey": "",
        "SubscriptionRegion": ""
    }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `Type` | string | - | Must be `"Microsoft"`; anything else disables `/Translate` |
| `Endpoint` | string | - | Translator `translate` endpoint URL |
| `SubscriptionKey` | string | `""` | Azure Translator key. Empty disables `/Translate` (it answers `{ "Status": "Error" }`) |
| `SubscriptionRegion` | string | `""` | Azure resource region |

The whole block is optional. See [Utility Endpoints](14_API_Endpoints_Utility.md#translation-endpoint).

### Proxy (ufapi.daemonforge.dev)

```json
{
    "Proxy": {
        "primaryDomain": "",
        "subdomain": "",
        "token": "",
        "lastRenew": "",
        "autoRenew": false
    }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `primaryDomain` | string | `""` | Primary domain for proxy service |
| `subdomain` | string | `""` | Subdomain for proxy service |
| `token` | string | `""` | Authentication token for proxy service |
| `lastRenew` | string | `""` | Timestamp of last token renewal (written by the service) |
| `autoRenew` | boolean | `false` | Automatically renew proxy token (daily) |

Set `TrustProxyHeaders: true` when using the proxy.

### Cloudflare Tunnel

```json
{
    "Tunnel": {
        "enabled": false,
        "token": "",
        "autoStart": true
    }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `false` | Run a `cloudflared` connector for this service |
| `token` | string | `""` | Tunnel token from the Cloudflare Zero Trust dashboard |
| `autoStart` | boolean | `true` | Start the connector with the service |

The token is handed to `cloudflared` through its `TUNNEL_TOKEN` environment variable, never on the command line, so it is not visible in the process list. All traffic arrives from the local connector; with `Tunnel.enabled` the service trusts its forwarding headers automatically, so `TrustProxyHeaders` is not needed. See [Cloudflare Tunnel](26_Cloudflare_Tunnel.md).

### Retention

```json
{
    "LogRetentionDays": 0,
    "MessageRetentionDays": 0,
    "ChatRetentionDays": 0
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `LogRetentionDays` | number | `0` for existing installs (keep forever); fresh installs get `30` from `sample-config.json` | TTL on the `Logs` collection (`/Logger` entries) in days. `0` = keep forever |
| `MessageRetentionDays` | number | `0` | TTL on `Messages` (message queues), days. `0` = keep forever |
| `ChatRetentionDays` | number | `0` | TTL on `Chats` (by last activity) and `ChatSummaries`, days. `0` = keep forever |

A TTL is a MongoDB index: when you set a value, **every existing document older than the window is deleted within about a minute of the next boot**, not just new ones. Back up first if the old rows matter. Changing a value later adjusts the index in place; `0` turns it back into a plain index.

### Miscellaneous Settings

```json
{
    "AllowClientWrite": false,
    "LogToFile": true,
    "LogLevel": "info",
    "CheckForNewVersion": true,
    "cpuCount": 1
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `AllowClientWrite` | boolean | `false` | **Security setting.** Lets player tokens call `/Object/Query/Update/:mod` for Objects of that mod (public objects and objects the player is allow-listed on). It never grants Players writes |
| `LogToFile` | boolean | `true` | Write daily rotating log files (`logs/UF-YYYY-MM-DD.log`). `false` = console only |
| `LogLevel` | string | `info` (packaged builds) / `debug` (source runs) | `error`, `warn`, `info` or `debug` |
| `debug` | number | unset | `1` logs every request URL, `2` also an 8-hex fingerprint of the auth key (never the key itself) |
| `CheckForNewVersion` | boolean | `true` | Check GitHub for new versions on startup |
| `cpuCount` | number | `1` | Worker processes for clustering (see below) |

**Security Warning:**
- `AllowClientWrite: true` allows player clients to modify Object records of their own mod directly
- This is a significant security risk and should remain `false` in production
- All writes should go through the DayZ server, not directly from clients

---

## Example Complete Configuration

```json
{
    "DBServer": "mongodb://localhost:27017",
    "DB": "DayZ",
    "AllowClientWrite": false,
    "IP": "0.0.0.0",
    "Port": 443,
    "LogToFile": true,
    "CheckForNewVersion": true,
    "SkipIndexCreation": false,
    "LogRetentionDays": 30,
    "MessageRetentionDays": 0,
    "ChatRetentionDays": 0,
    "cpuCount": 1,
    "RequestLimit": 500,
    "RequestLimitQuery": 400,
    "RequestLimitStatus": 100,
    "RequestLimitServerQuery": 200,
    "RequestLimitTranslate": 200,
    "RequestLimitLogger": 500,
    "RequestLimitCrypto": 150,
    "RequestLimitTTS": 15,
    "RequestLimitImages": 30,
    "RateLimitWhiteList": [
        "127.0.0.1",
        "your-dayz-server-ip"
    ],
    "TrustProxyHeaders": false,
    "MaxBodySize": "32mb",
    "ServerAuth": [
        "your-server-auth-token-here"
    ],
    "ServerAuthLabels": [
        "MainServer"
    ],
    "Certificate": "",
    "CertificateKey": "",
    "Discord": {
        "Client_Id": "",
        "Client_Secret": "",
        "Bot_Token": "",
        "Guild_Id": "",
        "AllowToReRegister": false,
        "Restrict_Sign_Up": false,
        "Required_Role": "",
        "BlackList_Role": "",
        "Restrict_Sign_Up_Countries": []
    },
    "OpenAIApi": {
        "ApiKey": "",
        "BaseURL": "",
        "DefaultModel": "",
        "EmbeddingModel": "",
        "enablePromptProtection": true,
        "RequestTimeoutSeconds": 60,
        "SkipCheck": false
    },
    "LetsEncypt": {
        "Enabled": false,
        "Domain": "",
        "Email": "",
        "AltNames": []
    },
    "Proxy": {
        "primaryDomain": "",
        "subdomain": "",
        "token": "",
        "lastRenew": "",
        "autoRenew": false
    },
    "Tunnel": {
        "enabled": false,
        "token": "",
        "autoStart": true
    }
}
```

---

## Configuration Changes

After modifying `config.json`:

**Windows:**
- Right-click the system tray icon and select "Restart Service"
- Or close and reopen the application

**Linux:**
```bash
sudo systemctl restart ufserverservice
```

---

## Configuration Validation

The service validates configuration on startup and will:
- Normalize missing values to defaults and write the normalized file back (atomically)
- Auto-generate `ServerAuth` if empty, and drop blank entries
- Coerce quoted booleans (`"false"`, `"0"`, `"no"`, `"off"` are false) and clamp numbers (`cpuCount`, retention days, timeouts)
- Log warnings for invalid values
- Disable Let's Encrypt if domain validation fails
- Refuse to start if an existing file is unreadable or not valid JSON (it is never overwritten)

Check the logs for any configuration warnings after startup.

---

## Rate Limiting Deep Dive

### Understanding Rate Limits

Rate limits are enforced per client IP (see [how the client IP is determined](#rate-limiting-and-request-size)), measured in requests per window. When a client exceeds the limit, it receives HTTP 429 (Too Many Requests) with `{ "Status": "Error", "Error": "RateLimited" }`.

### Rate Limit Endpoints

| Limit Setting | Window | Applies To |
|---------------|--------|------------|
| `RequestLimit` | 10 s | Every request (global bucket; the route buckets below apply in addition) |
| `RequestLimitQuery` | 10 s | `/Object/Query`, `/Object/Query/Update`, `/Player/Query`, `/Player/Query/Update`, `/Messages/*`, `/Discord/*` API routes |
| `RequestLimitStatus` | 10 s | `/Status` |
| `RequestLimitServerQuery` | 5 s | `/ServerQuery/*` |
| `RequestLimitTranslate` | 10 s | `/Translate` |
| `RequestLimitLogger` | 10 s | `/Logger/*` |
| `RequestLimitCrypto` | 5 s | `/Crypto/*` |
| `RequestLimitTTS` | 10 s | `/TTS/Generate` (+ 10/min per player token) |
| `RequestLimitImages` | 10 s | `/Images/*` |
| fixed 200 | 10 s | `/Random` |
| fixed 20 | 60 s | Discord link web pages (`/Discord/:id`, `/login`, `/steam`, `/callback`) |

### Sizing Recommendations

**Small Server (< 30 players):**
```json
{
    "RequestLimit": 500,
    "RequestLimitQuery": 400
}
```

**Medium Server (30-80 players):**
```json
{
    "RequestLimit": 1000,
    "RequestLimitQuery": 800
}
```

**Large Server (80+ players):**
```json
{
    "RequestLimit": 2000,
    "RequestLimitQuery": 1500
}
```

**High-Frequency Mods (e.g., real-time sync):**
```json
{
    "RequestLimit": 5000,
    "RequestLimitQuery": 3000,
    "RateLimitWhiteList": ["your-dayz-server-ip"]
}
```

### Monitoring Rate Limits

Watch the logs for rate limit warnings:
```
[WARN] RateLimit reached - possible DDoS attack or need to increase request limit {"ip":"xxx.xxx.xxx.xxx"}
```

If you see these frequently, either:
1. Increase the relevant limit
2. Add the IP to `RateLimitWhiteList`
3. Investigate if the traffic is legitimate

---

## Clustering (Multi-Core)

The `cpuCount` option enables worker process clustering for headless starts (`bin.js`: the Linux binary, or `node bin.js` on any OS). The Electron desktop app is always a single process regardless of `cpuCount`.

### Configuration

```json
{
    "cpuCount": 4
}
```

| Value | Behavior |
|-------|----------|
| absent or `1` | Single process (default) |
| `2-N` | Spawn N worker processes (fractions are floored) |
| `0` or negative | One worker per CPU core |

Earlier builds forked one worker per core whenever `cpuCount` was absent. If you relied on that, set `cpuCount: 0` explicitly.

### When to Use

- **Single core/VM**: Leave at `1`
- **4+ core server**: Set to `2` or `4` for improved throughput
- **High load**: Set to number of cores minus 1 (leave one for OS)

### Notes

- Each worker has its own memory space; state is shared via MongoDB
- Rate limits, the crypto price cache and the TTS de-duplication are per worker
- With Let's Encrypt enabled or a Discord `Bot_Token` set, the service always runs **one** worker (and logs a warning when `cpuCount` asks for more): several workers would each renew the certificate and each log the bot in
- A crashed worker is restarted with exponential backoff (1 s up to 30 s); nothing is re-forked during shutdown
- A listener that cannot bind its port (in use, or 443 without privileges) exits with code 1 so systemd restarts the service instead of leaving a process that serves nothing

---

## Configuration Scenarios

### Scenario 1: Simple Single Server

Basic setup with one DayZ server, no Discord, no AI:

```json
{
    "DBServer": "mongodb://localhost:27017",
    "DB": "DayZ",
    "Port": 443,
    "ServerAuth": ["generated-token"],
    "ServerAuthLabels": ["MyServer"]
}
```

### Scenario 2: Multi-Server with Discord

Multiple DayZ servers with Discord integration:

```json
{
    "DBServer": "mongodb://localhost:27017",
    "DB": "DayZ",
    "Port": 443,
    "ServerAuth": [
        "token-for-us-east",
        "token-for-eu-west"
    ],
    "ServerAuthLabels": [
        "US-East",
        "EU-West"
    ],
    "Discord": {
        "Client_Id": "123456789012345678",
        "Client_Secret": "your-client-secret",
        "Bot_Token": "your-bot-token",
        "Guild_Id": "123456789012345678"
    }
}
```

### Scenario 3: Full Feature Set

All features enabled with Let's Encrypt:

```json
{
    "DBServer": "mongodb://localhost:27017",
    "DB": "DayZ",
    "Port": 443,
    "ServerAuth": ["your-secure-token"],
    "LetsEncypt": {
        "Enabled": true,
        "Domain": "uf.yourserver.com",
        "Email": "admin@yourserver.com"
    },
    "Discord": {
        "Client_Id": "...",
        "Client_Secret": "...",
        "Bot_Token": "...",
        "Guild_Id": "..."
    },
    "OpenAIApi": {
        "ApiKey": "sk-..."
    },
    "LogRetentionDays": 30,
    "RequestLimit": 1000,
    "RateLimitWhiteList": ["your-dayz-server-ip"]
}
```

### Scenario 4: Behind Reverse Proxy

Running behind nginx or similar (SSL handled by proxy):

```json
{
    "DBServer": "mongodb://localhost:27017",
    "DB": "DayZ",
    "IP": "127.0.0.1",
    "Port": 3000,
    "TrustProxyHeaders": true,
    "ServerAuth": ["your-token"]
}
```

Note: The proxy would handle SSL and forward to localhost:3000 (the service itself still speaks HTTPS with its self-signed certificate). `TrustProxyHeaders` makes rate limits apply per player instead of per proxy.

---

## Environment Variables

| Variable | Purpose |
|----------|---------|
| `UF_SAVE_PATH` | Data directory (config.json, logs, templates, certs, audioCache). Resolved to an absolute path; `./` when unset |
| `PORT` | Overrides `Port` for the HTTPS listener |

**Linux Example:**
```bash
export UF_SAVE_PATH=/var/lib/ufserverservice
```

`config.json` always lives in `UF_SAVE_PATH` (the Linux installer symlinks `/etc/ufserverservice/config.json` there). There is no separate config-path variable.

---

## Self-Checks (source installs)

From the `UFServerServiceV2` directory:

| Command | Needs | Checks |
|---------|-------|--------|
| `npm test` | nothing | Offline suites: config normalization, query guard, AI client, message cursors, Discord channel messages, object delete, secure access |
| `npm run test:config` | nothing | Config invariants: blank keys dropped, retention/cpuCount normalization, atomic write, an unparsable config is never regenerated |
| `npm run test:indexes` | `UF_TEST_MONGO=mongodb://host:port` | Index upgrade path (legacy indexes, duplicates, TTL create/change/drop) against a throwaway database |
| `npm run test:smoke` | `UF_TEST_MONGO` (+ optional `UF_TEST_PORT`) | Boots the service and walks the public API contract against a throwaway database |

Each Mongo-backed script skips cleanly when `UF_TEST_MONGO` is unset. Never point them at a production database.

---

## Troubleshooting Configuration

### Configuration Not Loading

1. Verify file is valid JSON:
   ```bash
   cat config.json | python -m json.tool
   ```

2. Check file permissions (Linux):
   ```bash
   ls -la /etc/ufserverservice/config.json
   ```

3. Look for errors in service logs (an unparsable file stops the service with `Could not parse existing config`)

### Values Not Taking Effect

1. Confirm you restarted the service after changes
2. Check if value is being normalized (compare to defaults; the service rewrites the file with the values it actually uses)
3. Index changes (retention keys) are applied on the next boot

### Rate Limit Issues

1. Check if your IP is in `RateLimitWhiteList` (behind a proxy, also `TrustProxyHeaders`)
2. Verify which limit applies to your endpoint
3. Consider if clustering affects the effective limit

## Tags
`operators`, `configuration`, `service`, `config.json`, `settings`, `reference`, `doc-usage`
