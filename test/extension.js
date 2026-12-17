// The Chrome extension (chrome-extension/).
// 1. Its WebCrypto encryption (e2e.js) decrypts with lib/e2e.js of the Mac app.
// 2. If Playwright and Chromium are installed: the extension, loaded in a real
//    Chromium, reads fixture pages of claude.ai, ChatGPT and Gemini and
//    uploads each finished message once, encrypted, to a local ingest server.
//    Without Playwright this part is skipped.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const e2e = require('../lib/e2e');

const EXT = path.join(__dirname, '..', 'chrome-extension');

async function cryptoTest() {
  const ext = await import(path.join(EXT, 'e2e.js'));
  const key = e2e.newAccountKey();
  const line = JSON.stringify({ kind: 'prompt', prompt: 'héllo ✓ from the browser' });
  const env = await ext.sealLine(key.pub, 'web-chats', 'chatgpt-abc', line);
  assert.ok(e2e.parseEnvelope(env), 'a valid envelope');
  assert.strictEqual(e2e.decryptLine(key, 'web-chats', 'chatgpt-abc', env), line);
  assert.throws(() => e2e.decryptLine(key, 'web-chats', 'gemini-abc', env), 'bound to the session');
  assert.deepStrictEqual(ext.parseToken(e2e.tokenWithKey('scry_abc', key.pub)), { secret: 'scry_abc', pub: key.pub });
  assert.strictEqual(ext.parseToken('scry_old').pub, '');
  await ext.checkPublicKey(key.pub);
  await assert.rejects(ext.checkPublicKey('AAAA'));
  assert.strictEqual(ext.sanitizeName('claude-web-1f2e/..x'), 'claude-web-1f2e_..x');
  assert.strictEqual(ext.sanitizeName('.hidden'), '_hidden');
}

// ---------- the extension in Chromium ----------

const CLAUDE = (streaming) => `<!doctype html><title>Plan a trip - Claude</title><body><main>
  <div data-testid="user-message"><p>Plan a 3 day trip to Kyoto</p></div>
  <div data-is-streaming="${streaming}"><div class="font-claude-response">
    <button>Thought for 3s</button>
    <h2>Day 1</h2><p>Visit <strong>Fushimi Inari</strong> early.</p>
    <ul><li>Breakfast at <a href="https://example.com/cafe">a café</a></li><li>Tea</li></ul>
    <pre><div>python</div><button>Copy</button><code class="language-python">print("kyoto")\n</code></pre>
  </div></div>
</main></body>`;

const CHATGPT = `<!doctype html><title>Sorting help</title><body><main>
  <div data-message-author-role="user" data-message-id="u1"><div class="whitespace-pre-wrap">How do I sort a list?
In Python</div></div>
  <div data-message-author-role="assistant" data-message-id="a1" data-message-model-slug="gpt-5"><div class="markdown"><p>Use <code>sorted(xs)</code>.</p>
    <table><tr><th>fn</th><th>in place</th></tr><tr><td>sorted</td><td>no</td></tr><tr><td>list.sort</td><td>yes</td></tr></table></div></div>
</main></body>`;

const GEMINI = `<!doctype html><title>Gemini</title><body><main>
  <user-query><div class="query-text"><p class="query-text-line">What is 2+2?</p></div></user-query>
  <model-response><message-content><div class="markdown"><p>It is <b>4</b>.</p></div></message-content></model-response>
</main></body>`;

