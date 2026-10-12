# API Endpoints Reference - Object Database

This document covers all REST API endpoints for the Object database operations.

## Overview

The Object database stores mod-created objects such as:
- Base building components
- Storage containers
- Custom items
- Any persistent mod data with unique identifiers

**Base URL Path**: `/Object`

**MongoDB Collection**: `Objects`

**Authentication**: Server auth required for write operations. Player or server auth for read operations.

**Response convention** (all data endpoints): ordinary outcomes - found, not found, empty, rejected by a business rule, upstream failure - are HTTP **200**, with a `Status` envelope where the route has one. HTTP 4xx is reserved for authentication (`401 { "Status": "NoAuth" }`) and malformed requests (`400`, `413 TooLarge`); the DayZ mod treats any 4xx as an auth failure and renews its token. HTTP 500 is an unexpected server error. Unknown routes answer `501 { "Status": "Error", "Error": "Requested bad URL" }`.

---

## Endpoints

### POST /Object/Load/:ObjectId/:mod

Load an object from the database. If the object doesn't exist and a request body is provided by a server, the object will be created.

**Authentication**: Player or Server auth

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `ObjectId` | string | Unique identifier for the object, or `"NewObject"` to generate one |
| `mod` | string | Mod name/namespace for organizing data |

**Request Body** (optional):
```json
{
  "field1": "value1",
  "field2": 123,
  "nested": { "key": "value" }
}
```

If the object doesn't exist and a body is provided from a server request, a new object is created with this data. Concurrent first loads all receive the one stored document.

**Response Codes**:
| Code | Body | Meaning |
|------|------|---------|
| 200 | stored data | Object found |
| 200 | request body | Object not found: a server request with a non-empty body created it; otherwise the body is echoed (`{}` maps to `UF_EMPTY` on the mod) |
| 200 | request body | Secure object the requesting player may not see: the caller's default body is echoed exactly as for a missing object (hidden like Query does; `{}` maps to `UF_EMPTY`) |
| 500 | `{ "error": "..." }` | Database error |

**Response Body** (found/created):
```json
{
  "ObjectId": "abc123",
  "field1": "value1",
  "field2": 123
}
```

**Example**:
```
POST /Object/Load/storage_001/MyMod
Auth-Key: your-server-auth-token
Content-Type: application/json

{}
```

---

### POST /Object/Save/:ObjectId/:mod

Save an object to the database. Creates or updates (upserts) the object; the body replaces the stored `data`.

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `ObjectId` | string | Unique identifier, or `"NewObject"` to generate one |
| `mod` | string | Mod name/namespace |

**Request Body**:
```json
{
  "field1": "value1",
  "field2": 123,
  "customData": { ... }
}
```

**Response Codes**:
| Code | Meaning |
|------|---------|
| 200 | Saved (body echoed back, with `ObjectId` populated when `"NewObject"` was used) |
| 500 | Database error (body echoed back) |

**Example**:
```
POST /Object/Save/storage_001/MyMod
Auth-Key: your-server-auth-token
Content-Type: application/json

{
  "contents": ["item1", "item2"],
  "owner": "player123"
}
```

---

### POST /Object/SecureSave/:ObjectId/:mod

Save an object together with its access control (Secure Objects). Players not granted access cannot Load the object and will not see it in Query results. Server auth always has full access.

**Authentication**: Server auth only

**URL Parameters**: same as Save (`"NewObject"` generates an ID).

**Request Body**:
```json
{
  "Access": {
    "AllowedPlayers": ["<GUID or SteamID64>", "..."],
    "AccessRules": [
      { "Mod": "MyRPGMod", "Field": "Level", "Op": ">=", "Value": "25" }
    ]
  },
  "Data": { "contents": ["item1"], "owner": "player123" }
}
```

