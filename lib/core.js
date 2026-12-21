const fs = require('fs');
const path = require('path');
const http = require('http');
const readline = require('readline');
const { stripMedia } = require('./index');
const agents = require('./agents');

// The number of bytes read from the start of a session file to find its
// title and start time.
const HEAD_BYTES = 256 * 1024;

function sendJson(res, status, obj, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(obj) + '\n');
}

function sanitizeName(id) {
  return String(id).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 128);
}

function sanitizeSessionId(id) {
  return sanitizeName(id) || 'default';
}

// A project name is also a folder name in dataDir. An empty result means
// "no project".
function sanitizeProject(p) {
  if (p === undefined || p === null) return '';
  return sanitizeName(String(p).trim());
}

// The folder of a project. Project '' is dataDir itself: old session files
// that have no project are there.
function projectDir(dataDir, project) {
  return project === '' ? dataDir : path.join(dataDir, sanitizeName(project));
}

// Settings files of the app are in <dataDir>/.scry. A project name cannot
// start with '.', so this folder is never a project.
const SETTINGS_DIR = '.scry';

class ProjectError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function validProjectName(name) {
  const clean = sanitizeProject(name);
  if (!clean || clean !== String(name).trim()) {
    throw new ProjectError(400, 'project names use only letters, digits, ".", "_" and "-", and cannot start with "."');
  }
  return clean;
}

// Deletes the local copy of a project: its session files and its archive
// marks. You cannot delete a local project (Claude Code's own transcripts).
// Returns { name, deleted: true }.
function deleteProject(dataDir, name, localProjects = {}) {
  const clean = validProjectName(name);
  if (Object.hasOwn(localProjects, clean)) {
    throw new ProjectError(400, `"${clean}" is read from Claude Code's own files and cannot be deleted here`);
  }
  const dir = path.join(dataDir, clean);
  if (!fs.existsSync(dir)) throw new ProjectError(404, `no project "${clean}"`);
  fs.rmSync(dir, { recursive: true, force: true });
  // Also delete its lines that did not decrypt (see lib/sync.js).
  fs.rmSync(path.join(dataDir, '.undecryptable', clean), { recursive: true, force: true });
  const arch = loadArchive(dataDir);
  let changed = false;
  for (const key of Object.keys(arch.sessions)) {
    if (key.startsWith(clean + '/')) { delete arch.sessions[key]; changed = true; }
  }
  if (changed) saveArchive(dataDir, arch);
  return { name: clean, deleted: true };
}

// ---------- archived sessions ----------
// The session list and search do not show archived sessions.
// GET /sessions?archived=1 shows only them. The marks are in
// <dataDir>/.scry/archived.json as { sessions: { "<project>/<id>": archivedAt } }.
// A project name and a session id cannot contain "/", so each key has one
// meaning. Archiving does not change the session file. A session stays
// archived when sync adds more lines to it.
function archiveFile(dataDir) {
  return path.join(dataDir, SETTINGS_DIR, 'archived.json');
}

function loadArchive(dataDir) {
  try {
    const a = JSON.parse(fs.readFileSync(archiveFile(dataDir), 'utf8'));
    return a && a.sessions && typeof a.sessions === 'object' ? a : { sessions: {} };
  } catch (_) {
    return { sessions: {} };
  }
}

