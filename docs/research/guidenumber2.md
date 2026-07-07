# The Complete Guide to Preventing and Controlling Memory Leaks in DayZ Standalone Modding (2024-2026)

## TL;DR
- Enforce Script uses Automatic Reference Counting (ARC), not garbage collection: a `Managed` object dies the instant its last strong (`ref`) reference goes away, so leaks come from strong references you forgot about (static maps, singletons, uncanceled `CallLater` repeats, unremoved `ScriptInvoker` subscriptions) and from cyclic references that never hit zero.
- The REST API is the sharpest edge for Universal Framework: never put `ref` on a `RestCallback`. The engine owns the callback's lifetime while the request is pending; a second script-side strong reference is what Bohemia developer Jacob_Mango warned against on ticket T160681 ("you should not use refs on them under any circumstance" / "That's it, refing it all the time"). Reuse one `RestApi` and one `RestContext` per endpoint, keep payloads under 1 MB, and drive polling off a single completion-chained callback rather than firing new requests on a fixed timer.
- Restart scheduling (large 2025-2026 servers run 3-6 hour cycles) is mitigation, not a fix. Real detection needs the diag executable's script profiler and `logMemory` in `serverDZ.cfg`. DayZ 1.29 (PC Stable version 1.29.162510, released April 8 2026) delivered "up to 400%" server performance gains in Bohemia's internal stress tests and fixed a texture-not-freed leak, but engine leaks still exist and version-dependent behavior must be re-verified each patch.

## Key Findings

1. **Enforce Script does not garbage-collect; it reference-counts.** A `Managed` instance is freed the moment its strong-reference count reaches zero. Non-`Managed` (plain `Class`) instances in function scope are destroyed aggressively when scope ends. Leaks are almost always a strong reference you left dangling, not engine failure to collect.
2. **The single most repeated mistake is misusing `ref`.** Use exactly one strong reference per object, in the owner. Every other reference should be weak. This directly prevents both leaks (too many refs) and cyclic references (two objects ref-ing each other).
3. **REST API callbacks are engine-owned.** `restContext.GET(cb, ...)` / `POST(cb, ...)` hand the callback to the engine, which keeps it alive until `OnSuccess`/`OnError`/`OnTimeout` fires. Adding your own `ref` is the documented crash/leak cause.
4. **`GetRestContext(url)` reuses contexts by URL; `CreateRestApi()` allocates.** Create your `RestApi` once, cache your `RestContext` per endpoint, and never allocate them per request.
5. **Timers and invokers are the top server-side script leaks.** Repeating `CallLater` calls and `ScriptInvoker.Insert` subscriptions hold strong references to their target until you explicitly `Remove`/cancel. A destructor that unsubscribes is mandatory.
6. **Central Economy bloat and orphaned entities cause slow server growth** that looks like a leak but is really unbounded object count plus references held after `delete`.
7. **DayZ has real detection tooling** (`DayZDiag_x64.exe` script profiler, `logMemory`, and on Reforger a `DumpInstances` allocation dump) that most server owners never use, defaulting to restarts instead.
8. **Arma Reforger runs a newer Enfusion with better tooling and a compiler that now rejects bad `ref` usage.** Some lessons transfer to DayZ; the tooling and the 1.1 compiler enforcement do not.

## Details

### 1. Enfusion Engine Memory Fundamentals

**Automatic Reference Counting, not GC.** Per the Arma Reforger Enfusion documentation, "Enforce Script does not use Garbage Collection." It uses ARC: "Enfusion has an internal counter of strong references to objects; when this counter reaches 0, the object is released from memory." The upside is no GC stutter and predictable timing. The downside, stated explicitly: "it is open to the cyclic reference problem." This model is shared between DayZ and Reforger, so the reference-counting mental model is identical even though the class libraries differ.

**Managed vs Class.** From the DayZ Enforce Script Syntax wiki: "you can choose if your class should or shouldn't be managed, by choosing to inherit from Managed class. Simple 'C++' like classes remain an option for high performance, but less secure scripts." All game-module classes inherit from `Managed` and use "soft links" (weak references that are zeroed on destruction, never dangling). A class that inherits directly from `Class` (only in Core/GameLib modules) is manually managed. `RestCallback` is declared `class RestCallback : Managed`, so it participates in reference counting.

**The `ref` keyword.** `ref` marks a strong reference that increments the count and holds the object alive. Weak references (no keyword) just point. The critical guidance, from the community-maintained EnforceScript Pitfalls page and attributed there to Bohemia developer MarioE on the Enfusion Modders Discord: "`ref` (or `autoptr`, don't use both!) is needed for any complex non-Managed class member that should not be garbage collected until the containing instance is destroyed (and ONLY there, do not use `ref` anywhere else! E.g. not for functions or function parameters, or inside functions)." The optimal pattern from the Bohemia wiki: "have exactly one strong reference per object, placed in 'owner' object who creates it."

