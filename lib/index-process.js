// The search index's own process (see lib/index-client.js). It holds the
// word index (SearchIndex) and smart search's session index (SemanticIndex),
// downloads smart search's model when the user sets it up, and answers
// {id, op} messages: init, update, candidates, smart, smartStatus,
// smartSetup, smartCancel, save.
// Runs under Electron's utilityProcess (process.parentPort) in the app, or
// under child_process.fork (process.send) in Node.
//
// Smart search set-up: the app does not ship the model. Until the user sets
// smart search up, it matches words and times only. smartSetup records the
// choice (<models dir>/smart-search.json), downloads the model into
// `modelDir` with progress, then embeds every session in the background. An
// app quit mid-download resumes on the next launch, since the choice is
// recorded.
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

// Downloads go through Electron's net in the app (Chromium's network stack:
// the Mac's proxy settings, PAC files and certificate store apply), and
// through Node's fetch when run under Node (tests).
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

// Waits for p at most ms; the search goes on with what is indexed so far.
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms).unref())]);

function newEmbedder() {
  // Half the cores at most: indexing runs in the background.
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

// One status for the app's UI. phase: off (words and times only),
// downloading, indexing (embedding sessions), ready, error.
function smartStatus() {
  const idx = semantic ? semantic.status() : { sessions: 0, chunks: 0, embedded: 0, model: 'missing', modelError: null };
  let phase;
  let error = null;
  if (setup.state === 'downloading') phase = 'downloading';
  else if (setup.state === 'error') { phase = 'error'; error = setup.error; }
  else if (setup.state === 'off') phase = 'off';
  else if (idx.modelError) { phase = 'error'; error = `the model could not run: ${idx.modelError}`; }
  // Still reading session files (the first run reads them all), or embedding.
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
        // Set up before, but the download did not finish: carry on.
        else if (fs.existsSync(choiceFile())) startSetup();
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
