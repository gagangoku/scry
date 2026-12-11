// Smart (natural-language) search: the query parser, and ranking sessions
// by topic and time over fixture sessions in both transcript formats.
// With the model (npm run fetch-model) it also checks meaning-based
// matches. Without it, it checks the word and time parts.
process.env.TZ = 'America/Los_Angeles';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseQuery, timeFit } = require('../lib/nlq');
const { SearchIndex } = require('../lib/index');
const { SemanticIndex, extract } = require('../lib/semantic');
const { Embedder, WordPiece, modelAvailable, DEFAULT_MODEL_DIR } = require('../lib/embedder');
const { smartSearch, setArchived } = require('../lib/core');
const { IndexClient } = require('../lib/index-client');

// Sunday 6 December 2026, 2pm local.
const NOW = new Date(2026, 11, 6, 14, 0).getTime();
const at = (mo, d, h, mi = 0) => new Date(2026, mo - 1, d, h, mi);
const D = 24 * 3600 * 1000;

function parserTests() {
  const p = (q) => parseQuery(q, { now: NOW });
  let q = p('i was working on xyz feature sometime last week. it was late at night');
  assert.strictEqual(q.topic, 'xyz feature');
  assert.strictEqual(q.date.start, at(11, 23, 0).getTime(), 'last week starts on Monday');
  assert.strictEqual(q.date.end, at(11, 30, 0).getTime());
  assert.deepStrictEqual([q.hours.from, q.hours.to], [22, 4]);

  q = p('the stripe billing stuff from yesterday morning');
  assert.strictEqual(q.date.start, at(12, 5, 0).getTime());
  assert.deepStrictEqual([q.hours.from, q.hours.to], [5, 12]);
  assert.ok(q.topic.startsWith('stripe billing'), q.topic);

  q = p('oauth login bug 3 days ago');
  assert.strictEqual(q.topic, 'oauth login bug');
  assert.ok(q.date.start <= at(12, 3, 0).getTime() && q.date.end > at(12, 3, 12).getTime());

  q = p('find the session where I fixed the dark mode on tuesday');
  assert.strictEqual(q.topic, 'dark mode');
  assert.strictEqual(q.date.start, at(12, 1, 0).getTime());

  q = p('sync crash a couple of weeks ago around 2am');
  assert.strictEqual(q.topic, 'sync crash');
  assert.deepStrictEqual([q.hours.from, q.hours.to], [0.5, 3.5]);

  q = p('search index in march');
  assert.strictEqual(q.topic, 'search index');
  assert.strictEqual(q.date.start, at(3, 1, 0).getTime());

  q = p('what was i doing last night');
  assert.strictEqual(q.topic, '');
  assert.ok(q.date && q.hours);

  q = p('deploy scripts last weekend');
  assert.strictEqual(q.date.start, at(11, 28, 0).getTime());
  assert.strictEqual(q.date.end, at(11, 30, 0).getTime());

  q = p('billing on a weekend');
  assert.deepStrictEqual(q.days.set, [0, 6]);

  q = p('auth');
  assert.strictEqual(q.topic, 'auth');
  assert.ok(!q.date && !q.hours && !q.days);

  // Times are soft: just outside the range still counts, less.
  const lastWeekNight = p('late at night last week');
  const inside = timeFit([at(11, 25, 23, 30).getTime()], lastWeekNight);
  const nearby = timeFit([at(11, 30, 23, 30).getTime()], lastWeekNight);
  const afternoon = timeFit([at(11, 25, 15).getTime()], lastWeekNight);
  assert.ok(inside === 1 && nearby < 1 && nearby > afternoon, `${inside} ${nearby} ${afternoon}`);
}

function tokenizerTests() {
  if (!modelAvailable()) return;
  const wp = new WordPiece(fs.readFileSync(path.join(DEFAULT_MODEL_DIR, 'vocab.txt'), 'utf8'));
  // Reference ids from Hugging Face's BertTokenizer for bge-small-en-v1.5.
  assert.deepStrictEqual(wp.encode("Hello, World! Don't"), [101, 7592, 1010, 2088, 999, 2123, 1005, 1056, 102]);
  assert.deepStrictEqual(wp.encode('Café'), [101, 7668, 102]);
  assert.strictEqual(wp.encode('word '.repeat(500)).length, 256);
}

