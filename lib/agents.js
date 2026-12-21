// Coding agents: what Scry knows about each agent whose sessions it shows.
//
// Scry shows sessions of several coding agents. Each agent writes its
// sessions in its own place and its own line format:
//
//   claude-code  Anthropic   ~/.claude/projects/<cwd-folder>/<id>.jsonl, and the
//                            chat-logger plugin's lines (synced by scry)
//   codex        OpenAI      ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl
//                            (and ~/.codex/archived_sessions/)
//   antigravity  Google      ~/.gemini/antigravity/brain/<id>/.system_generated/
//                            logs/transcript_full.jsonl, titles in annotations/<id>.pbtxt
//   claude-chat  Anthropic   chats of the Claude app, read from its IndexedDB cache
//                            by lib/claude-chat.js and kept as <dir>/<uuid>.jsonl
//
// An adapter for each agent knows:
//   - layout: which files under a root folder are sessions, and the id of each
//     (sessionFiles, searchFiles, sessionIdOf, findSessionFile);
//   - format: whether a line is in its format (sniff), and how to convert a
//     line to Scry's canonical message (normalize, see below);
//   - origin: where a session came from (describe, see below).
//
// A *source* is a folder of sessions: { dir, agent }. A local project (for
// example claude-code-local) is a source with an agent. The synced sessions
// folder (~/.jsonl-sessions) is a source without an agent: its layout is
// <project>/<session>.jsonl, and the agent of each file comes from its lines
// (detectAgent). Thus any agent's lines can be synced later.
//
// The canonical message is the shape of a Claude Code transcript line, which
// the viewer, the titles and smart search already read:
//   { type: 'user' | 'assistant', timestamp, model?, message: { role, content: [block] } }
//   { type: 'summary', summary, timestamp }
//   blocks: { type: 'text', text } | { type: 'thinking', thinking }
//         | { type: 'tool_use', id, name, input } | { type: 'tool_result', tool_use_id, content, is_error? }
// The chat-logger lines ({ kind: 'prompt' | 'response' }) are also read as
// they are. normalize() returns null for a line that the viewer hides (token
// counts, settings, context that the agent adds to each turn).
//
// The origin of a session:
//   { agent, provider, client, environment, model, version, entrypoint }
//   agent        'claude-code' | 'codex' | 'antigravity' | 'claude-chat', or for a
//                web chat that the Chrome extension saved: 'claude.ai' | 'chatgpt' | 'gemini'
//   provider     the vendor of the model: 'anthropic' | 'openai' | 'google', or
//                another model_provider id (for example 'ollama'); null if unknown
//   client       the surface the session was run from: 'cli' | 'desktop' (the
//                agent's own app) | 'ide' (an editor extension) | 'web' (a cloud
//                session started from the web) | 'sdk' (headless, SDK, exec) | 'ci'
//   environment  where the agent ran: 'local' (a computer of the user) | 'remote' (a cloud container)
//   model        the last model id seen in the first part of the session, or null
//   version      the version of the agent, or null
//   entrypoint   the raw value that `client` came from (for example 'claude-vscode'), or null
const fs = require('fs');
const path = require('path');

const PROVIDERS = {
  anthropic: { label: 'Anthropic' },
  openai: { label: 'OpenAI' },
  google: { label: 'Google' },
};

// ---------- small helpers ----------

function readdir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; }
}

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } };

// .jsonl files under dir. depth 0: only in dir. Infinity: all levels.
function jsonlUnder(dir, depth = Infinity) {
  const out = [];
  const stack = [[dir, 0]];
  while (stack.length) {
    const [cur, d] = stack.pop();
    for (const e of readdir(cur)) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) { if (d < depth) stack.push([full, d + 1]); }
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
    }
  }
  return out;
}

const within = (root, file) => {
  const rel = path.relative(root, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep) : null;
};

const tsOf = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v > 1e12 ? v : v * 1000).toISOString();
  return typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null;
};

const textMsg = (type, text, timestamp, extra = {}) => ({
  type, timestamp, ...extra, message: { role: type, content: [{ type: 'text', text }] },
});

