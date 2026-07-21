
const express = require('express');
const router = express.Router();
const fs = require('fs');
const { promises: fsPromises } = fs;
const os = require('os');
const path = require('path');
const { exec, execSync } = require('child_process');
const https = require('https');
const http = require('http');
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

function detectImageConversionTool() {
     if (process.platform === 'win32') {
          // Windows: Use texconv.exe
          let texconvPath;
          if (process.defaultApp) {
                texconvPath = path.join(global.rootPath || __dirname, 'bin', 'texconv.exe');
          } else {
                texconvPath = path.join(path.dirname(process.execPath), 'texconv.exe');
          }
          
          if (fs.existsSync(texconvPath)) {
                imageConversionTool = { type: 'texconv', path: texconvPath };
                imageConversionAvailable = true;
                logger.info(`Image conversion: Using texconv at ${texconvPath}`);
                return;
          }
     }
     
     // Check for bundled magick binary next to the executable (Linux pkg builds)
     if (process.pkg && process.platform !== 'win32') {
          const bundledMagick = path.join(path.dirname(process.execPath), 'bin', 'magick');
          if (fs.existsSync(bundledMagick)) {
               // Copy to temp dir and make executable so we can invoke it
               const tempDir = os.tmpdir();
               const targetPath = path.join(tempDir, 'uf-magick');
               if (!fs.existsSync(targetPath)) {
                    fs.copyFileSync(bundledMagick, targetPath);
                    try { fs.chmodSync(targetPath, 0o755); } catch (e) { /* ignore */ }
               }
               // Verify it works and has DDS support
               try {
                    const ver = execSync(`"${targetPath}" -version 2>/dev/null`, { encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'] });
                    if (ver.includes('ImageMagick')) {
                         const fmts = execSync(`"${targetPath}" identify -list format 2>/dev/null`, { encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'] });
                         if (fmts.includes('DDS')) {
                              const useMagick7 = ver.includes('Version: ImageMagick 7');
                              imageConversionTool = { type: 'imagemagick', command: targetPath, version: useMagick7 ? 7 : 6 };
                              imageConversionAvailable = true;
                              logger.info(`Image conversion: Using bundled ImageMagick at ${targetPath}`);
                              return;
                         }
                    }
               } catch (e) {
                    logger.debug('Bundled magick binary failed verification, falling back to system ImageMagick');
               }
          }
     }

     // Linux/macOS: Check for ImageMagick (supports DDS with DXT5 compression)
     try {
          // Check if ImageMagick is installed and supports DDS
          const magickVersion = execSync('magick -version 2>/dev/null || convert -version 2>/dev/null', { 
                encoding: 'utf8',
                timeout: 5000,
                stdio: ['pipe', 'pipe', 'pipe']
          });
          
          if (magickVersion.includes('ImageMagick')) {
                // Check if DDS is supported
                const formats = execSync('magick identify -list format 2>/dev/null || identify -list format 2>/dev/null', {
                     encoding: 'utf8',
                     timeout: 5000,
                     stdio: ['pipe', 'pipe', 'pipe']
                });
                
                if (formats.includes('DDS')) {
                     // Determine if using ImageMagick 7 (magick command) or 6 (convert command)
                     const useMagick7 = magickVersion.includes('Version: ImageMagick 7');
                     imageConversionTool = { 
                          type: 'imagemagick', 
                          command: useMagick7 ? 'magick' : 'convert',
                          version: useMagick7 ? 7 : 6
                     };
                     imageConversionAvailable = true;
                     logger.info(`Image conversion: Using ImageMagick ${useMagick7 ? '7' : '6'} for DDS conversion`);
                     return;
                }
          }
     } catch (e) {
          // ImageMagick not available or error checking
          logger.debug('ImageMagick not detected or DDS not supported');
     }
     
     // Fallback: Check for texconv on Linux (wine or native build)
     if (process.platform !== 'win32') {
          const texconvLinuxPath = path.join(path.dirname(process.execPath), 'bin', 'texconv');
          if (fs.existsSync(texconvLinuxPath)) {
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
const DOWNLOAD_TIMEOUT_MS = 20000;

function downloadFile(fileUrl, destination) {
     const client = fileUrl.startsWith('https') ? https : http;
     return new Promise((resolve, reject) => {
          // Settle exactly once. The original code only handled request-phase and
          // file-write errors, so a socket reset mid-body (response 'error') left
          // the promise pending forever and hung the awaiting request. It also had
          // no timeout or size cap.
          let settled = false;
          const finish = (err) => {
                if (settled) return;
                settled = true;
                if (err) {
                     fs.unlink(destination, () => {}); // Cleanup on error.
                     logger.error(`downloadFile: ${err.message}`);
                     reject(err);
                } else {
                     logger.debug(`downloadFile: File downloaded to ${destination}`);
                     resolve();
                }
          };

          const request = client.get(fileUrl, (response) => {
                if (response.statusCode !== 200) {
                     response.resume(); // drain so the socket can be reused/closed
                     return finish(new Error(`Failed to download file. HTTP Status Code: ${response.statusCode}`));
                }
                let downloaded = 0;
                response.on('data', (chunk) => {
                     downloaded += chunk.length;
                     if (downloaded > DOWNLOAD_MAX_BYTES) {
                          finish(new Error('Downloaded file exceeds size limit'));
                          request.destroy();
                     }
                });
                response.on('error', (err) => finish(err));
                const file = fs.createWriteStream(destination);
                file.on('finish', () => file.close(() => finish()));
                file.on('error', (err) => finish(err));
                response.pipe(file);
          });
          request.on('error', (err) => finish(err));
          request.setTimeout(DOWNLOAD_TIMEOUT_MS, () => {
                request.destroy(new Error('Download timed out'));
          });
     });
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
     
     // Cleanup any existing files
     if (fs.existsSync(inputFilePath)) {
          fs.unlinkSync(inputFilePath);
     }
     if (fs.existsSync(ddsOutputFile)) {    
          fs.unlinkSync(ddsOutputFile);
     }
     
     // Download the PNG
     await downloadFile(imageUrl, inputFilePath);

     // Build and run the conversion command based on available tool
     let conversionCommand;
     
     switch (imageConversionTool.type) {
          case 'texconv':
                // Windows texconv.exe
                conversionCommand = `"${imageConversionTool.path}" -f DXT5 -o "${tmpDir}" "${inputFilePath}"`;
                break;
                
          case 'imagemagick':
                // ImageMagick (Linux/macOS/Windows)
                // Use DXT5 compression for DDS output
                conversionCommand = `${imageConversionTool.command} "${inputFilePath}" -define dds:compression=dxt5 "${ddsOutputFile}"`;
                break;
                
          case 'texconv-linux':
                // Linux native texconv (if available)
                conversionCommand = `"${imageConversionTool.path}" -f DXT5 -o "${tmpDir}" "${inputFilePath}"`;
                break;
                
          default:
                throw new Error('Unknown image conversion tool type');
     }
     
     logger.info(`convertPngToDdsBase64: Running conversion command`);
     await execCommand(conversionCommand);

     // Read the DDS file and return its Base64 encoding
     const ddsBuffer = await fsPromises.readFile(ddsOutputFile);
     const base64DDS = ddsBuffer.toString('base64');
     logger.info(`convertPngToDdsBase64: Conversion successful`);

     // Cleanup temporary files
     try {
          fs.unlinkSync(inputFilePath);
          fs.unlinkSync(ddsOutputFile);
     } catch(err) {
          logger.error(`convertPngToDdsBase64: Error cleaning up temporary files: ${err.message}`);
     }
     
     return base64DDS;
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
