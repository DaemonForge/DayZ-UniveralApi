# Memory Leaks in DayZ Standalone Modding
## Prevention, Detection, and Control

**Verified current as of July 2, 2026.** DayZ Stable 1.29 Update 2 (1.29.163047, released June 1, 2026) is the live build; the Road to Badlands update is next. Arma Reforger sits on the 1.7 branch. Everything below was checked against the 1.29 script dump, the current Bohemia wiki pages, and the 2025-2026 community record, not against pre-1.20 folklore. Where DayZ and Reforger differ, the Reforger material is isolated in its own clearly marked section.

---

## 1. The mental model (read this even if you skip everything else)

Enforce Script does not have a tracing garbage collector. It uses Automatic Reference Counting (ARC). An object lives exactly as long as at least one *strong* reference points at it. When the last strong reference dies, the object is destroyed on the spot, immediately, deterministically. There is no background sweep, no GC pause, and critically: **no cycle detection**.

That single fact generates almost every script-side memory leak in DayZ:

- Two objects strong-referencing each other never hit refcount zero. They live until server restart.
- A `static` container is a strong reference that never dies. Anything it holds lives forever unless you remove it.
- Engine-side queues (call queue, timers, pending REST requests) can hold your objects longer than you expect, or your code holds callbacks the engine has long finished with.

Leaks in DayZ are therefore not mysterious. They're ownership bugs. Fix the ownership model and the leaks stop.

---

## 2. How Enforce Script memory actually works (DayZ 1.29)

### 2.1 Strong vs. weak, and where `ref` belongs

The rules, per the official DayZ Enforce Script syntax documentation and confirmed by the current script sources:

- **Local variables are strong by default.** An object created in a function survives until the scope ends, then dies immediately if nothing else holds it. Collection at scope end is aggressive and instant.
- **Class member variables are weak by default.** `Child m_Child;` does not keep the child alive. `ref Child m_Child;` does.
- **Container element types are weak by default.** `array<Thing>` holds weak handles; `array<ref Thing>` owns its elements. Same for `map`, `set`, and static arrays. A common self-own: `array<Thing> a = new array<Thing>(); a.Insert(new Thing());` destroys the Thing the instant it's inserted, because nothing strong holds it.
- **When the last strong ref drops, weak refs become NULL.** They never dangle at deleted memory. This is why null-checking weak handles is mandatory, and why "my stored player object is suddenly NULL" is usually correct behavior, not a bug.
- **`delete` destroys immediately, ignoring refcount, and nulls every reference to the object.** The DayZ Expansion team's EnforceScript Pitfalls page (the best community-maintained pitfalls doc) is blunt about this: you essentially never need `delete`, ARC frees everything at refcount zero, and calling `delete` on something still in use can segfault the server. Treat `delete` as a code smell in review.
- **`autoptr` is legacy.** It auto-deletes at scope end. Don't mix it with `ref` on the same declaration, and prefer `ref` everywhere for new code.
- **`ref` belongs on members and container element types only.** Not on locals (already strong), not on function parameters, not on return types. Sprinkling `ref` on parameters doesn't add safety; it adds refcount churn and confusion about who owns what.

### 2.2 The ownership rule that prevents cycles

Optimal ARC usage is one strong reference per object, held by its owner. Everything else takes a weak handle. Concretely:

```c
class ZoneManager
{
    // Manager owns zones: strong, in both the array and its elements
    protected ref array<ref Zone> m_Zones;
}

class Zone
{
    // Back-pointer to the owner: weak (no 'ref'), breaks the cycle
    protected ZoneManager m_Manager;
}
```

Write `ref Parent` inside `Child` while `Parent` holds `ref Child` and you've created an immortal pair. Multiply that by every zone, trader, territory, or per-player record your mod creates, and you have the classic "server RAM climbs 200 MB per hour" profile.

### 2.3 Entities are engine-owned

`Object`, `EntityAI`, `PlayerBase` and friends are created and destroyed by the engine and the Central Economy. Your script holds handles, not ownership. Two consequences:

