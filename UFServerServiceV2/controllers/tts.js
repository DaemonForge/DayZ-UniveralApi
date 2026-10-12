// Required modules.
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const RateLimit = require('express-rate-limit');
const { createClient } = require('../aiClient');
const AudioModel = require('../models/tts');
const { createLogger, ensureDirExsist, GenerateLimiter } = require('../utils');
const { requirePlayerOrServerAuth } = require('../auth/utils');
const logger = createLogger(global.logger, 'TTS');

// Rate-limit the expensive /Generate route ONLY (paid OpenAI TTS + an ffmpeg
// encode per request). Deliberately NOT router.use(): that would also throttle
// the /Status and /Download poll routes that a busy server hits repeatedly from
// one shared IP, starving legitimate polling.
const ttsGenerateLimiter = GenerateLimiter(global.config.RequestLimitTTS || 15, 10);

// Second gate for player tokens, keyed on the player GUID (the IP limiter above is
// shared by everyone behind one NAT and is generous enough for a server's NPC
// traffic). Runs after auth so req.GUID / req.isServer are set; server keys skip it.
// ponytail: fixed 10/min; make it a config key if a legit player-driven mod needs more.
const PLAYER_GENERATE_PER_MINUTE = 10;
const ttsPlayerLimiter = RateLimit({
  windowMs: 60 * 1000,
  limit: PLAYER_GENERATE_PER_MINUTE,
  keyGenerator: (req) => req.GUID,
  skip: (req) => req.isServer || !req.GUID,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: '{ "Status": "Error", "Error": "RateLimited" }'
});

// Every character is billed to the operator; the mod's own UTTSPersonality strings are
// all under 200 characters and NPC lines are short. OpenAI's hard limit is 4096.
const MAX_MESSAGE_CHARS = 2000;
const MAX_INSTRUCTION_CHARS = 1000;

// Cache of OpenAI speech clips (<hash>.mp3, a few KB per second) and the shared temp dir
// are swept on a timer: the cache only helps exact repeats, so unique AI dialogue would
// otherwise grow it forever. Legacy std_<hash>.wav entries (PCM, ~176 KB/s) are no longer
// read and are removed outright.
// ponytail: age-only bound (7 days x request rate); add a byte cap if an operator needs one.
const TTS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

// A kill timer on every ffmpeg spawn: a hung encoder otherwise keeps its job Pending
// forever. veryslow x264 on a long clip needs headroom, hence 2 minutes.
const FFMPEG_TIMEOUT_MS = 120 * 1000;

// Conditionally load Electron app module (only available in Electron environment)
let electronApp = null;
try {
  if (global.isElectron) {
    electronApp = require('electron').app;
  }
} catch (e) {
  // Not running in Electron environment
}

// Copies a shipped binary into SAVEPATH/bin (the service's own data directory, not the
// shared system temp dir where any local user could plant a file under the expected name)
// and returns the staged path. Always re-copied at boot, via temp + rename so a worker that
// is already executing the previous copy is not disturbed. Same helper as controllers/images.js.
function stageBinary(sourcePath, name) {
  const target = path.join(ensureDirExsist('bin'), name);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.copyFileSync(sourcePath, tmp);
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, target);
    return target;
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    if (fs.existsSync(target)) return target; // our earlier copy, busy in another worker
    logger.warn(`Could not stage ${name}: ${e.message}`);
    return sourcePath;
  }
}

