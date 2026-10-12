/**
 * UCronManager Class
 *
 * This class manages a collection of scheduled functions (cron functions) by utilizing Unix time 
 * as a reference for execution timing. It supports registering functions that execute endlessly, 
 * until a specified Unix end time, until a maximum execution count is reached, or just once.
 *
 * API:
 *   - runEndless(int freqSeconds, Class obj, string fnName, Param params = NULL)
 *   - runEndTime(int freqSeconds, int endCallUnix, Class obj, string fnName, Param params = NULL)
 *   - runEndCount(int freqSeconds, int maxCount, Class obj, string fnName, Param params = NULL)
 *   - runOnce(int nextRunUnix, Class obj, string fnName, Param params = NULL)
 *   - Remove(Class obj, string fnName)
 *
 * Methods:
 *   - Init():
 *       Initializes the UCronManager by setting the starting Unix time reference, instantiating
 *       the cron functions array, and scheduling a periodic clean-up call to RemoveNull.
 *
 *   - onUpdate():
 *       Checks if the current Unix time has advanced and, if so, calls checkAndRun() to evaluate 
 *       and execute due cron functions.
 *
 *   - checkAndRun(int curTime):
 *       Iterates through the registered cron functions and for each function whose scheduled 
 *       time has come (or passed):
 *         - Executes the function using the system call queue.
 *         - Increments its execution count.
 *         - Schedules its removal if applicable based on its internal conditions.
 *
 *   - runEndless(int freqSeconds, Class obj, string fnName, Param params = NULL):
 *       Registers a cron function to be executed repeatedly every freqSeconds indefinitely.
 *
 *   - runEndTime(int freqSeconds, int endCallUnix, Class obj, string fnName, Param params = NULL):
 *       Registers a cron function to be executed every freqSeconds until a certain Unix time is reached.
 *
 *   - runEndCount(int freqSeconds, int maxCount, Class obj, string fnName, Param params = NULL):
 *       Registers a cron function to be executed every freqSeconds until it has been called maxCount times.
 *
 *   - runOnce(int nextRunUnix, Class obj, string fnName, Param params = NULL):
 *       Registers a cron function to be executed once at the specified Unix time.
 *
 *   - RemoveByFunc(UCronFunction cronFunc):
 *       Removes the specified cron function from the list of registered functions.
 *
 *   - Remove(Class obj, string fnName):
 *       Removes cron functions matching the provided object and function name from the registration.
 *
 *   - RemoveNull():
 *       Periodically checks and removes cron functions that are no longer valid.
 *
 *   - DebugDump():
 *       Prints all currently registered cron jobs for debugging purposes.
 */

//This allows for me to better ensure timing of calls by using the unix time as a refrence

class UCronManager extends Managed {
	
	// The last recorded Unix time when a cron function was executed.
	protected int m_LastRunTime = 0;
	protected bool m_isInit = false;
	
	// Array storing all scheduled cron functions.
	protected autoptr array<autoptr UCronFunction> m_CronFunctions;
	
	/**
	 * Init
	 *
	 * Initializes the Cron Manager by:
	 * - Setting the starting Unix time reference.
	 * - Instantiating the array to hold cron functions.
	 * - Registering the RemoveNull method to be called endlessly every 15 minutes.
	 */
	void Init(){
		if (m_isInit) return;
		
		m_isInit = true;
		m_LastRunTime = UUtil.GetUnixInt();
		m_CronFunctions = new array<autoptr UCronFunction>;
		// Schedule RemoveNull to be called every (15 * 60) seconds.
		this.runEndless((15 * 60), this, "RemoveNull");
	}
	
	/**
	 * onUpdate
	 *
	 * Called periodically to update the manager.
	 * Checks if the system time has advanced, and if so, processes any due cron function by calling checkAndRun.
	 */
	void onUpdate(){
		int currentRunTime = UUtil.GetUnixInt();
		// Only update if Unix time has advanced.
		if (currentRunTime > m_LastRunTime) {
			m_LastRunTime = currentRunTime; // commit first: a job that throws must not replay this second every frame
			checkAndRun(currentRunTime);
		}
	}
	
