// The service worker. It gets finished messages from the content scripts,
// turns each new one into a chat-logger line, keeps it in a queue in
// chrome.storage.local, and uploads the queue to the scry server, end-to-end
// encrypted for the scry account (e2e.js). The Mac app decrypts the lines,
// indexes them and shows them like the sessions of the Claude Code plugin.
//
// The lines have the format of claude-chat-logger, with three more fields:
//   { kind: "prompt",   ts, session_id, project, source, web_url, title?, prompt }
//   { kind: "response", ts, session_id, project, source, web_url, title?, reason, response, model? }
// source is claude.ai, chatgpt or gemini. web_url is the chat on that site.
// The scry session id is "<prefix>-<conversation id>" (see SESSION_PREFIX).
import { parseToken, sanitizeName, sealLine, checkPublicKey } from './e2e.js';
import { DEFAULT_SETTINGS } from './config.js';

const SESSION_PREFIX = { 'claude.ai': 'claude-web', chatgpt: 'chatgpt', gemini: 'gemini' };
const MAX_OUTBOX = 5000;
const MAX_KEYS_PER_SESSION = 5000;
const MAX_SESSIONS = 2000;
const BATCH = 50;

const store = chrome.storage.local;

async function settings() {
  const { settings: s } = await store.get('settings');
  return { ...DEFAULT_SETTINGS, ...(s || {}), sites: { ...DEFAULT_SETTINGS.sites, ...((s && s.sites) || {}) } };
}

function configured(s) {
  const { secret, pub } = parseToken(s.token);
  return !!(s.ingestUrl && sanitizeName(s.project.trim()) && secret && pub);
}

// One change to the stored state at a time: two tabs of the same chat must
// not both send a message.
let lock = Promise.resolve();
function serial(fn) {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return run;
}

async function stats() {
  const { stats: st } = await store.get('stats');
  return st || { sent: {}, queued: 0, lastError: null, lastErrorAt: null, lastOkAt: null };
}

async function setStats(patch) {
  const st = { ...(await stats()), ...patch };
  await store.set({ stats: st });
  updateBadge(st);
  return st;
}

function updateBadge(st) {
  const text = st.lastError ? '!' : st.queued > 0 ? String(Math.min(st.queued, 999)) : '';
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: st.lastError ? '#c62828' : '#555' });
}

// ---------- capture ----------

async function onTurns(msg) {
  const s = await settings();
  if (!configured(s)) return { ok: false, reason: 'not-configured' };
  if (!s.sites[msg.source]) return { ok: true, skipped: 'site-off' };
  const prefix = SESSION_PREFIX[msg.source];
  if (!prefix || typeof msg.conversationId !== 'string' || !Array.isArray(msg.turns)) return { ok: false, reason: 'bad-message' };

  const project = sanitizeName(s.project.trim());
  const session = sanitizeName(`${prefix}-${msg.conversationId}`);
  const seenKey = `seen:${session}`;
  const got = await store.get([seenKey, 'outbox', 'sessions']);
  const firstSight = !got[seenKey];
  const seen = new Set(got[seenKey] || []);
  const outbox = got.outbox || [];
  const sessions = got.sessions || [];

  let fresh = msg.turns.filter((t) => t && typeof t.key === 'string' && !seen.has(t.key));
  if (!fresh.length) return { ok: true, added: 0 };
  // Without backfill, the messages that were on the page the first time a
  // chat is seen are only marked as seen. A new chat (one prompt and maybe
  // its answer) is still sent.
  let skip = new Set();
  if (firstSight && !s.backfill && msg.turns.length > 2) skip = new Set(fresh.map((t) => t.key));

  const webUrl = /^https:\/\/(claude\.ai|chatgpt\.com|chat\.openai\.com|gemini\.google\.com)\//.test(msg.url || '') ? msg.url : undefined;
  const title = typeof msg.title === 'string' ? msg.title.slice(0, 300) : '';
  let added = 0;
  for (const t of fresh) {
    seen.add(t.key);
    if (skip.has(t.key)) continue;
    const base = {
      ts: new Date().toISOString(),
      session_id: session,
      project,
      source: msg.source,
      ...(webUrl ? { web_url: webUrl } : {}),
      ...(title ? { title } : {}),
    };
    const line = t.role === 'user'
      ? { ...base, kind: 'prompt', prompt: String(t.text) }
      : { ...base, kind: 'response', reason: 'end_turn', response: String(t.text), ...(t.model ? { model: String(t.model).slice(0, 100) } : {}) };
    if (outbox.length >= MAX_OUTBOX) break;
    outbox.push({ session, source: msg.source, line: JSON.stringify(line) });
    added++;
  }

  const keys = [...seen].slice(-MAX_KEYS_PER_SESSION);
  const order = [session, ...sessions.filter((x) => x !== session)];
  const dropped = order.slice(MAX_SESSIONS);
  if (dropped.length) await store.remove(dropped.map((x) => `seen:${x}`));
  await store.set({ [seenKey]: keys, outbox, sessions: order.slice(0, MAX_SESSIONS) });
  await setStats({ queued: outbox.length });
  if (added) void flush();
  return { ok: true, added };
}