// ================================================================
// Helper Function: getFfmpegPath
//
// Returns the appropriate FFmpeg binary path based on how the application is running.
//   1. Packaged Electron app (but not using pkg): binary is expected to be unpacked 
//      next to the Electron executable.
//   2. pkg bundle: For Linux, first checks system PATH, then bundled binary.
//      For Windows, uses the ffmpeg-static module bundled asset.
//   3. In development, it simply returns the path from the ffmpeg-static module.
function getFfmpegPath() {
  // Determine the correct binary filename based on the platform.
  // Windows requires the ".exe" extension.
  const binaryName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";

  // 1. Running as a packaged Electron app (non-pkg).
  if (electronApp && electronApp.isPackaged && !process.pkg) {
    // The binary is expected to be unpacked next to the Electron executable.
    return path.join(path.dirname(process.execPath), binaryName);
  }
  // 2. Running in a pkg bundle.
  else if (process.pkg) {
    // For Linux, first check if ffmpeg is available in system PATH
    if (process.platform === "linux" || process.platform === "darwin") {
      try {
        const { execSync } = require('child_process');
        const systemFfmpeg = execSync('which ffmpeg 2>/dev/null', { encoding: 'utf8' }).trim();
        if (systemFfmpeg && fs.existsSync(systemFfmpeg)) {
          logger.info(`Using system FFmpeg at: ${systemFfmpeg}`);
          return systemFfmpeg;
        }
      } catch (e) {
        // System ffmpeg not found, continue to bundled binary
        logger.debug('System FFmpeg not found in PATH, checking bundled binary');
      }
      
      // Check for bundled binary in bin folder (staged as an executable copy)
      const bundledPath = path.join(path.dirname(process.execPath), 'bin', binaryName);
      if (fs.existsSync(bundledPath)) {
        return stageBinary(bundledPath, `uf-${binaryName}`);
      }
      
      // Fallback: return system path and let it fail gracefully if not found
      logger.warn('FFmpeg not found. Install with: apt install ffmpeg (Debian/Ubuntu) or dnf install ffmpeg (Fedora)');
      return 'ffmpeg';
    } else {
      // For Windows, use the binary from ffmpeg-static (staged as a copy the snapshot can run).
      const sourcePath = path.join(path.dirname(process.execPath), 'node_modules', 'ffmpeg-static', binaryName);
      return fs.existsSync(sourcePath) ? stageBinary(sourcePath, `uf-${binaryName}`) : sourcePath;
    }
  }
  // 3. In development mode, use the binary provided by the ffmpeg-static module.
  else {
    try {
      return require('ffmpeg-static');
    } catch (e) {
      // Fallback to system ffmpeg
      return 'ffmpeg';
    }
  }
}

// Obtain the ffmpeg binary path using our helper.
let ffmpegPath;
try {
  ffmpegPath = getFfmpegPath();
} catch (e) {
  logger.error('Failed to determine FFmpeg path:', e.message);
  ffmpegPath = 'ffmpeg'; // Fallback to system PATH
}

// ----------------------------------------------------------------
// Log status of ffmpeg binary
if (ffmpegPath === 'ffmpeg') {
  logger.info('Using system FFmpeg from PATH');
} else if (!fs.existsSync(ffmpegPath)) {
  logger.error(`FFmpeg binary not found at path: ${ffmpegPath}`);
  logger.error('TTS features will not work. On Linux, install with: apt install ffmpeg');
} else {
  logger.debug(`FFmpeg binary found at: ${ffmpegPath}`);
}

// Ensure the audio cache directory exists.
const audioCachePath = path.join(global.SAVEPATH, 'audioCache');
if (!fs.existsSync(audioCachePath)) {
  fs.mkdirSync(audioCachePath, { recursive: true });
}

/**
 * Deletes regular files in dir older than maxAgeMs (or matching alsoMatch). Never throws.
 * ponytail: synchronous readdir + stat, once an hour in every worker; fine up to a few
 * thousand clips, switch to fs.promises if a cache ever holds tens of thousands.
 */
function sweepDir(dir, maxAgeMs, alsoMatch) {
  if (!fs.existsSync(dir)) return;
  let removed = 0;
  const now = Date.now();
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      try {
        const st = fs.statSync(file);
        if (st.isFile() && (now - st.mtimeMs > maxAgeMs || (alsoMatch && alsoMatch.test(name)))) {
          fs.rmSync(file, { force: true });
          removed++;
        }
      } catch (e) {
        // raced with a writer or a concurrent sweep - next pass gets it
      }
    }
  } catch (e) {
    logger.warn(`Sweep of ${dir} failed`, { error: e.message });
  }
  if (removed > 0) logger.info(`Swept ${removed} stale file(s) from ${dir}`);
}

function sweepCaches() {
  sweepDir(audioCachePath, TTS_CACHE_MAX_AGE_MS, /^std_[0-9a-f]+\.wav$/);
  sweepDir(path.join(global.SAVEPATH, 'temp'), TEMP_MAX_AGE_MS);
}
setTimeout(sweepCaches, 15 * 1000).unref();
setInterval(sweepCaches, SWEEP_INTERVAL_MS).unref();