Correct:
```c
class MyManager
{
    ref map<string, ref PlayerRecord> m_Records = new map<string, ref PlayerRecord>;
    map<string, ref PlayerRecord> GetRecords() { return m_Records; }  // weak return, no ref
}
```
Wrong (refs in method declaration, in locals, on parameters):
```c
class MyManager
{
    ref TIntArray Build(ref TIntArray input)          // BAD: ref on return type and param
    {
        ref TIntArray a = new ref TIntArray();        // BAD: ref on local + double new ref
        return a;
    }
}
```

**`autoptr`.** `autoptr` before a local object variable makes the compiler destroy the object when scope ends. It is for scoped ownership; do not combine it with `ref` on the same member. Dynamic arrays and maps are objects and must be owned by `ref`/`autoptr` or they leak/are collected wrongly.

**`delete` behavior.** The Pitfalls page is blunt and correct: "There is no need to use the `delete` keyword, ever. All instances, Managed or not, will be garbage collected when the reference count reaches zero. Using `delete` on an object that is still used can segfault." `delete` frees immediately, ignoring the reference count, and sets all references (weak and strong) to NULL. Reserve it for cases where you must break a reference cycle or force teardown of something the engine won't collect. For native-backed game objects (entities), use the proper API (`GetGame().ObjectDelete()`), not raw `delete`.

**Cyclic references and how to break them.** From the Reforger ARC documentation, the canonical trap:
```c
class Parent { ref Child m_Child; }   // strong down
class Child  { Parent m_Parent; }     // WEAK up (no ref) - correct
```
If both sides used `ref`, neither count ever reaches zero and both leak forever. The rule: ownership is one-directional. The owner holds `ref` (strong, downward); the child holds a plain weak back-pointer (upward). If you genuinely need bidirectional strong links, you must manually null one side in a cleanup/`OnMissionFinish` hook or explicitly `delete`.

**Detecting Enforce leaks.** Add prints to destructors (`void ~MyClass() { Print("~MyClass"); }`). If the destructor never fires when you expect the object gone, something still holds a strong reference. This is the cheapest, most reliable script-side leak detector in DayZ.

### 2. Server-Side Memory Leaks

**Timers: `CallLater` repeats.** `GetGame().GetCallQueue(CALL_CATEGORY_GAMEPLAY).CallLater(fn, delay, true)` schedules a repeating call and holds a reference to the target. It runs until you remove it. Always pair it:
```c
GetGame().GetCallQueue(CALL_CATEGORY_GAMEPLAY).CallLater(this.Poll, 5000, true);
// later, in cleanup / OnMissionFinish / destructor:
GetGame().GetCallQueue(CALL_CATEGORY_GAMEPLAY).Remove(this.Poll);
```
Historically relevant for long-uptime servers: feedback ticket T156746 (filed by user tjensen on Feb 13 2021) documented that `ScriptCallQueue.CallLater` on the server "stops calling function at correct interval after ~4.5 hours." That specific bug was fixed in DayZ PC Experimental 1.20 (Jan 19 2023): "Fixed: ScriptCallQueue stopped working correctly after 4-5 hours of uptime (T156746, T151279)." Before the fix, the workaround was the `Timer` class; commenter Liven on the ticket noted "The bug does not affect Timer. I'm switching all my CallLaters to Timers until the bug will be fixed," though other commenters flagged `Timer` as more resource-consuming. On a modern build the drift bug is gone, but the design lesson stands: for a high-frequency polling mod, prefer completion-chained scheduling (schedule the next poll from inside the callback) over a fixed repeating timer; that sidesteps queue growth and keeps at most one in-flight operation per chain.

**ScriptInvoker subscriptions.** `ScriptInvoker.Insert(method)` holds a reference to the subscriber. If the subscriber dies without calling `Remove`, you leak. The Reforger ScriptInvoker documentation shows the mandatory pattern, and it applies to DayZ's `ScriptInvoker` too:
```c
class Subscriber
{
    protected EventHolder m_Holder;   // weak
    void Subscribe(EventHolder h) { h.GetOnChanged().Insert(OnChanged); m_Holder = h; }
    void Unsubscribe() { if (m_Holder) m_Holder.GetOnChanged().Remove(OnChanged); m_Holder = null; }
    void ~Subscriber() { Unsubscribe(); }   // unsubscribe in destructor
}
```
Best practice from the same doc: do not expose the invoker member directly, lazy-create it on first request ("initialised on request, this allows saving RAM as ScriptInvokers are not small objects"), and never leave a subscription without a matching removal.

