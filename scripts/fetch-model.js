#!/usr/bin/env node
// Downloads the sentence-embedding model that smart search ships with into
// models/bge-small-en-v1.5/ (about 34 MB): BAAI's bge-small-en-v1.5, as the
// int8-quantized ONNX export from Xenova/bge-small-en-v1.5 on Hugging Face,
// pinned to one revision and checked against its SHA-256. The Mac build runs
// this before packaging, so the model is inside the app and nothing is
// downloaded on users' Macs. Files already present and intact are kept.
//
//   node scripts/fetch-model.js [destination dir]
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const REPO = 'Xenova/bge-small-en-v1.5';
const REVISION = 'ea104dacec62c0de699686887e3f920caeb4f3e3';
const FILES = {
  'onnx/model_quantized.onnx': '6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4',
  'vocab.txt': '07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3',
};
const DEST = path.resolve(process.argv[2] || path.join(__dirname, '..', 'models', 'bge-small-en-v1.5'));

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function download(url, file, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'user-agent': 'scry-build' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(download(new URL(res.headers.location, url).toString(), file, redirects - 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`${url}: HTTP ${res.statusCode}`));
        return;
      }
      const out = fs.createWriteStream(file);
      res.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
      res.on('error', reject);
    }).on('error', reject);
  });
}

async function main() {
  for (const [name, hash] of Object.entries(FILES)) {
    const file = path.join(DEST, name);
    if (fs.existsSync(file) && sha256(file) === hash) {
      console.log(`ok       ${name}`);
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.download`;
    let lastErr;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        await download(`https://huggingface.co/${REPO}/resolve/${REVISION}/${name}`, tmp);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
    if (lastErr) throw lastErr;
    const got = sha256(tmp);
    if (got !== hash) {
      fs.unlinkSync(tmp);
      throw new Error(`${name}: SHA-256 ${got}, expected ${hash}`);
    }
    fs.renameSync(tmp, file);
    console.log(`fetched  ${name}`);
  }
  fs.writeFileSync(path.join(DEST, 'MODEL.json'), JSON.stringify({ repo: REPO, revision: REVISION, files: FILES }, null, 2) + '\n');
  console.log(`model in ${DEST}`);
}

main().catch((err) => {
  console.error(`fetch-model: ${err.message}`);
  process.exit(1);
});
