# API Endpoints Reference - Messages Queue

This document covers the Message Queue API endpoints for asynchronous communication between server and clients.

## Overview

The Message Queue system provides:
- Server-to-player messaging
- Player-to-server messaging (when enabled per queue)
- FIFO (First In, First Out) or LIFO (Last In, First Out) page ordering
- Read pointers per player and per server key
- Global queue resets, purges and statistics

**Base URL Path**: `/Messages`

**MongoDB Collections**: `Messages` (the messages), `MessagesMeta` (per-queue settings), `PlayerMessagesStatus` (read pointers)

**Authentication**: Varies by endpoint

**Rate Limit**: `RequestLimitQuery` (default 400 per 10 seconds)

**Response convention**: ordinary outcomes are HTTP 200 with a `Status`; HTTP 4xx only for auth (`401`) and malformed requests (`400`, `413`). See [Object endpoints](09_API_Endpoints_Object.md#overview).

---

## Concepts

### Queue Structure

Each queue is identified by:
- **Mod**: The mod name/namespace
- **Queue**: The queue name within that mod

Example: `MyMod/Announcements`, `MyMod/PlayerRequests`

Names may contain letters, digits, `_`, `-` and `.` (max 100 characters); anything else is HTTP 400 `Invalid mod or queue name`.

### Read Pointers

Every reader keeps a pointer per queue:
- Players: one pointer per player GUID
- Servers: one pointer per **reader identity**. A key with a unique, non-empty `ServerAuthLabels` label uses that label (keep it unique and stable); unlabelled or duplicate-labelled keys use a per-key id (`Server:<key fingerprint>`), so rotating such a key replays the queue since the last reset once. Two DayZ servers with their own keys each receive every message once; servers sharing one key share one pointer. An install upgraded from the old label-based pointer continues from it.
- Only messages after the pointer are returned and the pointer advances to the last message actually delivered
- Messages become visible to readers about **2 seconds** after they are written (so concurrent writers can never be skipped)
- `createdAt` and `resetAt` are stamped by the MongoDB server (`$$NOW`, MongoDB 4.2+), not by the service: keep the service and database clocks NTP-synced

### Queue Meta

Queues have metadata that controls behavior:
- **Order**: `FIFO` (default) or `LIFO`
- **AllowPlayerWrites**: whether players can write to the queue (**default off**)
- **ResetAt**: timestamp after which messages count; everything older is ignored
- **Kind**: `string` or `object`, pinned by `Meta` (`Kind`) or by a server write (player writes never pin). A queue carries one kind because the mod's typed readers fail on a mixed page: a player message of the other kind is refused (`Status: "Error"`); until a queue is pinned players may write either kind

### Retention

`MessageRetentionDays` in `config.json` (default `0` = keep forever) puts a TTL on `Messages.createdAt`. Setting it also deletes existing messages older than the window.

---

## Endpoints

### POST /Messages/Read/:Mod/:Queue

Read messages from a queue for the authenticated reader.

**Authentication**: Player or Server auth

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `Mod` | string | Mod name/namespace |
| `Queue` | string | Queue name |

**Request Body**:
```json
{
  "Limit": 10,
  "SkipToLatest": 0
}
```

**Fields**:
| Field | Type | Description |
|-------|------|-------------|
| `Limit` | number | Max messages to return (required; HTTP 400 if not a number). `-1` = up to 1000, `0` = just move the pointer |
| `SkipToLatest` | number/boolean | If `1`/`true` (and `Limit > 0`), return only the newest `Limit` unread messages and mark the older unread ones as read |

**Response Body**:
```json
{
  "Status": "Success",
  "Messages": [
    { "text": "Server restart in 10 minutes" },
    { "text": "Double XP weekend active!" }
  ]
}
```

`Messages` holds the stored `Message` values as written (strings on a string queue, objects on an object queue).

**Status Values**:
| Status | Meaning |
|--------|---------|
| `Success` | Messages retrieved |
| `Empty` | No new messages (always for `Limit: 0`) |
| `Error` | Operation failed (HTTP 500) |

**Behavior**:
- Returns unread messages after the reader's pointer (players and servers alike), then advances the pointer
- A page is at most 1000 messages / about 4 MB; the pointer only advances past the messages shipped, so the next read continues
- **FIFO**: oldest unread first
- **LIFO**: the same oldest-unread page, ordered newest-first within the page. LIFO does **not** skip to the newest messages - every message is still delivered once. For "only the latest N" use `SkipToLatest`
- `Limit: 0` moves the pointer to now without returning messages ("catch up")
- `SkipToLatest: 1` returns the newest `Limit` unread messages and skips the rest of the unread backlog

---

### POST /Messages/Write/:Mod/:Queue

Write a message to a queue.

**Authentication**:
- Server auth: Always allowed
- Player auth: Only if `AllowPlayerWrites` is enabled for the queue (default off)

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `Mod` | string | Mod name/namespace |
| `Queue` | string | Queue name |

**Request Body**:
```json
{
  "Message": {
    "text": "Player requesting admin assistance",
    "location": [5000, 200, 8000]
  }
}
```

`Message` is a string or a JSON object. Player messages are limited to 64 KB; server messages only by `MaxBodySize`.

**Response Body**:
```json
{
  "Status": "Success"
}
```

**Response Codes**:
| Code | Status | Meaning |
|------|--------|---------|
| 200 | `Success` | Message written |
| 200 | `NoPerms` | Player write on a queue without `AllowPlayerWrites` (`UF_UNAUTHORIZED` on the mod; was HTTP 403 in earlier builds) |
| 200 | `Error` | Player message of the wrong kind for a pinned queue (`This queue carries string messages`) |
| 400 | `Error` | `Message` missing; player message that is not a string/object (`null`, number, boolean, array) |
| 413 | `Error` | Player message over 64 KB (`TooLarge`) |
| 500 | `Error` | Write failed |

---

### POST /Messages/Meta/:Mod/:Queue

Update queue metadata/settings.

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `Mod` | string | Mod name/namespace |
| `Queue` | string | Queue name |

**Request Body** (`Order` and `AllowPlayerWrites` required, `Kind` optional; HTTP 400 if any is missing or invalid):
```json
{
  "Order": "FIFO",
  "AllowPlayerWrites": 1,
  "Kind": "object"
}
```

**Fields**:
| Field | Type | Description |
|-------|------|-------------|
| `Order` | string | `FIFO` (oldest first) or `LIFO` (newest first within each page) |
| `AllowPlayerWrites` | number | 1 to allow, 0 to deny player writes |
| `Kind` | string | Optional. `"string"` or `"object"` pins the message kind the queue accepts from players; `""` unpins; anything else is HTTP 400 |

**Response Body**:
```json
{
  "Status": "Success"
}
```

---

### POST /Messages/Reset/:Mod/:Queue

Reset a queue by moving its global reset pointer. Nothing is deleted: every reader's next read starts after the reset time.

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `Mod` | string | Mod name/namespace |
| `Queue` | string | Queue name |

**Response Body**:
```json
{
  "Status": "Success",
  "Error": "",
  "ResetAt": "2026-01-11T15:00:00.000Z"
}
```

After reset:
- All readers' next read will only see messages written after the reset
- Useful for clearing old announcements or event messages (use Purge to free storage)

---

### POST /Messages/Purge/:Mod/:Queue

Delete messages older than a number of days from a queue.

**Authentication**: Server auth only

**Request Body**: `{ "OlderThanDays": 30 }` - integer between 1 and 36500; defaults to 30 when omitted; anything else is HTTP 400.

**Response Body**: `{ "Status": "Success", "Error": "", "DeletedCount": 123 }`

---

### GET /Messages/Stats/:Mod/:Queue

Queue statistics.

**Authentication**: Server auth only

**Response Body**:
```json
{
  "Status": "Success",
  "Error": "",
  "Stats": { "count": 42, "oldestMessage": "2026-01-01T00:00:00.000Z", "newestMessage": "2026-01-11T15:00:00.000Z" },
  "Meta": { "order": "FIFO", "allowPlayerWrites": false, "kind": "", "resetAt": "1970-01-01T00:00:00.000Z" }
}
```

---

## Common Use Cases

### Server Announcements

```json
// Server writes announcement
POST /Messages/Write/ServerCore/Announcements
{
  "Message": {
    "type": "warning",
    "text": "Server restart in 5 minutes",
    "priority": "high"
  }
}

// Player reads announcements
POST /Messages/Read/ServerCore/Announcements
{
  "Limit": 10
}
```

### Admin Request System

```json
// Enable player writes (off by default)
POST /Messages/Meta/AdminTools/Requests
{
  "Order": "FIFO",
  "AllowPlayerWrites": 1
}

// Player submits request
POST /Messages/Write/AdminTools/Requests
{
  "Message": {
    "type": "help",
    "playerGUID": "76561198012345678",
    "location": [5000, 200, 8000],
    "description": "Stuck in terrain"
  }
}

// Admin reads requests
POST /Messages/Read/AdminTools/Requests
{
  "Limit": -1
}
```

### Event Notifications

```json
// Write event start
POST /Messages/Write/Events/Notifications
{
  "Message": {
    "event": "airdrop",
    "location": [10000, 150, 12000],
    "time": "2025-01-11T15:00:00Z"
  }
}

// Player catches up to latest
POST /Messages/Read/Events/Notifications
{
  "Limit": 5,
  "SkipToLatest": 1
}
```

### Daily Reset Pattern

```json
// At server restart, reset the daily queue
POST /Messages/Reset/DailyMod/DailyMessages

// Write new day's messages
POST /Messages/Write/DailyMod/DailyMessages
{
  "Message": { "text": "Welcome to a new day!" }
}
```

---

## Queue Naming Best Practices

1. **Use descriptive names**: `Announcements`, `AdminRequests`, `EventNotifications`
2. **Separate by purpose**: Don't mix admin messages with player notifications
3. **One queue per message type**: Easier to manage and reset, and a queue carries only one message kind
4. **Avoid special characters**: Stick to alphanumeric and underscores

---

## Performance Considerations

1. **Limit messages returned**: Use `Limit` to avoid large responses (a page never exceeds 1000 messages / ~4 MB anyway)
2. **Clean up old queues**: Use `Purge` (or `MessageRetentionDays`) for high-volume queues; `Reset` only moves the pointer
3. **Use SkipToLatest for joining players**: Avoid flooding new players with old messages
4. **LIFO only changes the order within a page**: it does not skip old messages; use `SkipToLatest` when only recent messages matter

---

## Error Handling

**Error Response Format**:
```json
{
  "Status": "Error",
  "Error": "Error description"
}
```

**Common Errors**:
| Error | HTTP | Cause |
|-------|------|-------|
| `Invalid mod or queue name` | 400 | Name contains invalid characters or is longer than 100 chars |
| `Invalid limit value` | 400 | `Limit` is not a number |
| `Missing message field` | 400 | Write without `Message` |
| `Message must be a string or an object` | 400 | Player wrote an unsupported JSON type |
| `This queue carries object messages` | 200 (`Error`) | Player message kind differs from the queue's pinned kind |
| `TooLarge` | 413 | Player message over 64 KB |
| `Missing order field` / `Missing allowPlayerWrites field` | 400 | Meta without both fields |
| `Invalid Kind value. Must be 'string', 'object' or ''.` | 400 | Meta `Kind` is not `string`, `object` or `""` |
| `Player writes are not allowed for this Queue` | 200 (`NoPerms`) | `AllowPlayerWrites` is 0 for this queue |

## Tags
`operators`, `api`, `endpoints`, `messages`, `queues`, `reference`, `doc-usage`