// The vendor of a model, from its id. null when the id is not known.
function providerOfModel(model) {
  if (typeof model !== 'string') return null;
  const m = model.toLowerCase();
  if (/^(claude|anthropic)|\bclaude-/.test(m)) return 'anthropic';
  if (/^(gpt|o\d|codex|chatgpt|openai)|\bgpt-/.test(m)) return 'openai';
  if (/^(gemini|gemma|google)|\bgemini-/.test(m)) return 'google';
  return null;
}

// A real model id, not a placeholder such as Claude Code's "<synthetic>".
const realModel = (m) => (typeof m === 'string' && m && !m.startsWith('<') ? m.slice(0, 120) : null);

function origin(agent, { provider = null, client = null, environment = null, model = null, version = null, entrypoint = null } = {}) {
  const def = ADAPTERS[agent] ? ADAPTERS[agent].provider : null;
  return {
    agent,
    provider: providerOfModel(model) || provider || def,
    client,
    environment,
    model,
    version: typeof version === 'string' && version ? version.slice(0, 60) : null,
    entrypoint: typeof entrypoint === 'string' && entrypoint ? entrypoint.slice(0, 60) : null,
  };
}

// ---------- Claude Code ----------

// claude.ai/code session ids (session_01...): sessions in a cloud container.
const WEB_SESSION_ID = /^session_01[A-Za-z0-9]+$/;

// Claude Code's CLAUDE_CODE_ENTRYPOINT (the `entrypoint` of transcript lines,
// and of chat-logger lines from plugin 1.1) -> client.
function claudeClient(entrypoint) {
  const e = String(entrypoint || '').toLowerCase();
  if (!e) return null;
  if (e === 'cli') return 'cli';
  if (e.includes('desktop')) return 'desktop';
  if (/vscode|jetbrains|cursor|windsurf|ide|zed/.test(e)) return 'ide';
  if (/remote|web|cloud/.test(e)) return 'web';
  if (/action|github|ci/.test(e)) return 'ci';
  if (/sdk|mcp|headless|print/.test(e)) return 'sdk';
  return null;
}

// Web chats that the Chrome extension (chrome-extension/) saves. Their lines
// have the chat-logger format, so the Claude Code adapter reads them, with a
// `source` field: the chat site. Their origin is that site, not Claude Code.
const WEB_CHATS = { 'claude.ai': 'anthropic', chatgpt: 'openai', gemini: 'google' };

const claudeCode = {
  id: 'claude-code',
  label: 'Claude Code',
  provider: 'anthropic',
  // <root>/<cwd-folder>/<id>.jsonl. Deeper files (subagent transcripts) are
  // searched but are not sessions.
  sessionFiles: (root) => jsonlUnder(root, 1),
  searchFiles: (root) => jsonlUnder(root),
  sessionIdOf(root, file) {
    const parts = within(root, file);
    return parts && parts.length <= 2 && file.endsWith('.jsonl') ? path.basename(file, '.jsonl') : null;
  },
  sniff: (o) => o.kind === 'prompt' || o.kind === 'response' ||
    ((o.type === 'user' || o.type === 'assistant' || o.type === 'summary') && ('sessionId' in o || 'message' in o || 'summary' in o)),
  // Claude Code lines are already canonical.
  normalize: (o) => o,
  describe(objs, { id = '', local = false } = {}) {
    let entrypoint = null;
    let version = null;
    let model = null;
    let remote = WEB_SESSION_ID.test(id);
    let chat = null;
    for (const o of objs) {
      if (!chat && typeof o.source === 'string' && Object.hasOwn(WEB_CHATS, o.source)) chat = o.source;
      if (!entrypoint && typeof o.entrypoint === 'string') entrypoint = o.entrypoint;
      if (!version && typeof o.version === 'string') version = o.version;
      if (typeof o.remote_session_id === 'string' && WEB_SESSION_ID.test(o.remote_session_id)) remote = true;
      if (o.remote === true) remote = true;
      const m = realModel(o.model) || (o.type === 'assistant' && o.message && realModel(o.message.model));
      if (m) model = m;
    }
    if (chat) return origin(chat, { provider: WEB_CHATS[chat], client: 'web', model });
    let client = claudeClient(entrypoint);
    // A file in ~/.claude/projects on this computer ran here. A synced
    // session ran in a cloud container when it has a claude.ai session id.
    const environment = local ? 'local' : remote ? 'remote' : entrypoint ? 'local' : null;
    if (environment === 'remote' && (!client || client === 'cli' || client === 'sdk')) client = 'web';
    return origin('claude-code', { client, environment, model, version, entrypoint });
  },
};

