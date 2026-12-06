// Runs the search index (lib/index.js) in a separate process and talks to it
// by messages. Indexing reads every transcript and builds a large word map:
// on the app's main process that blocked the local server and the window
// (a blank window for as long as it took), so it lives in its own process.
//
// Same interface as SearchIndex, all async: update(), candidates(query)
// (a Set of paths, or null to scan everything), save(), plus stop(); with
// `semanticFile`, smart({ query, dirs }) too (natural-language search). If the
// process dies it is started again on the next call; after repeated crashes
// the client gives up and candidates() answers null (search scans all files).
const path = require('path');
const childProcess = require('child_process');

const SCRIPT = path.join(__dirname, 'index-process.js');
const MAX_CRASHES = 3;

// Node's fork, behind the small interface the client uses. The app passes one
// built on Electron's utilityProcess instead.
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

  // Never rejects: sync awaits it, and a broken index must not stop sync.
  async update() {
    try {
      return await this.call({ op: 'update' });
    } catch (err) {
      this.log(`indexing failed: ${err.message}`);
      return 0;
    }
  }

  async candidates(query) {
    try {
      const list = await this.call({ op: 'candidates', query });
      return list === null ? null : new Set(list);
    } catch (_) {
      return null;
    }
  }

  // Smart search (lib/semantic.js): { query, results, status }. Rejects when
  // the index process is down or has no smart index.
  smart({ query, dirs = null, limit = 30, now }) {
    return this.call({ op: 'smart', query, dirs, limit, now });
  }

  // Smart search's set-up and indexing: { phase: off | downloading |
  // indexing | ready | error, error, download: { received, total },
  // sessions, chunks, embedded }.
  smartStatus() { return this.call({ op: 'smartStatus' }); }

  // Downloads the model (once; resumed after a restart) and indexes.
  smartSetup() { return this.call({ op: 'smartSetup' }); }

  // Stops a download and forgets the choice to set up.
  smartCancel() { return this.call({ op: 'smartCancel' }); }

  save() { return this.child ? this.call({ op: 'save' }) : Promise.resolve(); }

  stop() {
    this.stopped = true;
    if (this.child) this.child.kill();
    this.child = null;
  }
}

module.exports = { IndexClient, nodeFork };
