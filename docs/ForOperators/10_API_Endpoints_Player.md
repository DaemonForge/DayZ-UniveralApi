# API Endpoints Reference - Player Database

This document covers all REST API endpoints for Player database operations.

## Overview

The Player database stores per-player data organized by mod namespace. Each player is identified by their GUID (returned by `GetIdentity().GetId()` in DayZ).

**Base URL Path**: `/Player`

**MongoDB Collection**: `Players`

**Authentication**: Server auth required for write operations. Player or server auth for read operations.

**Response convention**: ordinary outcomes are HTTP 200 with a `Status` envelope where the route has one; HTTP 4xx is reserved for auth (`401`) and malformed requests (`400`, `413`); see [Object endpoints](09_API_Endpoints_Object.md#overview).

---

## Data Structure

Players are stored with this structure:

```json
{
  "_id": "ObjectId(...)",
  "GUID": "k1Y3...base64url...",
  "AUTH": "eyJhbGciOi...",
  "Discord": {
    "id": "123456789012345678",
    "username": "user",
    "globalName": "Display Name",
    "avatar": "https://cdn.discordapp.com/avatars/..."
  },
  "ModA": {
    "field1": "value1",
    "field2": 123
  },
  "ModB": {
    "balance": 5000,
    "reputation": 75
  },
  "Public": {
    "ModA": {
      "publicField": "visible to all"
    }
  }
}
```

**Key Points**:
- Each player has one document in the `Players` collection
- Each mod stores its data under its mod name as a key
- Public data lives nested under `Public.<ModName>`
- Discord linking adds the `Discord` sub-document; `AUTH` is the last player token issued
- **Reserved mod names**: `GUID`, `AUTH`, `Discord`, `Public`, `LastUpdate`, `_id`, anything starting with `$`, and dotted forms of these (`Discord.id`). Every `/Player/*/:GUID/:mod` route answers HTTP 400 `{ "Status": "Error", "Error": "Reserved mod name" }` for them

---

## Endpoints

### POST /Player/Load/:GUID/:mod

Load a player's mod-specific data.

**Authentication**: Player or Server auth

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `GUID` | string | Player's GUID (or SteamID64, normalized) |
| `mod` | string | Mod name/namespace |

**Request Body** (optional): a default document. A server request whose player/mod data does not exist **stores** this default (like Object Load) and echoes it.

**Response Codes**:
| Code | Body | Meaning |
|------|------|---------|
| 200 | stored data | Player data found |
| 200 | request body or `{}` | Player or mod data not found: the default body is echoed (`{}` maps to `UF_EMPTY` on the mod) |
| 500 | `{ "error": "..." }` | Database error |

**Response Body** (found):
```json
{
  "balance": 5000,
  "reputation": 75,
  "inventory": ["item1", "item2"]
}
```

Returns only the data stored under the specified mod key.

---

### POST /Player/Save/:GUID/:mod

Save a player's mod-specific data. Creates the player record if it doesn't exist; the body replaces the mod's data.

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `GUID` | string | Player's GUID |
| `mod` | string | Mod name/namespace |

**Request Body**:
```json
{
  "balance": 5000,
  "reputation": 75,
  "inventory": ["item1", "item2"]
}
```

**Response Codes**:
| Code | Meaning |
|------|---------|
| 200 | Saved; the body is echoed back |
| 500 | Database error |

---

### POST /Player/Update/:GUID/:mod

Update a specific field in a player's mod data.

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `GUID` | string | Player's GUID |
| `mod` | string | Mod name/namespace |

**Request Body**:
```json
{
  "Element": "balance",
  "Operation": "set",
  "Value": "7500"
}
```

`Element`, `Operation` and `Value` are all required (200 `{ "Status": "Error" }` otherwise). `Value` is a JSON literal inside a string - see the [Update wire format](09_API_Endpoints_Object.md#post-objectupdateobjectidmod) (`"7500"` stores the number 7500; a string needs quotes: `"\"text\""`).

**Supported Operations** (case-insensitive):
| Operation | Description |
|-----------|-------------|
| `set` | Set field to the specified value |
| `unset` | Remove the field |
| `push` | Add value to an array field |
| `pull` | Remove value from an array |
| `pullAll` | Empty the array (or remove the given non-empty array of values) |
| `mul` | Multiply numeric field by value |
| `rename` | Rename the field (stays inside the mod's data) |

**Response Body** (HTTP 200):
```json
{
  "Status": "Success",
  "Element": "balance",
  "Mod": "EconomyMod",
  "ID": "k1Y3...base64url..."
}
```

| Status | Meaning |
|--------|---------|
| `Success` | Updated |
| `NotFound` | No player document for this GUID |
| `Error` | Unknown `Operation` or blank `Element` (`Error` text included) |

Note the id key is `ID` (the normalized GUID), not `GUID`.

---

### POST /Player/Transaction/:GUID/:mod

Perform an atomic increment/decrement on a numeric field.

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `GUID` | string | Player's GUID |
| `mod` | string | Mod name/namespace |

**Request Body**:
```json
{
  "Element": "balance",
  "Value": -500
}
```

With validation:
```json
{
  "Element": "balance",
  "Value": -500,
  "Min": 0,
  "Max": 1000000
}
```

`Element` and `Value` are required (200 `{ "Status": "Error", "Value": 0 }` otherwise). **Both** `Min` and `Max` are required for the bounded path; a single bound is ignored and the plain increment runs. A result outside `[Min, Max]` is rejected with `Status: "Error"`, `Error: "Out of Range"` (the stored value is unchanged and returned in `Value`). The bounded path requires the field to already exist (`Status: "NotFound"` otherwise); the plain path creates it.

**Response Body** (HTTP 200):
```json
{
  "Status": "Success",
  "ID": "k1Y3...base64url...",
  "Mod": "EconomyMod",
  "Value": 4500,
  "Element": "balance"
}
```

`Value` is the value this call produced (dotted `Element` paths are read back correctly).

---

## Public Endpoints

Public endpoints allow storing data that can be accessed without authentication. Useful for leaderboards, public profiles, etc.

### POST /Player/PublicLoad/:GUID/:mod

Load a player's public mod data. No authentication required.

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `GUID` | string | Player's GUID |
| `mod` | string | Mod name (read from `Public.<mod>`) |

**Request Body** (optional): default document, echoed when nothing is stored (`{}` -> `UF_EMPTY`).

**Response**: 200 with the data stored under `Public.<mod>` (whatever `PublicSave` stored, normally an object); 500 on database error.

> **V1 databases**: V1 stored public values as bare strings (`"Public.MyMod": "text"`). V2 returns such a value as a bare JSON string body, which the V2 mod cannot parse into an object (`UF_JSONERROR`). V1 public values are **not** migrated; re-save them with `PublicSave`.

---

### POST /Player/PublicSave/:GUID/:mod

Save a player's public mod data.

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `GUID` | string | Player's GUID |
| `mod` | string | Mod name (stored under `Public.<mod>`) |

**Request Body**: The data (an object) to save as the player's public data for this mod. Echoed back on success.

---

## Query Endpoint

### POST /Player/Query/:mod

Execute a MongoDB query against the Players collection.

**Authentication**: Server auth only (a player token gets HTTP 401 `{ "Status": "Error", "Error": "Invalid Auth" }`)

**Rate Limit**: Uses `RequestLimitQuery` (default 400 per 10 seconds)

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `mod` | string | Mod name (used as the return column; `Public.<mod>` reads public data) |

**Request Body**:
```json
{
  "Query": "{\"EconomyMod.balance\": {\"$gt\": 10000}}",
  "OrderBy": "{\"EconomyMod.balance\": -1}",
  "MaxResults": 10,
  "FixQuery": 1,
  "ReturnObject": ""
}
```

**Fields**:
| Field | Type | Description |
|-------|------|-------------|
| `Query` | string | JSON-encoded MongoDB query (must decode to an object). `{}` becomes `{ "<mod>": { "$exists": true } }` |
| `OrderBy` | string | JSON-encoded sort specification (must decode to an object) |
| `MaxResults` | number | (Optional) Limit results; `-1`/`0` = no limit |
| `FixQuery` | number/boolean | If `1`/`true`, prefixes field keys with the mod name |
| `ReturnObject` | string | (Optional) Dotted path inside the mod's data to return instead of the whole document |

**FixQuery Behavior**:
When `FixQuery: 1`, your query and sort field keys are automatically prefixed with the mod name. So `balance` becomes `EconomyMod.balance`. Only field keys are rewritten (`$and`/`$or`/`$nor` are recursed into; values are untouched).

Invalid JSON, a non-object, or a disallowed operator (`$where`, `$function`, `$accumulator`) is HTTP 400 `{ "Status": "Error", "Error": "...", "Count": 0, "Results": [] }`.

**Response Body** (HTTP 200):
```json
{
  "Status": "Success",
  "Count": 10,
  "Results": [
    { "balance": 50000, "reputation": 100 },
    { "balance": 45000, "reputation": 85 }
  ]
}
```

`Status` is `Empty` when nothing matched (documents without the mod key are skipped) and `Error` when the query failed.

**Example Query - Top 10 Players by Balance**:
```json
{
  "Query": "{}",
  "OrderBy": "{\"balance\": -1}",
  "MaxResults": 10,
  "FixQuery": 1
}
```

---

### POST /Player/Query/Update/:mod

Update the mod's field on every player document matching a query.

**Authentication**: Server auth only. A player token - even with `AllowClientWrite: true` - gets HTTP 200 `{ "Status": "NoPerms", "Error": "Player writes are limited to Objects", ... }`.

**URL Parameters**: `mod` - the mod key to write under. `Public.<mod>` is allowed here (bulk-edit public data); the bare system fields `GUID`, `AUTH`, `Discord`, `Public`, `LastUpdate`, `_id` and `Discord.*` are rejected with HTTP 400 `Reserved mod name`.

**Request Body**: as for [`/Object/Query/Update`](09_API_Endpoints_Object.md#post-objectqueryupdatemod) (`Query` object with `Query`/`OrderBy`/`FixQuery` strings, `Element`, `Operation`, `Value` as a JSON literal in a string).

**Response Body** (HTTP 200): `{ "Status": "Success" | "Empty" | "Error", "Element": "...", "Mod": "...", "Count": n }`.

---

### POST /Player/Delete/:GUID/:mod

Delete a mod's data from a player document. **Note**: This removes only the mod's data field, not the entire player record.

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `GUID` | string | Player's GUID |
| `mod` | string | Mod name/namespace to delete |

**Request Body**: Empty or ignored (can send `{}`)

**Response Codes**:
| Code | Meaning |
|------|---------|
| 200 | Deleted, or not found (see bodies below) |
| 500 | Server error |

**Response Body** (deleted; no `Status` field, `UF_SUCCESS` on the mod):
```json
{
  "success": true,
  "deleted": true,
  "modifiedCount": 1
}
```

**Response Body** (not found; `UF_NOTFOUND` on the mod):
```json
{
  "Status": "NotFound",
  "Error": "Player or mod data not found",
  "deleted": false
}
```

**Important Notes**:
- Only the specified mod's data is removed from the player document
- The player record itself remains in the database
- Other mods' data on the same player is not affected
- If the player has no other mod data, the player document remains with just the GUID field

**Example**:
```
POST /Player/Delete/76561198012345678/Economy
Auth-Key: your-server-auth-token
Content-Type: application/json

{}
```

**Before Delete**:
```json
{
  "GUID": "k1Y3...",
  "Economy": { "balance": 5000 },
  "Reputation": { "score": 100 }
}
```

**After Delete** (Economy mod data removed):
```json
{
  "GUID": "k1Y3...",
  "Reputation": { "score": 100 }
}
```

**Mod Usage Example (Enforce Script)**:
```cpp
class MyDeleteCallback extends UFCallbackBase {
    override void OnSuccess(int cid, int status, string oid, string data) {
        Print("Player mod data deleted: " + oid);
    }
    
    override void OnError(int cid, int ErrorCode, string oid, string error) {
        Print("Delete failed: " + error);
    }
}

// Delete player mod data with callback class
UF().db(PLAYER_DB).Delete("Economy", playerGUID, new MyDeleteCallback());

// Or with instance/function callback
void OnPlayerDataDeleted(int cid, int status, string oid, string data) {
    Print("Player data deleted successfully");
}

UF().db(PLAYER_DB).Delete("Economy", playerGUID, this, "OnPlayerDataDeleted");
```

---

## GUID Normalization

The service automatically normalizes player identifiers on every route (including `/GetAuth`):
- If a raw 17-digit Steam ID is passed, it is hashed to a GUID (SHA-256, base64 with `+`/`/` replaced by `-`/`_`)
- If a GUID is passed, it is used as-is

Player documents and player tokens always carry the hashed GUID.

**Best practice**: Always use `GetIdentity().GetId()` from the DayZ mod, which already returns the correct GUID.

---

## Indexes

The service verifies these indexes on the Players collection on every boot:
- `{ GUID: 1 }` unique
- `{ GUID: 1, AUTH: 1 }`
- `{ "Discord.id": 1 }` unique, partial (only documents whose `Discord.id` is a string) - for Discord link lookups

---

## Common Use Cases

### Economy System
```json
// Load player balance
POST /Player/Load/76561198012345678/Economy

// Deduct balance safely (both bounds required for validation)
POST /Player/Transaction/76561198012345678/Economy
{
  "Element": "balance",
  "Value": -500,
  "Min": 0,
  "Max": 1000000000
}
```

### Reputation System
```json
// Add reputation, capped at 1000
POST /Player/Transaction/76561198012345678/Reputation
{
  "Element": "score",
  "Value": 10,
  "Min": 0,
  "Max": 1000
}
```

### Inventory Management
```json
// Add item to inventory array
POST /Player/Update/76561198012345678/Inventory
{
  "Element": "items",
  "Operation": "push",
  "Value": "\"rare_weapon_001\""
}

// Remove item from inventory
POST /Player/Update/76561198012345678/Inventory
{
  "Element": "items",
  "Operation": "pull",
  "Value": "\"rare_weapon_001\""
}
```

### Leaderboard Query
```json
POST /Player/Query/Economy
{
  "Query": "{}",
  "OrderBy": "{\"balance\": -1}",
  "MaxResults": 100,
  "FixQuery": 1
}
```

---

## Error Handling

| HTTP | Body | When |
|------|------|------|
| 401 | `{ "Status": "NoAuth", "Error": "Unauthorized" }` | Missing/invalid auth (`Invalid Auth` envelope on the Query routes) |
| 400 | `{ "Status": "Error", "Error": "Reserved mod name" }` | Reserved mod name in the URL |
| 200 | `{ "Status": "Error", "Error": "Invalid update payload. ..." }` | Update missing `Element`/`Operation`/`Value` |
| 200 | `{ "Status": "Error", "Error": "Invalid transaction payload. ..." }` | Transaction missing `Element`/`Value` (or only one of `Min`/`Max`) |
| 413 | `{ "Status": "Error", "Error": "TooLarge" }` | Body over the caller's size tier |
| 500 | `{ "error": "..." }` or `{ "Status": "Error", ... }` | Database or unexpected error |

Transaction-style envelope:
```json
{
  "Status": "Error",
  "ID": "k1Y3...",
  "Mod": "Economy",
  "Error": "Out of Range"
}
```

## Tags
`operators`, `api`, `endpoints`, `players`, `database`, `reference`, `doc-usage`