**Static / singleton containers growing unbounded.** Static arrays and maps live for the whole process. A per-player record map that never removes disconnected players, a log buffer that only appends, or a cache that never evicts will grow until OOM. `array.Clear()` resets count but, per the Enforce essentials docs, "the underlying memory of the array is not freed", so for large transient buffers, drop the reference and reallocate rather than repeatedly clearing and refilling one giant array. Every static collection needs an eviction/removal path tied to the relevant lifecycle event (player disconnect, entity deletion, mission end).

**Entity references held after deletion.** Holding a strong `ref` to an `EntityAI` after it is deleted from the world keeps a zombie object. Use weak references to entities and null-check before use (soft links are auto-nulled on destruction, so a weak reference is safe). Never store entities in a `ref array<EntityAI>` that outlives them.

**Central Economy (CE) bloat.** Server memory grows over uptime largely from object count: loot, corpses, ruined items, and orphaned dynamic-event objects accumulate. This is not a script leak per se but manifests identically. Manage it with CE limits (`nominal`/`min` in types.xml, `Globals.xml` item/zombie/animal caps), `count_in_hoarder="0"` on stored items so caches don't choke spawns, and cleanup of dead bodies/ruined items. Note the classic red herring: the "delete storage_1 folder fixes my memory leak" advice all over Steam is about corrupted persistence causing runaway load-time allocation, not a script leak. A mod-driven server should never rely on wiping storage to control memory.

**Restarts as mitigation.** Community hosting guidance in 2025-2026 converges on scheduled restarts every 3-6 hours (heavier modded servers toward 3-4 hours, near-vanilla toward 6). Mod author Liven advises directly (in a Steam PvZmoD discussion): "even with no mods, after about 4h30 the «CallLater» functions do not work properly anymore... lower your server restart to a maximum of 4h (I advise 3h to be sure not having problems)." Treat this as a pragmatic backstop, not a substitute for fixing leaks in your own code, and note that the underlying CallLater interval bug that motivated aggressive restarts was itself fixed in 1.20.

**Monitoring server memory.** Enable in `serverDZ.cfg`: `logMemory = 300;` (logs server memory usage every 300 s; requires the `-doLogs` launch parameter). Also `logAverageFps = 300;` to correlate memory growth with FPS decay. Watch the RPT/profile logs for steadily climbing memory. External: monitor the process RSS with Windows Performance Monitor or Linux `ps`/`smem`/cgroup stats; on systemd or containers, set a `MemoryMax`/memory limit with alerting a bit under it so you restart before OOM rather than after a crash.

**Known engine leaks, recent era.** Community Framework issue #184 (opened March 6 2025 on Arkensor/DayZ-CommunityFramework) documented "Random server crashes occurring due to ScriptSerializer reading permissions issue in Community Framework (CF) module, accompanied by memory usage doubling over time," with the error "ScriptSerializer reading not allowed! Class: 'CF_ModStorageModule' Function: 'Read'." CF maintainer lava76 noted it "was fixed with the last DayZ update on 2025-03-18" and linked engine crash ticket T189290. CF release 1.5.5 (DayZ 1.27 compatibility) lists "Fixed memory leak in ConfigClass." The JSON write-corruption bug T180210 (Linux 1.24, JSON files not cleared before writing) caused crashes in mods writing JSON frequently. DayZ 1.29 (PC Stable 1.29.162510, April 8 2026) fixed "Textures were not being freed after they were used" and "Possible crashes/uninitialized memory writing with magazines and ammo piles," and Bohemia reported "up to 400%" server performance improvement in internal stress tests. Version-dependent: re-verify every one of these against your running build, since fixes and regressions move between experimental and stable frequently.

### 3. Client-Side Memory Leaks

**Widget lifecycle.** Widgets are engine objects. The two teardown paths behave differently:
- `widget.Unlink()` removes the widget from its parent and destroys it and its children. This is the normal way to remove a specific child.
- Setting the owning `ref` Widget member to `null` releases your strong reference; if it was the last one, the widget is destroyed.
Never keep a widget alive with a stray `ref` after its menu closes. For a `ScriptedWidgetEventHandler`, the handler is attached to a widget; when the widget goes, the handler should go too, provided you did not separately hold it with a `ref` elsewhere. Standard pattern: own the root widget with one `ref` in the menu class, create children under it, and let `Unlink()` or destruction of the root cascade.

