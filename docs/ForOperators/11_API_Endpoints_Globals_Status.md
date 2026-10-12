# API Endpoints Reference - Globals & Status

This document covers the Globals database endpoints and Status endpoint.

## Globals Overview

The Globals database stores server-wide mod data that isn't tied to specific players or objects. Useful for:
- Server-wide settings
- Economy totals
- Event states
- Shared counters

**Base URL Path**: `/Globals`

**MongoDB Collection**: `Globals`

**Response convention**: ordinary outcomes are HTTP 200 (with a `Status` envelope on Update/Transaction); 4xx only for auth and malformed requests; 500 for database errors. See [Object endpoints](09_API_Endpoints_Object.md#overview).

---

## Globals Data Structure

Globals are stored with this structure:

```json
{
  "_id": "ObjectId(...)",
  "Mod": "EconomyMod",
  "Data": {
    "totalMoney": 5000000,
    "inflation": 1.05,
    "lastReset": "2025-01-10T00:00:00Z"
  }
}
```

Each mod has one global document identified by `Mod` name (`{ Mod: 1 }` is a unique index).

---

## Globals Endpoints

### POST /Globals/Load/:mod

Load global data for a mod. If data doesn't exist and a body is provided by a server, creates it.

**Authentication**: Player or Server auth

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `mod` | string | Mod name/namespace |

**Request Body** (optional):
```json
{
  "defaultField": "defaultValue",
  "counter": 0
}
```

If provided by a server request and no global exists, this becomes the initial data (concurrent first loads all receive the one stored document).

**Response Codes**:
| Code | Body | Meaning |
|------|------|---------|
| 200 | stored `Data` | Global found (or just created by a server) |
| 200 | request body | Not found and nothing to create from (player caller, or empty body); `{}` maps to `UF_EMPTY` on the mod |
| 500 | request body | Database error (`UF_SERVERERROR` on the mod) |

**Response Body**:
```json
{
  "totalMoney": 5000000,
  "inflation": 1.05,
  "lastReset": "2025-01-10T00:00:00Z"
}
```

---

### POST /Globals/Save/:mod

Save global data for a mod. Creates or **replaces** the whole stored `Data` document in one atomic write. Keys missing from the body are removed; use Update or Transaction for partial changes.

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `mod` | string | Mod name/namespace |

**Request Body** (must be a JSON object):
```json
{
  "totalMoney": 5000000,
  "inflation": 1.05,
  "lastReset": "2025-01-10T00:00:00Z"
}
```

**Response Codes**:
| Code | Meaning |
|------|---------|
| 200 | Saved; the body is echoed back |
| 500 | Nothing was stored (database error or non-object body); the body is echoed back |

---

### POST /Globals/Update/:mod

Update a specific field in the global data.

**Authentication**: Server auth only

**Request Body**:
```json
{
  "Element": "inflation",
  "Operation": "set",
  "Value": "1.10"
}
```

`Value` is a JSON literal inside a string, decoded before storage (`"1.10"` -> number, `"\"text\""` -> string, `"true"` -> boolean); see the [Update wire format](09_API_Endpoints_Object.md#post-objectupdateobjectidmod).

**Supported Operations** (case-insensitive): `set`, `unset`, `push`, `pull`, `pullAll`, `mul`, `rename`

**Response Body** (HTTP 200):
```json
{
  "Status": "Success",
  "Element": "inflation",
  "ID": "EconomyMod"
}
```

| Status | Meaning |
|--------|---------|
| `Success` | Updated |
| `NotFound` | No Globals document for this mod yet (Save or Load-with-default first) |
| `Error` | Unknown operation / blank element |

HTTP 500 with the same envelope on a database error.

---

### POST /Globals/Transaction/:mod

Atomic increment/decrement on a global numeric field.

**Authentication**: Server auth only

**Request Body**:
```json
{
  "Element": "totalMoney",
  "Value": 10000
}
```

`Element` is required (`Status: "Error"`, `Error: "Element is required"` otherwise). No Min/Max validation exists on Globals.

**Response Body** (HTTP 200):
```json
{
  "Status": "Success",
  "ID": "EconomyMod",
  "Value": 5010000,
  "Element": "totalMoney"
}
```

`Value` is the value this call produced. `Status` is `NotFound` when no Globals document exists for the mod and `Error` when the increment failed (non-numeric field). HTTP 500 on a database error.

---

## Status Endpoint

### GET /Status or POST /Status

Check the health and status of the UF Server Service.

**Authentication**: Optional (returns auth status in response)

**Rate Limit**: Uses `RequestLimitStatus` (default 100 per 10 seconds)

**Query Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `noLog` | any | If present, suppresses logging of this status check |

**Response Body**:
```json
{
  "Status": "Success",
  "Error": "noerror",
  "Version": "2.0.0",
  "Discord": "Online",
  "OpenAI": "Online"
}
```

**Fields**:
| Field | Description |
|-------|-------------|
| `Status` | `Success` if database is writable, `Error` otherwise (HTTP 500) |
| `Error` | `noerror` if authenticated (server key or player token), `NoAuth` if not, or error description |
| `Version` | UF Server Service version |
| `Discord` | Discord bot status |
| `OpenAI` | OpenAI connection status |

**Discord Status Values** (follow the gateway events):
| Status | Meaning |
|--------|---------|
| `Online` | Bot is connected and ready |
| `Disabled` | Discord not configured |
| `Disconnected` | Bot was connected but lost the gateway (or its session was invalidated); it reconnects with backoff |
| `Pending` | Bot is connecting |
| `Error` | Login failed (invalid token) |

While the bot is not `Online`, every `/Discord/*` API route answers `{ "Status": "NotSetup" }` (Disabled) or `{ "Status": "Error", "Error": "Discord Disconnected|Pending|Error" }`.

**OpenAI Status Values**:
| Status | Meaning |
|--------|---------|
| `Online` | OpenAI API configured and ready |
| `Pending` | Not yet initialized |
| `Disabled` | OpenAI not configured |
| `Error` | Configuration or connection error (re-tested every minute) |

**Health Check Behavior**:
The status endpoint writes a test record to MongoDB (`Globals`, `Mod: "UniversalApiStatus"`) to verify database connectivity. This ensures:
- MongoDB is reachable
- Database is writable
- Connection credentials are valid

**Use Cases**:
- Load balancer health checks
- Monitoring systems (Prometheus, Grafana, etc.)
- DayZ server startup validation
- Debugging connection issues

**Example curl**:
```bash
# Basic health check
curl -X GET https://your-server:443/Status

# Authenticated check
curl -X POST https://your-server:443/Status \
  -H "Auth-Key: your-server-auth-token"

# Suppress logging
curl -X GET "https://your-server:443/Status?noLog=1"
```

---

## Common Use Cases

### Server-Wide Economy
```json
// Initialize economy
POST /Globals/Save/Economy
{
  "totalCirculation": 0,
  "bankReserve": 1000000,
  "interestRate": 0.02
}

// Add money to circulation
POST /Globals/Transaction/Economy
{
  "Element": "totalCirculation",
  "Value": 50000
}
```

### Event System
```json
// Save event state
POST /Globals/Save/Events
{
  "currentEvent": "winter_festival",
  "startTime": "2025-01-01T00:00:00Z",
  "endTime": "2025-01-15T00:00:00Z",
  "participants": 0
}

// Increment participants
POST /Globals/Transaction/Events
{
  "Element": "participants",
  "Value": 1
}
```

### Server Statistics
```json
// Initialize stats
POST /Globals/Save/ServerStats
{
  "totalPlaytime": 0,
  "uniquePlayers": 0,
  "zombieKills": 0
}

// Update stats atomically
POST /Globals/Transaction/ServerStats
{
  "Element": "zombieKills",
  "Value": 1
}
```

## Tags
`operators`, `api`, `endpoints`, `globals`, `status`, `reference`, `doc-usage`