/**
 * Helper: runFfmpeg
 * Spawns ffmpeg with args and resolves { code, stderr } on exit. A hung process is
 * killed after FFMPEG_TIMEOUT_MS and the promise rejects.
 */
function runFfmpeg(args, label) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args);
    let stderr = "";
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`${label}: ffmpeg timed out after ${FFMPEG_TIMEOUT_MS} ms`));
    }, FFMPEG_TIMEOUT_MS);
    proc.stderr.on('data', (data) => {
      const text = data.toString();
      stderr += text;
      logger.debug(`${label}: ${text.trim()}`);
    });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('close', (code) => { clearTimeout(timer); resolve({ code, stderr }); });
  });
}

/**
 * Helper: getAudioSampleRate
 * Uses FFmpeg to probe the input file and extract its sample rate.
 * Returns a Promise that resolves to the sample rate as a string.
 */
async function getAudioSampleRate(inputPath) {
  const { stderr } = await runFfmpeg(['-hide_banner', '-i', inputPath], 'probe');
  // Try to match a line like: "Stream #0:1: Audio: mp3, 44100 Hz, mono, s16p, 64 kb/s"
  const match = stderr.match(/Audio:.*? (\d+)\s*Hz/);
  return (match && match[1]) ? match[1] : "8000"; // fallback if sample rate cannot be determined
}

/**
 * Helper: standardizeAudioFile
 * Re-encodes the TTS-generated MP3 file into a standardized WAV file:
 * 44100 Hz, stereo, 16-bit PCM. A WAV input is more forgiving for the MP4 encode
 * and avoids the misdetection issues that sometimes occur with MP3.
 *
 * The outputPath should have a .wav extension.
 */
async function standardizeAudioFile(inputPath, outputPath, targetSampleRate = "44100") {
  const args = [
    '-y',                        // Overwrite output.
    '-fflags', '+genpts',         // Generate PTS if missing.
    '-err_detect', 'ignore_err',  // Ignore minor errors.
    '-analyzeduration', '100M',   // Increase analysis duration.
    '-probesize', '100M',         // Increase probe size.
    '-i', inputPath,             // Input file.
    '-ar', targetSampleRate,     // Force sample rate.
    '-ac', '2',                  // Force stereo.
    '-c:a', 'pcm_s16le',         // Use 16-bit PCM encoding.
    outputPath                   // Output file (WAV container).
  ];
  const { code } = await runFfmpeg(args, 'standardize');
  if (code !== 0) {
    const err = new Error(`Audio standardization failed with code ${code}`);
    err.ffmpegExitCode = code; // a real decode failure (a kill-timeout rejects without one)
    throw err;
  }
}

/**
 * Normalize the input visual mode.
 * Mapping:
 *   "waveform" or "line"   -> "line"
 *   "none"                 -> "none"
 * Default is "line".
 */
function normalizeVisualMode(input) {
  if (!input) return "line";
  const v = input.toLowerCase();
  if (v === "waveform" || v === "line") return "line";
  if (v === "none") return "none";
  return "line";
}