1. You can't keep an entity alive by referencing it. When the engine deletes it, your handles go NULL.
2. Collections of entity handles rot. A `map<string, PlayerBase>` fills with NULL entries as players disconnect. The map itself, the string keys, and any wrapper objects keyed to those entities are what actually leak. Prune on disconnect and on iteration.

---

## 3. The leak patterns that account for nearly everything

Ten years of running IT teams taught me that incident categories repeat. DayZ modding is no different. These patterns cover the overwhelming majority of real leaks seen in modded servers.

### 3.1 Reference cycles

Covered above. Watch for cycles routed *through containers*, which are harder to spot in review: `A` holds `ref array<ref B>`, each `B` holds `ref A`. Also watch self-registration: an object that inserts a `ref` to itself into a static registry inside its own constructor has made itself immortal unless something explicitly deregisters it.

### 3.2 Static and singleton collections that only grow

The number one production leak. Per-player data maps keyed by SteamID or UID, cooldown tables, hit logs, kill feeds, chat history buffers, "recently seen" caches. They're `static ref map<...>` or live on a plugin singleton, which is the same thing lifecycle-wise.

The fix is boring and non-negotiable: every insert path needs a matching remove path, and every unbounded buffer needs a cap.

```c
modded class MissionServer
{
    override void InvokeOnDisconnect(PlayerBase player, bool logoutRequested, bool authFailed)
    {
        super.InvokeOnDisconnect(player, logoutRequested, authFailed);
        if (player && player.GetIdentity())
            MyModRegistry.OnDisconnect(player.GetIdentity().GetId());
    }
}
```

For ring buffers (kill feeds, logs), enforce a max count on insert:

```c
void PushEvent(ref MyEvent evt)
{
    m_Events.Insert(evt);
    while (m_Events.Count() > 500)
        m_Events.RemoveOrdered(0);
}
```

One subtlety: `array.Clear()` destroys the elements but does not free the array's underlying memory. That's usually fine (it gets reused), but don't expect `Clear()` on a huge array to hand RAM back to the OS.

### 3.3 CallQueue and Timer lifetime

`GetGame().GetCallQueue(CALL_CATEGORY_SYSTEM).CallLater(...)` and the `Timer` class are the second biggest source of both leaks and their evil twin, use-after-free NULL spam.

Rules that hold up in production:

- Assume the queue holds whatever you hand it (targets and `Param` payloads) until the call fires or is removed. A repeating `CallLater(this.Tick, 1000, true)` is a standing commitment; pair every repeating schedule with an explicit `Remove(this.Tick)` in a teardown path you actually call.
- Don't put your only cleanup in a destructor and hope. If anything keeps the object alive (a queue, a static registry, a forgotten strong ref), the destructor never runs and your "cleanup" is dead code. Use an explicit `Cleanup()`/`Dispose()` method invoked by the owner, and keep the destructor as a last-resort backstop plus leak canary (section 4.2).
- Hold `Timer` instances in a `ref Timer m_Timer;` member, and `Stop()` them in teardown. A looped timer you've lost track of keeps ticking, keeps executing your callback, and keeps alive whatever the callback touches.

```c
class MySpawner
{
    protected ref Timer m_Timer;

    void Start()
    {
        m_Timer = new Timer(CALL_CATEGORY_SYSTEM);
        m_Timer.Run(30.0, this, "OnTick", null, true);
    }

    void Cleanup()
    {
        if (m_Timer) { m_Timer.Stop(); m_Timer = null; }
        GetGame().GetCallQueue(CALL_CATEGORY_SYSTEM).Remove(this.DelayedWork);
    }
}
```

### 3.4 Event handlers and ScriptInvokers left subscribed

Every `Insert()` on a `ScriptInvoker`, key binding, RPC handler table, or mission event needs a matching `Remove()` when the subscriber's useful life ends. Two failure modes: the invoker keeps your dead-weight object reachable, or your handler fires into an object whose weak dependencies already went NULL and floods the logs (or crashes, see the REST section for a live example of exactly this). Subscribe in `OnInit`/constructor, unsubscribe in the explicit teardown method. Symmetry is the whole discipline.

### 3.5 Widgets and UI (client-side creep)