	/**
	 * checkAndRun
	 *
	 * Iterates over the registered cron functions, and for each function:
	 * - Checks if its scheduled execution time is reached.
	 * - Executes it if due.
	 * - Determines if the function should be removed afterwards.
	 *
	 * @param curTime  The current Unix time.
	 */
	void checkAndRun(int curTime){
		// Exit early if there are no cron functions.
		if (!m_CronFunctions) return;
		if (m_CronFunctions.Count() < 1) return;
		
		// Run due jobs synchronously from a strong snapshot. Deferring them through CallByName left a
		// one-frame window that RemoveByTarget() could not cancel, so a non-Managed target (Mission*)
		// freed in that frame was still called. The snapshot lets a job add/remove jobs (even itself)
		// while we iterate.
		array<autoptr UCronFunction> snapshot = new array<autoptr UCronFunction>;
		foreach(UCronFunction cf : m_CronFunctions){
			if (cf) snapshot.Insert(cf);
		}

		foreach(UCronFunction cronFunc : snapshot){
			if (m_CronFunctions.Find(cronFunc) == -1) continue; // removed by an earlier job this tick
			
			Class obj;           // Object on which the function will be executed.
			string funcName;     // Name of the function to execute.
			Param params;        // Parameters for the function call.
			bool shouldDelete = false; // Flag indicating if the function should be removed after execution.
			
			// Check if the scheduled time for the function is due.
			if (cronFunc.shouldAttemptCall(curTime, obj, funcName, params, shouldDelete)){
				// Remove before the call (the snapshot keeps cronFunc alive): a one-shot job that throws must not run again.
				// A NULL obj means the weak target was freed.
				if (shouldDelete || !obj) RemoveByFunc(cronFunc);
				if (obj) g_Game.GameScript.CallFunctionParams(obj, funcName, NULL, params);
			} else if (shouldDelete){
				RemoveByFunc(cronFunc);
			}
		}
	}
	
	/**
	 * runEndless
	 *
	 * Registers a cron function which executes repeatedly at a fixed frequency.
	 *
	 * @param freqSeconds  Frequency in seconds between executions.
	 * @param obj          The target object that owns the function.
	 * @param fnName       The name of the function to execute.
	 * @param params       Optional parameters for the function.
	 */
	void runEndless(int freqSeconds, Class obj, string fnName, Param params = NULL) {
		UFLog.Debug("[Cron] Registering Endless Function " + fnName + " every " + freqSeconds);
		int idx = m_CronFunctions.Insert(new UCronFunction(freqSeconds, obj, fnName, params));
		UFLog.Debug("[Cron] Total registered cron jobs: " + m_CronFunctions.Count());
	}
	
	/**
	 * runEndTime
	 *
	 * Registers a cron function for periodic execution until a specified Unix end time.
	 *
	 * @param freqSeconds  Frequency in seconds between executions.
	 * @param endCallUnix  Unix time after which the function will no longer be scheduled.
	 * @param obj          The target object that owns the function.
	 * @param fnName       The name of the function to execute.
	 * @param params       Optional parameters for the function.
	 */
	void runEndTime(int freqSeconds, int endCallUnix, Class obj, string fnName, Param params = NULL) {
		UFLog.Debug("[Cron] Registering Function w/ Endtime " + fnName + " every " + freqSeconds + " end at " + endCallUnix);
		int idx = m_CronFunctions.Insert(new UCronFunction(freqSeconds, obj, fnName, params));
		// Set the end time for scheduled executions.
		m_CronFunctions.Get(idx).setEndTime(endCallUnix);
	}
	
	/**
	 * runEndCount
	 *
	 * Registers a cron function for periodic execution until it reaches a maximum count of executions.
	 *
	 * @param freqSeconds  Frequency in seconds between executions.
	 * @param maxCount     Maximum allowed executions before removal.
	 * @param obj          The target object that owns the function.
	 * @param fnName       The name of the function to execute.
	 * @param params       Optional parameters for the function.
	 */
	void runEndCount(int freqSeconds, int maxCount, Class obj, string fnName, Param params = NULL) {
		UFLog.Debug("[Cron] Registering Function w/ maxCount " + fnName + " every " + freqSeconds + " end after " + maxCount);
		int idx = m_CronFunctions.Insert(new UCronFunction(freqSeconds, obj, fnName, params));
		// Set the maximum execution count allowed.
		m_CronFunctions.Get(idx).setMaxCount(maxCount);
	}
	
