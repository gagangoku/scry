// The search index's own process (see lib/index-client.js). It holds the
// word index (SearchIndex) and smart search's session index (SemanticIndex,
// with the embedding model), and answers {id, op} messages: init, update,
// candidates, smart, smartStatus, save.
// Runs under Electron's utilityProcess (process.parentPort) in the app, or
// under child_process.fork (process.send) in Node.
const os = require('os');
const { SearchIndex } = require('./index');
const { SemanticIndex } = require('./semantic');
const { Embedder, modelAvailable, DEFAULT_MODEL_DIR } = require('./embedder');

const port = process.parentPort;
const send = (m) => (port ? port.postMessage(m) : process.send(m));
const onMessage = (fn) => (port ? port.on('message', (e) => fn(e.data)) : process.on('message', fn));
const log = (msg) => console.log(`scry index: ${msg}`);

let index = null;
let semantic = null;

// Waits for p at most ms; the search goes on with what is indexed so far.
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);

onMessage(async (m) => {
  try {
    let result;
    if (m.op === 'init') {
      index = new SearchIndex({ file: m.file, dirs: m.dirs });
      if (m.semanticFile) {
        const modelDir = m.modelDir || DEFAULT_MODEL_DIR;
        const embedder = modelAvailable(modelDir)
          // Half the cores at most: indexing runs in the background.
          ? new Embedder({ modelDir, threads: Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2))) })
          : null;
        if (!embedder) log(`no model in ${modelDir}: smart search uses words and times only`);
        semantic = new SemanticIndex({ file: m.semanticFile, dirs: m.dirs, embedder, wordIndex: index, log });
      }
    } else if (m.op === 'update') {
      result = await index.update();
      // Reading new lines for smart search is quick; embedding them runs on
      // in the background.
      if (semantic) semantic.update().catch((err) => log(`smart index update failed: ${err.message}`));
    } else if (m.op === 'candidates') {
      const c = index.candidates(m.query);
      result = c === null ? null : [...c];
    } else if (m.op === 'smart') {
      if (!semantic) throw new Error('smart search is off');
      await within(Promise.all([index.update(), semantic.update()]), m.waitMs || 2000);
      result = await semantic.search({ query: m.query, dirs: m.dirs, limit: m.limit, now: m.now });
    } else if (m.op === 'smartStatus') {
      result = semantic ? semantic.status() : null;
    } else if (m.op === 'save') {
      index.save();
      if (semantic) semantic.save();
    } else throw new Error(`unknown op ${m.op}`);
    send({ id: m.id, result });
  } catch (err) {
    send({ id: m.id, error: err.message });
  }
});

const saveAll = () => {
  try { if (index) index.save(); } catch (_) { /* best effort */ }
  try { if (semantic) semantic.save(); } catch (_) { /* best effort */ }
};

// Stopped (the app quits): keep what is indexed so far. Between reads the
// index is consistent, so a run cut short resumes from here next launch.
process.on('SIGTERM', () => {
  saveAll();
  process.exit(0);
});

// Under fork, the app going away disconnects us: save what is indexed.
if (!port) {
  process.on('disconnect', () => {
    saveAll();
    process.exit(0);
  });
}