function extractTests() {
  assert.deepStrictEqual(extract({ kind: 'prompt', ts: '2026-12-01T10:00:00Z', prompt: 'Add a dark theme please' }),
    { ts: Date.parse('2026-12-01T10:00:00Z'), kind: 'p', text: 'Add a dark theme please' });
  // Tool results and meta lines are not prompts.
  assert.strictEqual(extract({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(50) }] } }).kind, null);
  assert.strictEqual(extract({ type: 'user', isMeta: true, message: { content: 'Caveat: the messages below were generated' } }).kind, null);
  const r = extract({ type: 'assistant', timestamp: '2026-12-01T10:00:00Z', message: { content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'I will refactor the parser now.' }] } });
  assert.strictEqual(r.kind, 'r');
  assert.strictEqual(r.text, 'I will refactor the parser now.');
}

// A chat-logger session: [time, prompt, response] turns.
function loggerSession(file, turns) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [];
  for (const [t, prompt, response] of turns) {
    lines.push(JSON.stringify({ kind: 'prompt', ts: t.toISOString(), session_id: path.basename(file, '.jsonl'), prompt }));
    lines.push(JSON.stringify({ kind: 'response', ts: new Date(t.getTime() + 20 * 60 * 1000).toISOString(), session_id: path.basename(file, '.jsonl'), turn_id: 't', reason: 'end', response }));
  }
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

// A raw Claude Code transcript.
function rawSession(file, turns) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [];
  for (const [t, prompt, response] of turns) {
    lines.push(JSON.stringify({ type: 'user', timestamp: t.toISOString(), message: { role: 'user', content: prompt } }));
    lines.push(JSON.stringify({ type: 'assistant', timestamp: new Date(t.getTime() + 5 * 60 * 1000).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: response }] } }));
  }
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