	/**
	 * runOnce
	 *
	 * Registers a cron function to be executed only once at a specified Unix time.
	 *
	 * @param nextRunUnix  The Unix time at which to execute the function.
	 * @param obj          The target object that owns the function.
	 * @param fnName       The name of the function to execute.
	 * @param params       Optional parameters for the function.
	 */
	void runOnce(int nextRunUnix, Class obj, string fnName, Param params = NULL) {
		UFLog.Debug("[Cron] Registering run Once Function " + fnName + " run at " + nextRunUnix);
		// Use a negative frequency to indicate one-time execution.
		int idx = m_CronFunctions.Insert(new UCronFunction(-1, obj, fnName, params));
		// Manually set the scheduled time for execution.
		m_CronFunctions.Get(idx).setNextCall(nextRunUnix);
	}
	
	/**
	 * RemoveByFunc
	 *
	 * Removes a specific cron function from the registered list.
	 *
	 * @param cronFunc  The cron function instance to remove.
	 */
	void RemoveByFunc(UCronFunction cronFunc){
		UFLog.Debug("[Cron] Removing Function " + cronFunc.GetFuncName() + " | Remaining: " + (m_CronFunctions.Count() - 1));
		m_CronFunctions.RemoveItem(cronFunc);
	}
	
	/**
	 * Remove
	 *
	 * Removes any cron functions matching a specific object and function name.
	 *
	 * @param obj      The target object.
	 * @param fnName   The name of the function to remove.
	 */
	void Remove(Class obj, string fnName){
		UFLog.Debug("[Cron] Removing Function " + fnName);
		if(!obj) return;
		// Collect matching functions first, then remove (avoid modifying array during iteration)
		array<UCronFunction> toRemove = new array<UCronFunction>;
		foreach(UCronFunction cronFunc : m_CronFunctions){
			if (cronFunc.is(obj, fnName)) toRemove.Insert(cronFunc);
		}
		foreach(UCronFunction removeFunc : toRemove){
			RemoveByFunc(removeFunc);
		}
	}
	
	/**
	 * RemoveAllWeak
	 *
	 * Purges every cron job that is NOT backed by a live Managed target. Non-Managed targets
	 * (e.g. the client MissionGameplay, or any mission-scoped non-Managed manager) are stored
	 * in the plain m_objWeak pointer, which Enforce does NOT auto-null on delete. If such an
	 * owner is freed without calling Remove(), the entry dangles: the freed pointer is non-null
	 * garbage, so the if(obj) guard in checkAndRun passes and CallByName (line 131) dereferences
	 * freed memory -> client hard crash on logout / server transfer / alt-tab.
	 *
	 * Weak targets are always session/mission scoped, so the framework calls this on every
	 * mission finish (see modded MissionBase.OnMissionFinish) as a single catch-all - no matter
	 * which mission layer or third-party mod registered the job, no non-Managed weak pointer
	 * survives teardown. Live Managed singletons/entities keep m_objManaged set and are untouched;
	 * already-dead Managed entries (auto-nulled) are also swept here, which is harmless.
	 */
	void RemoveAllWeak(){
		if (!m_CronFunctions) return;
		if (m_CronFunctions.Count() < 1) return;
		// Collect first, then remove (avoid modifying the array during iteration)
		array<UCronFunction> toRemove = new array<UCronFunction>;
		foreach(UCronFunction cronFunc : m_CronFunctions){
			if (cronFunc && !cronFunc.HasManagedTarget()) toRemove.Insert(cronFunc);
		}
		foreach(UCronFunction removeFunc : toRemove){
			UFLog.Info("[Cron] RemoveAllWeak purging session-scoped job: " + removeFunc.GetFuncName());
			RemoveByFunc(removeFunc);
		}
	}