// ---------- Codex (OpenAI) ----------

const CODEX_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const CODEX_DIRS = ['sessions', 'archived_sessions'];

// session_meta.originator (else .source) -> client.
function codexClient(originator, source) {
  const o = String(originator || '').toLowerCase();
  if (o) {
    if (o.includes('desktop') || o === 'codex_app' || o.includes('mac')) return 'desktop';
    if (o.includes('vscode') || o.includes('jetbrains') || o.includes('ide')) return 'ide';
    if (o.includes('exec') || o.includes('sdk') || o.includes('mcp')) return 'sdk';
    if (o.includes('cloud') || o.includes('web')) return 'web';
    if (o.includes('cli') || o === 'codex_cli_rs') return 'cli';
  }
  const s = String(source || '').toLowerCase();
  if (s === 'cli') return 'cli';
  if (s === 'vscode') return 'ide';
  if (s === 'exec' || s === 'mcp') return 'sdk';
  return null;
}

const outputText = (out) => {
  if (typeof out === 'string') return out;
  if (Array.isArray(out)) return out.map((c) => (c && typeof c.text === 'string' ? c.text : JSON.stringify(c))).join('');
  if (out && typeof out.content === 'string') return out.content;
  return out === undefined ? '' : JSON.stringify(out);
};

const parseArgs = (s) => {
  if (typeof s !== 'string') return s;
  try { return JSON.parse(s); } catch (_) { return s; }
};

const codex = {
  id: 'codex',
  label: 'Codex',
  provider: 'openai',
  // <root> is ~/.codex (CODEX_HOME). Sessions are rollout-*.jsonl in
  // sessions/ (by date) and archived_sessions/.
  sessionFiles: (root) => CODEX_DIRS.flatMap((d) => jsonlUnder(path.join(root, d), 4))
    .filter((f) => /^rollout-/.test(path.basename(f)) && CODEX_ID.test(f)),
  searchFiles: (root) => codex.sessionFiles(root),
  sessionIdOf(root, file) {
    const parts = within(root, file);
    if (!parts || !CODEX_DIRS.includes(parts[0])) return null;
    const m = path.basename(file).match(CODEX_ID);
    return m && /^rollout-/.test(path.basename(file)) ? m[1].toLowerCase() : null;
  },
  findSessionFile: (root, id) => codex.sessionFiles(root).find((f) => f.toLowerCase().endsWith(`${String(id).toLowerCase()}.jsonl`)) || null,
  sniff: (o) => typeof o.type === 'string' && o.payload && typeof o.payload === 'object' &&
    ['session_meta', 'response_item', 'event_msg', 'turn_context', 'compacted'].includes(o.type),
  normalize(o) {
    const p = o.payload;
    if (!p || typeof p !== 'object') return null;
    const ts = tsOf(o.timestamp);
    if (o.type === 'event_msg') {
      // The prompt as the user typed it. (The response_item of the same turn
      // also has context that Codex adds.)
      if (p.type === 'user_message' && typeof p.message === 'string' && p.message.trim()) return textMsg('user', p.message, ts);
      if (p.type === 'turn_aborted') return { type: 'event', timestamp: ts, kind: 'turn aborted', reason: p.reason };
      return null;
    }
    if (o.type === 'compacted' && typeof p.message === 'string') return { type: 'summary', summary: p.message, timestamp: ts };
    if (o.type !== 'response_item') return null;
    if (p.type === 'message') {
      if (p.role !== 'assistant') return null;
      const text = (p.content || []).filter((c) => c && typeof c.text === 'string').map((c) => c.text).join('\n\n');
      return text ? textMsg('assistant', text, ts) : null;
    }
    if (p.type === 'reasoning') {
      const s = (Array.isArray(p.summary) ? p.summary : []).map((x) => x && x.text).filter(Boolean).join('\n\n');
      const c = (Array.isArray(p.content) ? p.content : []).map((x) => x && x.text).filter(Boolean).join('\n\n');
      const thinking = c || s;
      return thinking ? { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'thinking', thinking }] } } : null;
    }
    if (/_call$/.test(p.type)) {
      const name = p.name || p.type.replace(/_call$/, '');
      const input = p.arguments !== undefined ? parseArgs(p.arguments) : p.input !== undefined ? p.input : p.action;
      return { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id: p.call_id || p.id, name, input }] } };
    }
    if (/_call_output$/.test(p.type)) {
      return { type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: p.call_id, content: outputText(p.output) }] } };
    }
    return null;
  },
  describe(objs, { local = false } = {}) {
    let meta = null;
    let model = null;
    for (const o of objs) {
      if (o.type === 'session_meta' && o.payload && !meta) meta = o.payload;
      if (o.type === 'turn_context' && o.payload && realModel(o.payload.model)) model = realModel(o.payload.model);
    }
    meta = meta || {};
    const provider = typeof meta.model_provider === 'string' && meta.model_provider ? meta.model_provider.toLowerCase() : null;
    return origin('codex', {
      provider,
      client: codexClient(meta.originator, meta.source),
      environment: local ? 'local' : null,
      model,
      version: meta.cli_version,
      entrypoint: meta.originator || meta.source || null,
    });
  },
  // The repo of the session, from session_meta.git, as { url, branch }.
  remote(objs) {
    const meta = objs.find((o) => o.type === 'session_meta' && o.payload);
    const git = meta && meta.payload.git;
    if (git && typeof git.repository_url === 'string') return { url: git.repository_url, branch: git.branch };
    return null;
  },
  cwd(objs) {
    const meta = objs.find((o) => o.type === 'session_meta' && o.payload);
    return meta ? meta.payload.cwd : null;
  },
};

