// Tees console.log/info/warn/error into a log file, so problems in the
// packaged app (which has no terminal) can be read afterwards. On macOS the
// file is ~/Library/Logs/Scry/scry.log, also listed in Console.app. When it
// passes maxBytes it is renamed to scry.log.1 (replacing the previous one).
const fs = require('fs');
const path = require('path');
const util = require('util');

function teeConsoleToFile(file, { maxBytes = 5 * 1024 * 1024 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let size = 0;
  try { size = fs.statSync(file).size; } catch (_) { /* new file */ }
  const write = (level, args) => {
    const line = `${new Date().toISOString()} ${level.padEnd(5)} ${util.format(...args)}\n`;
    try {
      if (size + line.length > maxBytes) {
        fs.renameSync(file, file + '.1');
        size = 0;
      }
      fs.appendFileSync(file, line);
      size += Buffer.byteLength(line);
    } catch (_) { /* never let logging break the app */ }
  };
  for (const level of ['log', 'info', 'warn', 'error']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => { orig(...args); write(level === 'log' ? 'info' : level, args); };
  }
  return file;
}

module.exports = { teeConsoleToFile };
