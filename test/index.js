// The local search index: candidates must never miss a file containing the
// query (substring, case-insensitive); updates are incremental.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SearchIndex } = require('../lib/index');
const { IndexClient } = require('../lib/index-client');
const { searchJsonl } = require('../lib/core');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-index-'));
  const dir = path.join(tmp, 'data');
  fs.mkdirSync(path.join(dir, 'p'), { recursive: true });
  const file = path.join(tmp, 'index.json');
  const a = path.join(dir, 'p', 'a.jsonl');
  const b = path.join(dir, 'p', 'b.jsonl');
  fs.writeFileSync(a, '{"prompt":"Migrate the Flamingo database"}\n');
  fs.writeFileSync(b, '{"prompt":"pelican service"}\n{"partial":"no newline yet');

  let idx = new SearchIndex({ file, dirs: [dir] });
  await idx.update();
  const has = (q, p) => idx.candidates(q).has(p);
  assert.ok(has('flamingo', a) && !has('flamingo', b));
  assert.ok(has('LAMIN', a), 'infix, case-insensitive');
  assert.ok(has('the flam', a), 'across words');
  assert.ok(has('pelican serv', b) && !has('pelican', a));
  assert.strictEqual(idx.candidates('...'), null, 'no word characters: scan all');
  // A partial last line is not indexed until it is complete
  assert.ok(!has('newline', b));
  fs.appendFileSync(b, '"}\n');
  await idx.update();
  assert.ok(has('newline', b), 'completed line indexed');

  // Appends are indexed incrementally, and survive a reload from disk
  fs.appendFileSync(a, '{"response":"zebra crossing"}\n');
  await idx.update();
  idx = new SearchIndex({ file, dirs: [dir] });
  assert.ok(has('zebra', a) && has('flamingo', a), 'reloaded');
  // A file that shrank is re-indexed from scratch
  fs.writeFileSync(a, '{"prompt":"only giraffes now"}\n');
  await idx.update();
  assert.ok(has('giraffe', a) && !has('flamingo', a));
  // Deleted files drop out
  fs.rmSync(b);
  await idx.update();
  assert.strictEqual(idx.candidates('pelican').size, 0);
  // Words too long to index keep their file a candidate for everything
  const c = path.join(dir, 'p', 'c.jsonl');
  fs.writeFileSync(c, `{"blob":"${'x'.repeat(100)}yz"}\n`);
  await idx.update();
  assert.ok(has('xyz', c));

  // Never a false negative, on random text and random substrings
  const words = ['alpha', 'beta', 'gamma', 'Δelta', 'eps_ilon', '42', 'zeta-eta', 'Θήτα', 'iota.kappa'];
  const rnd = (n) => Math.floor(Math.random() * n);
  for (let i = 0; i < 30; i++) {
    const line = Array.from({ length: 6 }, () => words[rnd(words.length)]).join(rnd(2) ? ' ' : '/');
    fs.writeFileSync(path.join(dir, 'p', `r${i}.jsonl`), JSON.stringify({ t: line }) + '\n');
  }
  await idx.update();
  for (let i = 0; i < 300; i++) {
    const f = path.join(dir, 'p', `r${rnd(30)}.jsonl`);
    const text = fs.readFileSync(f, 'utf8').trim();
    const start = rnd(text.length - 1);
    const q = text.slice(start, start + 1 + rnd(12));
    const cand = idx.candidates(q);
    assert.ok(cand === null || cand.has(f), `missed ${JSON.stringify(q)} in ${text}`);
  }

  // Hex IDs are not indexed, and all-hex query tokens never narrow
  const h = path.join(dir, 'p', 'h.jsonl');
  fs.writeFileSync(h, '{"uuid":"3f2a9c1e-77b0-4d2e-9a51-0c6e1d8b4f2a","sha":"deadbeef1234cafe"}\n');
  await idx.update();
  assert.ok(![...idx.words.keys()].some((w) => w === '0c6e1d8b4f2a' || w === 'deadbeef1234cafe'), 'hex ids skipped');
  assert.ok(idx.words.has('uuid') && idx.words.has('4d2e'), 'short hex and words kept');
  for (const q of ['0c6e1d8b', 'beef1234', 'cafe', '9c1e-77b0', 'sha":"dead']) {
    const cand = idx.candidates(q);
    assert.ok(cand === null || cand.has(h), `missed ${q}`);
  }

  // The client runs the same index in a child process
  const client = new IndexClient({ file: path.join(tmp, 'client.json'), dirs: [dir] });
  await client.update();
  assert.ok((await client.candidates('giraffe')).has(a));
  assert.strictEqual(await client.candidates('...'), null);
  const hits = await searchJsonl({ index: client, dirs: [dir], query: 'giraffes' });
  assert.deepStrictEqual(hits.map((x) => x.file), [a]);
  // A dead process is restarted on the next call
  client.child.kill();
  await new Promise((r) => setTimeout(r, 200));
  assert.ok((await client.candidates('giraffe')).has(a), 'restarted');
  client.stop();
  assert.strictEqual(await client.candidates('giraffe'), null, 'stopped: scan everything');
  assert.strictEqual(await client.update(), 0, 'update never rejects');

  // Pasted images' base64 bytes are neither indexed nor searched: no junk
  // words, no "too long" flag, no hits inside the bytes; the prompt still is
  const m = path.join(dir, 'p', 'media.jsonl');
  const b64 = require('crypto').randomBytes(256 * 1024).toString('base64');
  const imgLine = (data) => JSON.stringify({ kind: 'prompt', prompt: 'octopus screenshot',
    attachments: [{ type: 'image', mediaType: 'image/png', data }] });
  const transcriptLine = JSON.stringify({ type: 'user', message: { content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } }] } });
  fs.writeFileSync(m, imgLine(b64) + '\n' + transcriptLine + '\n');
  const before = idx.words.size;
  await idx.update();
  assert.ok(idx.words.size - before < 20, `image bytes indexed: ${idx.words.size - before} new words`);
  assert.ok(!idx.files.get(m).long, 'image bytes flagged the file as long');
  assert.ok(has('octopus', m));
  const probe = b64.slice(1000, 1012);
  assert.deepStrictEqual(await searchJsonl({ dirs: [dir], query: probe }), [], 'hit inside image bytes');
  const hit = await searchJsonl({ dirs: [dir], query: 'octopus' });
  assert.strictEqual(hit.length, 1);
  assert.ok(hit[0].snippet.length < 300 && !hit[0].snippet.includes(b64.slice(0, 64)));

  // Chat only (normal transcript mode): prompts and answers, not thinking,
  // tool calls or tool results.
  const cdir = path.join(tmp, 'chat');
  fs.mkdirSync(path.join(cdir, 'p'), { recursive: true });
  const cf = path.join(cdir, 'p', 's.jsonl');
  fs.writeFileSync(cf, [
    { type: 'user', message: { role: 'user', content: 'Fix the walrus parser' } },
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'ponder narwhal' },
      { type: 'text', text: 'Looking at the walrus code' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'grep octopus' } },
    ] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'octopus.js:1 walrus' }] } },
    { kind: 'response', response: 'Done with manatee', thinking: 'secret dugong' },
  ].map((o) => JSON.stringify(o)).join('\n') + '\n');
  const ci = new SearchIndex({ file: null, dirs: [cdir] });
  await ci.update();
  for (const w of ['walrus', 'manatee']) assert.ok(ci.candidates(w, { chat: true }).has(cf), w);
  for (const w of ['octopus', 'narwhal', 'dugong', 'bash']) {
    assert.ok(ci.candidates(w).has(cf), `${w} in all words`);
    assert.strictEqual(ci.candidates(w, { chat: true }).size, 0, `${w} not in chat`);
  }
  let ch = await searchJsonl({ dirs: [cdir], query: 'walrus', chat: true });
  assert.deepStrictEqual(ch.map((x) => x.line), [1, 2]);
  assert.strictEqual(ch[1].snippet, 'Looking at the walrus code');
  assert.strictEqual((await searchJsonl({ dirs: [cdir], query: 'walrus' })).length, 3, 'all lines without chat');
  for (const w of ['octopus', 'narwhal', 'dugong']) assert.strictEqual((await searchJsonl({ dirs: [cdir], query: w, chat: true })).length, 0, w);
  ch = await searchJsonl({ index: ci, dirs: [cdir], query: 'manatee', chat: true });
  assert.deepStrictEqual(ch.map((x) => x.line), [4]);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('index test passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