async function browserTest() {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch (_) {
    console.log('extension test: Playwright is not installed, skipping the browser part');
    return;
  }
  const key = e2e.newAccountKey();
  const project = 'web-chats';
  const got = []; // { session, line }
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      assert.strictEqual(req.headers.authorization, 'Bearer scry_secret');
      assert.strictEqual(req.headers['x-project'], project);
      const session = req.headers['x-session-id'];
      const lines = body.split('\n').filter(Boolean);
      for (const l of lines) got.push({ session, line: JSON.parse(e2e.decryptLine(key, project, session, l)) });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ appended: lines.length }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const ingestUrl = `http://127.0.0.1:${server.address().port}/ingest`;

  // A copy of the extension that may upload to the local server.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-ext-'));
  const extDir = path.join(tmp, 'ext');
  fs.cpSync(EXT, extDir, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  manifest.host_permissions.push('http://127.0.0.1/*');
  fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(manifest));

  const ctx = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
    headless: true,
    channel: 'chromium', // the new headless mode, which loads extensions
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  try {
    let sw = ctx.serviceWorkers()[0];
    if (!sw) sw = await ctx.waitForEvent('serviceworker');
    await sw.evaluate(async (s) => { await chrome.storage.local.set({ settings: s }); }, {
      ingestUrl, project, token: e2e.tokenWithKey('scry_secret', key.pub),
      sites: { 'claude.ai': true, chatgpt: true, gemini: true }, backfill: true,
    });

    let claudeHtml = CLAUDE(true);
    await ctx.route('https://claude.ai/**', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: claudeHtml }));
    await ctx.route('https://chatgpt.com/**', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: CHATGPT }));
    await ctx.route('https://gemini.google.com/**', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: GEMINI }));

    const waitFor = async (pred, what, ms = 15000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(got, null, 1)}`);
    };
    const of = (session) => got.filter((g) => g.session === session).map((g) => g.line);

    // claude.ai: the prompt goes at once, the answer only after streaming ends.
    const claudeId = '0b6f4a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
    const page = await ctx.newPage();
    await page.goto(`https://claude.ai/chat/${claudeId}`);
    const cs = `claude-web-${claudeId}`;
    await waitFor(() => of(cs).length >= 1, 'the claude prompt');
    await new Promise((r) => setTimeout(r, 4000));
    assert.strictEqual(of(cs).length, 1, 'no answer while it streams');
    await page.evaluate(() => document.querySelector('[data-is-streaming]').setAttribute('data-is-streaming', 'false'));
    await waitFor(() => of(cs).length >= 2, 'the claude answer');
    const [p, a] = of(cs);
    assert.strictEqual(p.kind, 'prompt');
    assert.strictEqual(p.prompt, 'Plan a 3 day trip to Kyoto');
    assert.strictEqual(p.source, 'claude.ai');
    assert.strictEqual(p.web_url, `https://claude.ai/chat/${claudeId}`);
    assert.strictEqual(p.title, 'Plan a trip');
    assert.strictEqual(p.session_id, cs);
    assert.strictEqual(a.kind, 'response');
    assert.strictEqual(a.response, [
      '## Day 1', '', 'Visit **Fushimi Inari** early.', '',
      '- Breakfast at [a café](https://example.com/cafe)', '- Tea', '',
      '```python', 'print("kyoto")', '```',
    ].join('\n'));

    // A reload sends nothing again.
    claudeHtml = CLAUDE(false);
    await page.reload();
    await new Promise((r) => setTimeout(r, 3500));
    assert.strictEqual(of(cs).length, 2, 'no duplicates after a reload');

    // ChatGPT
    await page.goto('https://chatgpt.com/c/6830a1b2-0000-8000-9000-0123456789ab');
    const gs = 'chatgpt-6830a1b2-0000-8000-9000-0123456789ab';
    await waitFor(() => of(gs).length >= 2, 'the chatgpt messages');
    assert.ok(of(gs).every((l) => l.source === 'chatgpt'), 'ChatGPT lines are tagged chatgpt');
    assert.strictEqual(of(gs)[0].prompt, 'How do I sort a list?\nIn Python');
    assert.strictEqual(of(gs)[1].model, 'gpt-5');
    assert.strictEqual(of(gs)[1].response, 'Use `sorted(xs)`.\n\n| fn | in place |\n| --- | --- |\n| sorted | no |\n| list.sort | yes |');

    // Gemini
    await page.goto('https://gemini.google.com/app/a1b2c3d4e5f60718');
    const ms = 'gemini-a1b2c3d4e5f60718';
    await waitFor(() => of(ms).length >= 2, 'the gemini messages');
    assert.ok(of(ms).every((l) => l.source === 'gemini'), 'Gemini lines are tagged gemini');
    assert.strictEqual(of(ms)[0].prompt, 'What is 2+2?');
    assert.strictEqual(of(ms)[1].response, 'It is **4**.');

    // Stats for the popup. The extension counts a batch after the server
    // answers, so the count can trail the last upload by a moment.
    let stats;
    const readStats = async () => { stats = await sw.evaluate(async () => (await chrome.storage.local.get('stats')).stats); };
    await waitFor(() => { void readStats(); return stats && stats.sent.gemini === 2; }, 'the popup counts', 5000).catch(() => {});
    await readStats();
    assert.deepStrictEqual(stats.sent, { 'claude.ai': 2, chatgpt: 2, gemini: 2 });
    assert.strictEqual(stats.queued, 0);
    assert.strictEqual(stats.lastError, null);
  } finally {
    await ctx.close();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

(async () => {
  await cryptoTest();
  await browserTest();
  console.log('extension test passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