// ---------- upload ----------

async function post(s, session, envelopes) {
  const { secret } = parseToken(s.token);
  return fetch(s.ingestUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'X-Project': sanitizeName(s.project.trim()),
      'X-Session-Id': session,
      'Content-Type': 'application/x-ndjson',
    },
    body: envelopes.length ? envelopes.join('\n') + '\n' : '',
  });
}

async function errorText(res) {
  let detail = '';
  try { detail = (await res.json()).error || ''; } catch (_) { /* not JSON */ }
  const hint = {
    401: 'the token is not valid: copy it again from Scry for Mac',
    402: 'the scry storage limit is reached: add storage in Scry',
    403: 'the token is for a different project',
    409: 'the token is for an old encryption key: make a new token in Scry for Mac',
    507: 'scry is waiting for your Mac to sync: open the Scry app',
  }[res.status];
  return `HTTP ${res.status}: ${hint || detail || res.statusText}`;
}

let flushing = false;
async function flush() {
  if (flushing) return;
  flushing = true;
  try {
    for (;;) {
      const s = await settings();
      if (!configured(s)) return;
      const { outbox = [] } = await store.get('outbox');
      if (!outbox.length) return;
      const session = outbox[0].session;
      let n = 0;
      while (n < outbox.length && n < BATCH && outbox[n].session === session) n++;
      const batch = outbox.slice(0, n);
      const { pub } = parseToken(s.token);
      const project = sanitizeName(s.project.trim());
      const envelopes = await Promise.all(batch.map((b) => sealLine(pub, project, session, b.line)));
      let res;
      try {
        res = await post(s, session, envelopes);
      } catch (err) {
        await setStats({ lastError: `cannot reach ${new URL(s.ingestUrl).host} (${err.message || err})`, lastErrorAt: Date.now() });
        return;
      }
      if (!res.ok) {
        // 400 for one bad line would block the queue for ever: drop the batch.
        const error = await errorText(res);
        await serial(async () => {
          const rest = res.status === 400 || res.status === 413 ? await removeHead(batch) : undefined;
          await setStats({ lastError: error, lastErrorAt: Date.now(), ...(rest !== undefined ? { queued: rest } : {}) });
        });
        return;
      }
      await serial(async () => {
        const rest = await removeHead(batch);
        const sent = { ...(await stats()).sent };
        for (const b of batch) sent[b.source] = (sent[b.source] || 0) + 1;
        await setStats({ sent, queued: rest, lastError: null, lastErrorAt: null, lastOkAt: Date.now() });
      });
    }
  } finally {
    flushing = false;
  }
}

// Removes the batch from the head of the queue. Lines that came in while it
// was uploading stay. Returns the length of the queue.
async function removeHead(batch) {
  const { outbox = [] } = await store.get('outbox');
  let i = 0;
  while (i < batch.length && i < outbox.length && outbox[i].line === batch[i].line) i++;
  const rest = outbox.slice(i);
  await store.set({ outbox: rest });
  return rest.length;
}

// Checks the settings with an empty upload: the server checks the token and
// the encryption key, and stores nothing.
async function testSettings(s) {
  const { secret, pub } = parseToken(s.token);
  if (!secret) return { ok: false, error: 'paste the project token from Scry for Mac' };
  if (!pub) return { ok: false, error: 'this token has no encryption key: make a new token in Scry for Mac' };
  try { await checkPublicKey(pub); } catch (err) { return { ok: false, error: err.message }; }
  if (!sanitizeName(s.project.trim())) return { ok: false, error: 'type the scry project of the token' };
  let res;
  try {
    res = await post(s, 'connection-test', []);
  } catch (err) {
    return { ok: false, error: `cannot reach ${s.ingestUrl} (${err.message || err})` };
  }
  if (!res.ok) return { ok: false, error: await errorText(res) };
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || typeof msg.type !== 'string') return false;
  let p;
  if (msg.type === 'scry:turns') {
    if (!sender.tab) return false;
    p = serial(() => onTurns(msg));
  } else if (msg.type === 'scry:test' && !sender.tab) {
    p = testSettings({ ...DEFAULT_SETTINGS, ...msg.settings });
  } else if (msg.type === 'scry:flush' && !sender.tab) {
    p = serial(() => setStats({ lastError: null })).then(() => flush()).then(() => stats());
  } else {
    return false;
  }
  p.then(reply, (err) => reply({ ok: false, error: String(err && err.message || err) }));
  return true;
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.settings) void flush();
});

chrome.alarms.create('flush', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'flush') void flush(); });

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
  updateBadge(await stats());
});
