// A decoder for raw Snappy data (no framing), as LevelDB blocks and
// Chromium's compressed IndexedDB values use it. Format:
// https://github.com/google/snappy/blob/main/format_description.txt
'use strict';

function varint(buf, pos) {
  let n = 0;
  let shift = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error('snappy: truncated length');
    const b = buf[pos++];
    n += (b & 0x7f) * 2 ** shift;
    if (b < 0x80) return [n, pos];
    shift += 7;
    if (shift > 35) throw new Error('snappy: bad length');
  }
}

// Returns a Buffer. Throws on bad input.
function uncompress(src) {
  let [len, pos] = varint(src, 0);
  const out = Buffer.allocUnsafe(len);
  let o = 0;
  while (pos < src.length) {
    const tag = src[pos++];
    const type = tag & 3;
    if (type === 0) {
      // Literal.
      let n = tag >>> 2;
      if (n >= 60) {
        const bytes = n - 59;
        if (pos + bytes > src.length) throw new Error('snappy: truncated literal');
        n = 0;
        for (let i = 0; i < bytes; i++) n += src[pos + i] * 2 ** (8 * i);
        pos += bytes;
      }
      n += 1;
      if (pos + n > src.length || o + n > len) throw new Error('snappy: literal out of range');
      src.copy(out, o, pos, pos + n);
      pos += n;
      o += n;
      continue;
    }
    let n;
    let off;
    if (type === 1) {
      n = ((tag >>> 2) & 7) + 4;
      off = ((tag >>> 5) << 8) | src[pos++];
    } else if (type === 2) {
      n = (tag >>> 2) + 1;
      off = src[pos] | (src[pos + 1] << 8);
      pos += 2;
    } else {
      n = (tag >>> 2) + 1;
      off = (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16)) + src[pos + 3] * 2 ** 24;
      pos += 4;
    }
    if (pos > src.length || off === 0 || off > o || o + n > len) throw new Error('snappy: bad copy');
    // Copies can overlap their own output: copy byte by byte.
    for (let i = 0; i < n; i++, o++) out[o] = out[o - off];
  }
  if (o !== len) throw new Error('snappy: short output');
  return out;
}

module.exports = { uncompress };
