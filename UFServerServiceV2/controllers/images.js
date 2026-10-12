
const express = require('express');
const router = express.Router();
const fs = require('fs');
const { promises: fsPromises } = fs;
const path = require('path');
const { exec, execFileSync } = require('child_process');
const https = require('https');
const http = require('http');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { createLogger, NormalizeToGUID, ensureDirExsist, GenerateLimiter } = require('../utils');
const { requireServerAuth, requirePlayerOrServerAuth } = require('../auth/utils');
const logger = createLogger(global.logger, 'images');

// Both routes are expensive one-shot ops (up to a 25MB download plus a
// texconv/ImageMagick subprocess), and there is no poll route, so a router-wide
// limiter is safe. Placed here (not at Router() creation) because GenerateLimiter
// is imported above - referencing it earlier would hit the TDZ.
router.use(GenerateLimiter(global.config.RequestLimitImages || 30, 10));

// Import the Discord utility function.
const { GetDiscordObj, RefreshDiscordAvatar } = require('../discord/dsUtils.js');
const crypto = require('crypto');

// Detect available image conversion tool at startup
let imageConversionTool = null;
let imageConversionAvailable = false;

// Where a shipped binary can live, depending on how the service runs:
//   packaged Electron: extraFiles put texconv.exe next to the executable
//   pkg build:         bin/ next to the executable (build:linux copies ffmpeg + magick there)
//   source (node bin.js / npm run dev / electron .): the repo's bin/ folder
const exeDir = path.dirname(process.execPath);
const repoBinDir = path.join(global.rootPath || path.join(__dirname, '..'), 'bin');
const firstExisting = (...candidates) => candidates.find(p => fs.existsSync(p));

// Copies a shipped binary into SAVEPATH/bin (the service's own data directory, not the
// shared system temp dir where any local user could plant a file under the expected name)
// and returns the staged path. Always re-copied at boot, via temp + rename so a worker that
// is already executing the previous copy is not disturbed. Same helper as controllers/tts.js.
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

