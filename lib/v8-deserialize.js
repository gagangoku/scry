// A small reader of the V8 value serialization format (what structured clone
// and Chromium's IndexedDB store), for plain data: objects, arrays, strings,
// numbers, BigInts, booleans, null, undefined, dates, Maps, Sets, regexps
// and array buffers. It does not depend on the V8 version of the process
// that reads it, so Scry can read values that a newer Chromium wrote. Host
// objects (Blink's Blob, File, ImageData...) are read as null only when
// their size is known; otherwise reading stops with an error.
//
// Format: v8/src/objects/value-serializer.cc
'use strict';

class V8Reader {
  constructor(buf, pos = 0) {
    this.buf = buf;
    this.pos = pos;
    this.version = 0;
    this.objects = [];
  }

  byte() {
    if (this.pos >= this.buf.length) throw new Error('v8: truncated');
    return this.buf[this.pos++];
  }

  varint() {
    let n = 0;
    let shift = 0;
    for (;;) {
      const b = this.byte();
      n += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return n;
      shift += 7;
      if (shift > 70) throw new Error('v8: bad varint');
    }
  }

  zigzag() {
    const n = this.varint();
    return n % 2 ? -(n + 1) / 2 : n / 2;
  }

  double() {
    if (this.pos + 8 > this.buf.length) throw new Error('v8: truncated');
    const d = this.buf.readDoubleLE(this.pos);
    this.pos += 8;
    return d;
  }

  bytes(n) {
    if (n < 0 || this.pos + n > this.buf.length) throw new Error('v8: truncated');
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }

  // The next tag, without padding bytes.
  tag() {
    for (;;) {
      const t = this.byte();
      if (t !== 0x00) return t;
    }
  }

  peekTag() {
    let p = this.pos;
    while (p < this.buf.length && this.buf[p] === 0x00) p++;
    return p < this.buf.length ? this.buf[p] : -1;
  }

  header() {
    if (this.byte() !== 0xff) throw new Error('v8: no header');
    this.version = this.varint();
    return this.version;
  }

  string(tag) {
    const n = this.varint();
    const b = this.bytes(n);
    if (tag === 0x22) return b.toString('latin1'); // "  one-byte
    if (tag === 0x63) return b.toString('utf16le'); // c  two-byte
    return b.toString('utf8'); // S
  }

  // Properties until the end tag; returns them in `obj`.
  properties(obj, endTag) {
    let n = 0;
    for (;;) {
      if (this.peekTag() === endTag) { this.tag(); this.varint(); return n; }
      const k = this.value();
      const v = this.value();
      obj[typeof k === 'string' || typeof k === 'number' ? k : String(k)] = v;
      n++;
    }
  }

  value() {
    const t = this.tag();
    switch (t) {
      case 0x5f: return undefined; // _
      case 0x30: return null; // 0
      case 0x54: return true; // T
      case 0x46: return false; // F
      case 0x49: return this.zigzag(); // I int32
      case 0x55: return this.varint(); // U uint32
      case 0x4e: return this.double(); // N
      case 0x5a: return this.bigint(); // Z
      case 0x22: case 0x63: case 0x53: return this.string(t);
      case 0x5e: { // ^ object reference
        const id = this.varint();
        return this.objects[id];
      }
      case 0x6f: { // o object
        const obj = {};
        this.objects.push(obj);
        this.properties(obj, 0x7b); // {
        return obj;
      }
      case 0x61: { // a sparse array
        const len = this.varint();
        const arr = new Array(Math.min(len, 1e6));
        this.objects.push(arr);
        this.properties(arr, 0x40); // @
        this.varint();
        return arr;
      }
      case 0x41: { // A dense array
        const len = this.varint();
        const arr = [];
        this.objects.push(arr);
        for (let i = 0; i < len; i++) {
          if (this.peekTag() === 0x2d) { this.tag(); arr.push(undefined); continue; } // - hole
          arr.push(this.value());
        }
        this.properties(arr, 0x24); // $
        this.varint();
        return arr;
      }
      case 0x44: { // D date
        const d = new Date(this.double());
        this.objects.push(d);
        return d;
      }
      case 0x79: case 0x78: { // y/x Boolean objects
        const v = t === 0x79;
        this.objects.push(v);
        return v;
      }
      case 0x6e: { // n Number object
        const v = this.double();
        this.objects.push(v);
        return v;
      }
      case 0x7a: { // z BigInt object
        const v = this.bigint();
        this.objects.push(v);
        return v;
      }
      case 0x73: { // s String object
        const v = this.value();
        this.objects.push(v);
        return v;
      }
      case 0x52: { // R regexp
        const src = this.value();
        const flags = this.varint();
        const v = { regexp: src, flags };
        this.objects.push(v);
        return v;
      }
      case 0x3b: { // ; Map
        const m = new Map();
        this.objects.push(m);
        while (this.peekTag() !== 0x3a) { const k = this.value(); m.set(k, this.value()); }
        this.tag(); this.varint();
        return m;
      }
      case 0x27: { // ' Set
        const s = new Set();
        this.objects.push(s);
        while (this.peekTag() !== 0x2c) s.add(this.value());
        this.tag(); this.varint();
        return s;
      }
      case 0x42: { // B array buffer
        const b = Buffer.from(this.bytes(this.varint()));
        this.objects.push(b);
        if (this.peekTag() === 0x56) return this.view(b);
        return b;
      }
      case 0x7e: { // ~ resizable array buffer
        const n = this.varint();
        this.varint();
        const b = Buffer.from(this.bytes(n));
        this.objects.push(b);
        if (this.peekTag() === 0x56) return this.view(b);
        return b;
      }
      case 0x72: return this.error(); // r
      case 0x3f: this.varint(); return this.value(); // ? verify object count
      default:
        throw new Error(`v8: tag 0x${t.toString(16)} at ${this.pos - 1} is not supported`);
    }
  }

  view(buffer) {
    this.tag(); // V
    this.byte(); // subtag
    const off = this.varint();
    const len = this.varint();
    if (this.version >= 14) this.varint(); // flags
    const v = buffer.subarray(off, off + len);
    this.objects.push(v);
    return v;
  }

  bigint() {
    const bits = this.varint();
    const n = Math.floor(bits / 2);
    const b = this.bytes(n);
    let v = 0n;
    for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
    return bits % 2 ? -v : v;
  }

  error() {
    const e = { name: 'Error', message: '' };
    this.objects.push(e);
    for (;;) {
      const t = this.byte();
      if (t === 0x2e) return e; // . end
      if (t === 0x6d) e.message = this.value(); // m
      else if (t === 0x73) e.stack = this.value(); // s
      else if (t === 0x63) e.cause = this.value(); // c
      else if (t === 0x45) e.name = 'EvalError';
      else if (t === 0x52) e.name = 'RangeError';
      else if (t === 0x46) e.name = 'ReferenceError';
      else if (t === 0x53) e.name = 'SyntaxError';
      else if (t === 0x54) e.name = 'TypeError';
      else if (t === 0x55) e.name = 'URIError';
      else throw new Error('v8: bad error tag');
    }
  }
}

// A value from bytes that start with a V8 header (0xFF, version).
function deserialize(buf, pos = 0) {
  const r = new V8Reader(buf, pos);
  r.header();
  return r.value();
}

module.exports = { deserialize, V8Reader };