**Menus and layouts.** Instantiating a `.layout` repeatedly (for example, recreating a HUD element every frame or every update instead of creating once and calling `Show`/`Hide`) is a common client leak and FPS killer. Create layout-backed widgets once, cache the reference, toggle visibility. Destroy menus through `UIManager` rather than dropping references and hoping.

**Particles.** Use `SEffectManager` and let it own lifecycle. To play and forget, use `SEffectManager.PlayInWorld`/`PlayOnObject`; to stop and free, use `SEffectManager.DestroyEffect(effect)` (call this from a pointer) or `SEffectManager.Stop(effect_id)`. The effect exposes "auto clean up when it stops" (`SetAutodestroy(true)`); when set, the effect unregisters and frees itself on stop. Do not call an effect's destructor directly. A `Particle`/`ParticleSource` you created manually and stored must be explicitly stopped and released, or it leaks on the client for the session.

**Sound objects.** `EffectSound` follows the same manager model. `SEffectManager.PlaySound*` returns an `EffectSound`; free it with `SEffectManager.DestroyEffect`. Looping sounds (`loop=true`) especially must be stopped, or the sound object and its emitter persist. Item code in vanilla does exactly this, e.g. `SEffectManager.DestroyEffect(m_LockingSound);`.

**Textures/materials and 3D objects.** Client-spawned objects (preview items, attachment previews, deployment ghosts) are entities; delete them through the proper object API when the preview ends. The 1.29 fix for textures "not being freed after they were used" confirms texture retention was a real engine-level issue through the 1.28 era; if you swap materials/textures at runtime, verify they are released on your target build.

### 4. REST API (Critical Section for Universal Framework)

This is the highest-risk area and the one most likely to be silently leaking in a heavy web-integration mod.

**The object model (from `restapi.c`, current through build 1.29):**
```c
enum ERestResultState
{
    EREST_EMPTY,        // not initialized
    EREST_PENDING,      // awaiting processing
    EREST_FEEDING,      // awaiting incoming data
    EREST_SUCCESS,      // ready, awaiting data processing (no longer blocking queue)
    EREST_PROCESSED,    // finished, will be removed ASAP
    EREST_ERROR,        // (state >= EREST_ERROR) == error
    EREST_ERROR_CLIENTERROR,
    EREST_ERROR_SERVERERROR,
    EREST_ERROR_APPERROR,
    EREST_ERROR_TIMEOUT,
    EREST_ERROR_NOTIMPLEMENTED,
    EREST_ERROR_UNKNOWN,
};

enum ERestOption
{
    ERESTOPTION_UNKNOWN,
    ERESTOPTION_READOPERATION,  // read timeout, default 10s
    ERESTOPTION_CONNECTION,     // connection timeout, default 10s
    // timeout limit is 3..120 seconds, cannot exceed
};

class RestCallback : Managed
{
    void OnError(int errorCode);
    void OnTimeout();
    void OnSuccess(string data, int dataSize);
    void OnFileCreated(string fileName, int dataSize);
};

class RestContext
{
    private void RestContext() {}
    private void ~RestContext() {}
    proto native int    GET(RestCallback cb, string request);
    proto native string GET_now(string request);                     // BLOCKING
    proto native int    FILE(RestCallback cb, string request, string filename);
    proto native int    FILE_now(string request, string filename);   // BLOCKING
    proto native int    POST(RestCallback cb, string request, string data);
    proto native string POST_now(string request, string data);       // BLOCKING
    proto native void   reset();                                     // clear pending requests + buffers
    proto native void   SetHeader(string value);                     // sets Content-Type only
};

class RestApi
{
    private void RestApi() {}
    private void ~RestApi() {}
    proto native RestContext GetRestContext(string serverURL);       // "get new or existing context"
    proto native int  GetContextCount();                             // count of registered contexts
    proto native void EnableDebug(bool bEnable);
    proto native void DebugList();                                   // list active contexts + pending requests
    proto native void SetOption(int option, int value);
};

proto native RestApi CreateRestApi();
proto native void    DestroyRestApi();
proto native RestApi GetRestApi();
```