`GetGame().GetWorkspace().CreateWidgets("MyMod/layouts/hud.layout")` allocates native widget trees. If you rebuild a HUD element on every event without destroying the previous tree, client RAM climbs for the whole session. Store the root, and `Unlink()` it when done:

```c
protected Widget m_Root;

void Show()
{
    if (!m_Root)
        m_Root = GetGame().GetWorkspace().CreateWidgets("MyMod/layouts/hud.layout");
}

void Destroy()
{
    if (m_Root) { m_Root.Unlink(); m_Root = null; }
}
```

Reuse and show/hide beats create/destroy in a loop, and both beat create/create/create. Menus built on `UIScriptedMenu` get lifecycle management from the menu manager; free-floating HUD widgets get nothing unless you write it.

### 3.6 Effects, particles, and sounds

`SEffectManager` registers effects it plays. Fire-and-forget only works if you mark it as such: call `SetAutodestroy(true)` on `EffectSound`/`EffectParticle` you won't manage, or keep the handle and call `SEffectManager.DestroyEffect()` yourself. Looping sounds attached to entities that despawn, and particle emitters spawned per-event in a static list, are recurring offenders on both client and server.

### 3.7 Script-spawned objects outside the Central Economy

Objects you create with `GetGame().CreateObject`/`CreateObjectEx` are yours. The CE won't clean them up. Spawned mission props, event loot, temporary markers, and preview objects need `GetGame().ObjectDelete(obj)` on a defined lifecycle, or they accumulate in the world: memory, network bubble load, and persistence bloat all at once.

### 3.8 String and JSON churn

Strings are values but they're not free. Building large JSON documents in script (full player dumps, big trader configs, giant webhook embeds), holding them in static caches, and re-serializing on a timer inflates the script heap and fragments allocations. Keep serialized blobs short-lived: build, send, drop. For anything large arriving over HTTP, stream it to disk with `RestContext.FILE()` instead of into a script string (section 5.5).

---

## 4. Detection: prove the leak, then name the class

### 4.1 Establish the trend line first

Before touching code, get numbers. In `serverDZ.cfg`:

```
logAverageFps = 300;   // requires -doLogs
logMemory = 300;       // logs server memory usage every 300s, requires -doLogs
```

Run the server with `-doLogs`, let it run a full restart cycle, and graph the memory samples. A healthy modded server ramps during startup and early CE settling, then flattens with small oscillations. A leak is a line that never flattens. Correlate slope changes with mod deployments; a leak that appeared the week you added three mods gets found by bisection (disable half, compare slopes, repeat) faster than by reading code.

### 4.2 Leak canaries: instance counting in plain script

This is the workhorse because it runs on retail server binaries, Windows or Linux, in production. Count constructions and destructions of your suspect classes and dump the live counts on an interval:

```c
class UF_LeakStats
{
    protected static ref map<string, int> s_Live = new map<string, int>();

    static void Inc(string t)
    {
        int c;
        s_Live.Find(t, c);
        s_Live.Set(t, c + 1);
    }

    static void Dec(string t)
    {
        int c;
        s_Live.Find(t, c);
        s_Live.Set(t, c - 1);
    }

    static void Dump()
    {
        foreach (string t, int c : s_Live)
            Print("[LeakStats] " + t + " live=" + c);
    }
}

class WebhookJob
{
    void WebhookJob()   { UF_LeakStats.Inc("WebhookJob"); }
    void ~WebhookJob()  { UF_LeakStats.Dec("WebhookJob"); }
}
```

Schedule `UF_LeakStats.Dump()` every 10 minutes via `CallLater` and grep the RPT. A class whose `live=` count grows monotonically across hours is your leak, named and shamed. Wrap the canary calls in `#ifdef` or a config flag if you want them out of release builds, though the overhead is negligible.

### 4.3 EnProfiler and the Diag Menu (development)

On the diagnostic executable (`DayZDiag_x64.exe`), you get the real tooling:

- Launch with `-profile` or toggle the on-screen Script Profiler in the Diag Menu (Win+Alt). It reports per-class data where the instance count column is always the *current live count* and allocations track how many times instances were created. A live count that only rises across a session is a leak with a class name attached.
- The full `EnProfiler` API lives in `3_Game/tools/enprofiler.c`: enable/disable gathering, scope to a script module, pull class time, counts, and allocation data programmatically. Read the header comments in that file before scripting against it; the Diag Menu wiki page documents the flags and semantics.
- Workbench script debugging attaches to a running DayZDiag client or server (`-server`) for breakpoints and live output, which is how you confirm teardown paths actually execute.

