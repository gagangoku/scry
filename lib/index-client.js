// Runs the search index (lib/index.js) in a separate process and sends it
// messages. Indexing reads all transcripts and makes a large word map. In the
// main process of the app, this stopped the local server and the window (the
// window was blank until indexing ended). Thus it runs in its own process.
//
// It has the same interface as SearchIndex, but all calls are async:
// update(), candidates(query) (a Set of paths, or null to read all files),
// save() and stop(). With `semanticFile`, it also has smart({ query, dirs })
// (natural-language search). If the process stops, the next call starts it
// again. After many crashes, the client stops trying, and candidates()
// returns null (search reads all files).
const path = require('path');
const childProcess = require('child_process');

const SCRIPT = path.join(__dirname, 'index-process.js');
const MAX_CRASHES = 3;

// The fork of Node, with the small interface that the client uses. The app
// gives one that uses the utilityProcess of Electron.
function nodeFork(script) {
  const c = childProcess.fork(script, [], { stdio: 'inherit' });
  return {
    send: (m) => c.send(m),
    onMessage: (fn) => c.on('message', fn),
    onExit: (fn) => c.on('exit', fn),
    kill: () => c.kill(),
  };
}

class IndexClient {
  constructor({ file, dirs, semanticFile = null, modelDir = null, fork = nodeFork, log = () => {} }) {
    this.file = file;
    this.dirs = dirs;
    this.semanticFile = semanticFile;
    this.modelDir = modelDir;
    this.fork = fork;
    this.log = log;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.crashes = 0;
    this.stopped = false;
  }

  ensure() {
    if (this.child) return this.child;
    const child = this.fork(SCRIPT);
    child.onMessage((m) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error)); else p.resolve(m.result);
    });
    child.onExit((code) => {
      if (this.child !== child) return;
      this.child = null;
      for (const p of this.pending.values()) p.reject(new Error('search index process exited'));
      this.pending.clear();
      if (!this.stopped) {
        this.crashes++;
        this.log(`search index process exited (${code})`);
      }
    });
    this.child = child;
    this.post(child, { op: 'init', file: this.file, dirs: this.dirs, semanticFile: this.semanticFile, modelDir: this.modelDir }).catch(() => {});
    return child;
  }

  post(child, msg) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      try {
        child.send({ ...msg, id });
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  call(msg) {
    if (this.stopped) return Promise.reject(new Error('search index stopped'));
    if (this.crashes >= MAX_CRASHES) return Promise.reject(new Error('search index unavailable'));
    return this.post(this.ensure(), msg);
  }

  // Never rejects. Sync waits for it, and an index error must not stop sync.
  async update() {
    try {
      return await this.call({ op: 'update' });
    } catch (err) {
      this.log(`indexing failed: ${err.message}`);
      return 0;
    }
  }

  async candidates(query, { chat = false } = {}) {
    try {
      const list = await this.call({ op: 'candidates', query, chat });
      return list === null ? null : new Set(list);
    } catch (_) {
      return null;
    }
  }

  // Smart search (lib/semantic.js): { query, results, status }. Rejects when
  // the index process is not running or has no smart index.
  // With `chat`, only user prompts and answers match.
  smart({ query, dirs = null, limit = 30, now, chat = false }) {
    return this.call({ op: 'smart', query, dirs, limit, now, chat });
  }

  // The state of smart search set-up and indexing: { phase: off |
  // downloading | indexing | ready | error, error, download: { received,
  // total }, sessions, chunks, embedded }.
  smartStatus() { return this.call({ op: 'smartStatus' }); }

  // Downloads the model (one time; it continues after a restart) and indexes.
  smartSetup() { return this.call({ op: 'smartSetup' }); }

  // Stops a download and removes the set-up choice.
  smartCancel() { return this.call({ op: 'smartCancel' }); }

  save() { return this.child ? this.call({ op: 'save' }) : Promise.resolve(); }

  stop() {
    this.stopped = true;
    if (this.child) this.child.kill();
    this.child = null;
  }
}

module.exports = { IndexClient, nodeFork };