**The cardinal rule: never `ref` a `RestCallback`.** On feedback ticket T160681 ("DayZ Linux - Curl crashes server"), Bohemia developer Jacob_Mango diagnosed a server crash as: "It pretty much sounds like you ref'd the RestCallback instance somewhere... you should not use refs on them under any circumstance," and elsewhere on the ticket summarized the root cause as "That's it, refing it all the time." Earlier in the same thread the crash was characterized as "a generic memory allocation crash. Not related to web requests itself." The mechanism: when you call `GET`/`POST`/`FILE`, the engine takes ownership of the callback and keeps it alive for the duration of the pending async request, then releases it after `OnSuccess`/`OnError`/`OnTimeout`. The Reforger REST API documentation (same Enfusion system) states it directly: "The scripter is responsible for the callback object's lifetime" and "Once the request happens (asynchronously) the callback methods are called to process the received result." Combined with Enforce's "exactly one strong reference per object" rule, a script-side `ref` on top of the engine's internal reference creates conflicting ownership: either a double-free crash or a leak. This is corroborated by real mod code: CFTools GameLabs passes callbacks as bare allocations (`this.restContext.POST(new _Callback_RegisterAsync(), ...)`, local variables, never a stored member `ref`), and the DaemonForge Universal API changelog explicitly lists "Re-Working all refs to minimize memory leaks."

Correct callback usage (no ref, engine owns it):
```c
class UF_PollCallback : RestCallback
{
    override void OnSuccess(string data, int dataSize)
    {
        // parse, dispatch, then schedule the NEXT poll from here (completion chaining)
        UF_WebService.GetInstance().OnPollComplete(data, dataSize);
    }
    override void OnError(int errorCode)   { UF_WebService.GetInstance().OnPollError(errorCode); }
    override void OnTimeout()              { UF_WebService.GetInstance().OnPollTimeout(); }
}
```

**Context and API reuse.** `GetRestContext(url)` returns "new or existing context" for that URL, so calling it repeatedly with the same URL does not leak contexts, but you should still cache it. Create the `RestApi` once and store it; do not call `CreateRestApi()` per request (that allocates, and its pair `DestroyRestApi()` must be called to free). The reference pattern, matching CFTools GameLabs production code:
```c
class UF_WebService
{
    private static ref UF_WebService s_Instance;
    private RestApi     m_RestApi;      // no ref: engine-owned handle
    private RestContext m_Context;      // no ref: engine-owned, retrieved by URL
    private ref JsonSerializer m_Json = new JsonSerializer();  // your object, you own it
    private string m_BaseUrl = "https://api.example.com/dz";
    private bool   m_Active;

    void UF_WebService()
    {
        m_RestApi  = CreateRestApi();
        m_Context  = m_RestApi.GetRestContext(m_BaseUrl);
        m_RestApi.EnableDebug(false);
    }

    static UF_WebService GetInstance()
    {
        if (!s_Instance) s_Instance = new UF_WebService();
        return s_Instance;
    }

    void Poll(string payloadJson)
    {
        if (!m_Active) return;
        m_Context.SetHeader("application/json");
        m_Context.POST(new UF_PollCallback(), "/v1/server/poll", payloadJson);  // fresh callback, no ref
    }

    void OnPollComplete(string data, int dataSize) { /* ...; schedule next poll */ }
}
```

**High-frequency polling without accumulation.** The engine maintains an internal request queue (the `ERestResultState` states: `EREST_PENDING` → `EREST_FEEDING` → `EREST_SUCCESS`/error → `EREST_PROCESSED` "removed ASAP"). A request in flight blocks queue processing until it resolves. If you fire requests on a fixed `CallLater(..., true)` timer and the remote endpoint is slow or timing out (default 10s connect + 10s read, tunable 3-120s via `SetOption`), requests can pile up in `PENDING`/`FEEDING` faster than they drain. The fix is completion chaining: never schedule the next request on a fixed interval; schedule it from inside `OnSuccess`/`OnError`/`OnTimeout` of the previous one. That guarantees at most one in-flight request per chain and bounds callback allocation. If you must batch multiple concurrent calls, cap concurrency yourself and use `GetContextCount()`/`DebugList()` to watch active contexts and pending requests. `RestContext.reset()` clears all pending requests and buffers if you need to flush a backed-up queue (for example, on shutdown or when disabling the integration).

**JSON serialization behavior.** `JsonFileLoader<T>` and `JsonSerializer` hold a static serializer and build the full document in memory. Ticket T139337 documented that loading a class whose member is a `map` via `JsonFileLoader<WholeClass>` fails where loading the map type directly works, so for large payloads deserialize into the narrowest concrete type, not a big wrapper class. Ticket T180210 (Linux 1.24) documented JSON write corruption where the output buffer "is not cleared before writing," producing syntactically broken or wrong-data files under frequent writes; the `WriteToString()` buffer also historically appended a stray null terminator. Practical rules for Universal Framework: keep individual JSON payloads well under the 1 MB REST limit; deserialize server responses into small typed classes; and if you persist anything to disk as JSON on a busy server, verify your DayZ build is past the T180210 fix or add integrity checks.

