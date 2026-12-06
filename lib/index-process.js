// The search index's own process (see lib/index-client.js). It holds the
// SearchIndex and answers {id, op} messages: init, update, candidates, save.
// Runs under Electron's utilityProcess (process.parentPort) in the app, or
// under child_process.fork (process.send) in Node.
const { SearchIndex } = require('./index');

const port = process.parentPort;
const send = (m) => (port ? port.postMessage(m) : process.send(m));
const onMessage = (fn) => (port ? port.on('message', (e) => fn(e.data)) : process.on('message', fn));

let index = null;
onMessage(async (m) => {
  try {
    let result;
    if (m.op === 'init') index = new SearchIndex({ file: m.file, dirs: m.dirs });
    else if (m.op === 'update') result = await index.update();
    else if (m.op === 'candidates') {
      const c = index.candidates(m.query);
      result = c === null ? null : [...c];
    } else if (m.op === 'save') index.save();
    else throw new Error(`unknown op ${m.op}`);
    send({ id: m.id, result });
  } catch (err) {
    send({ id: m.id, error: err.message });
  }
});

// Stopped (the app quits): keep what is indexed so far. Between reads the
// index is consistent, so a run cut short resumes from here next launch.
process.on('SIGTERM', () => {
  try { if (index) index.save(); } catch (_) { /* best effort */ }
  process.exit(0);
});

// Under fork, the app going away disconnects us: save what is indexed.
if (!port) {
  process.on('disconnect', () => {
    try { if (index) index.save(); } catch (_) { /* best effort */ }
    process.exit(0);
  });
}
