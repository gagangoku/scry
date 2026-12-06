// Sentence embeddings for smart search: bge-small-en-v1.5 (BAAI), a 33M
// parameter BERT model, int8-quantized ONNX (about 34 MB). Not shipped in
// the app: downloaded once the user sets smart search up
// (lib/model-download.js), or into models/ by `npm run fetch-model`. It maps a
// piece of text to a 384-dimension unit vector; texts that mean similar
// things get vectors with a high dot product even when they share no words
// ("sign-in" and "OAuth login", "crash" and "exception"), which is what
// lets a description find a session.
//
// It runs on onnxruntime-web's WebAssembly build: one portable binary for
// Apple Silicon and Intel Macs (onnxruntime-node ships no Intel Mac build),
// no native modules, and nothing leaves the machine. The tokenizer is BERT's
// uncased WordPiece, implemented here, so no tokenizer library is needed.
const fs = require('fs');
const path = require('path');

const DEFAULT_MODEL_DIR = path.join(__dirname, '..', 'models', 'bge-small-en-v1.5');
const DIM = 384;
// Tokens per text: enough for a prompt or the start of an answer, and
// attention cost grows with the square of it.
const MAX_TOKENS = 256;
// bge's instruction for queries (passages get none).
const QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';

// ---------- BERT uncased WordPiece ----------

function isPunct(ch) {
  const c = ch.codePointAt(0);
  if ((c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126)) return true;
  return /\p{P}/u.test(ch);
}

function isCjk(c) {
  return (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x20000 && c <= 0x2a6df) ||
    (c >= 0x2a700 && c <= 0x2b73f) || (c >= 0x2b740 && c <= 0x2b81f) || (c >= 0x2b820 && c <= 0x2ceaf) ||
    (c >= 0xf900 && c <= 0xfaff) || (c >= 0x2f800 && c <= 0x2fa1f);
}

class WordPiece {
  constructor(vocabText) {
    this.vocab = new Map();
    vocabText.split('\n').forEach((tok, i) => {
      const t = tok.replace(/\r$/, '');
      if (t && !this.vocab.has(t)) this.vocab.set(t, i);
    });
    this.cls = this.vocab.get('[CLS]');
    this.sep = this.vocab.get('[SEP]');
    this.unk = this.vocab.get('[UNK]');
    this.pad = this.vocab.get('[PAD]') || 0;
  }

  // BERT's basic tokenizer: clean, lowercase, strip accents, split on
  // whitespace and punctuation, CJK characters on their own.
  basic(text) {
    let s = '';
    for (const ch of text) {
      const c = ch.codePointAt(0);
      if (c === 0 || c === 0xfffd || (/\p{Cc}|\p{Cf}/u.test(ch) && !/\s/.test(ch))) continue;
      s += isCjk(c) ? ` ${ch} ` : /\s/.test(ch) ? ' ' : ch;
    }
    s = s.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
    const out = [];
    for (const word of s.split(' ')) {
      if (!word) continue;
      let cur = '';
      for (const ch of word) {
        if (isPunct(ch)) {
          if (cur) out.push(cur);
          out.push(ch);
          cur = '';
        } else cur += ch;
      }
      if (cur) out.push(cur);
    }
    return out;
  }

  // Greedy longest-match-first subwords, "##" marking continuations.
  word(w, ids) {
    if (w.length > 100) { ids.push(this.unk); return; }
    const chars = [...w];
    const pieces = [];
    let start = 0;
    while (start < chars.length) {
      let end = chars.length;
      let found = null;
      while (start < end) {
        const sub = (start > 0 ? '##' : '') + chars.slice(start, end).join('');
        const id = this.vocab.get(sub);
        if (id !== undefined) { found = id; break; }
        end--;
      }
      if (found === null) { ids.push(this.unk); return; }
      pieces.push(found);
      start = end;
    }
    for (const id of pieces) ids.push(id);
  }

  // [CLS] tokens [SEP], at most `max` ids in all.
  encode(text, max = MAX_TOKENS) {
    const ids = [this.cls];
    for (const w of this.basic(text)) {
      this.word(w, ids);
      if (ids.length >= max - 1) break;
    }
    ids.length = Math.min(ids.length, max - 1);
    ids.push(this.sep);
    return ids;
  }
}

// ---------- the model ----------

// A complete, verified download (lib/model-download.js) in dir.
function modelAvailable(dir = DEFAULT_MODEL_DIR) {
  return require('./model-download').modelComplete(dir);
}

class Embedder {
  constructor({ modelDir = DEFAULT_MODEL_DIR, threads = 1 } = {}) {
    this.modelDir = modelDir;
    this.threads = threads;
    this.session = null;
    this.loading = null;
    this.dim = DIM;
  }

  load() {
    if (!this.loading) {
      this.loading = (async () => {
        const ort = require('onnxruntime-web');
        // The .wasm sits next to the JS in the package; one thread keeps the
        // background indexing from taking over the Mac.
        ort.env.wasm.numThreads = this.threads;
        ort.env.wasm.wasmPaths = path.join(path.dirname(require.resolve('onnxruntime-web')), path.sep);
        ort.env.logLevel = 'error';
        this.ort = ort;
        this.tokenizer = new WordPiece(fs.readFileSync(path.join(this.modelDir, 'vocab.txt'), 'utf8'));
        const model = fs.readFileSync(path.join(this.modelDir, 'onnx', 'model_quantized.onnx'));
        this.session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
        return this;
      })();
      this.loading.catch(() => { this.loading = null; });
    }
    return this.loading;
  }

  // Unit vectors (Float32Array of 384) for each text, in one batch.
  async embed(texts, { query = false, maxTokens = MAX_TOKENS } = {}) {
    await this.load();
    if (!texts.length) return [];
    const enc = texts.map((t) => this.tokenizer.encode((query ? QUERY_PREFIX : '') + t, maxTokens));
    const len = Math.max(...enc.map((e) => e.length));
    const n = enc.length;
    const ids = new BigInt64Array(n * len);
    const mask = new BigInt64Array(n * len);
    const types = new BigInt64Array(n * len);
    enc.forEach((e, b) => {
      for (let i = 0; i < len; i++) {
        ids[b * len + i] = BigInt(i < e.length ? e[i] : this.tokenizer.pad);
        mask[b * len + i] = i < e.length ? 1n : 0n;
      }
    });
    const T = this.ort.Tensor;
    const feeds = {
      input_ids: new T('int64', ids, [n, len]),
      attention_mask: new T('int64', mask, [n, len]),
    };
    if (this.session.inputNames.includes('token_type_ids')) feeds.token_type_ids = new T('int64', types, [n, len]);
    const out = await this.session.run(feeds);
    const hidden = out.last_hidden_state || out[this.session.outputNames[0]];
    const h = hidden.data;
    const d = hidden.dims[2];
    // bge pools the [CLS] token, then normalizes.
    const vecs = [];
    for (let b = 0; b < n; b++) {
      const v = new Float32Array(h.buffer.slice((h.byteOffset || 0) + b * len * d * 4, (h.byteOffset || 0) + (b * len * d + d) * 4));
      let norm = 0;
      for (let i = 0; i < d; i++) norm += v[i] * v[i];
      norm = Math.sqrt(norm) || 1;
      for (let i = 0; i < d; i++) v[i] /= norm;
      vecs.push(v);
    }
    return vecs;
  }
}

module.exports = { Embedder, WordPiece, modelAvailable, DEFAULT_MODEL_DIR, DIM };