	/**
	 * RemoveByTarget
	 *
	 * Removes EVERY cron job registered against a target object, regardless of function name.
	 * This is the one call a target should make from its destructor / EEDelete so its jobs can
	 * never outlive it - more robust than a hand-kept Remove(this,"fn") per job, which silently
	 * rots the moment someone adds a new runXxx and forgets the matching Remove. Non-Managed
	 * targets (held in the dangle-prone m_objWeak, which Enforce never auto-nulls) MUST do this
	 * before they are freed, or the next tick faults on freed memory; Managed targets are already
	 * auto-cleaned, so calling it for them is a harmless no-op.
	 */
	void RemoveByTarget(Class obj){
		if (!obj || !m_CronFunctions) return;
		// Collect first, then remove (never modify the array during iteration).
		array<UCronFunction> toRemove = new array<UCronFunction>;
		foreach(UCronFunction cronFunc : m_CronFunctions){
			if (cronFunc && cronFunc.HasTarget(obj)) toRemove.Insert(cronFunc);
		}
		foreach(UCronFunction removeFunc : toRemove){
			UFLog.Debug("[Cron] RemoveByTarget purging job: " + removeFunc.GetFuncName());
			RemoveByFunc(removeFunc);
		}
	}

	/**
	 * RemoveNull
	 *
	 * Iterates over the cron functions and removes any that no longer have a valid target object.
	 * This is typically used as a clean-up mechanism.
	 */
	void RemoveNull(){
		UFLog.Debug("[Cron] Running RemoveNull - checking " + m_CronFunctions.Count() + " cron jobs");
		// Check if there are any functions to process.
		if (m_CronFunctions.Count() < 1) return;
		// Collect invalid functions first, then remove (avoid modifying array during iteration)
		array<UCronFunction> toRemove = new array<UCronFunction>;
		foreach(UCronFunction cronFunc : m_CronFunctions){
			if (!cronFunc.isValid()) {
				UFLog.Debug("[Cron] RemoveNull: Found invalid cron job: " + cronFunc.GetFuncName());
				toRemove.Insert(cronFunc);
			}
		}
		foreach(UCronFunction removeFunc : toRemove){
			RemoveByFunc(removeFunc);
		}
	}
	
	/**
	 * Count
	 *
	 * Returns the number of currently registered cron jobs.
	 */
	int Count(){
		if (!m_CronFunctions) return 0;
		return m_CronFunctions.Count();
	}

	/**
	 * DebugDump
	 *
	 * Prints all currently registered cron jobs for debugging purposes.
	 */
	void DebugDump(){
		UFLog.Debug("[Cron] === DEBUG DUMP === Total: " + m_CronFunctions.Count());
		int i = 0;
		foreach(UCronFunction cronFunc : m_CronFunctions){
			UFLog.Debug("[Cron] [" + i + "] " + cronFunc.GetFuncName() + " | valid=" + cronFunc.isValid() + " | nextCall=" + cronFunc.GetNextCall());
			i++;
		}
		UFLog.Debug("[Cron] === END DUMP ===");
	}
}


/**
 * UCronFunction Class
 *
 * This class represents an individual scheduled function, encapsulating the necessary data to 
 * control its execution timing, including the target object, function name, parameters, and various
 * criteria for when the function should be scheduled or terminated.
 *
 * Fields:
 *   - m_obj:           The target object on which the function will be called.
 *   - m_funcName:      The name of the function to be executed.
 *   - m_params:        Parameters to be passed to the function upon execution.
 *   - m_freq:          The frequency (in seconds) at which the function should be executed. 
 *                      A negative value indicates a one-time call.
 *   - m_nextCall:      The Unix time when the function is next scheduled to run.
 *   - m_endCall:       The Unix time after which the function should cease execution.
 *   - m_maxCount:      Maximum allowed executions; when reached, the function is marked for deletion.
 *   - m_curCount:      Current number of times the function has been executed.
 *
 * Methods:
 *   - UCronFunction(int freq, Class obj, string funcName, Param params):
 *       Constructor that initializes a new cron function with the given execution frequency, 
 *       target object, function name, and parameters.
 *
 *   - GetFuncName():
 *       Returns the function name associated with this cron function.
 *
 *   - shouldAttemptCall(int curTime, out Class obj, out string funcName, out Param params, out bool shouldDelete):
 *       Checks if the cron function should be executed based on the current Unix time.
 *       If the scheduled time has been reached:
 *         - It prepares the parameters and output values required for execution.
 *         - Increments the call counter.
 *         - Calls setNextbyCurent() to update the scheduling.
 *         - Returns true indicating that the function should be executed.
 *
 *   - setNextbyCurent(int curTime):
 *       Determines and sets the next scheduled call time based on the current time and frequency.
 *       Evaluates conditions such as frequency value, maximum execution count, and end time.
 *       Returns true if the function should be deleted (e.g., one-time execution, count exceeded, or past end time).
 *
 *   - is(Class obj, string funcName):
 *       Compares the current function's target object and function name with the provided values.
 *       Returns true if both match; false otherwise.
 *
 *   - isValid():
 *       Checks the validity of the target object (m_obj); returns false if m_obj is null.
 *
 *   - setNextCall(int nextCall):
 *       Manually sets the Unix time when the function is scheduled to be invoked next.
 *
 *   - setMaxCount(int maxCount):
 *       Updates the maximum number of times this function is allowed to execute.
 *
 *   - setEndTime(int endTime):
 *       Sets the Unix end time after which the function should no longer be scheduled for execution.
 */