// ---------- Antigravity (Google) ----------

const AG_LOGS = path.join('.system_generated', 'logs');
const AG_FILES = ['transcript_full.jsonl', 'transcript.jsonl'];

// The text in <USER_REQUEST> of an Antigravity prompt, without the metadata
// that the app adds.
function agRequest(content) {
  const s = String(content || '');
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (m) return m[1];
  return s.replace(/<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>/g, '').trim();
}

const AG_META = new Set(['step_index', 'source', 'type', 'status', 'created_at', 'model', 'input_tokens', 'cache_read_tokens', 'output_tokens']);

const antigravity = {
  id: 'antigravity',
  label: 'Antigravity',
  provider: 'google',
  // <root> is ~/.gemini/antigravity. Each conversation is a folder in brain/.
  sessionFiles(root) {
    const out = [];
    for (const e of readdir(path.join(root, 'brain'))) {
      if (!e.isDirectory()) continue;
      const f = antigravity.findSessionFile(root, e.name);
      if (f) out.push(f);
    }
    return out;
  },
  searchFiles: (root) => antigravity.sessionFiles(root),
  sessionIdOf(root, file) {
    const parts = within(root, file);
    if (!parts || parts.length !== 5 || parts[0] !== 'brain' || path.join(parts[2], parts[3]) !== AG_LOGS) return null;
    return AG_FILES.includes(parts[4]) ? parts[1] : null;
  },
  findSessionFile(root, id) {
    if (!id || /[/\\]|^\./.test(id)) return null;
    for (const name of AG_FILES) {
      const f = path.join(root, 'brain', id, AG_LOGS, name);
      if (isFile(f)) return f;
    }
    return null;
  },
  sniff: (o) => typeof o.step_index === 'number' && typeof o.type === 'string' && typeof o.source === 'string',
  normalize(o) {
    const ts = tsOf(o.created_at);
    if (o.type === 'USER_INPUT') {
      const text = agRequest(o.content);
      return text ? textMsg('user', text, ts) : null;
    }
    const model = realModel(o.model);
    if (o.type === 'PLANNER_RESPONSE') {
      const content = [];
      if (typeof o.thinking === 'string' && o.thinking) content.push({ type: 'thinking', thinking: o.thinking });
      if (typeof o.content === 'string' && o.content) content.push({ type: 'text', text: o.content });
      for (const c of Array.isArray(o.tool_calls) ? o.tool_calls : []) {
        if (c && typeof c === 'object') content.push({ type: 'tool_use', id: c.id, name: c.name || 'tool', input: parseArgs(c.args !== undefined ? c.args : c.arguments) });
      }
      return content.length ? { type: 'assistant', timestamp: ts, ...(model ? { model } : {}), message: { role: 'assistant', model, content } } : null;
    }
    // Other steps (commands, file views, edits): tool calls of the model, or
    // the results that the system gives back.
    const rest = Object.fromEntries(Object.entries(o).filter(([k]) => !AG_META.has(k)));
    const name = String(o.type).toLowerCase();
    if (o.source === 'MODEL') {
      return { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', name, input: rest }] } };
    }
    const body = typeof o.content === 'string' ? o.content : JSON.stringify(rest, null, 2);
    return { type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', name, content: body, is_error: /ERROR|FAIL/.test(String(o.status)) }] } };
  },
  describe(objs, { local = false } = {}) {
    let model = null;
    for (const o of objs) if (realModel(o.model)) model = realModel(o.model);
    // Antigravity is a desktop app (with an editor and an agent manager).
    return origin('antigravity', { client: 'desktop', environment: local ? 'local' : null, model });
  },
  // The title that Antigravity gave the conversation, from
  // <root>/annotations/<id>.pbtxt (text protobuf: title:"...").
  title(root, id) {
    let s;
    try { s = fs.readFileSync(path.join(root, 'annotations', `${id}.pbtxt`), 'utf8'); } catch (_) { return ''; }
    const m = s.match(/(?:^|\s)title:\s*"((?:[^"\\]|\\.)*)"/);
    if (!m) return '';
    try { return JSON.parse(`"${m[1]}"`); } catch (_) { return m[1]; }
  },
};