- `Data` must be a non-empty object (400 otherwise).
- `AllowedPlayers`: SteamID64s are normalized to GUIDs at write time.
- `AccessRules`: evaluated against the requesting player's `Players` document (`playerDoc[Mod]`, `Field` supports dot paths). `Op` is one of `=`, `!=`, `>`, `>=`, `<`, `<=`, `in`, `notin`, `contains`, `notcontains`, `exists` (word aliases like `EQUAL`/`NOTIN`/`GTE` accepted case-insensitively; normalized at write time). Values are strings (numbers `"10"`, booleans `"1"`/`"0"`, `in`/`notin` lists comma-separated `"a,b,c"`). Invalid rules are rejected with 400.
- **AND**: a flat rules array means all rules must pass. **OR**: use groups instead - `"AccessRules": [{ "Rules": [rule, rule] }, { "Rules": [rule] }]` grants access when any group has all of its rules pass. Mixing plain rules and groups in one array is rejected with 400; empty groups are dropped. Flat input is shorthand only - it is stored canonically as a single group, so persisted documents always carry the grouped shape.
- Missing player data fails positive ops (fail closed); negative ops (`!=`, `notin`, `notcontains`) pass on missing data - combine with `exists` to require the field.
- Access is granted when the player is allowlisted OR the rules pass. Both empty = public object.

**Response Body**: the saved `Data` payload (like Save). 400 `{ "Status": "Error", "Error": "..." }` for an invalid body, 500 on database error.

---

### POST /Object/SetAccess/:ObjectId/:mod

Replace the access control fields of an existing object. An empty body (`{ "AllowedPlayers": [], "AccessRules": [] }`) makes the object public again.

**Authentication**: Server auth only

**Request Body**: `{ "AllowedPlayers": [...], "AccessRules": [...] }` (same semantics as SecureSave).

**Response**: 200 `{ "Status": "Success", "ID": "...", "Mod": "..." }`; 200 `{ "Status": "NotFound", "Error": "Object not found", "ID": "...", "Mod": "..." }` when the object does not exist; 400 `{ "Status": "Error", "Error": "..." }` for invalid rules; 500 on database error.

---

### POST /Object/Update/:ObjectId/:mod

Update a specific field in an object using a designated operation.

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `ObjectId` | string | Object identifier |
| `mod` | string | Mod name/namespace |

**Request Body**:
```json
{
  "Element": "fieldName",
  "Operation": "set",
  "Value": "\"newValue\""
}
```

**`Value` wire format**: `Value` is a **JSON literal inside a string** (this is what the mod sends). `"123"` is stored as the number `123`, `"true"` as a boolean, `"[1,2]"` as an array, `"{\"a\":1}"` as an object; a string value must be JSON-quoted (`"\"newValue\""`). Text that is not valid JSON is stored as-is, so `"newValue"` also works for plain words - but `"123"` never stores the string `"123"`. Integers beyond the 53-bit safe range stay strings. A non-string `Value` (a raw JSON number/object) is used unchanged.