async function rankingTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-smart-'));
  const data = path.join(tmp, 'sessions');
  const local = path.join(tmp, 'claude-projects');
  const f = {
    oauthNight: path.join(data, 'work', 'oauth-night.jsonl'),
    loginMorning: path.join(data, 'work', 'login-morning.jsonl'),
    stripe: path.join(data, 'work', 'stripe.jsonl'),
    darkTheme: path.join(data, 'work', 'dark-theme.jsonl'),
    k8s: path.join(data, 'ops', 'k8s.jsonl'),
    syncCrash: path.join(local, '-Users-me-scry', 'abc123.jsonl'),
  };
  loggerSession(f.oauthNight, [
    [at(11, 24, 23, 10), 'Add Google sign-in to the desktop app using OAuth with PKCE and a loopback redirect', 'I added the OAuth flow in lib/google-oauth.js with PKCE.'],
    [at(11, 25, 0, 40), 'Store the refresh token in the keychain', 'Tokens are now encrypted with safeStorage.'],
  ]);
  loggerSession(f.loginMorning, [
    [at(11, 25, 10, 0), 'The login redirect on the web app is broken after authentication', 'Fixed the redirect URI check in the auth handler.'],
  ]);
  loggerSession(f.stripe, [
    [at(12, 2, 15, 0), 'Hook up Stripe Checkout so people can buy storage subscriptions', 'Checkout sessions are created by POST /billing/storage.'],
  ]);
  loggerSession(f.darkTheme, [
    [at(12, 5, 20, 30), 'Make the landing page follow the system appearance with a dark colour scheme', 'Added prefers-color-scheme CSS variables.'],
  ]);
  loggerSession(f.k8s, [
    [at(10, 8, 14, 0), 'Write the Kubernetes ingress manifest with TLS from cert-manager', 'Added deploy/scry-ingress.yaml with a Traefik ingress.'],
  ]);
  rawSession(f.syncCrash, [
    [at(11, 10, 2, 0), 'The background sync loop dies with an unhandled exception when the server resets its counter', 'The loop now catches the error and backs off.'],
  ]);
  // A subagent transcript of the sync session: found through its parent.
  rawSession(path.join(local, '-Users-me-scry', 'abc123', 'subagents', 'agent-1.jsonl'), [
    [at(11, 10, 2, 10), 'Look for the zeppelin counter reset code', 'Found it in lib/sync.js.'],
  ]);

  // A word only in a tool result: normal transcript mode (chat) does not match it.
  fs.appendFileSync(f.syncCrash, JSON.stringify({ type: 'user', timestamp: at(11, 10, 3, 0), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'quokka' }] } }) + '\n');

  const words = new SearchIndex({ file: null, dirs: [data, local] });
  await words.update();
  const useModel = modelAvailable();
  const embedder = useModel ? new Embedder({ threads: 2 }) : null;
  const file = path.join(tmp, 'semantic.json');
  let sem = new SemanticIndex({ file, dirs: [data, local], embedder, wordIndex: words });
  await sem.update();
  if (embedder) await sem.embedPending();
  const st = sem.status();
  assert.strictEqual(st.sessions, 6);
  if (useModel) assert.strictEqual(st.model, 'ready');

  const top = async (query, opts = {}) => {
    const rs = (await sem.search({ query, now: NOW, ...opts })).results;
    if (process.env.SMART_DEBUG) console.log(query, rs.slice(0, 3).map((x) => `${path.basename(x.file)}=${x.score}(t${x.topicScore}/w${x.timeScore})`).join(" "));
    return rs.map((x) => x.file);
  };

  // Words, synonyms and times (no model needed).
  let r = await top('i was working on the login feature sometime last week. it was late at night');
  assert.strictEqual(r[0], f.oauthNight, `late-night login: ${r}`);
  r = await top('authentication last week in the morning');
  assert.strictEqual(r[0], f.loginMorning, `morning auth: ${r}`);
  r = await top('payments');
  assert.strictEqual(r[0], f.stripe, `payments → stripe checkout: ${r}`);
  r = await top('what was i doing yesterday evening');
  assert.strictEqual(r[0], f.darkTheme, `time only: ${r}`);
  r = await top('zeppelin');
  assert.strictEqual(r[0], f.syncCrash, `subagent hit → parent session: ${r}`);
  r = await top('quokka');
  assert.strictEqual(r[0], f.syncCrash, `tool result word: ${r}`);
  r = await top('quokka', { chat: true });
  assert.ok(!r.includes(f.syncCrash), `chat only skips tool results: ${r}`);
  r = await top('zeppelin', { chat: true });
  assert.strictEqual(r[0], f.syncCrash, `chat words still match: ${r}`);
  r = await top('kubernetes', { dirs: [path.join(data, 'work')] });
  assert.ok(!r.includes(f.k8s), 'scoped to a project');

  // A result carries where to look and when.
  const res = (await sem.search({ query: 'oauth late at night last week', now: NOW })).results[0];
  assert.strictEqual(res.file, f.oauthNight);
  assert.ok(res.line >= 1 && res.snippet, 'snippet and line');
  assert.ok(new Date(res.activeFrom).getHours() >= 22 || new Date(res.activeFrom).getHours() < 4, res.activeFrom);

  if (useModel) {
    // Meaning, with no shared words.
    r = await top('the app crashed');
    assert.strictEqual(r[0], f.syncCrash, `crash: ${r}`);
    r = await top('colors of the website');
    assert.strictEqual(r[0], f.darkTheme, `colours: ${r}`);
    r = await top('deploying to the cluster a couple of months ago');
    assert.strictEqual(r[0], f.k8s, `k8s: ${r}`);
    r = await top('saving credentials securely');
    assert.strictEqual(r[0], f.oauthNight, `credentials: ${r}`);
  }

  // Saved, reloaded, and appends read incrementally.
  sem.save();
  sem = new SemanticIndex({ file, dirs: [data, local], embedder, wordIndex: words });
  assert.strictEqual(sem.status().embedded, st.embedded, 'vectors reloaded');
  fs.appendFileSync(f.k8s, JSON.stringify({ kind: 'prompt', ts: at(12, 6, 9).toISOString(), prompt: 'Now add a quokka-themed health check endpoint' }) + '\n');
  await words.update();
  await sem.update();
  if (embedder) await sem.embedPending();
  r = await top('quokka this morning');
  assert.strictEqual(r[0], f.k8s, `appended: ${r}`);

  // Through the app's route helper: session metadata attached.
  const out = await smartSearch({
    index: sem,
    dataDir: data,
    localProjects: { 'claude-code-local': local },
    dirs: [data, local],
    query: 'login late at night',
  });
  assert.ok(out.results.length && out.results[0].project && out.results[0].session && out.results[0].title, JSON.stringify(out.results[0]));
  assert.strictEqual(out.results[0].session, 'oauth-night');

  // Archived sessions are left out, and come back when restored.
  const routeSearch = () => smartSearch({ index: sem, dataDir: data, localProjects: { 'claude-code-local': local }, dirs: [data, local], query: 'login late at night' });
  setArchived({ dataDir: data, project: 'work', id: 'oauth-night' });
  assert.ok(!(await routeSearch()).results.some((x) => x.session === 'oauth-night'), 'archived: not found');
  setArchived({ dataDir: data, project: 'work', id: 'oauth-night', archived: false });
  assert.strictEqual((await routeSearch()).results[0].session, 'oauth-night', 'restored: found again');

  // As the app runs it: in the index's own process.
  const client = new IndexClient({ file: path.join(tmp, 'w2.json'), semanticFile: path.join(tmp, 's2.json'), dirs: [data, local] });
  await client.update();
  const viaProcess = await client.smart({ query: 'stripe checkout', now: NOW });
  client.stop();
  assert.strictEqual(viaProcess.results[0].file, f.stripe, JSON.stringify(viaProcess.results[0]));

  // Without a smart index the route answers 503 (the UI falls back to exact).
  await assert.rejects(smartSearch({ index: null, dataDir: data, dirs: [data], query: 'x' }), (e) => e.status === 503);
  fs.rmSync(tmp, { recursive: true, force: true });
  return useModel;
}