// ---------- Claude chats (the Claude app) ----------

// lib/claude-chat.js writes one file for each conversation:
// <dir>/<uuid>.jsonl, a { type: 'claude-chat', name, model, ... } line and
// then canonical messages.
const readFirstLine = (file) => {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const s = buf.subarray(0, n).toString('utf8');
    const i = s.indexOf('\n');
    return JSON.parse(i < 0 ? s : s.slice(0, i));
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
};

const claudeChat = {
  id: 'claude-chat',
  label: 'Claude Chat',
  provider: 'anthropic',
  sessionFiles: (root) => jsonlUnder(root, 0),
  searchFiles: (root) => jsonlUnder(root, 0),
  sessionIdOf(root, file) {
    const parts = within(root, file);
    return parts && parts.length === 1 && file.endsWith('.jsonl') ? path.basename(file, '.jsonl') : null;
  },
  sniff: (o) => o.type === 'claude-chat' && typeof o.uuid === 'string',
  normalize: (o) => (o && (o.type === 'user' || o.type === 'assistant') ? o : null),
  describe(objs, { local = false } = {}) {
    let model = null;
    for (const o of objs) {
      const m = realModel(o.model) || (o.message && realModel(o.message.model));
      if (m) model = m;
    }
    return origin('claude-chat', { client: 'desktop', environment: local ? 'local' : null, model, entrypoint: 'claude-app' });
  },
  // The name that Claude gave the conversation.
  title(root, id) {
    const meta = readFirstLine(path.join(root, `${id}.jsonl`));
    return meta && meta.type === 'claude-chat' && typeof meta.name === 'string' ? meta.name : '';
  },
};

const ADAPTERS = { 'claude-code': claudeCode, codex, antigravity, 'claude-chat': claudeChat };
const DEFAULT_AGENT = 'claude-code';

const adapterFor = (agent) => ADAPTERS[agent] || ADAPTERS[DEFAULT_AGENT];