**String handling with large responses.** `OnSuccess(string data, int dataSize)` hands you the full response as one string. Two constraints: `Print()` truncates at 1024 bytes ("Print() will not output string longer than 1024b, check your dataSize"), so never rely on `Print(data)` to inspect large responses; check `dataSize` and log to file in chunks. And Enforce string concatenation allocates a new string each time (strings behave as immutable values for concatenation), so building large request bodies with repeated `+=` in a loop is O(n^2) in allocations. Build request payloads with `JsonSerializer` or accumulate into an `array<string>` and join once, rather than concatenating incrementally.

**Timeouts and failed requests.** On timeout or error the engine still calls your `OnTimeout`/`OnError` and then releases the callback, so a failed request does not leak the callback as long as you did not `ref` it. But your own state can leak: if you stashed per-request context (a pending-operations map keyed by request ID, a "waiting" flag, a temporary payload object) you must clean it up in `OnError`/`OnTimeout`, not only in `OnSuccess`. The CFTools pattern disables the whole API integration on auth error/timeout (`GetGameLabs().GetApi().Disable();`) so no further requests are queued against a dead endpoint, a good defensive default.

**Workarounds and alternatives if REST is too leaky for your call rate.**
- Completion-chain all polling (above). This is the single highest-impact change.
- Batch: coalesce many small operations into one POST body per interval rather than one request per operation.
- Reduce frequency and payload: poll less often, request only changed fields, and have the backend return deltas, not full state.
- Move blocking work off the hot path: `GET_now`/`POST_now` are thread-blocking and will stall the server tick; never use the `_now` variants in gameplay code, only in init or truly synchronous setup.
- Consider a native extension for very high call rates. DayZ removed `callExtension`, and community reimplementations (for example the "Infinity" library) exist but are unofficial, unsigned, and carry their own small per-call leaks by the author's own account; treat as last resort.

### 5. Arma Reforger / Enfusion Comparison (SEPARATE SECTION, applies to Reforger unless stated)

Reforger runs a newer Enfusion build than DayZ. The reference-counting model is the same, but tooling, compiler strictness, and some APIs differ. Mark all of the following as Reforger-specific unless it says "transfers to DayZ."

**Reforger tightened `ref` at the compiler level (does NOT transfer to DayZ).** The Reforger 1.1 scripting update: "The Enforce Script Compiler now throws errors on incorrect usage of the ref keyword. Incorrect usage of the ref keyword can produce memory leaks and unspecified behavior across the entire enforce script VM, which can affect not only your mod but also other mods and the game itself." Reforger also clarified the default: "Except for the GameLib and Core script modules, all classes, unless specifically inheriting from Class, are implicitly inheriting from Managed." DayZ's compiler does not enforce this, so in DayZ you carry the discipline yourself.

**REST API is essentially the same system (transfers conceptually to DayZ).** Reforger uses `GetGame().GetRestApi().GetContext(url)` and the same `RestCallback` with `OnSuccess`/`OnError`/`OnTimeout`. Same constraints: "Data size accepted by the API has to be below 1 MB," "There is no support for custom headers," "There is limited printout," GET and POST only. Critically, the lifetime rule is identical and stated more clearly in the Reforger docs: "The scripter is responsible for the callback object's lifetime." The Reforger docs' own example stores the callback in a single member `ref` and reuses it, which is safe in Reforger; in DayZ the T160681 guidance is stricter (no ref at all), so follow the DayZ rule for DayZ.

**Reforger has real memory/profiling tooling that DayZ largely lacks.** Reforger Script Profiling: "Enable the in-game profiler from the Diag Menu > Statistics > Script Profiler." And allocation dumping: "Run the game with the `-checkInstance` startup parameter" then call `DumpInstances(true)` from script to output "memory allocations in the logs to the CSV format." The Workbench performance profiler shows which scripts consume resources. Reforger even ships a scripted `ForceGarbageCollect` (clears dead entities immediately). DayZ's diag executable has a script profiler too (below) but the allocation-dump ergonomics and Workbench integration are more mature on Reforger.

**Lessons that transfer to DayZ:** the one-strong-reference rule, unsubscribe-in-destructor for `ScriptInvoker`, lazy-create invokers to save RAM, weak back-pointers to break cycles, and the REST callback lifetime model. **Lessons that do NOT transfer:** compiler-enforced ref checking, `DumpInstances`/`-checkInstance`, Reforger Workbench profiler specifics, `ForceGarbageCollect`, and any Reforger class-library specifics (SCR_ prefixed classes, component model). Do not assume a Reforger API exists in DayZ.

### 6. Detection, Profiling, and Monitoring