/*
  POST /Generate/:VoiceID
  Expected JSON body:
    {
      "Message": "Text to convert to speech",
      "StaticNoise": 0.5,
      "Instructions": "Speak in a cheerful and positive tone.",
      "Visual": "waveform"
    }
  This endpoint creates a new audio job (via AudioModel.createJob) and starts asynchronous processing.
*/
router.post('/Generate/:VoiceID', ttsGenerateLimiter, requirePlayerOrServerAuth, ttsPlayerLimiter, async (req, res) => {
  try {
    const { VoiceID } = req.params;
    const body = req.body || {};

    // Malformed request (the mod always sends strings) -> 400. Over-length text is an
    // ordinary rejection -> HTTP 200 + Status envelope (a 4xx would make the mod renew its token).
    const isStr = (v) => v == null || typeof v === 'string';
    if (!isStr(body.Message) || !isStr(body.Instructions)) {
      return res.status(400).json({ Status: "Error", Error: "Message and Instructions must be strings" });
    }
    // Server keys get OpenAI's own input limit (long NPC replies); player tokens stay at 2000.
    const maxMessage = req.isServer ? 4096 : MAX_MESSAGE_CHARS;
    if ((body.Message || "").length > maxMessage || (body.Instructions || "").length > MAX_INSTRUCTION_CHARS) {
      return res.json({ Status: "Error", Error: `Message is limited to ${maxMessage} characters and Instructions to ${MAX_INSTRUCTION_CHARS}` });
    }

    const message = body.Message ? body.Message.trim() :
      `This is a generated audio with voice ${VoiceID}.`;
    const instructions = body.Instructions ? body.Instructions.trim() : "";

    let staticLevel = parseFloat(body.StaticNoise);
    if (isNaN(staticLevel) || staticLevel < 0 || staticLevel > 1) {
      staticLevel = 0.0;
    }

    const visualMode = normalizeVisualMode(typeof body.Visual === 'string' ? body.Visual : "");

    // Create a new job in MongoDB.
    const jobId = await AudioModel.createJob(VoiceID, message, instructions, staticLevel, visualMode);

    // Start asynchronous audio processing.
    processAudioClip(jobId, VoiceID, message, instructions, staticLevel, visualMode)
      .catch(err => logger.error(`Error processing audio clip ${jobId}: ${err.message}`, { error: err.message }));

    res.json({ TTSId: jobId });
  } catch (error) {
    logger.error("Error in /Generate route", { error: error.message });
    res.status(500).json({ error: error.message });
  }
});

/*
  POST /Status/:TTSId
  Returns the current job status. (POST to match the DayZ mod's REST plumbing, which is
  POST-only and the sole caller of this route - the other TTS routes are already POST.)
*/
router.post('/Status/:TTSId', requirePlayerOrServerAuth, async (req, res) => {
  try {
    const { TTSId } = req.params;
    const job = await AudioModel.getJob(TTSId);
    if (!job) return res.status(200).json({ Status: "NotFound" });
    res.json({ Status: job.status });
  } catch (error) {
    res.status(200).json({ Status: "Error" });
  }
});

/*
  POST /Download/:TTSId
  Returns the Base64 encoded MP4 file if the job succeeded.
*/
router.post('/Download/:TTSId', requirePlayerOrServerAuth, async (req, res) => {
  try {
    logger.info("TTS Download request", { params: req.params });
    const { TTSId } = req.params;
    const job = await AudioModel.getJob(TTSId);
    if (!job ) {
      logger.warn("TTS Download request: Not found", { params: req.params });
      return res.send("NotFound");
    }
    if (job.status !== 'Success' ) return res.send(job.status);
    res.send(job.file);
  } catch (error) {
    logger.info(`TTS Download request Error ${error.message}`, {error, params: req.params });
    res.send("Error");
  }
});

// hash -> Promise settling when <hash>.mp3 is in the cache. Concurrent jobs for the same
// text (an NPC greeting triggered by two players) await one OpenAI call instead of
// each paying for it and racing on the same file.
// ponytail: per-process; cluster workers can still double-bill on a simultaneous miss.
const inflightSpeech = new Map();

/**
 * Calls OpenAI TTS and places the clip at mp3Path. Written to a private temp name and
 * renamed into place, so the cache never holds a partially written file.
 */