// Smart search set-up, as the app runs it (index process, HTTP routes):
// before set-up it searches words and times; with the model in the app's
// data folder it is ready (or indexing) at start. The download itself needs
// the network and is not run here.
async function setupTests() {
  const { createLocalServer } = require('../lib/core');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-setup-'));
  const data = path.join(tmp, 'sessions');
  loggerSession(path.join(data, 'work', 'stripe.jsonl'), [[at(12, 2, 15), 'Hook up Stripe Checkout for storage subscriptions', 'Done.']]);
  const modelDir = path.join(tmp, 'app', 'models', 'bge-small-en-v1.5');
  let client = new IndexClient({ file: path.join(tmp, 'w.json'), semanticFile: path.join(tmp, 's.json'), modelDir, dirs: [data] });
  const server = await createLocalServer({ dataDir: data, port: 0, uiFile: path.join(__dirname, '..', 'public', 'app.html'), index: client });
  const base = `http://127.0.0.1:${server.address().port}`;
  const status = () => fetch(`${base}/smart/status`).then((r) => r.json());
  await client.update();
  let st = await status();
  assert.strictEqual(st.phase, 'off', JSON.stringify(st));
  assert.strictEqual(st.download.total, 34245934);
  // Words and times work before set-up.
  const r = await fetch(`${base}/smart?q=${encodeURIComponent('stripe checkout')}`).then((x) => x.json());
  assert.strictEqual(r.results[0].session, 'stripe');
  assert.strictEqual(r.status.phase, 'off');
  // Cancelling when nothing runs changes nothing.
  st = await fetch(`${base}/smart/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((x) => x.json());
  assert.strictEqual(st.phase, 'off');
  assert.ok(!fs.existsSync(path.join(path.dirname(modelDir), 'smart-search.json')), 'no set-up recorded');
  client.stop();
  server.close();

  if (modelAvailable()) {
    // Set up before: the model is in the data folder, so it is used at start.
    fs.cpSync(DEFAULT_MODEL_DIR, modelDir, { recursive: true });
    client = new IndexClient({ file: path.join(tmp, 'w.json'), semanticFile: path.join(tmp, 's.json'), modelDir, dirs: [data] });
    await client.update();
    for (let i = 0; i < 50 && (st = await client.smartStatus()).phase !== 'ready'; i++) await new Promise((res) => setTimeout(res, 200));
    assert.strictEqual(st.phase, 'ready', JSON.stringify(st));
    assert.strictEqual(st.embedded, st.chunks);
    client.stop();
  }
  if (modelAvailable()) {
    // While sessions are being embedded, the index process still answers
    // (it answered only once the whole run was done, so the app's status
    // chip vanished after a reload and searches hung).
    const bulk = path.join(tmp, 'bulk');
    for (let i = 0; i < 60; i++) {
      loggerSession(path.join(bulk, 'p', `s${i}.jsonl`), Array.from({ length: 5 }, (_, j) => [at(12, 1, 10 + j), `Session ${i} turn ${j}: ${'refactor the parser and the sync loop '.repeat(8)}`, 'Done.']));
    }
    const dir2 = path.join(tmp, 'app2', 'models', 'bge-small-en-v1.5');
    fs.cpSync(DEFAULT_MODEL_DIR, dir2, { recursive: true });
    client = new IndexClient({ file: path.join(tmp, 'w3.json'), semanticFile: path.join(tmp, 's3.json'), modelDir: dir2, dirs: [bulk] });
    await client.update();
    for (let i = 0; i < 100 && ((st = await client.smartStatus()).embedded === 0); i++) await new Promise((res) => setTimeout(res, 100));
    assert.strictEqual(st.phase, 'indexing', JSON.stringify(st));
    const t0 = Date.now();
    const mid = await client.smartStatus();
    const found = await client.smart({ query: 'parser refactor' });
    const took = Date.now() - t0;
    assert.ok(took < 3000, `status and search answered in ${took} ms while indexing`);
    assert.ok(mid.embedded < mid.chunks && found.results.length, JSON.stringify(mid));
    client.stop();
  }
  // Without a smart index the status route answers 503.
  const plain = await createLocalServer({ dataDir: data, port: 0, uiFile: path.join(__dirname, '..', 'public', 'app.html') });
  assert.strictEqual((await fetch(`http://127.0.0.1:${plain.address().port}/smart/status`)).status, 503);
  plain.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

// The model download, with a fake fetch (the app passes Electron's
// net.fetch, so proxies apply): progress, retries, checksums, cancelling.
async function downloadTests() {
  const crypto = require('crypto');
  const { downloadModel } = require('../lib/model-download');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-dl-'));
  const bodies = { 'a.txt': Buffer.from('hello vocab\n'), 'onnx/m.onnx': crypto.randomBytes(300 * 1024) };
  const files = Object.entries(bodies).map(([name, b]) => ({ name, size: b.length, sha256: crypto.createHash('sha256').update(b).digest('hex') }));
  const total = files.reduce((a, f) => a + f.size, 0);
  // A Response streaming `body` in 64 KB chunks, honouring the abort signal.
  const respond = (body, init = {}) => {
    let pos = 0;
    return new Response(new ReadableStream({
      async pull(c) {
        if (init.signal && init.signal.aborted) { c.error(new Error('aborted')); return; }
        if (init.slow) await new Promise((r) => setTimeout(r, 20));
        if (pos >= body.length) { c.close(); return; }
        c.enqueue(new Uint8Array(body.subarray(pos, pos + 65536)));
        pos += 65536;
      },
    }), { status: 200 });
  };
  const calls = [];
  let fail = 1;
  const fakeFetch = async (url, init) => {
    calls.push(url);
    if (url.endsWith('m.onnx') && fail-- > 0) return new Response('busy', { status: 503 });
    return respond(bodies[url.replace('test://', '')], init);
  };
  const progress = [];
  const dir = path.join(tmp, 'ok');
  await downloadModel(dir, { fetch: fakeFetch, files, url: (n) => `test://${n}`, retryDelayMs: 1, onProgress: (p) => progress.push(p) });
  assert.ok(files.every((f) => fs.readFileSync(path.join(dir, f.name)).equals(bodies[f.name])), 'files written');
  assert.ok(fs.existsSync(path.join(dir, 'MODEL.json')), 'marked complete');
  assert.strictEqual(calls.filter((u) => u.endsWith('m.onnx')).length, 2, 'retried after a 503');
  assert.deepStrictEqual(progress[progress.length - 1], { received: total, total });
  assert.ok(progress.length > 4 && progress.every((p, i) => i === 0 || p.received >= progress[i - 1].received), 'progress grows');
  assert.ok(!fs.readdirSync(path.join(dir, 'onnx')).some((f) => f.endsWith('.download')), 'no partial files left');

  // Present and intact files are not fetched again.
  calls.length = 0;
  await downloadModel(dir, { fetch: fakeFetch, files, url: (n) => `test://${n}`, retryDelayMs: 1 });
  assert.strictEqual(calls.length, 0);

  // A file that does not match its checksum fails, after retries.
  const bad = [{ ...files[0], sha256: '0'.repeat(64) }];
  await assert.rejects(downloadModel(path.join(tmp, 'bad'), { fetch: fakeFetch, files: bad, url: (n) => `test://${n}`, retryDelayMs: 1, retries: 1 }), /checksum/);
  assert.ok(!fs.existsSync(path.join(tmp, 'bad', 'MODEL.json')));

  // Cancelling stops at once and leaves nothing half-written.
  const ctl = new AbortController();
  const slowFetch = (url, init) => Promise.resolve(respond(bodies[url.replace('test://', '')], { ...init, slow: true }));
  const cdir = path.join(tmp, 'cancel');
  const p = downloadModel(cdir, { fetch: slowFetch, files, url: (n) => `test://${n}`, signal: ctl.signal, onProgress: ({ received }) => { if (received > 100000) ctl.abort(); } });
  await assert.rejects(p, /cancelled/);
  assert.ok(!fs.existsSync(path.join(cdir, 'onnx', 'm.onnx')) && !fs.existsSync(path.join(cdir, 'onnx', 'm.onnx.download')), 'cancel cleans up');
  fs.rmSync(tmp, { recursive: true, force: true });
}

(async () => {
  parserTests();
  await downloadTests();
  tokenizerTests();
  extractTests();
  const withModel = await rankingTests();
  await setupTests();
  console.log(`smart search tests passed${withModel ? ' (with the model)' : ' (no model: words and times only; npm run fetch-model for all)'}`);
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