**DayZ diag executable.** `DayZDiag_x64.exe` (client, or with `-server`) exposes the Diag Menu (open with Win+Alt in a viewport) with an on-screen Script Profiler under Statistics. Launch with `-profile` to start profiling at boot. The `EnProfiler` script API configures profiling flags/modules but "The EnProfiler API and the script profiler itself are only available on the diagnostic game executable." The profiler can show per-class instance counts, which is how you spot a class whose instance count only ever climbs, the signature of a leak.

**Server config logging (production, non-diag).** In `serverDZ.cfg`:
```
logMemory = 300;      // log server memory every 300s (requires -doLogs)
logAverageFps = 300;  // log average FPS every 300s
```
Correlate: memory trending up while FPS trends down over a restart cycle strongly implies accumulation. The `cliz` server launcher exposes `-F/--freeze-check` to "stop the server when frozen for more than 5 min and create a dump file," useful for catching the crash that follows an OOM.

**Instrument your own mod.** Destructor prints (Section 1). Add a lightweight self-report: a `CallLater` every N minutes that logs `GetContextCount()`, your pending-operations map size, your player-record map size, and any static cache counts. If any climbs monotonically across an hour, you have your leak localized to that structure.

**External monitoring.** On Windows, Performance Monitor on the `DayZServer_x64.exe` working set; on Linux, `ps`/`smem`/`/proc/<pid>/status` or cgroup `memory.current`. In containers/systemd, set `MemoryMax` (or `--memory`) a bit below physical and alert at, say, 85%, so you restart on threshold rather than crash on OOM. Community dashboards (ASMX DayZ Server Monitor, or Prometheus + Grafana scraping process metrics) are used by larger 2025-2026 operators to graph memory trend and FPS together.