function saveArchive(dataDir, a) {
  const file = archiveFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(a, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const archiveKey = (project, id) => `${project}/${id}`;

// Archives one session, or restores it when `archived` is false. Returns
// { project, id, archivedAt }. archivedAt is null after a restore. Gives a
// 404 error when the session does not exist.
function setArchived({ dataDir, project, id, archived = true, localProjects = {} }) {
  const p = sanitizeProject(project);
  const sid = sanitizeSessionId(id);
  if (!sessionFile({ dataDir, project: p, id: sid, localProjects })) throw new ProjectError(404, 'no such session');
  const a = loadArchive(dataDir);
  const key = archiveKey(p, sid);
  if (archived) a.sessions[key] = a.sessions[key] || new Date().toISOString();
  else delete a.sessions[key];
  saveArchive(dataDir, a);
  return { project: p, id: sid, archivedAt: a.sessions[key] || null };
}

// The project folders in dataDir. Adds '' when old session files with no
// project are directly in dataDir.
function listProjects(dataDir) {
  let entries;
  try {
    entries = fs.readdirSync(dataDir, { withFileTypes: true });
  } catch (_) {
    return [];
  }
  // Use only folders that have a valid project name. For example, ext4 puts
  // lost+found in the root of a volume, and it is not a project.
  const projects = entries
    .filter((e) => e.isDirectory() && e.name && sanitizeProject(e.name) === e.name)
    .map((e) => e.name)
    .sort();
  if (entries.some((e) => e.isFile() && e.name.endsWith('.jsonl'))) projects.push('');
  return projects;
}

// ---------- local projects ----------
// A local project shows the sessions that a coding agent keeps on this
// computer: Claude Code's ~/.claude/projects, Codex's ~/.codex, Antigravity's
// ~/.gemini/antigravity. It is read-only and has no token. `localProjects`
// maps a project name (for example "claude-code-local") to a source
// { dir, agent } (lib/agents.js). The agent's adapter knows which files are
// sessions and what their ids are. A plain folder (a string) is a Claude Code
// folder, as in older settings. If a folder in dataDir has the same name, the
// local project hides it.
const isLocal = (localProjects, project) =>
  typeof project === 'string' && Object.hasOwn(localProjects, project);

function localSource(localProjects, project) {
  const v = localProjects[project];
  return typeof v === 'string' ? { dir: v, agent: 'claude-code' } : agents.toSource(v);
}

// All local projects as sources, for search and the index.
const localSources = (localProjects) => Object.keys(localProjects).map((p) => localSource(localProjects, p));

// The session files of a local project, as [{ file, id }].
function localSessionFiles(src) {
  const out = [];
  const ids = new Set();
  for (const file of agents.sessionFilesIn(src)) {
    const id = agents.sessionIdOf(src, file);
    if (!id || ids.has(id)) continue;
    ids.add(id);
    out.push({ file, id });
  }
  return out;
}

// The projects on this computer: [{ name, local, agent? }]. A local project
// has the agent of its sessions. The app adds token details from the scry
// server (POST /cloud/projects).
function projectInfo(dataDir, localProjects = {}) {
  const local = Object.keys(localProjects).sort();
  return [
    ...listProjects(dataDir).filter((name) => !local.includes(name)).map((name) => ({ name, local: false })),
    ...local.map((name) => ({ name, local: true, agent: localSource(localProjects, name).agent })),
  ];
}

function readHead(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch (_) {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The text of a user prompt, from a chat-logger line or from a canonical
// (Claude Code transcript) line. Returns '' when the line is not a user prompt.
function promptText(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (obj.kind === 'prompt' && typeof obj.prompt === 'string') {
    if (obj.prompt.trim() || !Array.isArray(obj.attachments) || !obj.attachments.length) return obj.prompt;
    return obj.attachments.map((a) => `[${a && a.type === 'document' ? 'Document' : 'Image'}]`).join(' ');
  }
  if (obj.type === 'user' && obj.message) {
    const c = obj.message.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      if (c.some((b) => b && b.type === 'tool_result')) return '';
      const t = c.find((b) => b && b.type === 'text' && typeof b.text === 'string');
      if (t) return t.text;
      if (!c.some((b) => b && b.type === 'tool_result')) {
        const m = c.filter((b) => b && (b.type === 'image' || b.type === 'document'));
        if (m.length) return m.map((b) => `[${b.type === 'document' ? 'Document' : 'Image'}]`).join(' ');
      }
    }
  }
  return '';
}

// Blocks that the agent's harness, not the person, writes into a prompt:
// <system-reminder>, <local-command-caveat>, <command-name>, <ide_opened_file>
// and the like. Only names with a '-' or '_' count, so HTML a person types
// (<div>…</div>) is kept. public/app.html has the same pattern.
const SYSTEM_TAG_RE = /<([a-z][a-z0-9]*[-_][a-z0-9_-]*)(?:\s[^<>]*)?>[\s\S]*?<\/\1>/gi;
function stripSystemTags(text) {
  return String(text || '').replace(SYSTEM_TAG_RE, ' ');
}

// What the person wrote in a prompt: all its text, without the harness's
// tagged blocks. '' when nothing is left.
function plainPromptText(obj) {
  let text = promptText(obj);
  if (obj && obj.type === 'user' && obj.message && Array.isArray(obj.message.content) && text) {
    const texts = obj.message.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string');
    if (texts.length) text = texts.map((b) => b.text).join('\n');
  }
  return stripSystemTags(text).trim().replace(/\s+/g, ' ');
}

// The leading fields of a line the head cut short (a prompt with a large
// pasted image can outgrow HEAD_BYTES): ts, remote_session_id, repos and
// prompt, which the chat-logger writes before its attachments. null when none
// is found.
function partialLine(line) {
  const str = (key) => {
    const m = line.match(new RegExp(`"${key}":("(?:[^"\\\\]|\\\\.)*")`));
    if (!m) return undefined;
    try { return JSON.parse(m[1]); } catch (_) { return undefined; }
  };
  const obj = {};
  for (const key of ['ts', 'timestamp', 'agent', 'entrypoint', 'remote_session_id', 'kind', 'prompt']) {
    const v = str(key);
    if (v !== undefined) obj[key] = v;
  }
  const repos = line.match(/"repos":(\[[^\]]*\])/);
  if (repos) { try { obj.repos = JSON.parse(repos[1]); } catch (_) { /* cut short too */ } }
  if (obj.kind === 'prompt' && /"attachments":\[/.test(line)) obj.attachments = [{ type: 'image' }];
  return Object.keys(obj).length ? obj : null;
}

// A claude.ai/code session id (session_01...). The chat-logger plugin uses
// it as the session id of a cloud session, so the session has a web chat.
const { WEB_SESSION_ID } = agents;

// The claude.ai web chat URL of a session. It comes from the session id, or
// else from the remote_session_id of a line. Returns null for a session that
// is not a claude.ai/code session.
function webUrlFor(id, remoteId) {
  const sid = WEB_SESSION_ID.test(id) ? id : (typeof remoteId === 'string' && WEB_SESSION_ID.test(remoteId) ? remoteId : null);
  return sid ? `https://claude.ai/code/${sid}` : null;
}

// Chats that the Scry Chrome extension saves from claude.ai, ChatGPT and
// Gemini: the line's `web_url`, the chat on that site. Only https URLs of
// those sites are kept. (Their origin comes from lib/agents.js.)
const CHAT_URL = /^https:\/\/(claude\.ai|chatgpt\.com|chat\.openai\.com|gemini\.google\.com)\/[A-Za-z0-9._~\/-]*$/;

function chatUrl(obj) {
  return obj && typeof obj.web_url === 'string' && obj.web_url.length <= 500 && CHAT_URL.test(obj.web_url) ? obj.web_url : null;
}

const REPO_NAME = /^(?!\.+\/)[A-Za-z0-9_.-]+\/(?!\.+$)[A-Za-z0-9_.-]+$/;

// The git repos in the `repos` field of a chat-logger line, as
// [{ name: 'owner/repo', url, branch? }]. A name must be owner/repo and a URL
// must be https. Other entries are dropped. Returns [] when there are none.
function reposOf(obj) {
  if (!obj || !Array.isArray(obj.repos)) return [];
  const out = [];
  for (const r of obj.repos.slice(0, 20)) {
    if (!r || typeof r.name !== 'string' || !REPO_NAME.test(r.name)) continue;
    if (out.some((x) => x.name === r.name)) continue;
    const url = typeof r.url === 'string' && /^https:\/\/[^\s"'<>]+$/.test(r.url) ? r.url : `https://github.com/${r.name}`;
    const branch = typeof r.branch === 'string' && r.branch && r.branch.length <= 200 ? r.branch : undefined;
    out.push(branch ? { name: r.name, url, branch } : { name: r.name, url });
  }
  return out;
}

// { name: 'owner/repo', url } for a git remote URL (https, ssh, or
// git@host:owner/repo), or null.
function repoOfRemote(url) {
  url = typeof url === 'string' ? url.trim() : '';
  const nm = url.replace(/\.git$/, '').match(/[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!nm) return null;
  const name = `${nm[1]}/${nm[2]}`;
  if (!REPO_NAME.test(name)) return null;
  const ssh = url.match(/^(?:ssh:\/\/)?[^@/]+@([^:/]+)[:/]/);
  const http = url.match(/^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\//);
  const host = ssh ? ssh[1] : http && !/^(127\.0\.0\.1|localhost)$/.test(http[1]) ? http[1] : 'github.com';
  return { name, url: `https://${host}/${name}` };
}

const withBranch = (repo, branch) =>
  (repo && typeof branch === 'string' && branch && branch !== 'HEAD' && branch.length <= 200 ? { ...repo, branch } : repo);

// For a session on this computer (a local project): the repo at the cwd of
// the session. It comes from the origin remote in <cwd>/.git/config. The
// result is cached for each cwd. Returns null when cwd is not a git checkout.
const cwdRepoCache = new Map();
function repoAtCwd(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  if (cwdRepoCache.has(cwd)) return cwdRepoCache.get(cwd);
  let repo = null;
  try {
    const cfg = fs.readFileSync(path.join(cwd, '.git', 'config'), 'utf8');
    const sect = cfg.split(/^\[/m).find((x) => /^remote\s+"origin"\]/.test(x));
    const m = sect && sect.match(/^\s*url\s*=\s*(.+)$/m);
    repo = repoOfRemote(m ? m[1] : '');
  } catch (_) { /* not a checkout, or gone */ }
  if (cwdRepoCache.size > 500) cwdRepoCache.clear();
  cwdRepoCache.set(cwd, repo);
  return repo;
}

// The details of one session file. `id` defaults to the file name. `agent`
// is the agent of a local project; for synced files it comes from the lines.
// Returns { project, id, title, agent, origin, webUrl, repos, createdAt,
// updatedAt, size }. origin: see lib/agents.js.
function sessionMeta(file, project, { local = false, id = path.basename(file, '.jsonl'), agent = null, root = null } = {}) {
  const stat = fs.statSync(file);
  const head = readHead(file);
  const objs = [];
  // A line cut at HEAD_BYTES is not JSON; its leading fields are kept (partialLine).
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === 'object') objs.push(o);
    } catch (_) {
      // Cut short (a prompt with a large pasted image): its leading fields.
      const o = partialLine(line);
      if (o) objs.push(o);
    }
  }
  const agentId = agent || agents.detectAgentOf(objs);
  const adapter = agents.adapterFor(agentId);
  const origin = adapter.describe(objs, { id, local });
  let createdAt = null;
  let title = local && root && adapter.title ? adapter.title(root, id).trim().replace(/\s+/g, ' ').slice(0, 160) : '';
  // The title without the harness's tagged blocks, for the normal transcript
  // mode. null until a prompt with text of the person's own is found.
  let plainTitle = title ? (stripSystemTags(title).trim().replace(/\s+/g, ' ') || null) : null;
  let webUrl = webUrlFor(id);
  let repos = [];
  const remote = adapter.remote ? adapter.remote(objs) : null;
  if (remote) {
    const r = withBranch(repoOfRemote(remote.url), remote.branch);
    if (r) repos = [r];
  }
  if (!repos.length && local && adapter.cwd) {
    const r = repoAtCwd(adapter.cwd(objs));
    if (r) repos = [r];
  }
  for (const obj of objs) {
    if (!webUrl) webUrl = webUrlFor(id, obj.remote_session_id) || chatUrl(obj);
    if (!repos.length) repos = reposOf(obj);
    if (!repos.length && local && obj.cwd) {
      const r = repoAtCwd(obj.cwd);
      if (r) repos = [withBranch(r, obj.gitBranch)];
    }
    const msg = adapter.normalize(obj);
    if (!createdAt && msg) {
      const ts = msg.ts || msg.timestamp;
      if (ts && !Number.isNaN(Date.parse(ts))) createdAt = new Date(ts).toISOString();
    }
    if (!title && msg) title = promptText(msg).trim().replace(/\s+/g, ' ').slice(0, 160);
    if (plainTitle === null && msg) plainTitle = plainPromptText(msg).slice(0, 160) || null;
    if (createdAt && title && plainTitle !== null && webUrl && repos.length) break;
  }
  return {
    project,
    id,
    title,
    plainTitle: plainTitle || '',
    agent: agentId,
    origin,
    webUrl,
    repos,
    createdAt: createdAt || (stat.birthtimeMs ? stat.birthtime : stat.ctime).toISOString(),
    updatedAt: stat.mtime.toISOString(),
    size: stat.size,
  };
}

// The sessionMeta of a file in a project.
function metaOf(file, project, id, localProjects) {
  if (!isLocal(localProjects, project)) return sessionMeta(file, project, { id });
  const src = localSource(localProjects, project);
  return sessionMeta(file, project, { id, local: true, agent: src.agent, root: src.dir });
}

// The file of one session, or null when there is none.
function sessionFile({ dataDir, project, id, localProjects = {} }) {
  const sid = sanitizeSessionId(id);
  const file = isLocal(localProjects, project)
    ? agents.findSessionFile(localSource(localProjects, project), sid)
    : path.join(projectDir(dataDir, project), sid + '.jsonl');
  return file && fs.existsSync(file) ? file : null;
}

// The sessions in one project, or in all projects when `project` is null or
// undefined. The most recently changed session is first. Archived sessions
// are not included. With `archived: true`, only archived sessions are
// included. Each session has `archivedAt`.
function listSessions({ dataDir, project, localProjects = {}, archived = false }) {
  const marks = loadArchive(dataDir).sessions;
  const all = project === undefined || project === null;
  const projects = all
    ? [...listProjects(dataDir), ...Object.keys(localProjects)].filter((p, i, a) => a.indexOf(p) === i)
    : [project];
  const out = [];
  for (const p of projects) {
    if (isLocal(localProjects, p)) {
      for (const { file, id } of localSessionFiles(localSource(localProjects, p))) {
        try { out.push(metaOf(file, p, id, localProjects)); } catch (_) { /* vanished mid-listing */ }
      }
      continue;
    }
    const dir = projectDir(dataDir, p);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      try {
        out.push(sessionMeta(path.join(dir, e.name), p));
      } catch (_) { /* vanished mid-listing */ }
    }
  }
  const kept = [];
  for (const m of out) {
    const at = marks[archiveKey(m.project, m.id)] || null;
    if (Boolean(at) === Boolean(archived)) kept.push({ ...m, archivedAt: at });
  }
  kept.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return kept;
}

// All lines of one session. A line that is not JSON is { line, raw }. Lines of
// agents other than Claude Code are converted to canonical messages (see
// lib/agents.js); lines that the viewer hides are left out, but line numbers
// stay the numbers in the file. With `after`, only the lines after that line
// number (the app refreshes an open session every 5 seconds and gets only the
// new lines). Returns null when the session does not exist.
async function readSession({ dataDir, project, id, localProjects = {}, after = 0 }) {
  const file = sessionFile({ dataDir, project, id, localProjects });
  if (!file) return null;
  const meta = metaOf(file, project, sanitizeSessionId(id), localProjects);
  const adapter = agents.adapterFor(meta.agent);
  meta.archivedAt = loadArchive(dataDir).sessions[archiveKey(project, meta.id)] || null;
  const lines = [];
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  let lineNo = 0;
  for await (const line of rl) {
    lineNo++;
    if (lineNo <= after || !line.trim()) continue;
    let data;
    try { data = JSON.parse(line); } catch (_) { data = undefined; }
    if (data === undefined) { lines.push({ line: lineNo, raw: line }); continue; }
    const msg = data && typeof data === 'object' ? adapter.normalize(data) : data;
    if (msg) lines.push({ line: lineNo, data: msg });
  }
  return { ...meta, lines, totalLines: lineNo };
}

// The local server of the Mac app. It listens on 127.0.0.1 only and has no
// sign-in. (The scry server, server/, signs users in with Google.)
//
// Always:
//   GET /healthz                    200, for probes
//   GET /version                    `buildInfo` as JSON
//   GET /favicon.svg ...            the files in PUBLIC_FILES, from `publicDir`
// With `uiFile` (the sessions viewer, public/app.html):
//   GET /                           redirects to /app
//   GET /app                        `uiFile`
//   GET /search?q=[&project=][&chat=1]  text search over `searchDirs`, or one project
//   GET /smart?q=[&project=][&chat=1]  natural-language search (lib/semantic.js):
//                                   { query, results, status }
//   With chat=1 (the viewer is in normal transcript mode), both match only
//   user prompts and answers: not thinking, tool calls, tool results or events.
//   GET /smart/status               the state of smart search set-up and indexing
//   POST /smart/setup {}            download the model and start indexing
//   POST /smart/cancel {}           stop the download and remove the set-up
//   GET /projects                   [{ name, local }]; name '' is "no project"
//   GET /sessions[?project=][&archived=1]  session details, newest first
//   POST /sessions/archive {project, id, archived}  archive or restore a session
//   GET /session?project=&id=[&after=N]  the lines of one session
// With `cloud` (the account, sync and backup; see lib/cloud.js):
//   GET /cloud/status               cloud.status()
//   POST /cloud/<action> {...}      cloud.action(action, body)
//
// When `project` is not given, all projects are used. When it is empty, only
// the old files with no project are used.
// With `index` (lib/index.js, or lib/index-client.js that runs it in a
// separate process), /search uses the index to find the files to read. While
// the index is busy, /search reads all files and does not wait.
// POST routes accept only application/json. This stops a form on another
// site from sending them.
const UI_ROUTES = new Set(['/app', '/search', '/smart', '/smart/status', '/projects', '/sessions', '/session']);
const PUBLIC_FILES = {
  '/favicon.svg': 'image/svg+xml',
  '/favicon.ico': 'image/x-icon',
  '/apple-touch-icon.png': 'image/png',
};

function sendFile(res, file, type, cacheControl) {
  fs.readFile(file, (err, body) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found\n');
      return;
    }
    res.writeHead(200, { 'content-type': type, 'cache-control': cacheControl });
    res.end(body);
  });
}
const UI_POST_ROUTES = new Set(['/sessions/archive', '/smart/setup', '/smart/cancel']);
const CLOUD_ACTION = /^\/cloud\/([a-z-]+)$/;