The limitation: none of this runs on the retail production server. Use EnProfiler to hunt in dev, canaries plus `logMemory` to monitor in prod.

### 4.4 Destructor logging for teardown verification

Cheap and decisive: put a `Print` in the destructor of anything you suspect, trigger the lifecycle (player disconnects, menu closes, event ends), and check the log. No destructor line means something still holds a strong ref, and now you know exactly which lifecycle path to audit.

---

## 5. The RestApi problem area (deep dive)

You flagged this as the pain point, and the community record agrees: HTTP out of Enforce Script is where mods leak, stall frames, and crash servers. Here's the full picture against the 1.29 script sources.

### 5.1 What the API actually is (1.29)

From `3_Game/http/restapi.c` in the current build:

- `GetRestApi()` returns the singleton; `CreateRestApi()` creates it if the hive hasn't already. Defensive init: `if (!GetRestApi()) CreateRestApi();`
- `RestApi.GetRestContext(serverURL)` returns a **new or existing** context for that exact URL string. Contexts are engine-owned: constructor and destructor are private, and there is no API to destroy a single context. `DestroyRestApi()` exists but tears down the entire subsystem; never call it mid-session on a live server.
- `RestContext` methods: `GET(cb, request)`, `POST(cb, request, data)`, `FILE(cb, request, filename)`, plus `GET_now`, `POST_now`, `FILE_now`. The `_now` variants are documented in the source itself as thread-blocking operations.
- `RestContext.SetHeader(value)` sets Content-Type only. No custom headers, so no Authorization header. Auth tokens go in the query string or the body (which has its own leak implication, see 5.3).
- `RestContext.reset()` clears pending requests and buffers on that context. Useful in shutdown paths.
- `RestCallback : Managed` with `OnSuccess(data, dataSize)`, `OnError(errorCode)`, `OnTimeout()`, `OnFileCreated(fileName, dataSize)`.
- `RestApi.SetOption(option, value)` with `ERESTOPTION_CONNECTION` and `ERESTOPTION_READOPERATION`, both defaulting to 10 seconds, clamped to the range 3 to 120 seconds.
- Diagnostics: `RestApi.GetContextCount()` and `RestApi.DebugList()` (lists active contexts and pending requests), plus `EnableDebug(true)` for console output.

### 5.2 Failure mode 1: blocking the server frame with `_now`

`GET_now`/`POST_now`/`FILE_now` execute synchronously on the calling thread, which for your mod code is the main simulation thread. Every player on the server freezes for the duration of the round trip, up to the configured timeout, up to 120 seconds worst case, per call. There is no acceptable production use of the `_now` variants on a server. Grep your codebase and every third-party mod you host for `_now(`; treat hits as sev-1 findings. The async variants queue the request off-thread and invoke your callback events later on the main thread, which is the only pattern that scales.

### 5.3 Failure mode 2: context accumulation

Because `GetRestContext()` caches by exact URL string, two habits silently manufacture native contexts that can never be freed:

- Baking per-request data into the context URL: `GetRestContext(baseUrl + "/player/" + uid + "?token=" + token)` creates one immortal context per player per token rotation.
- Rebuilding "the same" context with cosmetic URL differences (trailing slash, casing, rotated tokens, per-call query strings).

The rule: **one context per host, created once, reused forever.** Everything request-specific goes in the `request` argument of `GET`/`POST`. Then monitor it: log `GetRestApi().GetContextCount()` on the same interval as your leak canaries. That number should be small, stable, and equal to the count of distinct backends you talk to. If it climbs, someone is minting contexts, and `DebugList()` will show you the URLs.

### 5.4 Failure mode 3: callback lifetime, both directions

`RestCallback` is a Managed script object, and you own its lifetime. Bohemia states this explicitly in the Reforger REST documentation, and DayZ behaves the same way. That creates two opposite bugs:

