# Logging & Monitoring Guide

This document covers logging configuration, log locations, log analysis, and monitoring recommendations.

## Overview

UF Server Service uses Winston for logging with:
- Console output (colorized)
- Daily rotating log files
- In-memory log history (for Electron GUI)
- Configurable log levels

---

## Log Locations

### Windows

The service logs to the AppData folder:
```
%APPDATA%\ufserverservice\logs\
```
*Usually: `C:\Users\<username>\AppData\Roaming\ufserverservice\logs\`*

### Linux (Systemd Service)

**Application Logs (Winston):**
```
/var/lib/ufserverservice/logs/
```

**Service Startup Logs (stdout/stderr):**
```
/var/log/ufserverservice/stdout.log
/var/log/ufserverservice/stderr.log
```
*Check these if the service fails to start.*

---

## Log File Naming

Log files use the pattern: `UF-YYYY-MM-DD.log`

Example:
- `UF-2025-01-11.log`
- `UF-2025-01-10.log`

They are rotated daily and kept for 30 days. Set `"LogToFile": false` in `config.json` to log to the console only.

---

## Log Configuration

### Log Level

You can set the log verbosity in `config.json` (Optional):

```json
{
  "LogLevel": "info"
}
```

**Available Levels**:
1. `error` (Least verbose)
2. `warn`
3. `info`
4. `debug` (Most verbose)

**Default Behavior**:
- **Packaged Builds (Production)**: Defaults to `info`.
- **Source/Dev Installs** (`node bin.js`, `electron .`): Defaults to `debug`.

The file transport uses the same level as the console. To trace requests, add `"debug": 1` (every request URL) or `"debug": 2` (also an 8-hex fingerprint of the auth key; keys and tokens themselves are never logged).

### Log Rotation Settings
- **Rotation**: Daily
- **Max Size**: 128MB per file
- **Max Files**: 30 Days retention
- **Zipped**: No

### Database Log Retention (`/Logger` entries)

Entries posted by the mod to `/Logger` are stored in the `Logs` collection. `LogRetentionDays` in `config.json` controls their TTL: `0` = keep forever (the default for an existing config), `30` on a fresh install. Setting a value deletes every stored entry older than the window shortly after the next boot - back up first if you need them. See [Service Configuration](02_ServiceConfiguration.md#retention).

---

## Log Format

### File Output (JSON)
Logs are stored in JSON format for easy parsing:

```json
{"level":"info","message":"[WebServer] Server started","timestamp":"1/11/2025, 2:30:45 PM"}
{"level":"info","message":"Log registered [Server] server=MyServer client=a1b2...","timestamp":"..."}
```

### Console Output
Colorized text for readability:
```
info: [WebServer] Server started
warn: [DB] Connection slow
```

---

## Accessing Logs via GUI (Windows)

1. Open the UF Server Service app.
2. Click **Logs** in the sidebar.
3. This view shows the *current session* logs.
4. Use "Open Log Folder" to see historical files.

---

## Monitoring Recommendations

1. **Process Monitoring**:
   - Monitor the PID of `ufserverservice.exe` (Windows) or `ufserverservice-linux` (Linux).
   - Ensure MongoDB process is running.

2. **Log Monitoring**:
   - Watch for `error` level logs.
   - Common errors: `Discord Connection Error`, `MongoDB Connection Error`.

3. **API Health Check**:
   - Poll `GET /Status` every few minutes.
   - Alert if `Status` is not `Online` or `Discord` is `Disabled` (if expected to be enabled).

4. **Disk Space**:
   - Monitor the logs folder size.
   - Monitor MongoDB database size.

## Common Log Messages

| Message | Meaning | Action |
|---------|---------|--------|
| `[App] API Webservice started` / `[WebServer] Server started` | Service is listening (`address`, `port`) | None |
| `Database indexes verified` | Boot index check passed | None |
| `Migrated N V1 object document(s) to the V2 field layout` | One-time V1 database upgrade | None |
| `RateLimit reached - possible DDoS attack or need to increase request limit` | Client hitting API too fast | Check client/mod loop frequency, whitelist the game server |
| `[App] Worker died, restarting` | Cluster worker crashed; re-forked after backoff | Check the preceding error |
| `Could not parse existing config` | `config.json` invalid; service stopped without overwriting it | Fix the JSON |
| `Greenlock ...` / `Let's Encrypt event` | SSL Certificate activity | informational |

The full list is in the [Error Codes Reference](22_Error_Codes_Reference.md).

## Tags
`operators`, `logging`, `monitoring`, `health-check`, `alerts`, `reference`, `doc-usage`