class UCronFunction extends Managed {

	// Protected member variables storing the target object, function name, parameters,
	// frequency of calls, next scheduled call time, end time, maximum allowed call count,
	// and the current call count.
	// Target storage: Managed targets go in m_objManaged - the engine auto-nulls that weak
	// ref on destruction, so those jobs self-remove safely. Non-Managed script classes go in
	// m_objWeak as a PLAIN weak pointer: Enforce does NOT support `ref` on the root `Class`
	// type (holding one corrupts refcounts -> heap corruption / premature destruction, seen
	// live 2026-07-10 as ~MissionGameplay firing inside Cron.Remove). Non-Managed registrants
	// MUST call Cron().Remove() before they are freed (all current registrants do).
	protected Managed m_objManaged;
	protected Class m_objWeak;
	protected string m_funcName;
	protected ref Param m_params; //owned: the caller's Param must survive until the job fires
	protected int m_freq;
	protected int m_nextCall;
	protected int m_endCall = -1;  // -1 means no end time (run forever)
	protected int m_maxCount = -1;
	protected int m_curCount = 0;
	
	/**
	 * Constructor UCronFunction
	 *
	 * Initializes a new instance of the UCronFunction class with the specified frequency,
	 * target object, function name, and parameters.
	 *
	 * @param freq       The frequency (in seconds) at which the function should be executed.
	 *                   A negative value implies a one-time execution.
	 * @param obj        The target object on which the function will be called.
	 * @param funcName   The name of the function to invoke.
	 * @param params     The parameters to pass to the function (optional).
	 */
	void UCronFunction(int freq, Class obj, string funcName, Param params){
		if (!Class.CastTo(m_objManaged, obj)){
			m_objWeak = obj;
		}
		m_funcName = funcName;
		m_params = params;
		m_freq = freq;
		m_nextCall = UUtil.GetUnixInt() + freq;
	}
	
	/**
	 * GetFuncName
	 *
	 * Retrieves the function name associated with this cron function.
	 *
	 * @return The function name as a string.
	 */
	string GetFuncName(){
		return m_funcName;
	}
	
	/**
	 * GetNextCall
	 *
	 * Retrieves the next scheduled call time (Unix timestamp).
	 *
	 * @return The Unix timestamp of the next scheduled call.
	 */
	int GetNextCall(){
		return m_nextCall;
	}
	