function createLocalServer({
  dataDir, port, host = '127.0.0.1',
  uiFile, publicDir, searchDirs = [dataDir], maxResults = 200,
  localProjects = {}, buildInfo = {}, index = null, cloud = null,
}) {
  fs.mkdirSync(dataDir, { recursive: true });

  // The sources to search: all, one local project, or one synced project.
  const scope = (project) => (project === null
    ? [...searchDirs.map(agents.toSource), ...localSources(localProjects)]
    : isLocal(localProjects, project) ? [localSource(localProjects, project)] : [agents.toSource(projectDir(dataDir, project))]);

  const handleUi = (req, res, url) => {
    const route = url.pathname;
    const params = url.searchParams;
    const project = params.has('project') ? sanitizeProject(params.get('project')) : null;
    const fail = () => sendJson(res, 500, { error: `${route.slice(1)} failed` });
    const chat = params.get('chat') === '1';
    switch (route) {
      case '/app':
        sendFile(res, uiFile, 'text/html; charset=utf-8', 'no-store');
        return;
      case '/search':
        searchJsonl({
          index,
          dirs: scope(project),
          query: params.get('q') || '',
          maxResults,
          dataDir,
          localProjects,
          recursive: project !== '',
          chat,
        })
          .then((hits) => sendJson(res, 200, hits))
          .catch(fail);
        return;
      case '/smart':
        smartSearch({
          index,
          dataDir,
          localProjects,
          project,
          dirs: scope(project).map((src) => src.dir),
          query: params.get('q') || '',
          chat,
        })
          .then((r) => sendJson(res, 200, r))
          .catch((err) => sendJson(res, err.status || 500, { error: err.message }));
        return;
      case '/smart/status':
        if (!index || typeof index.smartStatus !== 'function') {
          sendJson(res, 503, { error: 'smart search is not available' });
          return;
        }
        Promise.resolve(index.smartStatus())
          .then((st) => sendJson(res, 200, st))
          .catch((err) => sendJson(res, 503, { error: err.message }));
        return;
      case '/projects':
        sendJson(res, 200, projectInfo(dataDir, localProjects));
        return;
      case '/sessions':
        try {
          sendJson(res, 200, listSessions({ dataDir, project, localProjects, archived: params.get('archived') === '1' }));
        } catch (_) {
          fail();
        }
        return;
      case '/session':
        if (!params.get('id')) {
          sendJson(res, 400, { error: 'id is required' });
          return;
        }
        readSession({ dataDir, project: project || '', id: params.get('id'), localProjects, after: Math.max(0, Number(params.get('after')) || 0) })
          .then((s) => (s ? sendJson(res, 200, s) : sendJson(res, 404, { error: 'no such session' })))
          .catch(fail);
        return;
      default:
        fail();
    }
  };

  // Reads a JSON request body (64 KB or less). Returns null after it sends an
  // error.
  const readJsonBody = (req, res) => new Promise((resolve) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      sendJson(res, 415, { error: 'send application/json' });
      resolve(null);
      return;
    }
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 64 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body));
      } catch (_) {
        sendJson(res, 400, { error: 'invalid JSON' });
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });

  const handleUiPost = async (req, res, route) => {
    const body = await readJsonBody(req, res);
    if (!body) return;
    try {
      if (route === '/smart/setup' || route === '/smart/cancel') {
        const fn = index && index[route === '/smart/setup' ? 'smartSetup' : 'smartCancel'];
        if (typeof fn !== 'function') {
          sendJson(res, 503, { error: 'smart search is not available' });
          return;
        }
        Promise.resolve(fn.call(index))
          .then((st) => sendJson(res, 200, st))
          .catch((err) => sendJson(res, 503, { error: err.message }));
        return;
      }
      sendJson(res, 200, setArchived({
        dataDir, localProjects, project: String(body.project || ''), id: String(body.id || ''), archived: body.archived !== false,
      }));
    } catch (err) {
      if (err instanceof ProjectError) sendJson(res, err.status, { error: err.message });
      else sendJson(res, 500, { error: 'archive failed' });
    }
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;
    if (req.method === 'GET' && route === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok\n');
      return;
    }
    if (req.method === 'GET' && route === '/version') {
      sendJson(res, 200, buildInfo);
      return;
    }
    if (req.method === 'GET' && publicDir && PUBLIC_FILES[route]) {
      sendFile(res, path.join(publicDir, route.slice(1)), PUBLIC_FILES[route], 'public, max-age=86400');
      return;
    }
    if (req.method === 'GET' && route === '/' && uiFile) {
      res.writeHead(302, { location: '/app' });
      res.end();
      return;
    }
    if (req.method === 'GET' && route === '/app/' && uiFile) {
      res.writeHead(301, { location: '/app' + url.search });
      res.end();
      return;
    }
    if (req.method === 'GET' && uiFile && UI_ROUTES.has(route)) {
      handleUi(req, res, url);
      return;
    }
    if (req.method === 'POST' && uiFile && UI_POST_ROUTES.has(route)) {
      handleUiPost(req, res, route);
      return;
    }
    if (cloud && uiFile && (route === '/cloud/status' || CLOUD_ACTION.test(route))) {
      if (req.method === 'GET' && route === '/cloud/status') {
        Promise.resolve(cloud.status())
          .then((s) => sendJson(res, 200, s))
          .catch((err) => sendJson(res, 500, { error: err.message }));
        return;
      }
      if (req.method === 'POST' && route !== '/cloud/status') {
        readJsonBody(req, res).then((body) => {
          if (!body) return;
          Promise.resolve(cloud.action(CLOUD_ACTION.exec(route)[1], body))
            .then((r) => sendJson(res, 200, r === undefined ? {} : r))
            .catch((err) => sendJson(res, err.status || 500, { error: err.message }));
        });
        return;
      }
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found\n');
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

// The { project, session } of a session file in dataDir or in a local
// project. Returns null for other files (for example subagent transcripts).
function locateSession(dataDir, file, localProjects = {}) {
  for (const name of Object.keys(localProjects)) {
    const src = localSource(localProjects, name);
    const rel = path.relative(src.dir, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const session = agents.sessionIdOf(src, file);
    return session ? { project: name, session } : null;
  }
  if (!dataDir) return null;
  const rel = path.relative(dataDir, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.length === 1) return { project: '', session: path.basename(parts[0], '.jsonl') };
  if (parts.length === 2) return { project: parts[0], session: path.basename(parts[1], '.jsonl') };
  return null;
}

// The files that can contain `query`, from the index. The index is updated
// first. Returns null (read all files) when there is no index, when it fails,
// or when the update takes longer than `waitMs`. Thus a search does not wait
// for a long indexing run, and it does not use an index that is not current.
const BUSY = Symbol('busy');
async function indexCandidates(index, query, { waitMs = 1500, chat = false } = {}) {
  if (!index) return null;
  let timer;
  const busy = new Promise((resolve) => { timer = setTimeout(() => resolve(BUSY), waitMs); });
  try {
    if (await Promise.race([index.update(), busy]) === BUSY) return null;
    const c = await Promise.race([index.candidates(query, { chat }), busy]);
    return c === BUSY ? null : c;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Finds `query` in the session files of `dirs` (sources, see lib/agents.js:
// a folder in Scry's layout, or { dir, agent }). Case is ignored. With
// `dataDir`, each hit in a session also has `project` and `session`. With
// `recursive: false`, only the files directly in each Scry folder are searched.
// With `chat: true`, only the chat text of each line is searched (user prompts
// and answers, as the viewer shows them in normal transcript mode; see
// lib/agents.js chatText), and the snippet comes from that text.
async function searchJsonl({ dirs, query, maxResults = 200, dataDir, localProjects = {}, recursive = true, index = null, chat = false }) {
  const q = query.toLowerCase();
  const results = [];
  if (!q) return results;
  // The files that can match, from the index. null means all files.
  const only = await indexCandidates(index, query, { chat });
  // In chat mode, a line can match only if its raw JSON contains the query,
  // when the query has no characters that JSON escapes. Other lines are not
  // parsed.
  const rawCheck = /^[\x20-\x7e]*$/.test(q) && !/["\\]/.test(q);
  // Archived sessions are not searched.
  const marks = dataDir ? loadArchive(dataDir).sessions : {};

  const seen = new Set();
  for (const dir of dirs) {
    const srcAgent = agents.toSource(dir).agent;
    for (const file of agents.searchFilesIn(dir, recursive)) {
      if (seen.has(file)) continue;
      seen.add(file);
      if (only && !only.has(file)) continue;
      const where = locateSession(dataDir, file, localProjects);
      if (where && marks[archiveKey(where.project, where.session)]) continue;
      const rl = readline.createInterface({
        input: fs.createReadStream(file),
        crlfDelay: Infinity,
      });
      let lineNo = 0;
      let agent = srcAgent;
      for await (const raw of rl) {
        lineNo++;
        // Not inside pasted images' bytes.
        const line = stripMedia(raw);
        let text = line;
        if (chat) {
          if (rawCheck && !line.toLowerCase().includes(q)) continue;
          let obj;
          try { obj = JSON.parse(line); } catch (_) { continue; }
          if (!obj || typeof obj !== 'object') continue;
          if (!agent) agent = agents.detectAgent(obj);
          text = agents.chatText(agents.adapterFor(agent).normalize(obj)).replace(/\s+/g, ' ');
        }
        const idx = text.toLowerCase().indexOf(q);
        if (idx === -1) continue;
        const start = Math.max(0, idx - 60);
        results.push({
          file,
          line: lineNo,
          ...(where || {}),
          snippet: (start > 0 ? '…' : '') + text.slice(start, start + 200) + (text.length > start + 200 ? '…' : ''),
        });
        if (results.length >= maxResults) {
          rl.close();
          return results;
        }
      }
    }
  }
  return results;
}

// Natural-language search. Gets ranked session files from the index (an
// IndexClient, or a SemanticIndex) and adds the details of each session.
// Archived sessions are not included. Gives a 503 error when there is no
// smart index.
async function smartSearch({ index, dataDir, localProjects = {}, project = null, dirs, query, limit = 30, chat = false }) {
  if (!index || typeof index.smart !== 'function') {
    const err = new Error('smart search is not available');
    err.status = 503;
    throw err;
  }
  if (!query.trim()) return { query: null, results: [], status: null };
  // Ask for more results than `limit`, because archived sessions are removed.
  const r = await index.smart({ query, dirs, limit: limit * 2, chat });
  const marks = loadArchive(dataDir).sessions;
  const results = [];
  for (const hit of r.results) {
    if (results.length >= limit) break;
    const where = locateSession(dataDir, hit.file, localProjects);
    if (!where) continue;
    if (marks[archiveKey(where.project, where.session)]) continue;
    // With project '' (old files with no project), only files directly in dataDir.
    if (project !== null && where.project !== project) continue;
    let meta;
    try { meta = metaOf(hit.file, where.project, where.session, localProjects); } catch (_) { continue; }
    const { file, ...rest } = hit;
    results.push({ ...meta, session: where.session, ...rest });
  }
  return { query: r.query, results, status: r.status };
}

module.exports = {
  createLocalServer, smartSearch, searchJsonl, sanitizeSessionId, sanitizeProject,
  listProjects, projectInfo, deleteProject, ProjectError,
  listSessions, readSession, projectDir, setArchived, loadArchive, localSources,
  stripSystemTags,
};