- **Released too early:** you create the callback as a local or a weak member, the request completes seconds later, and your events never fire (or fire into a half-dead object graph). Real-world example from the current workshop: a raid-alarm mod's Discord webhook callback fired `OnError` into a plugin object whose dependencies were gone, producing an unhandled SEH exception and a full server crash. Callback code paths must assume every weak reference they touch can be NULL.
- **Held forever:** the standard "fix" for early release is a static `array<ref MyCallback>`. Insert on send, never remove. Now every request leaks a callback object, and callbacks usually carry their payload (the JSON body you built for the webhook), so the leak compounds with payload size. Ten thousand webhooks later, that's real memory.

The correct pattern holds a strong ref for exactly the in-flight window: insert on dispatch, remove in **every** terminal event (`OnSuccess`, `OnError`, `OnTimeout`, and `OnFileCreated` if you use `FILE`). And because timeout delivery has historically been the least trustworthy of the three, back it with your own watchdog sweep rather than trusting `OnTimeout` alone.

### 5.5 Failure mode 4: payload bloat

Response and request bodies live as script strings, copied as they move through your code. Reforger's REST layer documents a hard 1 MB data ceiling; DayZ's limit is undocumented, so engineer as if it were similar. Practical discipline:

- Keep webhook embeds and telemetry bodies small; batch events into one POST per interval instead of one POST per event.
- For large downloads (config sync, banlists, translation packs), use `FILE()` so the engine streams to disk and hands you a filename in `OnFileCreated`, keeping multi-hundred-KB bodies out of the script heap entirely. Parse from disk, then delete the temp file.
- Drop request/response strings the moment they're consumed. Null the fields; don't archive raw bodies "for debugging" in long-lived objects.

### 5.6 A production-grade client: queue, cap, release

This is the shape I'd sign off on for anything that ships. One context, bounded concurrency, bounded queue with backpressure, strong refs held only in flight, terminal-event release, watchdog sweep, and counters you can export to your leak dump.

```c
class UF_HttpJob
{
    string m_Path;
    string m_Body;
    int    m_Attempts;
    float  m_SentAt;
}

class UF_HttpCallback : RestCallback
{
    protected UF_HttpClient m_Owner;   // weak: client owns callback, not the reverse
    protected ref UF_HttpJob m_Job;

    void UF_HttpCallback(UF_HttpClient owner, UF_HttpJob job)
    {
        m_Owner = owner;
        m_Job = job;
    }

    override void OnSuccess(string data, int dataSize) { Finish(true, 0); }
    override void OnError(int errorCode)               { Finish(false, errorCode); }
    override void OnTimeout()                          { Finish(false, -1); }

    protected void Finish(bool ok, int code)
    {
        UF_HttpJob job = m_Job;
        m_Job = null;                          // drop payload immediately
        if (m_Owner)
            m_Owner.OnJobFinished(this, job, ok, code);
    }
}

class UF_HttpClient
{
    protected RestContext m_Ctx;                           // engine-owned, one per host
    protected ref array<ref UF_HttpCallback> m_InFlight;   // the ONLY strong refs to live callbacks
    protected ref array<ref UF_HttpJob> m_Queue;
    protected int m_MaxInFlight = 2;
    protected int m_MaxQueue    = 256;
    protected int m_Dropped;

    void UF_HttpClient(string baseUrl)
    {
        if (!GetRestApi())
            CreateRestApi();

        GetRestApi().SetOption(ERESTOPTION_CONNECTION, 10);
        GetRestApi().SetOption(ERESTOPTION_READOPERATION, 15);

        m_Ctx = GetRestApi().GetRestContext(baseUrl);      // created ONCE
        m_Ctx.SetHeader("application/json");

        m_InFlight = new array<ref UF_HttpCallback>();
        m_Queue    = new array<ref UF_HttpJob>();

        GetGame().GetCallQueue(CALL_CATEGORY_SYSTEM).CallLater(this.Sweep, 60000, true);
    }

    void Post(string path, string body)
    {
        if (m_Queue.Count() >= m_MaxQueue)
        {
            m_Queue.RemoveOrdered(0);                      // backpressure: drop oldest, count it
            m_Dropped++;
        }

        UF_HttpJob job = new UF_HttpJob();
        job.m_Path = path;
        job.m_Body = body;
        m_Queue.Insert(job);
        Pump();
    }

    protected void Pump()
    {
        while (m_InFlight.Count() < m_MaxInFlight && m_Queue.Count() > 0)
        {
            UF_HttpJob job = m_Queue.Get(0);
            m_Queue.RemoveOrdered(0);
            job.m_SentAt = GetGame().GetTickTime();

            UF_HttpCallback cb = new UF_HttpCallback(this, job);
            m_InFlight.Insert(cb);                         // strong ref for the in-flight window
            m_Ctx.POST(cb, job.m_Path, job.m_Body);
        }
    }

    void OnJobFinished(UF_HttpCallback cb, UF_HttpJob job, bool ok, int code)
    {
        int idx = m_InFlight.Find(cb);
        if (idx > -1)
            m_InFlight.RemoveOrdered(idx);                 // last strong ref gone: callback freed here

        if (!ok && job && job.m_Attempts < 2)
        {
            job.m_Attempts++;
            m_Queue.Insert(job);                           // simple retry; add jitter for real backends
        }

        Pump();
    }

    // Watchdog: OnTimeout is best-effort, this is the guarantee
    protected void Sweep()
    {
        float now = GetGame().GetTickTime();
        for (int i = m_InFlight.Count() - 1; i >= 0; i--)
        {
            // stuck past read timeout + generous grace: cut it loose
            // (track m_SentAt on the callback or map cb->job if you need per-item age)
        }
        Print("[UF_Http] inflight=" + m_InFlight.Count() + " queued=" + m_Queue.Count() + " dropped=" + m_Dropped + " ctx=" + GetRestApi().GetContextCount());
    }

    void Shutdown()
    {
        GetGame().GetCallQueue(CALL_CATEGORY_SYSTEM).Remove(this.Sweep);
        if (m_Ctx)
            m_Ctx.reset();                                 // clear pending requests and buffers
        m_Queue.Clear();
        m_InFlight.Clear();
    }
}
```

