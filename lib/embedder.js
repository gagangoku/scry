// Sentence embeddings for smart search. The model is bge-small-en-v1.5
// (BAAI), a BERT model with 33M parameters, in int8-quantized ONNX (about
// 34 MB). It is not in the app. The app downloads it when the user sets up
// smart search (lib/model-download.js). For development, `npm run
// fetch-model` puts it in models/. The model changes a text into a unit
// vector of 384 dimensions. Texts with similar meanings get vectors with a
// high dot product, also when they have no words in common ("sign-in" and
// "OAuth login", "crash" and "exception"). Thus a description can find a
// session.
//
// It uses the WebAssembly build of onnxruntime-web: one binary for Apple
// Silicon and Intel Macs (onnxruntime-node has no Intel Mac build), no
// native modules, and no data leaves the computer. The tokenizer (the
// uncased WordPiece of BERT) is in this file, so no tokenizer library is
// necessary.
const fs = require('fs');
const path = require('path');

const DEFAULT_MODEL_DIR = path.join(__dirname, '..', 'models', 'bge-small-en-v1.5');
const DIM = 384;
// The maximum tokens for each text. This is sufficient for a prompt or the
// start of an answer. The cost of attention increases with the square of it.
const MAX_TOKENS = 256;
// The bge instruction for queries. Passages have no instruction.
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

  // The basic tokenizer of BERT: clean, make lowercase, remove accents,
  // split on white space and punctuation, and make each CJK character a token.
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

  // Subwords, longest match first. "##" marks a continuation.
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

  // [CLS] tokens [SEP], with at most `max` ids.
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

// True when dir has a complete, verified download (lib/model-download.js).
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
        // The .wasm file is next to the JS in the package. Few threads (the
        // caller sets 1 to 4) stop background indexing from using all of the Mac.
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

  // A unit vector (Float32Array of 384) for each text, in one batch.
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
    // bge uses the [CLS] token, then normalizes it.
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