**Supported Operations** (case-insensitive; `set` when omitted):
| Operation | Description |
|-----------|-------------|
| `set` | Set field to the specified value (default) |
| `unset` | Remove the field from the document |
| `push` | Add value to an array field |
| `pull` | Remove value from an array field |
| `pullAll` | Empty the array (`Value` ignored unless it is a non-empty array, in which case those values are removed) |
| `mul` | Multiply numeric field by value |
| `rename` | Rename the field (`Value` is the new field name, kept inside the mod's `data`) |

**Response** (always HTTP 200):
```json
{
  "Status": "Success",
  "Element": "fieldName",
  "Mod": "MyMod",
  "ID": "storage_001"
}
```

| Status | Meaning |
|--------|---------|
| `Success` | Field updated |
| `NotFound` | Object does not exist |
| `Error` | Unknown `Operation`, blank `Element`, or database error |

---

### POST /Object/Transaction/:ObjectId/:mod

Perform an atomic increment/decrement operation on a numeric field. Supports optional bounds validation.

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `ObjectId` | string | Object identifier |
| `mod` | string | Mod name/namespace |

**Request Body**:
```json
{
  "Element": "count",
  "Value": 5
}
```

With bounds validation:
```json
{
  "Element": "count",
  "Value": -10,
  "Min": 0,
  "Max": 100
}
```

**Fields**:
| Field | Type | Description |
|-------|------|-------------|
| `Element` | string | Field name to modify (required; dotted paths allowed) |
| `Value` | number | Amount to add (positive) or subtract (negative) |
| `Min` | number | Minimum allowed result value |
| `Max` | number | Maximum allowed result value |

**Both** `Min` and `Max` must be present for the validated path; a single bound is ignored and the plain (unbounded) increment runs. When both are given and the result would fall outside `[Min, Max]`, the transaction is **rejected** (not clamped) and returns `"Status": "Error"` with `"Error": "Out of Range"` and the current value. The validated path also requires the field to already exist: a first-time field answers `Status: "NotFound"`, whereas the plain path creates it.

**Response Body** (HTTP 200):
```json
{
  "Status": "Success",
  "ID": "storage_001",
  "Mod": "MyMod",
  "Value": 15,
  "Element": "count"
}
```

`Value` is the value this call produced. `Status` is `NotFound` when the object (or, validated, the field) does not exist and `Error` with an `Error` text for a missing `Element` or an out-of-range result. HTTP 500 only on a database error.

---

## Query Endpoint

### POST /Object/Query/:mod

Execute a MongoDB query against the Objects collection.

**Authentication**: Server or Player auth

**Rate Limit**: Uses `RequestLimitQuery` (default 400 per 10 seconds)

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `mod` | string | Mod name/namespace (added to query filter automatically) |

**Request Body**:
```json
{
  "Query": "{\"owner\": \"player123\"}",
  "OrderBy": "{\"created\": -1}",
  "MaxResults": 10,
  "FixQuery": 0,
  "ReturnObject": ""
}
```

**Fields**:
| Field | Type | Description |
|-------|------|-------------|
| `Query` | string | JSON-encoded MongoDB query filter (must decode to an object) |
| `OrderBy` | string | JSON-encoded sort specification (1=asc, -1=desc; must decode to an object) |
| `MaxResults` | number | (Optional) Maximum number of results to return; `-1`/`0` = no limit |
| `FixQuery` | number/boolean | If `1`/`true`, prefixes query and sort field keys with `data.` (logical `$and`/`$or`/`$nor` are recursed into; values such as `$elemMatch` operands are left alone) |
| `ReturnObject` | string | (Optional) Dotted path inside `data` to return from each result instead of the whole object |

**Important**: `Query` and `OrderBy` must be **JSON strings**, not objects. Invalid JSON, a non-object, or a disallowed operator (`$where`, `$function`, `$accumulator` at any depth; player tokens also lose `$expr`) is a malformed request: HTTP 400 `{ "Status": "Error", "Error": "...", "Count": 0, "Results": [] }`.

**Scope**: a server may target another mod by putting `Mod` in the query; a player token is always pinned to the URL mod.

**Secure Objects**: player-auth queries are automatically filtered - players only receive objects that are public, list them in `AllowedPlayers`, or whose `AccessRules` they pass. Hidden objects do not count toward `MaxResults`. Player queries are additionally capped at **500 results and 5 seconds** of database time; a query that errors or times out answers `Error`. A player's `$regex` must be a simple pattern: plain text, `^prefix`, `suffix$`, character classes, alternation, bounded repeats and at most one `*` or `+`, no repeated groups, look-arounds or back-references, up to 128 characters; `$options` may use only `i`, `m` and `s`. Server-auth queries are unfiltered and uncapped.

**Response Body** (HTTP 200):
```json
{
  "Status": "Success",
  "Count": 3,
  "Results": [
    { "contents": ["item1"], "owner": "player123" },
    { "contents": [], "owner": "player123" },
    { "contents": ["item2", "item3"], "owner": "player123" }
  ]
}
```

**Status Values**:
| Status | Meaning |
|--------|---------|
| `Success` | Query executed, results found |
| `Empty` | Query executed, no results found (also any failure for a player token) |
| `Error` | Query failed (server tokens only) |

---

### POST /Object/Query/Update/:mod

Update multiple objects matching a query.

**Authentication**: Server auth, or Player auth with `AllowClientWrite: true` (then only Objects of the URL mod that are public or list the player in `AllowedPlayers`; rule-gated objects are never touched by player bulk updates)

**Request Body**:
```json
{
  "Query": {
    "Query": "{\"type\": \"container\"}",
    "OrderBy": "{}",
    "FixQuery": 0
  },
  "Element": "locked",
  "Operation": "set",
  "Value": "true"
}
```

`Value` uses the same JSON-literal-in-a-string format as Update. Operations are the same set.

**Response Body** (HTTP 200):
```json
{
  "Status": "Success",
  "Element": "locked",
  "Mod": "MyMod",
  "Count": 5
}
```

| Status | Meaning |
|--------|---------|
| `Success` | `Count` documents matched |
| `Empty` | No document matched |
| `Error` | Unknown operation or database error |

An invalid inner `Query` is HTTP 400 as for Query.

---

### POST /Object/Delete/:ObjectId/:mod

Delete an object from the database.

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `ObjectId` | string | Unique identifier of the object to delete |
| `mod` | string | Mod name/namespace |

**Request Body**: Empty or ignored (can send `{}`)

**Response Codes**:
| Code | Meaning |
|------|---------|
| 200 | Deleted, or not found (see bodies below) |
| 500 | Server error |

**Response Body** (deleted; no `Status` field, maps to `UF_SUCCESS` on the mod):
```json
{
  "success": true,
  "deleted": true,
  "deletedCount": 1
}
```

**Response Body** (not found; `UF_NOTFOUND` on the mod):
```json
{
  "Status": "NotFound",
  "Error": "Object not found",
  "deleted": false,
  "deletedCount": 0
}
```

**Example**:
```
POST /Object/Delete/storage_001/MyMod
Auth-Key: your-server-auth-token
Content-Type: application/json

{}
```

**Mod Usage Example (Enforce Script)**:
```cpp
class MyDeleteCallback extends UFCallbackBase {
    override void OnSuccess(int cid, int status, string oid, string data) {
        Print("Object deleted: " + oid);
    }
    
    override void OnError(int cid, int ErrorCode, string oid, string error) {
        Print("Delete failed: " + error);
    }
}

// Delete with callback class
UF().db().Delete("MyMod", "storage_001", new MyDeleteCallback());

// Or with instance/function callback
void OnObjectDeleted(int cid, int status, string oid, string data) {
    Print("Object deleted successfully");
}

UF().db().Delete("MyMod", "storage_001", this, "OnObjectDeleted");
```

---

## Data Structure in MongoDB

Objects are stored with this structure:

```json
{
  "_id": "ObjectId(...)",
  "ObjectId": "storage_001",
  "Mod": "MyMod",
  "data": {
    "field1": "value1",
    "field2": 123,
    "nested": { "key": "value" }
  },
  "AllowedPlayers": ["<guid>", "..."],
  "AccessRules": [{ "Rules": [{ "Mod": "MyRPGMod", "Field": "Level", "Op": ">=", "Value": "25" }] }]
}
```

**Notes**:
- The `Mod` field is automatically added to all objects
- Your data is stored inside the `data` field (`{ ObjectId, Mod }` is unique)
- When using `FixQuery: 1`, your query fields are prefixed with `data.`
- The `ObjectId` field is separate from MongoDB's `_id`
- `AllowedPlayers`/`AccessRules` only exist on objects saved via `SecureSave`/`SetAccess`. They live on the envelope (not inside `data`) so Load/Query responses never expose them to clients.
- V1 (Universal API) stored the body under `Data`; the service renames it to `data` once, at boot, so V1 objects stay readable.

---

## Error Handling

| HTTP | Body | When |
|------|------|------|
| 401 | `{ "Status": "NoAuth", "Error": "Unauthorized" }` | Missing/invalid auth key or expired player token (`{ "Status": "Error", "Error": "Invalid Auth", ... }` on the Query routes) |
| 400 | `{ "Status": "Error", "Error": "..." }` | Malformed request: invalid access rules, bad `Query` JSON, disallowed operator, unparsable body |
| 413 | `{ "Status": "Error", "Error": "TooLarge" }` | Body over the caller's size tier |
| 429 | `{ "Status": "Error", "Error": "RateLimited" }` | Rate limited |
| 500 | `{ "error": "..." }` (Load/Save/Delete) or `{ "Status": "Error", ... }` | Database or unexpected error |
| 501 | `{ "Status": "Error", "Error": "Requested bad URL" }` | Unknown route |

Transaction/update style envelopes:
```json
{
  "Status": "Error",
  "Error": "Error description",
  "ID": "object_id",
  "Mod": "mod_name"
}
```

Common errors:
- `Invalid Auth` - Authentication failed on a Query route
- `Invalid JSON in Query` / `Invalid JSON in OrderBy` - not valid JSON
- `Query and OrderBy must be JSON objects`
- `Query operator $where is not allowed`
- `Query operator $expr is not allowed` (player tokens, Query and Query/Update)
- `Query $regex is too complex for a player token: plain, prefix and contains patterns only` / `Query $options may only use i, m and s` (player tokens)
- `Out of Range` - validated transaction rejected

## Tags
`operators`, `api`, `endpoints`, `objects`, `database`, `reference`, `doc-usage`