**Community tooling.** Community Framework (CF) is used by nearly every script mod and provides lifecycle-friendly structures (its module system, RPC manager) but has itself shipped memory fixes (issue #184, release 1.5.5's ConfigClass leak fix), so keep CF current. CF's own logging (`CF_Log`, `CF_Trace`) helps instrument. For lifecycle management, prefer CF modules with clear init/cleanup over ad-hoc statics.

### 7. Practical Mitigation and Architecture Patterns

**Object pooling.** For frequently created/destroyed objects (per-request payload wrappers, transient parameter objects), pool them: keep a `ref array<ref T>` free-list, hand out and reset instead of `new`/free each time. This reduces allocation churn and the associated fragmentation on long-uptime servers.
```c
class UF_PayloadPool
{
    private ref array<ref UF_Payload> m_Free = new array<ref UF_Payload>;
    UF_Payload Acquire()
    {
        if (m_Free.Count()) { UF_Payload p = m_Free[m_Free.Count()-1]; m_Free.Remove(m_Free.Count()-1); p.Reset(); return p; }
        return new UF_Payload();
    }
    void Release(UF_Payload p) { m_Free.Insert(p); }
}
```
Note pooling keeps objects alive by design; size the pool and do not let it grow without bound.

**Singleton/manager design with cleanup hooks.** Give every manager an explicit teardown tied to a real lifecycle event. On the server mission class, override `OnMissionFinish` (or the appropriate mission-end hook) to: remove all your `CallLater` registrations, unsubscribe all `ScriptInvoker`s, clear static maps, and null your singleton so it is recreated cleanly on next mission. Do not rely on process exit to "clean up"; a mission reload without process restart will leak everything you left registered.

**Restart schedule as a layer.** Keep 3-6 hour restarts as a safety net with 10-minute warnings, but treat any need for sub-3-hour restarts as a bug to hunt with the profiler, not a config to tune.

**Defensive coding checklist for DayZ mod developers:**
- One strong `ref` per object, in the owner; everything else weak.
- Never `ref` a `RestCallback`; let the engine own it.
- Reuse one `RestApi` and cache one `RestContext` per endpoint; never per-request `CreateRestApi()`.
- Completion-chain polling; never fixed-interval `CallLater` for REST.
- Every `CallLater(..., repeat=true)` has a matching `Remove`.
- Every `ScriptInvoker.Insert` has a matching `Remove`, in a destructor.
- Every static collection has an eviction path tied to disconnect/deletion/mission-end.
- Clean up per-request state in `OnError`/`OnTimeout`, not just `OnSuccess`.
- Weak references to entities; null-check before use; never `ref` a deleted entity.
- Free particles/sounds via `SEffectManager.DestroyEffect`; own widgets with one `ref`, tear down with `Unlink()`.
- Keep JSON payloads under 1 MB; deserialize into narrow typed classes; build large strings via serializer/array-join, not `+=`.
- Add destructor prints and a periodic self-report of container sizes during development.
- Re-verify engine leak status (texture free, CF, JSON, CallLater drift) against each new DayZ build; do not assume last patch's behavior holds.

## Recommendations

**Stage 1, immediate (audit Universal Framework's REST layer):** Grep the codebase for `ref` on any `RestCallback` subclass or on any variable that holds one; remove all of them. Confirm exactly one `RestApi` is created (via `CreateRestApi()` once) and that `RestContext`s are fetched by URL and cached, not created per request. This is the highest-probability existing leak/crash source in a REST-heavy mod and directly matches the T160681 diagnosis by Jacob_Mango.

**Stage 2, convert polling to completion chaining:** Replace any `CallLater(pollFn, interval, repeat=true)` that issues REST calls with a self-rescheduling chain driven from `OnSuccess`/`OnError`/`OnTimeout`. Add `SetOption` timeouts (start at the 10s defaults, lower only if your backend is reliably fast). Instrument with `GetContextCount()` logged every few minutes. Benchmark: on a busy server, active context count and in-flight request count should stay flat; if `GetContextCount()` climbs, you still have an accumulation path.

**Stage 3, instrument and measure before touching anything else:** Run `DayZDiag_x64.exe -server -profile` on a staging box under synthetic load and watch per-class instance counts in the Script Profiler for your mod's classes across 60+ minutes. Enable `logMemory = 300` on production. Establish the real memory-growth rate per hour. Only classes whose instance count grows monotonically are leaks; fix those first.

**Stage 4, harden lifecycle:** Add `OnMissionFinish` teardown to every manager (remove timers, unsubscribe invokers, clear statics, null singletons). Add unsubscribe-in-destructor to every `ScriptInvoker` subscriber. Add eviction to every static map on player disconnect and entity deletion.

**Stage 5, set the operational backstop:** Configure 3-6 hour restarts with warnings and a container/systemd memory limit with alerting at ~85%. This catches residual engine leaks (which you cannot fix) without masking your own.

**Thresholds that change the plan:** If after Stages 1-4 memory still grows more than a few hundred MB/hour on a populated server with your mod isolated, suspect an engine leak, reproduce on vanilla+CF only, and file on feedback.bistudio.com with `logMemory` data and a diag profiler instance-count dump. If growth is flat but you still OOM at high pop, it is object-count/CE scaling, not a leak; tune CE limits and entity cleanup instead. If a new DayZ build regresses memory, pin to the prior stable for production while you re-verify, exactly as communities did around the 1.27 crash wave (T189290).

## Caveats
- **Attribution and mechanism nuance on the REST callback rule:** the "do not use refs on them under any circumstance" quote is verbatim on feedback ticket T160681, whose title is "DayZ Linux - Curl crashes server"; enrichment identified the diagnosing developer as Jacob_Mango. The separate `ref`/`autoptr` guidance on the EnforceScript Pitfalls page is attributed there to developer MarioE via the Enfusion Modders Discord (Discord content is not web-verifiable). No single Bohemia sentence states the exact "engine holds a strong internal reference, second ref causes double-free" mechanism; that is a well-supported inference combining the ref warning, the Reforger "scripter is responsible for the callback's lifetime" statement, and Enforce's one-strong-reference rule. The practical guidance (never ref a RestCallback) is firmly grounded.
- **Queue accumulation under slow endpoints is inferred** from the `ERestResultState` enum comments and the 3-120s timeout range, not from a named bug report. Completion chaining is the safe design regardless.
- **`GetRestApi()` (accessor) vs `CreateRestApi()` (allocator) distinction** is implied by naming, the paired `DestroyRestApi()`, and mod usage conventions, not by explicit Bohemia documentation. Create-once-and-cache is the verified-safe convention (CFTools GameLabs production code).
- **The CallLater ~4.5-hour interval bug (T156746) was fixed in DayZ 1.20 (Jan 2023)** and should not affect current builds; it is included for historical context because much older forum advice still references it as a reason for aggressive restarts.
- **Version dependence is pervasive.** DayZ script internals, engine leaks, and fixes change between builds; the `restapi.c` definitions here reflect builds through 1.29. Re-verify every engine-behavior claim against your exact running version.
- **Reforger vs DayZ:** treat all Section 5 tooling and compiler-enforcement claims as Reforger-only. The shared ARC model and REST concepts transfer; the APIs and diagnostics often do not.
- **Some cited hosting/performance figures are vendor or community guidance** (restart intervals; the "up to 400%" 1.29 figure is from Bohemia's own internal stress tests), not independently benchmarked; use them as directional, not guaranteed.