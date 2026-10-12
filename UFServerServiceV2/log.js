/**
 * Logging module using Winston logger
 * 
 * Example usage of the logger:
 * 
 * // In your main application file:
 * const logger = require('./log.js').initializeLogger();
 * global.logger = logger; // Make it available globally if needed
 * 
 * // Basic logging at different levels
 * logger.error('Critical error occurred', { error: err });
 * logger.warn('Warning: resource usage high', { memoryUsage: process.memoryUsage() });
 * logger.info('Server started successfully', { port: 3000 });
 * logger.debug('Processing request', { method: 'GET', path: '/api/users' });
 */

const winston = require('winston');
const path = require('path');
const { readFileSync } = require('fs');
const DailyRotateFile = require('winston-daily-rotate-file');
const { Writable } = require('stream');

/**
 * Reads the operator's LogLevel and LogToFile straight from config.json.
 * The logger is initialized BEFORE configLoader runs (global.config is still
 * undefined at that point), so reading global.config here always yielded
 * undefined. SAVEPATH is already set by the time this runs, so read the file.
 * @returns {{ level: string|null, logToFile: boolean }}
 */
function readLogConfig() {
  try {
    const cfgPath = path.join(global.SAVEPATH || '.', 'config.json');
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
    const v = raw.LogToFile;
    return {
      // winston drops EVERY line (errors included) for an unknown level such as "Debug" or "trace".
      level: (() => {
        const l = typeof raw.LogLevel === 'string' ? raw.LogLevel.trim().toLowerCase() : '';
        return ['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly'].includes(l) ? l : null;
      })(),
      // same contract as configLoader.toBool(x, true): absent means on, "false"/0/no/off means off
      logToFile: !(v === false || v === 0 || (typeof v === 'string' && ['false', '0', 'no', 'off'].includes(v.trim().toLowerCase())))
    };
  } catch (_) {
    return { level: null, logToFile: true };
  }
}

// winston's json() serializes an Error-valued meta field as {} (its properties are
// non-enumerable), so `logger.error('x', { error: err })` lost the message and stack.
const errorMeta = winston.format((info) => {
  for (const key of Object.keys(info)) {
    const v = info[key];
    if (v instanceof Error) info[key] = { message: v.message, code: v.code, stack: v.stack };
  }
  return info;
});

/**
 * Initializes and configures the Winston logger
 * @returns {winston.Logger} Configured logger instance
 */
function initializeLogger() {
  // Ensure global SAVEPATH is set; default to current directory if not
  const savePath = global.SAVEPATH || '.';

  // Create an in-memory log history to cache log messages.
  // This global array will be used to send old logs when the console window opens.
  global.logHistory = [];

  // Create a writable stream that caches logs in the global.logHistory array.
  const logStream = new Writable({
    write(chunk, encoding, callback) {
      const message = chunk.toString();
      global.logHistory.push(message);
      // (Optional) Limit history size, for example to last 1000 messages:
      if (global.logHistory.length > 1000) {
        global.logHistory.shift();
      }
      callback();
    }
  });

  // Determine default log level:
  // - Dev (plain Node, or `electron .` via npm run start): default to 'debug'
  // - Packaged Electron app or pkg binary: use config or default to 'info'
  // process.defaultApp is true when running `electron .` (dev), undefined in packaged builds
  const isPackaged = Boolean(process.pkg || (process.versions?.electron && !process.defaultApp));
  const { level: configuredLevel, logToFile } = readLogConfig();
  const logLevel = isPackaged ? (configuredLevel || 'info') : (configuredLevel || 'debug');

  console.log(`Log level set to: ${logLevel}`); // Log the determined log level
  // Create Winston logger with base configuration
  const logger = winston.createLogger({
    level: logLevel,
    // Configure default log format with timestamp and JSON structure
    format: winston.format.combine(
      errorMeta(),
      winston.format.timestamp({ format: () => new Date().toLocaleString() }),
      winston.format.json()
    ),
    // Set up transports (output destinations)
    transports: [
      // Console transport with colorized output for better readability
      new winston.transports.Console({
        format: winston.format.combine(
          winston.format.colorize(),
          winston.format.simple()
        )
      })
    ]
  });

  // Add a daily rotating file transport unless the operator turned LogToFile off
  if (logToFile) logger.add(new DailyRotateFile({
    filename: path.join(savePath, 'logs', 'UF-%DATE%.log'),
    datePattern: 'YYYY-MM-DD',
    zippedArchive: false,
    maxSize: '128m',
    maxFiles: '30d',
    // Match the configured level so that setting LogLevel: "debug" actually
    // captures debug output to the log file (it was hard-pinned to 'info').
    level: logLevel
  }));

  // Add the stream transport to capture logs in the in-memory cache.
  logger.add(new winston.transports.Stream({ stream: logStream }));

  return logger;
}

module.exports = { initializeLogger };
