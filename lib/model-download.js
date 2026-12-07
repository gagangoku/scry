// Downloads the smart search model into a folder. The model is
// bge-small-en-v1.5 (BAAI), the int8 ONNX export from Xenova/bge-small-en-v1.5
// on Hugging Face, about 34 MB. The download uses one fixed revision and
// checks the SHA-256 of each file. The model is not in the app. The user sets
// up smart search one time after installation, and the search index process
// (lib/index-process.js) downloads the model into the data folder of the
// app. For development and tests, `npm run fetch-model`
// (scripts/fetch-model.js) downloads it into models/.
//
// Requests use the `fetch` that the caller gives. In the app, this is
// net.fetch of Electron. It uses the network stack of Chromium, and thus the
// proxy settings (also PAC files) and certificates of the Mac. In Node, it is
// the fetch of Node.
//
// Each file is written to <name>.download, verified, then renamed. MODEL.json
// is written last, so a folder that has MODEL.json is complete.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REPO = 'Xenova/bge-small-en-v1.5';
const REVISION = 'ea104dacec62c0de699686887e3f920caeb4f3e3';
const FILES = [
  { name: 'vocab.txt', size: 231508, sha256: '07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3' },
  { name: 'onnx/model_quantized.onnx', size: 34014426, sha256: '6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4' },
];
const TOTAL_BYTES = FILES.reduce((a, f) => a + f.size, 0);
const MARKER = 'MODEL.json';
// If a download receives no data for this time, it is tried again.
const STALL_MS = 30 * 1000;

const urlFor = (name) => `https://huggingface.co/${REPO}/resolve/${REVISION}/${name}`;

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

function modelComplete(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8'));
    return m.revision === REVISION && FILES.every((f) => fs.existsSync(path.join(dir, f.name)));
  } catch (_) {
    return false;
  }
}

class Cancelled extends Error {
  constructor() { super('download cancelled'); this.cancelled = true; }
}

// Downloads url into file with fetchImpl (fetch follows redirects). Calls
// onData(bytes) for each chunk. Rejects on an HTTP error, when no data
// arrives, or on `signal`.
async function get(fetchImpl, url, file, onData, signal) {
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  if (signal) {
    if (signal.aborted) throw new Cancelled();
    signal.addEventListener('abort', stop, { once: true });
  }
  let stalled = false;
  let timer = null;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { stalled = true; ctl.abort(); }, STALL_MS);
  };
  let out = null;
  try {
    arm();
    const res = await fetchImpl(url, { signal: ctl.signal, redirect: 'follow', headers: { 'user-agent': 'scry' } });
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    if (!res.body) throw new Error('download failed: empty response');
    out = fs.createWriteStream(file);
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arm();
      if (!out.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
        await new Promise((r) => out.once('drain', r));
      }
      onData(value.byteLength);
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    out = null;
  } catch (err) {
    if (signal && signal.aborted) throw new Cancelled();
    if (stalled) throw new Error('download stalled: no data for 30 seconds');
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', stop);
    if (out) out.destroy();
  }
}

// Downloads the missing files into dir. Calls onProgress({ received, total })
// as bytes arrive. (Files that are already there and correct count as
// received.) Tries each file again a few times, then rejects with the last
// error. `signal` (an AbortSignal) cancels. `files` and `url` are for tests.
async function downloadModel(dir, {
  fetch: fetchImpl = globalThis.fetch, onProgress = () => {}, signal = null, retries = 3,
  files = FILES, url = urlFor, retryDelayMs = 1500,
} = {}) {
  const total = files.reduce((a, f) => a + f.size, 0);
  if (files === FILES && modelComplete(dir)) {
    onProgress({ received: total, total });
    return dir;
  }
  if (typeof fetchImpl !== 'function') throw new Error('no fetch to download with');
  let done = 0;
  for (const f of files) {
    const file = path.join(dir, f.name);
    if (fs.existsSync(file) && (await sha256File(file)) === f.sha256) {
      done += f.size;
      onProgress({ received: done, total });
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.download`;
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      let got = 0;
      try {
        await get(fetchImpl, url(f.name), tmp, (n) => {
          got += n;
          onProgress({ received: done + Math.min(got, f.size), total });
        }, signal);
        const hash = await sha256File(tmp);
        if (hash !== f.sha256) throw new Error(`${f.name} did not match its checksum`);
        fs.renameSync(tmp, file);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        try { fs.unlinkSync(tmp); } catch (_) { /* not there */ }
        if (err.cancelled) throw err;
        if (attempt < retries) await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
      }
    }
    if (lastErr) throw lastErr;
    done += f.size;
    onProgress({ received: done, total });
  }
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ repo: REPO, revision: REVISION, files }, null, 2) + '\n');
  return dir;
}

module.exports = { downloadModel, modelComplete, TOTAL_BYTES, REPO, REVISION, FILES };