async function fetchSpeech(voiceId, message, instructions, mp3Path) {
  const openai = createClient();
  const mp3Response = await openai.audio.speech.create({
    model: "gpt-4o-mini-tts",
    voice: voiceId,
    input: message,
    instructions: instructions,
  });
  const buffer = Buffer.from(await mp3Response.arrayBuffer());
  const tmpPath = `${mp3Path}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, buffer);
    try {
      fs.renameSync(tmpPath, mp3Path);
    } catch (err) {
      // Another worker won the rename and may have the file open: its copy is good.
      if (!fs.existsSync(mp3Path)) throw err;
    }
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

async function ensureCachedSpeech(hash, voiceId, message, instructions, mp3Path) {
  if (fs.existsSync(mp3Path)) {
    logger.info("Using cached File.", { hash });
    try { const now = new Date(); fs.utimesSync(mp3Path, now, now); } catch (_) { /* the age sweep is mtime-based: keep hot lines */ }
    return;
  }
  let pending = inflightSpeech.get(hash);
  if (!pending) {
    logger.info("Audio File not found in cache. Calling OpenAI TTS API.", { hash });
    pending = fetchSpeech(voiceId, message, instructions, mp3Path).finally(() => inflightSpeech.delete(hash));
    inflightSpeech.set(hash, pending);
  }
  await pending;
}

/*
  processAudioClip:
    - Computes a hash from (voice + message + instructions) for caching.
    - If the MP3 is not cached, calls the OpenAI TTS API (deduplicated per hash).
    - Standardizes the cached MP3 into a per-job WAV (44100 Hz, stereo) under temp/.
    - Encodes the WAV into the MP4 via convertToMp4.
    - Stores the Base64 MP4 in MongoDB and removes the per-job temp files.
*/
async function processAudioClip(jobId, voiceId, message, instructions, staticLevel, visualMode) {
  // Include voiceId in the cache key (a clip generated with one voice must not
  // be served for a request specifying a different voice), and delimit fields
  // with a NUL so "ab"+"c" can't collide with "a"+"bc".
  const hash = crypto.createHash('sha512').update([voiceId, message, instructions].join('\u0000')).digest('hex');
  const mp3FilePath = path.join(audioCachePath, hash + ".mp3");
  const tempDir = ensureDirExsist('temp');
  const wavFilePath = path.join(tempDir, jobId + ".wav");
  const mp4FilePath = path.join(tempDir, jobId + ".mp4");

  try {
    await ensureCachedSpeech(hash, voiceId, message, instructions, mp3FilePath);

    logger.info(`Standardizing audio file ${hash}`, { original: mp3FilePath, standardized: wavFilePath });
    try {
      await standardizeAudioFile(mp3FilePath, wavFilePath, "44100");
    } catch (err) {
      // Unreadable clip: evict so the next request re-fetches. Only on a decode failure -
      // a kill-timeout on an overloaded host says nothing about the file, and evicting
      // would re-bill a good clip.
      if (err.ffmpegExitCode !== undefined) fs.rmSync(mp3FilePath, { force: true });
      throw err;
    }

    await convertToMp4(wavFilePath, mp4FilePath, staticLevel, visualMode);
    const fileBase64 = fs.readFileSync(mp4FilePath).toString('base64');

    await AudioModel.updateJob(jobId, {
      status: 'Success',
      file: fileBase64,
      updatedAt: new Date()
    });
  } catch (error) {
    logger.error(`Error processing audio clip ${error.message}`, { error: error.message });
    await AudioModel.updateJob(jobId, {
      status: 'Error',
      error: error.message,
      updatedAt: new Date()
    });
  } finally {
    fs.rmSync(wavFilePath, { force: true });
    fs.rmSync(mp4FilePath, { force: true });
  }
}

/*
  convertToMp4:
    Converts an audio file (now a standardized WAV file) into an MP4 video with a visualization overlay.
    Supports:
      - "line": waveform visualization.
      - "none": black background.
    In every branch the audio is passed through a filter chain that splits and resamples it using the detected sample rate.
*/
async function convertToMp4(inputPath, outputPath, staticLevel, visualMode) {
  // Probe the standardized file for its sample rate.
  let sampleRate;
  try {
    sampleRate = await getAudioSampleRate(inputPath);
    logger.info("TTS audio sample rate detected", { sampleRate });
  } catch (err) {
    logger.warn("Could not retrieve sample rate, defaulting to 8000 Hz", { error: err.message });
    sampleRate = "8000";
  }
  
  // Base encoding arguments (for video output; audio is processed in the filter chain).
  const baseArgs = [
    '-c:v', 'libx264',
    '-profile:v', 'baseline',
    '-preset', 'veryslow',
    '-crf', '40',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '16k',
    '-r', '8'  // output video fps
  ];
  
  let ffmpegArgs = [];
  
  if (visualMode === "line") {
    if (staticLevel <= 0) {
      // No static noise: split the audio so one branch is used for showwaves and the other is resampled.
      const filterComplex = `[0:a]asplit=2[audio][waveIn]; ` +
                              `[waveIn]showwaves=s=48x48:mode=line:colors=rainbow[v]; ` +
                              `[audio]aresample=${sampleRate}[audioOut]`;
      ffmpegArgs = [
        '-y',
        '-i', inputPath,
        '-filter_complex', filterComplex,
        '-map', '[v]',
        '-map', '[audioOut]'
      ].concat(baseArgs, [outputPath]);
    } else {
      // With static noise: mix dynamic noise, reset timestamps, split, and resample.
      const randomSeed = Math.floor(Math.random() * 100000);
      const noiseInput = `anoisesrc=seed=${randomSeed}:c=white`;
      const randomPeriod = (Math.random() * 3 + 3).toFixed(2);
      const randomOnTime = (Math.random() * 0.3 + 0.3).toFixed(2);
      const volumeExpr = `${staticLevel}*(0.18+if(lt(mod(t,${randomPeriod}),${randomOnTime}),(0.4+0.1*sin(20*t)),(0.05+0.05*sin(5*t))))`;
      
      const filterComplex = "[1:a]volume='" + volumeExpr + "':eval=frame[static]; " +
                            "[0:a][static]amix=inputs=2:duration=first:weights='1 0.8'[mix]; " +
                            "[mix]asetpts=PTS-STARTPTS,asplit=2[audio][waveIn]; " +
                            "[waveIn]showwaves=s=48x48:mode=line:colors=rainbow[v]; " +
                            "[audio]aresample=" + sampleRate + "[audioOut]";
    
      ffmpegArgs = [
        '-y',
        '-i', inputPath,
        '-f', 'lavfi',
        '-i', noiseInput,
        '-filter_complex', filterComplex,
        '-map', '[v]',
        '-map', '[audioOut]'
      ].concat(baseArgs, [outputPath]);
    }
  } else {
    // visualMode "none": black background.
    if (staticLevel <= 0) {
      const filterComplex = `[0:a]aresample=${sampleRate}[audioOut]`;
      ffmpegArgs = [
        '-y',
        '-i', inputPath,
        '-f', 'lavfi',
        '-i', 'color=c=black:s=48x48',
        '-filter_complex', filterComplex,
        '-map', '1:v',
        '-map', '[audioOut]'
      ].concat(baseArgs, ['-shortest', outputPath]);
    } else {
      const randomSeed = Math.floor(Math.random() * 100000);
      const noiseInput = `anoisesrc=seed=${randomSeed}:c=white`;
      const randomPeriod = (Math.random() * 3 + 3).toFixed(2);
      const randomOnTime = (Math.random() * 0.3 + 0.3).toFixed(2);
      const volumeExpr = `${staticLevel}*(0.18+if(lt(mod(t,${randomPeriod}),${randomOnTime}),(0.4+0.1*sin(20*t)),(0.05+0.05*sin(5*t))))`;
      
      const filterComplex = "[1:a]volume='" + volumeExpr + "':eval=frame[static]; " +
                              "[0:a][static]amix=inputs=2:duration=first:weights='1 0.8'[mix]; " +
                              "[mix]asetpts=PTS-STARTPTS,aresample=" + sampleRate + "[audioOut]";
      
      ffmpegArgs = [
        '-y',
        '-i', inputPath,
        '-f', 'lavfi',
        '-i', noiseInput,
        '-f', 'lavfi',
        '-i', 'color=c=black:s=48x48',
        '-filter_complex', filterComplex,
        '-map', '2:v',
        '-map', '[audioOut]'
      ].concat(baseArgs, ['-shortest', outputPath]);
    }
  }
  
  // Run FFmpeg with the constructed arguments.
  let code;
  try {
    ({ code } = await runFfmpeg(ffmpegArgs, 'encode'));
  } catch (err) {
    logger.error('FFmpeg encountered an error', { error: err.message, inputPath, outputPath });
    throw err;
  }
  if (code !== 0) {
    const errorMessage = `FFmpeg exited with code ${code}`;
    logger.error(errorMessage, { inputPath, outputPath });
    throw new Error(errorMessage);
  }
}

module.exports = router;
module.exports.stageBinary = stageBinary; // for test-media.js