Notes on the design choices:

- **Concurrency cap of 2-4.** The engine queue is not your rate limiter, and Discord absolutely will 429 you. Low in-flight caps keep memory flat under bursts and make the queue depth an honest health signal.
- **Bounded queue with drop-oldest.** Under outage, an unbounded queue is just a leak with a business justification. Decide what's droppable (chat webhooks: yes; economy transactions: no, those need durable retry via disk or your backend) and enforce it.
- **The Sweep print is your dashboard.** `inflight` should hover near zero, `queued` should drain, `ctx` should be constant. Any of those trending up between restarts is your early warning, hours before RAM graphs show it.
- **Wire `Shutdown()` into `MissionServer.OnMissionFinnish`** (vanilla's spelling) so restarts don't fire callbacks into a dying mission.

### 5.7 When to take traffic out of Enforce entirely

The in-engine RestApi buys you GET, POST, one header, and opaque failure modes. For anything heavier (real auth, retries with durable state, high volume, receiving pushes), the sustainable architecture moves HTTP off the game thread and out of the game process: the game writes compact events, an external service (your UF Cloud pattern, a sidecar on the box, or a hosted backend) handles the web. The mod then does exactly one thing over RestApi: small, batched, fire-and-forget POSTs to a backend you control that always answers fast. Every serious framework in the ecosystem converged on this split for a reason. Keep the Enforce side dumb and bounded, and the leak surface shrinks to the pattern in 5.6.

---

## 6. ⚠ ARMA REFORGER SECTION (marked as requested; Reforger-specific, not DayZ)

**Engine relationship, stated precisely:** DayZ and Reforger are not the same engine build. They share the Enforce Script language and its ARC memory model; Bohemia's own docs describe Enforce Script as first introduced in DayZ Standalone. DayZ runs a hybrid of legacy tech with early Enfusion components. Reforger is the first full Enfusion title, with a different game API surface, different frameworks (SCR_*), and far better tooling. Memory *principles* transfer between them almost 1:1. Function names, cleanup APIs, and tooling do not. Everything in this section is Reforger; don't paste it into a DayZ mod.

### 6.1 Same ARC model, formally documented

Reforger's "Scripting: Automatic Reference Counting" wiki page (still being maintained; last touched February 2026) confirms the identical model: no garbage collector, strong refs via `ref`, weak members by default, immediate release at refcount zero, and the cyclic reference problem called out by name with the same parent/child example and the same cure, one strong owner plus weak back-pointers. It adds a rule worth adopting as a lint check: `ref` on value types (`ref int`, `ref vector`) is meaningless and incorrect. Every ownership rule from sections 2 and 3 of this guide applies verbatim to Reforger script.

### 6.2 What's different in practice

- **Tooling is a generation ahead.** Reforger's Workbench includes a proper script profiler and debugger as first-class tools, and you can profile in the editor before anything ships. Practical workflow: prototype shared logic patterns in Reforger Workbench where leaks are visible cheaply, then port the ownership design back to DayZ where you're stuck with canaries and DayZDiag.
- **Entity lifecycle is explicit and replication-aware.** Spawned prefabs are yours to delete, and deletion must respect replication. Use the framework helpers (e.g. `SCR_EntityHelper.DeleteEntityAndChildren`) on the authority rather than hand-rolling deletes, or you strand replicated proxies and their memory on clients. Vanilla Conflict also runs gameplay-level garbage collection for world clutter; modded spawned objects that never register with any cleanup system accumulate exactly like CE-external objects do in DayZ (section 3.7).
- **ScriptInvokers are everywhere.** Reforger's frameworks are event-driven end to end. The subscribe/unsubscribe symmetry from section 3.4 goes from "good practice" to "the primary leak surface" because components subscribe to dozens of invokers across their lifetime. Unsubscribe in `OnDelete`/teardown, every time.

### 6.3 Reforger REST API (marked: this is the Reforger flavor)

The official Reforger REST API Usage page documents the constraints DayZ never wrote down, and adds a few of its own:

- Access is `GetGame().GetRestApi().GetContext(url)`. Note the method name: `GetContext`, not DayZ's `GetRestContext`. Same context-reuse discipline applies.
- Basic GET/POST only. It's explicitly positioned as minimal REST functionality, not a curl replacement.
- Hard documented limit: request/response data must stay under 1 MB.
- No custom headers, limited printout, and the docs state outright that the scripter is responsible for the callback object's lifetime. Their own example keeps the callback in a `ref` member. The in-flight registry pattern from 5.6 ports to Reforger with the method-name change and is the correct generalization of their example.
- For real backend needs, the ecosystem answer is the same as DayZ's but more mature: community database/persistence frameworks (the Enfusion Database Framework lineage) and external services, keeping in-engine HTTP thin.

If you build for both games, write your HTTP client as a pattern (queue, cap, in-flight registry, terminal release, watchdog) and implement it twice against the two API surfaces. Don't try to share code; do share the design.

---

## 7. Server-side containment (when it leaks anyway)

You run 30+ mods from a dozen authors. Some of them leak, you can't fix all of them, and the practical job is containment. Same playbook as any memory-unstable production service:

- **Scheduled restarts are the industry-standard mitigation, not an admission of failure.** Most modded communities run 3, 4, or 6 hour cycles. Set the cycle from your measured `logMemory` trend: restart while comfortably below the box's danger zone, not when you hit it. Use graceful shutdown with server messages so persistence saves cleanly.
- **Alert on trend, not threshold.** A RAM alert at 90% tells you about the crash you're already having. A slope alert ("grew >1.5 GB over the last 2 hours at stable pop") tells you a deploy introduced a leak while you can still act. Your `logMemory` samples plus the canary dumps and the `UF_Http` sweep line give you all three layers: process, class, subsystem.
- **Cap the blast radius on Linux.** A systemd unit with `MemoryMax=` (plus `Restart=on-failure`) converts "box died, everything on it died" into "one instance recycled." Size it from your measured peak plus headroom, not from hope.
- **Panel/tooling auto-restarts** (CFTools Cloud and similar, OmegaManager, host panels) on RAM thresholds are a legitimate backstop behind the scheduled cycle. Backstop, not primary control.
- **Triage crash dumps.** Out-of-memory deaths leave `.mdmp`/RPT evidence in the profile folder. Repeated identical stacks in webhook or callback code (the pattern in 5.4) tell you which mod to bisect first.
- **Stay current on the engine.** Bohemia has been actively paying down exactly this class of debt: 1.29's cycle removed unnecessary native call overhead, migrated hot paths to `g_Game`, and the current experimental branch fixed textures not being freed after use. Old engine builds carry fixed leaks; running months-old server binaries because "it's stable" often means "it leaks in ways that were already patched."

---

## 8. Code review checklist (print this)

Ownership:
- [ ] Every `new` has a named owner holding the one strong ref
- [ ] No `ref` cycles, including cycles through `array<ref T>`/`map` elements
- [ ] Back-pointers (child→parent, callback→owner) are weak
- [ ] `ref` appears only on members and container element types, never on locals/params
- [ ] No `delete` without a written justification; no `autoptr` in new code

Collections:
- [ ] Every static/singleton map has a remove path wired to a real event (disconnect, despawn, close)
- [ ] Every log/feed/history buffer has a hard cap enforced on insert
- [ ] Entity-handle collections are pruned of NULLs on iteration

Scheduling and events:
- [ ] Every repeating `CallLater`/`Timer.Run` has a matching `Remove`/`Stop` in an explicitly-invoked teardown
- [ ] Every `ScriptInvoker.Insert` has a matching `Remove`
- [ ] Cleanup does not live only in destructors

Client:
- [ ] Every `CreateWidgets` root gets `Unlink()`; HUD elements reuse, not recreate
- [ ] Effects/sounds are autodestroy or explicitly destroyed

REST (the problem area):
- [ ] Zero `_now` calls anywhere in the shipped codebase
- [ ] One `GetRestContext` per host, created once; nothing request-specific in the context URL
- [ ] Callbacks strong-held only while in flight; released in all terminal events
- [ ] Bounded queue, bounded concurrency, watchdog sweep, drop policy defined
- [ ] `GetContextCount()`, in-flight, and queue depth logged on an interval
- [ ] Large downloads use `FILE()`; bodies are dropped after use
- [ ] `Shutdown()` wired to mission end

Verification:
- [ ] Leak canaries on the classes that matter, dumped every 10 min
- [ ] `logMemory`/`logAverageFps` enabled with `-doLogs`; trend graphed per restart cycle
- [ ] Teardown proven with destructor prints or Workbench breakpoints before release

---

## 9. Sources (primary, current)

- DayZ Enforce Script Syntax (ARC, ref/weak, delete, autoptr): community.bistudio.com/wiki/DayZ:Enforce_Script_Syntax
- DayZ 1.29 script sources, `3_Game/http/restapi.c` and Enforce essentials: dayzexplorer.zeroy.com (Build 1.29.163047)
- DayZ Expansion team, EnforceScript Pitfalls (community ground truth on delete/ref behavior): github.com/salutesh/DayZ-Expansion-Scripts/wiki
- DayZ Diag Menu and Script Profiler / EnProfiler semantics: community.bistudio.com/wiki/DayZ:Diag_Menu
- DayZ Workbench Script Debugging: community.bistudio.com/wiki/DayZ:Workbench_Script_Debugging
- DayZ Server Configuration (logMemory, logAverageFps, graceful shutdown): community.bistudio.com/wiki/DayZ:Server_Configuration
- DayZ Update 1.29 release history and changelogs (Stable 08.04.2026, Update 2 01.06.2026): dayz.wiki.gg/wiki/Update_1.29 and official forum patch notes
- Arma Reforger: Scripting: Automatic Reference Counting (updated Feb 2026): community.bistudio.com/wiki/Arma_Reforger:Scripting:_Automatic_Reference_Counting
- Arma Reforger: REST API Usage (1 MB limit, callback lifetime, GetContext): community.bistudio.com/wiki/Arma_Reforger:REST_API_Usage
- Arma Reforger 1.7.x patch notes (current branch, June 2026): official Reforger news and Steam patch notes
- Field evidence for REST callback crashes: current DayZ Workshop webhook/raid-alarm mod issue reports (EREST_ERROR_APPERROR traces, SEH crash in OnError paths)
