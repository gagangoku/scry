// Runs lib/claude-chat.js sync() off the main thread (see syncInWorker).
'use strict';
const { parentPort, workerData } = require('worker_threads');
const { sync } = require('./claude-chat');

try {
  parentPort.postMessage(sync(workerData || {}));
} catch (err) {
  parentPort.postMessage({ error: err && err.message ? err.message : String(err) });
}