// The text of a canonical message (see normalize) that the viewer shows in
// normal transcript mode: a user prompt, or the text of an answer. Thinking,
// tool calls, tool results, summaries and other events give ''. Search uses it
// to match only the chat when the viewer is in normal mode.
function chatText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (msg.kind === 'prompt') return typeof msg.prompt === 'string' ? msg.prompt : '';
  if (msg.kind === 'response') return typeof msg.response === 'string' ? msg.response : '';
  if ((msg.type !== 'user' && msg.type !== 'assistant') || !msg.message) return '';
  const c = msg.message.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  if (msg.type === 'user' && c.some((b) => b && b.type === 'tool_result')) return '';
  return c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n');
}

// The agent of a line, from its format. null when no adapter knows it.
function detectAgent(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const a of [codex, antigravity, claudeChat, claudeCode]) if (a.sniff(obj)) return a.id;
  return null;
}

// The agent of a file from its first lines (parsed objects), or `fallback`.
function detectAgentOf(objs, fallback = DEFAULT_AGENT) {
  for (const o of objs) {
    const a = detectAgent(o);
    if (a) return a;
  }
  return fallback;
}

// A source: { dir, agent }. A string is a folder in Scry's own layout
// (<project>/<session>.jsonl), with the agent of each file from its lines.
function toSource(x) {
  if (typeof x === 'string') return { dir: x, agent: null };
  return { dir: x.dir, agent: x.agent && ADAPTERS[x.agent] ? x.agent : null };
}

// The session files of a source. Scry's own layout: <dir>/*.jsonl and
// <dir>/<project>/*.jsonl.
function sessionFilesIn(src) {
  const s = toSource(src);
  return s.agent ? ADAPTERS[s.agent].sessionFiles(s.dir) : jsonlUnder(s.dir, 1);
}

// The files that exact search and the word index read. With recursive false
// (Scry's layout only), only the files directly in the folder.
function searchFilesIn(src, recursive = true) {
  const s = toSource(src);
  if (s.agent) return ADAPTERS[s.agent].searchFiles(s.dir);
  return jsonlUnder(s.dir, recursive ? Infinity : 0);
}

// The session id of a file in a source with an agent, or null when the file
// is not a session (for example a subagent transcript).
function sessionIdOf(src, file) {
  const s = toSource(src);
  return adapterFor(s.agent).sessionIdOf(s.dir, file);
}

// The file of session `id` in a source with an agent, or null.
function findSessionFile(src, id) {
  const s = toSource(src);
  const a = adapterFor(s.agent);
  if (a.findSessionFile) return a.findSessionFile(s.dir, id);
  const name = `${id}.jsonl`;
  return a.sessionFiles(s.dir).find((f) => path.basename(f) === name) || null;
}

// The local projects that Scry shows by default: the folders where each agent
// keeps its sessions on this computer. `env` overrides: CODEX_HOME (as Codex
// reads it), SCRY_ANTIGRAVITY_DIR. claude-chat-local is shown only when
// `claudeChatDir` is given: the folder where the app keeps the chats that
// lib/claude-chat.js reads from the Claude app.
function defaultLocalProjects(home, env = {}, { claudeChatDir = null } = {}) {
  return {
    ...(claudeChatDir ? { 'claude-chat-local': { dir: claudeChatDir, agent: 'claude-chat' } } : {}),
    'claude-code-local': { dir: path.join(home, '.claude', 'projects'), agent: 'claude-code' },
    'codex-local': { dir: env.CODEX_HOME || path.join(home, '.codex'), agent: 'codex' },
    'antigravity-local': { dir: env.SCRY_ANTIGRAVITY_DIR || path.join(home, '.gemini', 'antigravity'), agent: 'antigravity' },
  };
}

// The adapters, for the UI: [{ id, label, provider }].
const agentList = () => Object.values(ADAPTERS).map((a) => ({ id: a.id, label: a.label, provider: a.provider }));

module.exports = {
  ADAPTERS, PROVIDERS, DEFAULT_AGENT, WEB_SESSION_ID,
  adapterFor, detectAgent, detectAgentOf, providerOfModel, chatText,
  toSource, sessionFilesIn, searchFilesIn, sessionIdOf, findSessionFile,
  defaultLocalProjects, agentList, claudeClient, codexClient,
};