	/**
	 * shouldAttemptCall
	 *
	 * Evaluates whether the cron function should be executed based on the current Unix time.
	 * If the scheduled time (m_nextCall) is reached or passed, the function is prepared for execution.
	 *
	 * @param curTime     The current Unix time.
	 * @param obj         (Output) The target object for function invocation.
	 * @param funcName    (Output) The name of the function to be called.
	 * @param params      (Output) The parameters to pass to the function.
	 * @param shouldDelete (Output) Indicates whether the function should be removed after execution.
	 *
	 * @return True if the function should be called; false otherwise.
	 */
	bool shouldAttemptCall(int curTime, out Class obj, out string funcName, out Param params, out bool shouldDelete){
		shouldDelete = false;

		// Managed targets are auto-nulled by the engine on destruction; strong-held targets
		// can never dangle. Either way this check is now safe against freed objects.
		obj = Target();
		if (!obj){
			UFLog.Info("[Cron] Object for function " + m_funcName + " is null, removing cron job");
			shouldDelete = true;
			return false;
		}

		// If the next scheduled call time is reached
		if (m_nextCall <= curTime){
			funcName = m_funcName;
			params = m_params;

			// Object is valid, now update the scheduling information
			m_curCount++; // count this call first so maxCount = N runs exactly N times, not N+1
			shouldDelete = setNextbyCurent(curTime);
			return true;
		}
		obj = NULL;
		return false;
	}

	/**
	 * Target
	 *
	 * Returns the live target object, whichever storage holds it.
	 */
	protected Class Target(){
		if (m_objManaged) return m_objManaged;
		return m_objWeak;
	}
	
	/**
	 * setNextbyCurent
	 *
	 * Determines and sets the next scheduled call time based on the current time and defined frequency.
	 * Evaluates conditions such as one-time execution, maximum call count reached, or exceeding the end time.
	 *
	 * @param curTime     The current Unix time.
	 *
	 * @return True if the function should be deleted (i.e., no further calls are scheduled); false otherwise.
	 */
	protected bool setNextbyCurent(int curTime){
		// For one-time execution (or negative frequency), mark for deletion.
		if (m_freq <= 0) return true;
		// If a maximum count is defined and reached, mark for deletion.
		if (m_maxCount > 0 && m_curCount >= m_maxCount) return true;
		// If an end time is set (> 0) and current time exceeds it, mark for deletion.
		if (m_endCall > 0 && curTime >= m_endCall) return true;
		// Schedule the next call based on the frequency.
		m_nextCall = curTime + m_freq;
		return false;
	}
	
	/**
	 * is
	 *
	 * Checks if this cron function instance matches the provided target object and function name.
	 *
	 * @param obj       The target object to compare.
	 * @param funcName  The name of the function to compare.
	 *
	 * @return True if both the target object and function name match; false otherwise.
	 */
	bool is(Class obj, string funcName){
		return (obj == Target() && funcName == m_funcName);
	}
	
	/**
	 * isValid
	 *
	 * Validates the cron function by ensuring that the target object is not null.
	 *
	 * @return True if the target object is valid; false otherwise.
	 */
	bool isValid(){
		if (!Target()) return false;
		return true;
	}

	/**
	 * HasManagedTarget
	 *
	 * True only when this job is backed by a Managed target (m_objManaged), whose weak ref the
	 * engine auto-nulls on destruction. Non-Managed targets are held in the plain m_objWeak
	 * pointer, which Enforce never auto-nulls and can therefore dangle. UCronManager.RemoveAllWeak()
	 * uses this to purge every non-Managed (dangle-capable) job on mission teardown.
	 */
	bool HasManagedTarget(){
		return (m_objManaged != NULL);
	}

	/**
	 * HasTarget
	 *
	 * True when this job's live target is obj (whichever storage slot holds it). Used by
	 * UCronManager.RemoveByTarget to purge every job an object owns from that object's destructor.
	 */
	bool HasTarget(Class obj){
		return (Target() == obj);
	}
	
	/**
	 * setNextCall
	 *
	 * Manually sets the next scheduled call time for the function.
	 *
	 * @param nextCall  The Unix time when the function should next be executed.
	 */
	void setNextCall(int nextCall){
		m_nextCall = nextCall;
	}
	
	/**
	 * setMaxCount
	 *
	 * Defines the maximum number of executions allowed for this cron function.
	 *
	 * @param maxCount  The maximum call count before the function is marked for deletion.
	 */
	void setMaxCount(int maxCount){
		m_maxCount = maxCount;
	}	
	
	/**
	 * setEndTime
	 *
	 * Specifies the Unix time after which the function should no longer be executed.
	 *
	 * @param endTime  The Unix time representing the end threshold.
	 */
	void setEndTime(int endTime){
		m_endCall = endTime;
	}
}