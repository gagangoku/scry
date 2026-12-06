// Downloads smart search's model (BAAI's bge-small-en-v1.5, the int8 ONNX
// export from Xenova/bge-small-en-v1.5 on Hugging Face, about 34 MB) into a
// folder, pinned to one revision and checked against SHA-256. The app does
// not ship it: the user sets smart search up once after installing, and the
// search index's process (lib/index-process.js) fetches it into the app's
// data folder. `npm run fetch-model` (scripts/fetch-model.js) fetches it into
// models/ for development and tests.
//
// Each file is written to <name>.download, verified, then renamed, and
// MODEL.json is written last: a folder with MODEL.json is complete.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const REPO = 'Xenova/bge-small-en-v1.5';
const REVISION = 'ea104dacec62c0de699686887e3f920caeb4f3e3';
const FILES = [
  { name: 'vocab.txt', size: 231508, sha256: '07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3' },
  { name: 'onnx/model_quantized.onnx', size: 34014426, sha256: '6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4' },
];
const TOTAL_BYTES = FILES.reduce((a, f) => a + f.size, 0);
const MARKER = 'MODEL.json';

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

// GET url into file, following redirects; onData(bytes) per chunk. Aborted
// by signal.aborted being set (checked per chunk).
function get(url, file, onData, signal, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'user-agent': 'scry' }, timeout: 30000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(get(new URL(res.headers.location, url).toString(), file, onData, signal, redirects - 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`download failed: HTTP ${res.statusCode}`));
        return;
      }
      const out = fs.createWriteStream(file);
      res.on('data', (c) => {
        if (signal && signal.aborted) { req.destroy(new Error('download cancelled')); return; }
        onData(c.length);
      });
      res.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('download timed out')));
    req.on('error', reject);
  });
}

// Fetches what is missing into dir. onProgress({ received, total }) as bytes
// arrive (files already present and intact count as received). Retries each
// file a few times; rejects with the last error.
async function downloadModel(dir, { onProgress = () => {}, signal = null, retries = 3 } = {}) {
  if (modelComplete(dir)) {
    onProgress({ received: TOTAL_BYTES, total: TOTAL_BYTES });
    return dir;
  }
  let done = 0;
  for (const f of FILES) {
    const file = path.join(dir, f.name);
    if (fs.existsSync(file) && (await sha256File(file)) === f.sha256) {
      done += f.size;
      onProgress({ received: done, total: TOTAL_BYTES });
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.download`;
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal && signal.aborted) throw new Error('download cancelled');
      let got = 0;
      try {
        await get(`https://huggingface.co/${REPO}/resolve/${REVISION}/${f.name}`, tmp, (n) => {
          got += n;
          onProgress({ received: done + Math.min(got, f.size), total: TOTAL_BYTES });
        }, signal);
        const hash = await sha256File(tmp);
        if (hash !== f.sha256) throw new Error(`${f.name} did not match its checksum`);
        fs.renameSync(tmp, file);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        try { fs.unlinkSync(tmp); } catch (_) { /* not there */ }
        if (signal && signal.aborted) break;
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
    if (lastErr) throw lastErr;
    done += f.size;
    onProgress({ received: done, total: TOTAL_BYTES });
  }
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ repo: REPO, revision: REVISION, files: FILES }, null, 2) + '\n');
  return dir;
}

module.exports = { downloadModel, modelComplete, TOTAL_BYTES, REPO, REVISION, FILES };
