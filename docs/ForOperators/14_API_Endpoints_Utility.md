# API Endpoints - Utility Endpoints

This document covers utility endpoints: Logger, Server Query, Random Numbers, Cryptocurrency, Translation, and Authentication.

**Response convention**: ordinary outcomes are HTTP 200 with a `Status`; HTTP 4xx only for auth (`401`) and malformed/over-size requests (`400`, `403`, `413`). See [Object endpoints](09_API_Endpoints_Object.md#overview).

## Logger Endpoints

Store log entries from DayZ servers and clients in the database.

**Base URL Path**: `/Logger`

**MongoDB Collection**: `Logs` (TTL controlled by `LogRetentionDays`; see [Service Configuration](02_ServiceConfiguration.md#retention))

**Rate Limit**: `RequestLimitLogger` (default 500 per 10 s). Player-token requests are parsed with the 64 KB body tier.

### POST /Logger/One/:ServerID

Log a single entry.

**Authentication**: Player or Server auth

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `ServerID` | string | Server identifier |

**Request Body** (a JSON object):
```json
{
  "Level": "info",
  "Message": "Player connected",
  "Details": {
    "playerName": "Survivor",
    "location": [5000, 200, 8000]
  }
}
```

Any JSON object is accepted. The service adds:
- `ServerId`: From URL parameter
- `LoggedDateTime`: Server timestamp
- `ClientId`: Hashed client IP (SHA256, first 32 chars)
- `ClientType`: "Server" or "Client"

**Response Body**:
```json
{
  "Status": "Success",
  "Error": ""
}
```

| HTTP | Body | When |
|------|------|------|
| 200 | `{ "Status": "Error", "Error": "Body must be a JSON object" }` | Non-object body |
| 413 | `{ "Status": "Error", "Error": "TooLarge" }` | Player entry larger than 16 KB |
| 401 | `{ "Status": "NoAuth" }` | Invalid auth |
| 500 | `{ "Status": "Error", ... }` | Database write failed |

### POST /Logger/Many/:ServerID

Log multiple entries at once.

**Authentication**: Player or Server auth

**Request Body** (an array of objects):
```json
[
  { "Level": "info", "Message": "Event 1" },
  { "Level": "debug", "Message": "Event 2" }
]
```

Player tokens may send at most 100 entries of 16 KB each per request (413 `TooLarge` otherwise). An empty array is `Success`; a non-array or non-object element answers 200 `{ "Status": "Error", "Error": "Body must be an array of objects" }`.

**Response Body**:
```json
{
  "Status": "Success",
  "Error": ""
}
```

---

## Server Query Endpoint

Query DayZ server status via Steam Query protocol.

**Base URL Path**: `/ServerQuery`

**Rate Limit**: `RequestLimitServerQuery` (default 200) per **5-second** window. A query takes up to about 16 s when the target does not answer (2 retries), within the mod's 30 s timeout.

### POST /ServerQuery/Status/:IP/:Port

Query a DayZ server's status.

**Authentication**: Player or Server auth

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `IP` | string | Server IP address (IPv4 or IPv6 literal). Hostnames work from a server key only; from a player token a hostname answers `Offline` |
| `Port` | number | Steam Query port, 1-65535 (usually Game Port + 1 or same as Game Port depending on config); HTTP 400 otherwise |

**Player tokens** may not probe private, loopback, link-local, CGNAT or multicast addresses (IP literals only; a hostname is reported as `Offline`): HTTP 403 `{ "Status": "Error", "Error": "Host not allowed" }`. An unresolvable name is reported as `Offline`. Server keys are not restricted.

**Response Body** (Online):
```json
{
  "Status": "Online",
  "Error": "",
  "IP": "192.168.1.100",
  "GamePort": 2302,
  "QueryPort": 27016,
  "Name": "My DayZ Server",
  "ServerVersion": "1.25.156789",
  "Players": 45,
  "QueuePlayers": 3,
  "MaxPlayers": 60,
  "GameTime": "14:30",
  "GameMap": "chernarusplus",
  "Password": 0,
  "FirstPerson": 1
}
```

**Response Body** (Offline - HTTP 200):
```json
{
  "Status": "Offline",
  "Error": "Server is offline or wrong ip/query port",
  "IP": "192.168.1.100",
  "GamePort": -1,
  "QueryPort": 27016,
  "Name": "",
  "ServerVersion": "",
  "Players": 0,
  "QueuePlayers": 0,
  "MaxPlayers": 0,
  "GameTime": "",
  "GameMap": "",
  "Password": 0,
  "FirstPerson": 0
}
```

`Status` is `Online` / `Offline` with a capital letter (the mod compares exactly).

---

## Random Number Generator

Generate random integers from ANU's Quantum Random Number Generator (QRNG), topped up from Node's CSPRNG (`crypto.randomFillSync`) when the quantum pool runs dry or the upstream is unavailable.

**Base URL Path**: `/Random`

**Rate Limit**: fixed 200 per 10 s

### POST /Random

Generate random integers.

**Authentication**: Player or Server auth

**Request Body**:
```json
{
  "Count": 100
}
```

**Fields**:
| Field | Type | Description |
|-------|------|-------------|
| `Count` | number | Number of integers to generate (1-4096). Default 4096. Out of range answers 200 `{ "Status": "Error", "Error": "Invalid Array Request Size" }` |

**Response Body**:
```json
{
  "Status": "Success",
  "Error": "",
  "Numbers": [1234567, -987654, 456789, ...]
}
```

**Number Range**: -2,147,483,648 to 2,147,483,647 (full 32-bit signed integer range)

---

## Cryptocurrency Endpoints

Convert cryptocurrency values or check prices. Rates come from Binance, CoinConvert and open.er-api.com, cached for 5 s per process and refreshed in the background; the first request after boot may take up to 8 s. Symbols are case-sensitive upper case (`BTC`, `USD`). After an hour without any upstream answer, stale prices are no longer served: `{ "Status": "Error", "Error": "Price data unavailable" }` with `Value: -1` / `Values: {}`.

**Base URL Path**: `/Crypto`

**Rate Limit**: `RequestLimitCrypto` (default 150) per **5-second** window

### POST /Crypto/Convert/:From/:To

Convert a specific value from one currency to another.

**Authentication**: Player or Server auth

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `From` | string | Source Currency Symbol (e.g., BTC, ETH) |
| `To` | string | Target Currency Symbol (e.g., USD, EUR) |

**Request Body**:
```json
{
  "Value": 1.5
}
```

**Response Body**:
```json
{
  "Status": "Success",
  "Error": "",
  "Value": 12345.67
}
```

An unknown symbol, a non-numeric `Value` or an upstream failure answers 200 `{ "Status": "Error", "Error": "...", "Value": -1 }` (`Value` is always a number).

### POST /Crypto/Price/:From/:To

Get the price of 1 unit of the source currency in the target currency.

**Authentication**: Player or Server auth

**Response Body**:
```json
{
  "Status": "Success",
  "Error": "",
  "Value": 50000.00
}
```

### POST /Crypto/:From

Bulk conversion against the currency in the path.

**Authentication**: Player or Server auth

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `From` | string | Path currency symbol |

**Request Body** - one of:
```json
{ "To": ["USD", "EUR", "GBP"] }
```
prices 1 unit of the path currency **in** each listed currency (`Values.USD` = USD per 1 BTC), or
```json
{ "From": ["USD", "EUR"] }
```
prices 1 unit of **each listed currency in the path currency** (`Values.USD` = BTC per 1 USD) - the inverse direction, not an alias of `To`.

The list must be an array of strings (200 `{ "Status": "Error", "Values": {} }` otherwise); player tokens may list at most 200 symbols.

**Response Body**:
```json
{
  "Status": "Success",
  "Error": "",
  "Values": {
      "USD": 50000.00,
      "EUR": 45000.00,
      "GBP": 40000.00
  }
}
```

`Values` is always an object; unknown symbols are `-1`.

---

## Translation Endpoint

Microsoft Translator pass-through. Requires the `Translate` block in `config.json` (see [Service Configuration](02_ServiceConfiguration.md#translation-microsoft-translator)); without it every call answers `{ "Status": "Error" }`.

**Base URL Path**: `/Translate`

**Rate Limit**: `RequestLimitTranslate` (default 200 per 10 s)

### POST /Translate

**Authentication**: Player or Server auth

**Request Body**:
```json
{
  "Text": "Hello",
  "From": "auto",
  "To": "de"
}
```

`From` may be omitted, empty or `"auto"` for language detection.

**Response Body**:
```json
{
  "Status": "Success",
  "Error": "",
  "Translations": [{ "text": "Hallo", "to": "de" }],
  "Detected": "en"
}
```

On failure: `{ "Status": "Error", "Error": "<provider message>", "Translations": [{ "text": "NA", "to": "NA" }], "Detected": "NA" }`.

---

## Authentication Endpoint

Get authentication tokens for player clients.

**Base URL Path**: `/GetAuth`

### POST /GetAuth/:GUID

The token is returned immediately; the `Players.AUTH` bookkeeping write is fire-and-forget (the response never waits on the database).

Generate a player authentication token (HS256 JWT, 15-minute expiry, signed with `ServerAuth[0]`; the mod renews it every 10 minutes).

**Authentication**: Server auth only

**URL Parameters**:
| Parameter | Type | Description |
|-----------|------|-------------|
| `GUID` | string | Player GUID (hashed) **or** SteamID64 - both accepted. The token and the Players document always carry the hashed GUID; the response echoes whatever was sent |

**Response Body**:
```json
{
  "GUID": "76561198012345678",
  "AUTH": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
}
```

The token is issued even if the `Players.AUTH` bookkeeping write fails (the database being down must not take player auth down). `AUTH: "ERROR"` is only returned on an unexpected failure to mint the token.

## Tags
`operators`, `api`, `endpoints`, `utility`, `logger`, `auth`, `translate`, `reference`, `doc-usage`