// Runs `command -version` / `command identify -list format` without a shell, so it is the
// same on Windows (where `2>/dev/null` is a file path) and POSIX. Returns the tool
// descriptor when the binary is ImageMagick with DDS support, else null.
function probeMagick(command) {
     const run = (args) => execFileSync(command, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
     try {
          const ver = run(['-version']);
          if (!ver.includes('ImageMagick')) return null;
          const useMagick7 = ver.includes('Version: ImageMagick 7');
          const fmts = useMagick7 ? run(['identify', '-list', 'format']) : execFileSync('identify', ['-list', 'format'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
          if (!fmts.includes('DDS')) return null;
          return { type: 'imagemagick', command, version: useMagick7 ? 7 : 6 };
     } catch (e) {
          return null;
     }
}

function detectImageConversionTool() {
     if (process.platform === 'win32') {
          const texconvPath = firstExisting(path.join(exeDir, 'texconv.exe'), path.join(exeDir, 'bin', 'texconv.exe'), path.join(repoBinDir, 'texconv.exe'));
          if (texconvPath) {
                imageConversionTool = { type: 'texconv', path: texconvPath };
                imageConversionAvailable = true;
                logger.info(`Image conversion: Using texconv at ${texconvPath}`);
                return;
          }
     }

     // Shipped magick binary (pkg build or source checkout), staged as an executable copy:
     // a pkg snapshot cannot be executed in place.
     if (process.platform !== 'win32') {
          const bundledMagick = firstExisting(path.join(exeDir, 'bin', 'magick'), path.join(repoBinDir, 'magick'));
          if (bundledMagick) {
               const targetPath = stageBinary(bundledMagick, 'uf-magick');
               const tool = probeMagick(targetPath);
               if (tool) {
                    imageConversionTool = tool;
                    imageConversionAvailable = true;
                    logger.info(`Image conversion: Using bundled ImageMagick at ${targetPath}`);
                    return;
               }
               logger.debug('Bundled magick binary failed verification, falling back to system ImageMagick');
          }
     }

     // System ImageMagick 7 (`magick`) or 6 (`convert`; on Windows `convert` is a disk
     // utility, which the 'ImageMagick' version check rejects).
     const systemTool = probeMagick('magick') || probeMagick('convert');
     if (systemTool) {
          imageConversionTool = systemTool;
          imageConversionAvailable = true;
          logger.info(`Image conversion: Using ImageMagick ${systemTool.version} for DDS conversion`);
          return;
     }

     // Fallback: a native/wine texconv build shipped in bin/
     if (process.platform !== 'win32') {
          const texconvLinuxPath = firstExisting(path.join(exeDir, 'bin', 'texconv'), path.join(repoBinDir, 'texconv'));
          if (texconvLinuxPath) {
                imageConversionTool = { type: 'texconv-linux', path: texconvLinuxPath };
                imageConversionAvailable = true;
                logger.info(`Image conversion: Using Linux texconv at ${texconvLinuxPath}`);
                return;
          }
     }

     logger.warn('Image conversion: No supported tool found (texconv or ImageMagick with DDS support)');
     logger.warn('On Linux, install ImageMagick: apt install imagemagick or dnf install ImageMagick');
}

// Detect tool on module load
detectImageConversionTool();

/*
    Helper: downloadFile
*/
const DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024; // 25 MB cap
// The mod gives up after 30 s and /Images/Discord may download twice (stale URL, then the
// refreshed one), so each download gets 20 s in total; an avatar is well under 1 MB.
const DOWNLOAD_TIMEOUT_MS = 10000;            // idle (no bytes) timeout
const DOWNLOAD_TOTAL_MS = 20000;              // overall deadline, so a slow drip cannot hold the request open

// Streams the body to `destination` through stream.pipeline: on any failure (non-200,
// size cap, idle timeout, deadline, socket reset) pipeline destroys every stream, so the
// file descriptor is closed before the partial file is removed. The old hand-rolled
// response.pipe(file) left the WriteStream (and its fd) open on each of those paths.
async function downloadFile(fileUrl, destination, { timeoutMs = DOWNLOAD_TIMEOUT_MS, totalMs = DOWNLOAD_TOTAL_MS, maxBytes = DOWNLOAD_MAX_BYTES } = {}) {
     const client = fileUrl.startsWith('https') ? https : http;
     try {
          await new Promise((resolve, reject) => {
                const request = client.get(fileUrl, { signal: AbortSignal.timeout(totalMs) }, (response) => {
                     if (response.statusCode !== 200) {
                          response.resume(); // drain so the socket can be reused/closed
                          return reject(new Error(`Failed to download file. HTTP Status Code: ${response.statusCode}`));
                     }
                     let downloaded = 0;
                     const sizeCap = new Transform({
                          transform(chunk, encoding, callback) {
                                downloaded += chunk.length;
                                if (downloaded > maxBytes) return callback(new Error('Downloaded file exceeds size limit'));
                                callback(null, chunk);
                          }
                     });
                     pipeline(response, sizeCap, fs.createWriteStream(destination)).then(resolve, reject);
                });
                request.on('error', reject);
                request.setTimeout(timeoutMs, () => request.destroy(new Error('Download timed out')));
          });
          logger.debug(`downloadFile: File downloaded to ${destination}`);
     } catch (err) {
          fs.rmSync(destination, { force: true }); // Cleanup on error.
          logger.error(`downloadFile: ${err.message}`);
          throw err;
     }
}

/*
    Helper: execCommand
*/
function execCommand(command) {
     logger.debug(`execCommand: Executing command: ${command}`);
     return new Promise((resolve, reject) => {
          exec(command, (error, stdout, stderr) => {
                if (error) {
                     logger.error(`execCommand: Command failed: ${command}\nError: ${error.message}`);
                     return reject(new Error(`Command failed: ${command}\nError: ${error.message}`));
                }
                logger.debug(`execCommand: stdout: ${stdout}, stderr: ${stderr}`);
                resolve({ stdout, stderr });
          });
     });
}

/*
    Helper: convertPngToDdsBase64
    Supports multiple backends:
    - Windows: texconv.exe (DirectX)
    - Linux/macOS: ImageMagick (magick/convert with DDS support)
*/
async function convertPngToDdsBase64(imageUrl) {
     if (!imageConversionAvailable || !imageConversionTool) {
          throw new Error('Image conversion to DDS is not available. On Windows, ensure texconv.exe is present. On Linux, install ImageMagick with DDS support.');
     }
     
     logger.info(`convertPngToDdsBase64: Converting image from ${imageUrl}`);
     const randomNum = Math.floor(Math.random() * 90000) + 10000;
     const urlHash = crypto.createHash('sha256').update(`${imageUrl}+${randomNum}`).digest('hex');
     const tmpDir = ensureDirExsist('temp');
    
     const inputFilePath = path.join(tmpDir, `${urlHash}.png`);
     const ddsOutputFile = path.join(tmpDir, `${urlHash}.dds`);

     // Build the conversion command based on available tool
     let conversionCommand;

     switch (imageConversionTool.type) {
          case 'texconv':
                // Windows texconv.exe
                conversionCommand = `"${imageConversionTool.path}" -f DXT5 -o "${tmpDir}" "${inputFilePath}"`;
                break;

          case 'imagemagick':
                // ImageMagick (Linux/macOS/Windows)
                // Use DXT5 compression for DDS output
                conversionCommand = `"${imageConversionTool.command}" "${inputFilePath}" -define dds:compression=dxt5 "${ddsOutputFile}"`;
                break;

          case 'texconv-linux':
                // Linux native texconv (if available)
                conversionCommand = `"${imageConversionTool.path}" -f DXT5 -o "${tmpDir}" "${inputFilePath}"`;
                break;

          default:
                throw new Error('Unknown image conversion tool type');
     }

     // The temp files are removed on every path: a failed conversion (webp/gif/non-image
     // body behind an extension-less avatar URL) used to leave the PNG and a partial DDS behind.
     try {
          await downloadFile(imageUrl, inputFilePath);
          logger.info(`convertPngToDdsBase64: Running conversion command`);
          await execCommand(conversionCommand);
          const base64DDS = (await fsPromises.readFile(ddsOutputFile)).toString('base64');
          logger.info(`convertPngToDdsBase64: Conversion successful`);
          return base64DDS;
     } finally {
          fs.rmSync(inputFilePath, { force: true });
          fs.rmSync(ddsOutputFile, { force: true });
     }
}

/*
    Endpoint: POST /Download
*/
router.post('/Download', requireServerAuth, async (req, res) => {
     const imageUrl = req.body.ImageURL;
     logger.debug(`/Download: Request received for ${imageUrl}`);
     if (!imageUrl) {
          logger.warn(`/Download: Missing ImageURL`);
          return res.status(400).json({ error: "ImageURL is required" });
     }
     try {
          const base64DDS = await convertPngToDdsBase64(imageUrl);
          logger.debug(`/Download: Conversion completed for ${imageUrl}`);
          res.set('Content-Type', 'text/plain');
          return res.send(base64DDS);
     } catch (err) {
          logger.error(`/Download: Error converting image for ${imageUrl}: ${err.message}`);
          return res.status(500).json({ error: err.message });
     }
});

/*
    Endpoint: POST /Discord/:GUID
*/
router.post('/Discord/:GUID', requirePlayerOrServerAuth, async (req, res) => {
     if (req.params.GUID === "own") {
          // "own" resolves to the player token's GUID (set by the middleware).
          // Server-auth requests have no player identity, so "own" is invalid there.
          req.params.GUID = req.GUID;
     }
     if (!req.params.GUID || req.params.GUID === "own") {
          return res.status(400).send("BadRequest");
     }
     const GUID = NormalizeToGUID(req.params.GUID);
     logger.info(`Discord avatar request`, { GUID });
     try {
          // rethrow=true: a transient DB failure surfaces via the outer catch
          // as a retryable 500, not a terminal 404 for a linked player.
          const discordObj = await GetDiscordObj(GUID, true);
          if (!discordObj || !discordObj.id || discordObj.id === "0") {
                logger.warn(`/Discord/${GUID}: Discord not linked`);
                return res.status(404).send("NotFound");
          }
          // Try the stored avatar URL first. If it's missing or fails to download
          // (Discord rotates the avatar hash whenever the user changes their
          // avatar, so a stored URL can 404), re-fetch the current one via the
          // bot using the Discord user ID, persist it, and retry once.
          try {
                if (!discordObj.avatar) throw new Error("no stored avatar URL");
                const base64DDS = await convertPngToDdsBase64(discordObj.avatar);
                logger.debug(`/Discord/${GUID}: Conversion successful`);
                return res.send(base64DDS);
          } catch (staleErr) {
                logger.warn(`/Discord/${GUID}: stored avatar failed (${staleErr.message}) - refreshing from Discord`, { discordId: discordObj.id });
                const freshUrl = await RefreshDiscordAvatar(GUID, discordObj.id);
                if (!freshUrl) {
                     logger.warn(`/Discord/${GUID}: Discord avatar not found`);
                     return res.status(404).send("NotFound");
                }
                const base64DDS = await convertPngToDdsBase64(freshUrl);
                logger.debug(`/Discord/${GUID}: served refreshed avatar`);
                return res.send(base64DDS);
          }
     } catch (err) {
          logger.error(`/Discord/${GUID}: Error: ${err.message}`, {err});
          return res.status(500).send("Error");
     }
});

module.exports = router;
// for test-media.js
module.exports.downloadFile = downloadFile;
module.exports.getImageConversionTool = () => imageConversionTool;
module.exports.stageBinary = stageBinary;
