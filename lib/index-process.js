// The process of the search index (see lib/index-client.js). It has the
// word index (SearchIndex) and the smart search index (SemanticIndex). It
// downloads the smart search model when the user sets up smart search. It
// answers {id, op} messages: init, update, candidates, smart, smartStatus,
// smartSetup, smartCancel, save.
// In the app it runs in a utilityProcess of Electron (process.parentPort).
// In Node it runs with child_process.fork (process.send).
//
// Smart search set-up: the model is not in the app. Until the user sets up
// smart search, it matches only words and times. smartSetup records the
// choice (<models dir>/smart-search.json), downloads the model into
// `modelDir` and shows the progress, then embeds all sessions in the
// background. If the app stops during the download, the download continues
// at the next launch, because the choice is recorded.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SearchIndex } = require('./index');
const { SemanticIndex } = require('./semantic');
const { Embedder, modelAvailable, DEFAULT_MODEL_DIR } = require('./embedder');
const { downloadModel, TOTAL_BYTES } = require('./model-download');

const port = process.parentPort;
const send = (m) => (port ? port.postMessage(m) : process.send(m));
const onMessage = (fn) => (port ? port.on('message', (e) => fn(e.data)) : process.on('message', fn));
const log = (msg) => console.log(`scry index: ${msg}`);

// In the app, downloads use the net module of Electron (the network stack of
// Chromium, which uses the proxy settings, PAC files and certificates of the
// Mac). In Node (tests), downloads use fetch.
function netFetch() {
  if (port) {
    try {
      const { net } = require('electron');
      if (net && typeof net.fetch === 'function') return net.fetch.bind(net);
    } catch (_) { /* not in Electron */ }
  }
  return globalThis.fetch;
}

let index = null;
let semantic = null;
let modelDir = DEFAULT_MODEL_DIR;
// Set-up of the model: off (not set up), downloading, ready, error.
const setup = { state: 'off', received: 0, total: TOTAL_BYTES, error: null, abort: null };

const choiceFile = () => path.join(path.dirname(modelDir), 'smart-search.json');

// Waits for p for at most ms. Then the search continues with the current index.
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms).unref())]);

function newEmbedder() {
  // Use at most half of the cores, because indexing runs in the background.
  return new Embedder({ modelDir, threads: Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2))) });
}

function startSetup() {
  if (setup.state === 'downloading' || setup.state === 'ready') return;
  try {
    fs.mkdirSync(path.dirname(choiceFile()), { recursive: true });
    fs.writeFileSync(choiceFile(), JSON.stringify({ requestedAt: new Date().toISOString() }) + '\n');
  } catch (err) {
    log(`could not record the smart search set-up: ${err.message}`);
  }
  const ctl = new AbortController();
  const { signal } = ctl;
  Object.assign(setup, { state: 'downloading', received: 0, error: null, abort: ctl });
  log(`downloading the smart search model into ${modelDir}`);
  downloadModel(modelDir, {
    fetch: netFetch(),
    signal,
    onProgress: ({ received, total }) => { setup.received = received; setup.total = total; },
  })
    .then(() => {
      if (signal.aborted) return;
      setup.state = 'ready';
      setup.abort = null;
      log('smart search model ready; indexing sessions');
      if (semantic) semantic.setEmbedder(newEmbedder());
    })
    .catch((err) => {
      setup.abort = null;
      if (signal.aborted) return;
      setup.state = 'error';
      setup.error = err.message;
      log(`smart search model download failed: ${err.message}`);
    });
}

function cancelSetup() {
  if (setup.abort) setup.abort.abort();
  try { fs.unlinkSync(choiceFile()); } catch (_) { /* not there */ }
  if (setup.state !== 'ready') Object.assign(setup, { state: 'off', received: 0, error: null, abort: null });
}

// One status for the window of the app. phase: off (words and times only),
// downloading, indexing (embedding sessions), ready, error.
function smartStatus() {
  const idx = semantic ? semantic.status() : { sessions: 0, chunks: 0, embedded: 0, model: 'missing', modelError: null };
  let phase;
  let error = null;
  if (setup.state === 'downloading') phase = 'downloading';
  else if (setup.state === 'error') { phase = 'error'; error = setup.error; }
  else if (setup.state === 'off') phase = 'off';
  else if (idx.modelError) { phase = 'error'; error = `the model could not run: ${idx.modelError}`; }
  // Still reading session files (the first run reads all of them), or embedding.
  else phase = idx.embedded < idx.chunks || (semantic && semantic.running) ? 'indexing' : 'ready';
  return {
    phase,
    error,
    download: { received: setup.received, total: setup.total },
    sessions: idx.sessions,
    chunks: idx.chunks,
    embedded: idx.embedded,
  };
}

onMessage(async (m) => {
  try {
    let result;
    if (m.op === 'init') {
      index = new SearchIndex({ file: m.file, dirs: m.dirs });
      if (m.semanticFile) {
        modelDir = m.modelDir || DEFAULT_MODEL_DIR;
        const ready = modelAvailable(modelDir);
        semantic = new SemanticIndex({ file: m.semanticFile, dirs: m.dirs, embedder: ready ? newEmbedder() : null, wordIndex: index, log });
        if (ready) Object.assign(setup, { state: 'ready', received: TOTAL_BYTES });
        // Set up before, but the download did not finish: continue it.
        else if (fs.existsSync(choiceFile())) startSetup();
      }
    } else if (m.op === 'update') {
      result = await index.update();
      // Reading new lines for smart search is fast. Embedding them continues in
      // the background.
      if (semantic) semantic.update().catch((err) => log(`smart index update failed: ${err.message}`));
    } else if (m.op === 'candidates') {
      const c = index.candidates(m.query, { chat: Boolean(m.chat) });
      result = c === null ? null : [...c];
    } else if (m.op === 'smart') {
      if (!semantic) throw new Error('smart search is off');
      const release = semantic.pause();
      try {
        await within(Promise.all([index.update(), semantic.update()]), m.waitMs || 2000);
        result = await semantic.search({ query: m.query, dirs: m.dirs, limit: m.limit, now: m.now, chat: Boolean(m.chat) });
      } finally {
        release();
      }
      result.status = smartStatus();
    } else if (m.op === 'smartStatus') {
      if (!semantic) throw new Error('smart search is off');
      result = smartStatus();
    } else if (m.op === 'smartSetup') {
      if (!semantic) throw new Error('smart search is off');
      startSetup();
      result = smartStatus();
    } else if (m.op === 'smartCancel') {
      cancelSetup();
      result = smartStatus();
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

// Stopped (the app quits): keep the current index. The index is consistent
// between reads, so an interrupted run continues from here at the next launch.
process.on('SIGTERM', () => {
  saveAll();
  process.exit(0);
});

// With fork, the connection closes when the app stops. Save the index.
if (!port) {
  process.on('disconnect', () => {
    saveAll();
    process.exit(0);
  });
}
