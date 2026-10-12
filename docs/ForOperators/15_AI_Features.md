# AI Features & API Reference

This document provides a reference for the AI-powered features: AI Chat, the retired Assistants routes, Knowledge Bases, Text-to-Speech (TTS) and image conversion.

**Prerequisites**: 
- OpenAI API key in `config.json` (`OpenAIApi.ApiKey`)
- Sufficient credits/quota on OpenAI platform
- Or an OpenAI-compatible provider (Vultr, Cloudflare Workers AI, Ollama, etc.) via `OpenAIApi.BaseURL` - see [Service Configuration](02_ServiceConfiguration.md#openai-compatible-providers-open-source-models). AI Chat and Knowledge Bases work with compatible providers; OpenAI TTS requires real OpenAI.

**Gate**: while OpenAI is not online, `/AI/*` answers HTTP 501 `{ "Status": "Error", "Error": "OpenAI is disabled" }` (no key) / `"OpenAI is in an error state"`, or HTTP 503 `"OpenAI is not online"` while the boot check is still running (`/Status` shows the current state).

**Response convention**: ordinary outcomes are HTTP 200 with a `Status`; HTTP 400 only for malformed bodies, 401 for auth, 500 for unexpected failures.

---

## AI Chat Endpoints

Chat sessions on the OpenAI Responses API (Chat Completions on compatible providers): system prompt, optional JSON schema, per-message tools, optional Knowledge Base. **Replies are asynchronous**: `Send` returns a `MessageId` immediately and the text is fetched by polling `MessageStatus`.

**Base URL**: `/AI/Chat`

### POST /AI/Chat/Create
Create a new chat session.

**Auth**: Server
**Body**:
```json
{
  "SystemMessage": "You are a helpful assistant.",
  "ResponseFormat": "string",
  "JsonSchema": {},
  "Model": "gpt-4o",
  "MaxHistory": 20,
  "KBId": "my_kb",
  "AllowedPlayers": ["<GUID or SteamID64>", "..."],
  "Mod": "MyMod"
}
```

| Field | Required | Notes |
|-------|----------|-------|
| `SystemMessage` | yes | string |
| `ResponseFormat` | yes | `"string"` or `"JSON"` |
| `JsonSchema` | when `JSON` | Raw JSON Schema object, the OpenAI wrapper `{ name, schema, strict }`, or either as a JSON string. Validated as a schema (400 `JsonSchema is invalid`). Replies are validated against it and retried up to 3 times |
| `Model` | no | Service default (`OpenAIApi.DefaultModel`, else `gpt-4o-mini`). `o3-mini.high` / `o1.low` select reasoning effort |
| `MaxHistory` | no | Messages replayed to the model. Stored history is capped at `max(200, 2 * MaxHistory)` |
| `KBId` | no | Knowledge Base consulted through a tool call |
| `AllowedPlayers` | no | Player tokens allowed to use the chat; empty/omitted = any valid player token with the ChatId. Server auth always has access |
| `Mod` | no | Owning mod (enables per-mod data purge); must be a string |

**Response**: `{ "Status": "Success", "ChatId": "..." }`

Tools are supplied per message on `Send`, not at creation. Denied players receive HTTP 200 `{ "Status": "NoPerms", "Error": "Not permitted for this chat" }` on every chat route.

### POST /AI/Chat/SetAccess/:ChatId
Replace the AllowedPlayers list of an existing chat session.

**Auth**: Server
**Body**: `{ "AllowedPlayers": ["<GUID or SteamID64>", "..."] }` (empty array = public again)
**Response**: `{ "Status": "Success", "ChatId": "..." }` or `{ "Status": "NotFound" }`

### POST /AI/Chat/Send/:ChatId
Queue a user message.

**Auth**: Player or Server
**Body**:
```json
{
  "Message": "Hello",
  "Context": [
    { "Description": "Player", "Context": ["Name: Survivor", "Health: 80%"] }
  ],
  "Tools": [
    {
      "Name": "GiveItem",
      "Description": "Give the player an item",
      "Parameters": ["ClassName", "Count"],
      "ParamTypes": ["string", "int"],
      "ParamDescs": ["DayZ class name", "How many"]
    }
  ]
}
```

- `Message`: required string (400 if missing or not a string); blank, or over 16384 characters, answers 200 `{ "Status": "Error" }`.
- `Context`: optional array of `{ Description, Context: [strings] }` sections (400 if not an array). Only sections sent with a **server** key *and* `Description: "system"` are injected with system priority; every other section (server or player) is an ordinary user input placed before the message. Total context text is capped at 65536 characters (200 `Error` above).
- `Tools`: optional, **server keys only** (silently ignored from a player token); at most 32 per message and `Name` must match `[A-Za-z0-9_-]{1,64}` and be unique (200 `Error` otherwise). Parameters beyond the fifth are dropped and any description or parameter text over 1024 characters is shortened; the service logs a warning and still answers. One tool call per round (`parallel_tool_calls` off). Parameter types `string` (default), `int`/`integer`, `float`/`number`, `bool`/`boolean`, `vector` (`"x y z"`). Up to 5 parameters are returned as `P1`..`P5`.

**Response**:
| Body | Meaning |
|------|---------|
| `{ "Status": "Pending", "MessageId": "..." }` | Queued; poll `MessageStatus` |
| `{ "Status": "Wait", "Error": "<pending MessageId>" }` | A reply is still being generated, or waiting on a `ToolCall` answer, for this chat; poll that id first |
| `{ "Status": "NotFound", "Error": "Chat not found" }` | Unknown ChatId |
| `{ "Status": "NoPerms" }` | Player not allowed |

### POST /AI/Chat/MessageStatus/:MessageId
Poll for a reply.

**Auth**: Player or Server
**Response**:
| Body | Meaning |
|------|---------|
| `{ "Status": "Pending", "ChatId": "...", "Message": "" }` | Still generating |
| `{ "Status": "Success", "ChatId": "...", "Message": "<reply text>" }` | Done (JSON replies are returned as a string) |
| `{ "Status": "ToolCall", "ChatId", "MessageId", "Message", "ToolCallId", "ToolName", "P1".."P5" }` | The model wants a tool run; answer with `ToolResult`. `P1`..`P5` are always strings |
| `{ "Status": "Error", "ChatId": "...", "Message": "" }` | Generation failed, or a `Pending`/`ToolCall` message older than max(5 min, 6 x `OpenAIApi.RequestTimeoutSeconds`) (service restarted mid-turn or the tool was never answered) |
| `{ "Status": "NotFound", "Error": "Message not found" }` | Unknown id |

### POST /AI/Chat/ToolResult/:MessageId
Submit the result of a tool call; the model continues with the same tools and context.

**Auth**: Player or Server
**Body**: `{ "ToolCallId": "call_123", "Result": "Inventory: Apple, Bandage" }` - both strings (400 otherwise); a `Result` over 16384 characters answers 200 `Error` (`""` is allowed). Only the caller class that received the `ToolCall` (server key or player token) may answer it; the other class gets `NoPerms`. While a `ToolCall` is unanswered the chat counts as busy (`Send` answers `Wait`); an unanswered call is retired as `Error` after the in-flight timeout.
**Response**: `{ "Status": "Pending", "MessageId": "<new assistant message id>" }`; `{ "Status": "Error", "Error": "Message is not waiting for a tool result" | "ToolCallId does not match" }`; `NotFound`; `NoPerms`.

### POST /AI/Chat/Read/:ChatId
Get chat history.

**Auth**: Player or Server
**Response**: `{ "Status": "Success", "ChatId", "SystemMessage", "MaxHistory", "Messages": [ { "MessageId", "role", "Message", "status", "timestamp" } ] }` (`AllowedPlayers` is never returned; a player token gets `SystemMessage: ""` and no `JsonSchema`/`Summary`); `{ "Status": "NotFound" }`.

### POST /AI/Chat/Reset/:ChatId
Clear all messages of a session (keeps the session).

**Auth**: Player or Server
**Response**: `{ "Status": "Success" }` or `NotFound`.

### POST /AI/Chat/Delete/:ChatId
Delete a chat session.

**Auth**: Server
**Response**: `{ "Status": "Success" }` or `{ "Status": "NotFound", "Error": "Chat not found or already deleted" }`.

### POST /AI/Chat/Summarize/:ChatId
Summarize the chat session (asynchronous). No body.

**Auth**: Player or Server
**Response**: `{ "Status": "Success", "SummaryId": "", "Summary": "<text>", "Error": "" }` when an up-to-date summary exists; otherwise `{ "Status": "Pending", "SummaryId": "...", "Summary": "", "Error": "" }` (an already running summary returns its existing id); `{ "Status": "NotFound" }`.

### POST /AI/Chat/SummaryStatus/:SummaryId
**Auth**: Player or Server
**Response**: `{ "Status": "Pending" }`, `{ "Status": "Success", "Summary": "<text>", "Error": "" }`, `{ "Status": "Error", "Summary": "", "Error": "Summary generation timed out" }` (older than 5 minutes) or `{ "Status": "NotFound" }`.

**Retention**: `ChatRetentionDays` (see [Service Configuration](02_ServiceConfiguration.md#retention)) expires `Chats` by last activity and `ChatSummaries` by creation time. Every OpenAI call uses `OpenAIApi.RequestTimeoutSeconds` (default 60 s) with one retry.

---

## AI Assistant Endpoints (retired)

OpenAI retired the Assistants API (assistants, threads, runs) on **2026-08-26** ([OpenAI: Assistants API what's new](https://developers.openai.com/api/docs/assistants/whats-new), [community notice](https://community.openai.com/t/assistants-api-beta-deprecation-august-26-2026-sunset/1354666)). The routes that depended on it answer HTTP 200:

```json
{ "Status": "NotSetup", "Error": "OpenAI Assistants API was retired on 2026-08-26; use /AI/Chat" }
```

**Base URL**: `/AI/Assistant`

| Route | Auth | State |
|-------|------|-------|
| `POST /:Mod/Create` | Server | **Retired** (`NotSetup`) |
| `POST /:Mod/CreateThread/:AssistantId` | Server | **Retired** |
| `POST /Send/:ThreadId` | Player/Server | **Retired** |
| `POST /FunctionReturn/:MessageId` | Server | **Retired** |
| `POST /:Mod/RegisterExisting` | Server | Works (Mongo only). Body `{ AssistantId, AssistantApiId, Name, Description, ResponseFormat?, Functions? }` -> `{ Status, AssistantId }` |
| `POST /:Mod/Get` | Server | Works -> `{ Status: "Success" | "Empty", Assistants: [ { AssistantId, Name, Description } ] }` |
| `POST /:Mod/Update/:AssistantId` | Server | Works. Body `{ Updates: { ... } }` |
| `POST /:Mod/Delete/:AssistantId` | Server | Works -> `Success` / `NotFound` |
| `POST /GetThreadHistory/:ThreadId` | Player/Server | Works -> `{ Status, Thread: { GUID, AssistantId, Mod, Messages } }` (`NoPerms` for another player's thread) |
| `POST /MsgStatus/:MessageId` | Player/Server | Works -> `{ Status, Message, FunctionCall, FunctionArguments }` (`Empty` when unknown) |
| `POST /Summarize/:ThreadId`, `POST /SummaryStatus/:SummaryId` | Server | Work (Responses API), same shapes as the Chat equivalents |

The stored data stays readable and purgeable. **Migration**: create a chat with `POST /AI/Chat/Create` (`SystemMessage` = the assistant instructions, `JsonSchema`, `KBId` for file-search style grounding), send with `POST /AI/Chat/Send` passing `Tools`, answer tool calls with `/ToolResult`, and poll `/MessageStatus`. The DayZ mod has no Assistants client; only external HTTP callers are affected.

---

## Knowledge Base Endpoints

Document store with in-application vector search (cosine similarity over `OpenAIApi.EmbeddingModel` embeddings, default `text-embedding-3-large`) and a MongoDB text-search fallback. Works on any MongoDB (no Atlas Search needed). Field names are **lower camelCase**.

**Base URL**: `/KB` - all routes **Server** auth. Errors are `{ "Status": "Error", "Error": "..." }` with HTTP 400 (validation), 404 (unknown KB/document) or 500.

| Method | Route | Body / Form | Response |
|--------|-------|-------------|----------|
| GET | `/KB` | - | `{ "Status": "Success", "data": [kb, ...] }` |
| POST | `/KB` | `{ "kbId": "wiki", "name": "Wiki", "description": "", "shorterAnswers": false, "extractModel": "" }` (`kbId` and `name` required) | `{ "Status": "Success", "data": kb }` |
| GET | `/KB/:kbId` | - | `{ "Status": "Success", "data": kb }` |
| PUT | `/KB/:kbId` | `{ "name"?, "description"?, "shorterAnswers"?, "extractModel"? }` | `{ "Status": "Success" }` |
| DELETE | `/KB/:kbId` | - | `{ "Status": "Success" }` |
| GET | `/KB/:kbId/documents` | - | `{ "Status": "Success", "data": [document, ...] }` |
| POST | `/KB/:kbId/documents` | multipart form: `file` (required, max 50 MB), `name`, `contextHint` | `{ "Status": "Success", "data": result, "splitInfo": { charCount, needsSplit, recommendSplit } }` |
| POST | `/KB/:kbId/documents/text` | `{ "name": "Rules", "content": "No KOS", "contextHint": "Server Rules", "fileType": "txt" }` (`name`, `content` required) | `{ "Status": "Success", "data": result }` |
| GET | `/KB/:kbId/documents/:documentId` | - | document with content |
| PUT | `/KB/:kbId/documents/:documentId` | `{ "name"?, "content"?, "contextHint"? }` | `{ "Status": "Success", "data": result }` (embeddings regenerated when content changed) |
| DELETE | `/KB/:kbId/documents/:documentId` | - | `{ "Status": "Success" }` |
| POST | `/KB/:kbId/regenerate-embeddings` | - | `{ "Status": "Success", "processed", "failed", "total" }` - re-embeds documents missing embeddings or embedded with another model |
| POST | `/KB/:kbId/search` | `{ "query": "rules", "limit": 5, "useShorterAnswers": true }` (`query` required) | `{ "Status": "Success", "data": { "results": [...], "extractedContent"?, "shorterAnswers"? } }` |

- Uploads: `.txt`, `.md`, `.json`, `.xml`, `.pdf`, `.docx`. Legacy `.doc` is rejected (save as `.docx`).
- Documents over 8000 characters are split into overlapping chunks (6000 recommended, 500 overlap).
- `extractModel` empty = the service default (`gpt-5-mini` on OpenAI, `DefaultModel` on a compatible provider).
- Changing `OpenAIApi.EmbeddingModel` makes old embeddings unusable until regenerated; chunks embedded with another model are ignored by search until then.

See the [KB Manager UI](24_KB_Manager_UI.md) and the [modding reference](../moddingRef/UniversalFramework_AIChat_KnowledgeBase.md).

---

## Text-to-Speech (TTS) Endpoints

Generate audio from text with OpenAI `gpt-4o-mini-tts` (requires real OpenAI and FFmpeg). Generation is asynchronous: create a job, poll its status, download the clip.

**Base URL**: `/TTS`

**Rate Limits**: `/Generate` uses `RequestLimitTTS` (default 15 per 10 s per IP) plus **10 per minute per player token**; `/Status` and `/Download` are unthrottled beyond the global `RequestLimit`.

### POST /TTS/Generate/:VoiceID
**Auth**: Player or Server (the mod generates and plays TTS on the client, so player tokens are accepted by design)
**URL Param**: `VoiceID` - an OpenAI voice: `alloy`, `ash`, `ballad`, `coral`, `echo`, `fable`, `onyx`, `nova`, `sage`, `shimmer`, `verse` (not validated by the service; an unknown voice fails the job)
**Body**:
```json
{
  "Message": "Hello Survivor",
  "Instructions": "Speak in a cheerful tone.",
  "StaticNoise": 0.2,
  "Visual": "waveform"
}
```
`Message` (max 2000 chars from a player token, 4096 from a server key) and `Instructions` (max 1000 chars) must be strings (400 otherwise; over-length is 200 `{ "Status": "Error" }`). Players get 10 generations per minute on top of `RequestLimitTTS`. `StaticNoise` 0-1 mixes radio static; `Visual` is `waveform`/`line` (default) or `none`.
**Response**: `{ "TTSId": "<job id>" }`

### POST /TTS/Status/:TTSId
**Auth**: Player or Server
**Response**: `{ "Status": "Pending" | "Success" | "Error" | "NotFound" }`. A job still `Pending` after 10 minutes is reported as `Error`.

### POST /TTS/Download/:TTSId
**Auth**: Player or Server
**Response**: plain text body - the **base64-encoded MP4** when the job succeeded, otherwise the literal job status (`Pending`, `Error`, `NotFound`).

Clips are cached under `audioCache/` by text+voice hash for 7 days after their last use; identical concurrent requests share one OpenAI call. Jobs expire from the database after 24 hours.

---

## Image Endpoints

DDS conversion for in-game textures (texconv on Windows, ImageMagick on Linux). There is no image generation.

**Base URL**: `/Images`

**Rate Limit**: `RequestLimitImages` (default 30 per 10 s)

### POST /Images/Download
Download an image URL and return it as a DDS texture.

**Auth**: Server
**Body**: `{ "ImageURL": "https://.../image.png" }` (400 when missing; 25 MB and 60 s download cap)
**Response**: plain text body with the **base64-encoded DDS**; HTTP 500 `{ "error": "..." }` when the download or conversion fails (e.g. no converter installed).

### POST /Images/Discord/:GUID
Get a player's Discord avatar as a DDS texture. `own` resolves to the calling player token's GUID.

**Auth**: Player or Server
**Body**: none
**Response**: plain text body with the base64-encoded DDS; HTTP 404 `NotFound` when the player has no linked Discord account or no avatar; HTTP 500 `Error` on conversion failure. Stale avatar URLs are refreshed from Discord automatically.

---

## Configuration

In `config.json` (see [Service Configuration](02_ServiceConfiguration.md#openai-integration)):

```json
{
  "OpenAIApi": {
    "ApiKey": "sk-...",
    "BaseURL": "",
    "DefaultModel": "",
    "EmbeddingModel": "",
    "enablePromptProtection": true,
    "RequestTimeoutSeconds": 60,
    "SkipCheck": false
  },
  "ChatRetentionDays": 0
}
```

## Tags
`operators`, `ai`, `openai`, `tts`, `images`, `knowledge-base`, `configuration`, `reference`, `doc-usage`
