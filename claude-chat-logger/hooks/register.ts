import type { EngineInterface, PromptSubmitAttachment, Register } from 'claude-code'
import { CONFIG } from './config.ts'

// One JSON object on each line. There are two kinds:
//   { kind: "prompt",   ts, session_id, agent, entrypoint?, remote?, project?, remote_session_id?, repos?, prompt, attachments? }
//   { kind: "response", ts, session_id, agent, entrypoint?, remote?, project?, remote_session_id?, repos?, turn_id, reason, response, thinking? }
// A prompt is logged when the user sends it. A response is logged when the
// turn ends, for all reasons (also when it is stopped or has an error). Thus
// a long or stopped turn does not lose the prompt.
// attachments is the list of pasted images and documents of a prompt:
// { type, mediaType?, filename?, data? }. data is the base64 bytes that the
// model got. It is not included when the engine cannot read the item or the
// item is over CONFIG.maxAttachmentBytes (config.ts). The copy sent to scry also has no data
// when scry refuses the line for its size or for storage.
// remote_session_id is the claude.ai/code session id (session_01...). The
// plugin tries to find it in cloud sessions. It is also the scry session key.
// repos is the list of git repositories of the session:
// [{ name: "owner/repo", url: "https://github.com/owner/repo", branch? }].
// agent is always "claude-code". entrypoint is CLAUDE_CODE_ENTRYPOINT (the
// client: cli, claude-vscode, claude-desktop, sdk-ts, ...), and remote is true
// in a cloud container (CLAUDE_CODE_REMOTE). Scry shows them as the origin of
// the session (lib/agents.js).
const LOG = CONFIG.logFile

// Three environment variables control the upload to scry:
// SCRY_INGEST_URL — the scry ingest URL, for example https://usescry.com/ingest.
//   If it is not set, the plugin writes only the local file.
// SCRY_INGEST_TOKEN — the token of the project, from Scry (New project or
//   Token): "<secret>.<public key>". The secret is sent as Authorization:
//   Bearer. The public key is the key of the scry account. The plugin
//   encrypts each line to it before the line leaves this computer (see
//   <scry-crypto> below). Thus the scry server has only encrypted data, and
//   only the user's Scry Mac app can read it.
// SCRY_PROJECT — the scry project of these sessions, sent as X-Project.
//   scry requires it. If it is not set, the plugin writes only the local
//   file and shows a warning one time. Use one project for each Claude
//   account to keep their sessions separate.

// The claude.ai/code session id (session_01...), when this is a cloud session.
let remoteSessionId = ''
type Repo = { name: string; url: string; branch?: string }
// The git repositories of this session. null until the plugin finds them.
let repos: Repo[] | null = null
let repoTries = 0

// "owner/repo" from a GitHub-style URL (https, ssh, or the git proxy's
// http://.../git/owner/repo form), without .git; null when it has no such path.
function repoName(url: string): string | null {
  const m = url.trim().replace(/\.git$/, '').match(/[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/)
  return m ? `${m[1]}/${m[2]}` : null
}

// Repos from the get_session result: session_context.sources[].git_repository.url,
// with branches from session_context.outcomes[].git_repository.git_info.
function reposFromSession(r: unknown): Repo[] {
  const texts: string[] = []
  const content = (r as { content?: unknown })?.content
  if (Array.isArray(content)) {
    for (const c of content) if (c && typeof (c as { text?: unknown }).text === 'string') texts.push((c as { text: string }).text)
  }
  for (const t of texts) {
    let o: any
    try { o = JSON.parse(t) } catch { continue }
    const ctx = o?.ccr?.session_context ?? o?.session_context
    if (!ctx) continue
    const out: Repo[] = []
    const branches = new Map<string, string>()
    for (const oc of Array.isArray(ctx.outcomes) ? ctx.outcomes : []) {
      const gi = oc?.git_repository?.git_info
      if (typeof gi?.repo === 'string' && Array.isArray(gi.branches) && typeof gi.branches[0] === 'string') {
        branches.set(gi.repo.toLowerCase(), gi.branches[0])
      }
    }
    for (const src of Array.isArray(ctx.sources) ? ctx.sources : []) {
      const url = src?.git_repository?.url
      if (typeof url !== 'string') continue
      const name = repoName(url)
      if (!name || out.some((x) => x.name === name)) continue
      const branch = branches.get(name.toLowerCase())
      out.push({ name, url: `https://github.com/${name}`, ...(branch ? { branch } : {}) })
    }
    return out
  }
  return []
}

// A browsable https URL for a git remote: git@host:owner/repo and
// https://user@host/owner/repo.git map to https://host/owner/repo; the cloud
// git proxy (http://...@127.0.0.1:port/git/owner/repo) maps to GitHub.
function webUrlOfRemote(url: string, name: string): string {
  const ssh = url.match(/^(?:ssh:\/\/)?[^@/]+@([^:/]+)[:/]/)
  if (ssh) return `https://${ssh[1]}/${name}`
  const http = url.match(/^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\//)
  if (!http || /^(127\.0\.0\.1|localhost)$/.test(http[1] ?? '')) return `https://github.com/${name}`
  return `https://${http[1]}/${name}`
}

// Used outside cloud sessions (or when get_session is not available): the
// origin remote and current branch of the working directory, if it is a repo.
async function reposFromGit($: EngineInterface): Promise<Repo[]> {
  const r = await $.process.run(
    ['sh', '-c', 'git remote get-url origin 2>/dev/null && git rev-parse --abbrev-ref HEAD 2>/dev/null'],
    { timeoutMs: CONFIG.timeoutsMs.gitLookup },
  )
  const [url, branch] = r.stdout.split('\n').map((l) => l.trim())
  const name = url ? repoName(url) : null
  if (!name) return []
  return [{ name, url: webUrlOfRemote(url ?? '', name), ...(branch && branch !== 'HEAD' ? { branch } : {}) }]
}

// Finds the repos one time. If it finds none, it tries again on the next few
// logs (the MCP server can connect after the session starts).
async function resolveRepos($: EngineInterface): Promise<void> {
  if (repos !== null && (repos.length > 0 || repoTries >= CONFIG.repoLookupTries)) return
  repoTries++
  let found: Repo[] = []
  try {
    found = reposFromSession(await $.mcp.call('claude-code-remote', 'get_session'))
  } catch {
    // Not a cloud session, or the server is not connected here.
  }
  if (found.length === 0) {
    try { found = await reposFromGit($) } catch { /* no git */ }
  }
  repos = found
}

// The streamed thinking of each main-loop turn. It is added to the response
// line of that turn.
const thinkingByTurn = new Map<string, string>()

// Found when it is first necessary, and tried again on each log until it is
// found. First, it uses get_session of the claude-code-remote MCP server. If
// that server is not connected, it searches the transcript for the
// attribution reminder of the harness. The search starts at
// "Claude-Session:", so a session URL that a user pastes never matches.
async function resolveRemoteSessionId($: EngineInterface): Promise<void> {
  if (remoteSessionId !== '') return
  try {
    const r = await $.mcp.call('claude-code-remote', 'get_session')
    const m = JSON.stringify(r.content).match(/session_01[A-Za-z0-9]+/)
    if (m) {
      remoteSessionId = m[0]
      return
    }
  } catch {
    // The server is not connected here. Try the transcript.
  }
  try {
    const msgs = await $.session.messages({ as: 'api' })
    if (Array.isArray(msgs)) {
      for (const msg of msgs) {
        const m = JSON.stringify(msg).match(/Claude-Session: https:\/\/claude\.ai\/code\/(session_01[A-Za-z0-9]+)/)
        if (m && m[1] !== undefined) {
          remoteSessionId = m[1]
          return
        }
      }
    }
  } catch {
    // Not a cloud session. Keep the UUID.
  }
}

// The client and environment of this session, found one time.
let runtime: { entrypoint?: string; remote?: true } | null = null
async function resolveRuntime($: EngineInterface): Promise<void> {
  if (runtime !== null) return
  runtime = {}
  try {
    const entrypoint = (await $.env.get('CLAUDE_CODE_ENTRYPOINT'))?.trim() ?? ''
    if (entrypoint !== '') runtime.entrypoint = entrypoint.slice(0, 60)
    const remote = (await $.env.get('CLAUDE_CODE_REMOTE'))?.trim().toLowerCase() ?? ''
    if (remote === 'true' || remote === '1') runtime.remote = true
  } catch {
    // Not known. Scry still finds cloud sessions by their session id.
  }
}

async function appendLine($: EngineInterface, line: string): Promise<void> {
  const r = await $.process.run(
    ['sh', '-c', `mkdir -p "$(dirname "${LOG}")" && cat >> "${LOG}"`],
    { stdin: line + '\n', timeoutMs: CONFIG.timeoutsMs.appendLine },
  )
  if (r.exitCode !== 0) throw new Error(r.stderr.slice(0, 300))
}

// <scry-crypto> End-to-end encryption, with the scheme of lib/e2e.js in scry.
// If you change one, change the other. Each line gets a new P-256 key pair.
// ECDH with the public key of the account (from the token) and HKDF-SHA256
// (salt epk || pub, info "scry/v1/line") give an AES-256-GCM key. The aad
// ties the line to its project and session. The envelope is
// {"v":1,"kid","epk","iv","ct"}, all base64url. kid is the first 16 bytes of
// SHA-256(pub). WebCrypto does the work. If the engine does not have
// WebCrypto, the same steps run in a `node` subprocess.
const te = new TextEncoder()
function b64u(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function unb64u(s: string): Uint8Array {
  const t = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(t + '==='.slice((t.length + 3) % 4))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
// scry session and project names: [a-zA-Z0-9._-], no dot at the start, at most 128.
const sanitizeName = (s: string) => s.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 128)
const lineAad = (project: string, session: string) => te.encode(`scry/v1/line\n${project}\n${session}`)

async function webSeal(subtle: SubtleCrypto, pubB64: string, project: string, session: string, line: string): Promise<string> {
  const pub = unb64u(pubB64)
  const curve = { name: 'ECDH', namedCurve: 'P-256' }
  const recipient = await subtle.importKey('raw', pub, curve, false, [])
  const eph = (await subtle.generateKey(curve, true, ['deriveBits'])) as CryptoKeyPair
  const epk = new Uint8Array(await subtle.exportKey('raw', eph.publicKey))
  const shared = await subtle.deriveBits({ name: 'ECDH', public: recipient } as EcdhKeyDeriveParams, eph.privateKey, 256)
  const salt = new Uint8Array(epk.length + pub.length)
  salt.set(epk)
  salt.set(pub, epk.length)
  const ikm = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('scry/v1/line') }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
  const iv = new Uint8Array(12)
  globalThis.crypto.getRandomValues(iv)
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: lineAad(project, session) }, key, te.encode(line)))
  const kid = new Uint8Array(await subtle.digest('SHA-256', pub)).subarray(0, 16)
  return JSON.stringify({ v: 1, kid: b64u(kid), epk: b64u(epk), iv: b64u(iv), ct: b64u(ct) })
}

// The same, for `node -e`, reading {pub, project, session, line} on stdin.
const NODE_SEAL = `const c=require('crypto');let d='';process.stdin.on('data',x=>d+=x).on('end',()=>{const a=JSON.parse(d);
const pub=Buffer.from(a.pub,'base64url');const e=c.createECDH('prime256v1');e.generateKeys();const epk=e.getPublicKey(null,'uncompressed');
const k=Buffer.from(c.hkdfSync('sha256',e.computeSecret(pub),Buffer.concat([epk,pub]),Buffer.from('scry/v1/line'),32));
const iv=c.randomBytes(12);const g=c.createCipheriv('aes-256-gcm',k,iv);g.setAAD(Buffer.from('scry/v1/line\\n'+a.project+'\\n'+a.session));
const ct=Buffer.concat([g.update(a.line,'utf8'),g.final(),g.getAuthTag()]);
const kid=c.createHash('sha256').update(pub).digest().subarray(0,16);
process.stdout.write(JSON.stringify({v:1,kid:kid.toString('base64url'),epk:epk.toString('base64url'),iv:iv.toString('base64url'),ct:ct.toString('base64url')}))})`

const subtle: SubtleCrypto | undefined = globalThis.crypto?.subtle

async function seal($: EngineInterface, pub: string, project: string, session: string, line: string): Promise<string> {
  if (subtle !== undefined) {
    try {
      return await webSeal(subtle, pub, project, session, line)
    } catch {
      // This WebCrypto has no P-256 ECDH. Use node.
    }
  }
  const r = await $.process.run(['node', '-e', NODE_SEAL], { stdin: JSON.stringify({ pub, project, session, line }), timeoutMs: CONFIG.timeoutsMs.encrypt })
  if (r.exitCode !== 0 || !r.stdout.startsWith('{')) throw new Error(`encryption failed: ${r.stderr.slice(0, 200)}`)
  return r.stdout
}
// </scry-crypto>

async function ingest($: EngineInterface, url: string, project: string, line: string, rawSessionId: string): Promise<void> {
  const token = (await $.env.get('SCRY_INGEST_TOKEN'))?.trim() ?? ''
  const [secret, pub] = token.split('.')
  if (!secret) throw new Error('SCRY_INGEST_TOKEN is not set')
  // Never send plain text. A token without the public key is from before
  // scry had end-to-end encryption.
  if (!pub) throw new Error('SCRY_INGEST_TOKEN has no encryption key: generate a new token in Scry for Mac')
  const sessionId = sanitizeName(rawSessionId) || 'default'
  const headers: Record<string, string> = {
    'X-Session-Id': sessionId,
    'X-Project': project,
    'Content-Type': 'application/x-ndjson',
    'Authorization': `Bearer ${secret}`,
  }
  const body = (await seal($, pub, project, sessionId, line)) + '\n'
  const res = await $.http.fetch(url, { method: 'POST', headers, body })
  // 402: the storage plan of the scry account is full. The lines stay in the
  // queue and are sent after the user upgrades.
  if (res.status === 402) throw new Error('HTTP 402: scry storage limit reached, add storage in the Scry app or at /app')
  // 507: the server has 50 MB that did not sync to the Scry Mac app.
  if (res.status === 507) throw new Error('HTTP 507: scry is waiting for your Mac to sync, open the Scry app')
  if (res.status === 413) throw new IngestTooLarge('HTTP 413: line too large for scry')
  // 409: the encryption key of the account was replaced (or is not set up).
  if (res.status === 409) throw new Error('HTTP 409: this token is for an old encryption key, generate a new token in Scry for Mac')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
}

class IngestTooLarge extends Error {}

// A prompt line without its attachments' bytes, each marked with why; null
// when the line carries none (nothing to shed).
function withoutMedia(line: string, why: string): string | null {
  try {
    const obj = JSON.parse(line) as { attachments?: LoggedAttachment[] }
    if (!Array.isArray(obj.attachments) || !obj.attachments.some((a) => a.data !== undefined)) return null
    obj.attachments = obj.attachments.map(({ data, ...a }) => (data !== undefined ? { ...a, note: why } : a))
    return JSON.stringify(obj)
  } catch {
    return null
  }
}

// The lines to upload to scry. Hooks only add lines to the queue and set a
// timer. The timer runs separately, so the upload never stops the turn or the
// prompt. Lines that fail stay in the queue and are sent again at the next
// flush. The local JSONL file already has them.
const outbox: { line: string; sessionId: string }[] = []
let flushing = false
// Warn one time in each session when scry is not available.
let warnedIngest = false

async function flushOutbox($: EngineInterface): Promise<void> {
  if (flushing) return
  flushing = true
  try {
    const url = await $.env.get('SCRY_INGEST_URL')
    if (!url) {
      outbox.length = 0
      return
    }
    const project = (await $.env.get('SCRY_PROJECT'))?.trim() ?? ''
    if (project === '') {
      outbox.length = 0
      throw new Error('SCRY_PROJECT is not set')
    }
    // The plugin can find the session key after a line goes into the queue
    // (the first prompt goes into the queue before the transcript has the
    // attribution reminder). Thus find it again here, and use it if found.
    await resolveRemoteSessionId($)
    while (outbox.length > 0) {
      const head = outbox[0]
      if (head === undefined) break
      const sid = remoteSessionId !== '' ? remoteSessionId : head.sessionId
      try {
        await ingest($, url, project, head.line, sid)
      } catch (err) {
        // A line refused for its size or the storage allowance goes up
        // without its attachments' bytes rather than holding up every line
        // after it; the local JSONL keeps them.
        const full = err instanceof IngestTooLarge || (err instanceof Error && err.message.startsWith('HTTP 402'))
        const slim = full ? withoutMedia(head.line, 'not uploaded to scry: over the storage limit') : null
        if (slim === null) throw err
        head.line = slim
        await ingest($, url, project, slim, sid)
      }
      outbox.shift()
    }
  } catch (err) {
    if (!warnedIngest) {
      warnedIngest = true
      void $.ui.toast(`chat-logger: scry ingest failed, logging locally only (${err instanceof Error ? err.message : String(err)})`)
    }
  } finally {
    flushing = false
  }
}

// Writes to the local file and adds the line to the queue for scry. An error
// in the local write shows a toast, but the hook does not fail.
async function logLine($: EngineInterface, fields: Record<string, unknown>): Promise<void> {
  await resolveRemoteSessionId($)
  await resolveRepos($)
  await resolveRuntime($)
  const sessionId = await $.session.id()
  const project = (await $.env.get('SCRY_PROJECT'))?.trim() ?? ''
  const obj = {
    ts: new Date().toISOString(),
    session_id: sessionId,
    agent: 'claude-code',
    ...(runtime ?? {}),
    ...(project !== '' ? { project } : {}),
    ...(remoteSessionId !== '' ? { remote_session_id: remoteSessionId } : {}),
    ...(repos !== null && repos.length > 0 ? { repos } : {}),
    ...fields,
  }
  const line = JSON.stringify(obj)
  try {
    await appendLine($, line)
  } catch (err) {
    void $.ui.toast(`chat-logger: save failed (${err instanceof Error ? err.message : String(err)})`)
  }
  if (outbox.length < CONFIG.maxOutboxLines) outbox.push({ line, sessionId: remoteSessionId !== '' ? remoteSessionId : sessionId })
  void $.clock.after(CONFIG.flushDelaySeconds, () => { void flushOutbox($) })
}

async function searchLines($: EngineInterface, query: string): Promise<string[]> {
  // -F: fixed string. -i: ignore case. The query is passed as $1, never
  // put into the command text.
  const r = await $.process.run(
    ['sh', '-c', `grep -i -F -- "$1" "${LOG}" | tail -n ${CONFIG.search.maxResults}`, 'sh', query],
    { timeoutMs: CONFIG.timeoutsMs.search },
  )
  if (r.exitCode > 1) throw new Error(r.stderr.slice(0, 300)) // 1 = no matches
  return r.stdout.split('\n').filter((l) => l !== '')
}

type LoggedAttachment = { type: string; mediaType?: string; filename?: string; data?: string; note?: string }

// Reads a prompt's attachments. Must run before next(e): $.prompt.media is
// refused once the submission has settled.
async function readAttachments($: EngineInterface, list: readonly PromptSubmitAttachment[]): Promise<LoggedAttachment[]> {
  const out: LoggedAttachment[] = []
  for (const a of list) {
    const item: LoggedAttachment = {
      type: a.type,
      ...(a.mediaType !== undefined ? { mediaType: a.mediaType } : {}),
      ...(a.filename !== undefined ? { filename: a.filename } : {}),
    }
    out.push(item)
    if (a.id === undefined || a.type === 'audio') continue
    try {
      const chunks: string[] = []
      let offset: number | undefined
      for (;;) {
        const m = await $.prompt.media(offset === undefined ? { id: a.id } : { id: a.id, offset })
        if (m.deny !== undefined || m.unreadable !== undefined) {
          item.note = m.deny ?? m.unreadable
          break
        }
        if (m.size > CONFIG.maxAttachmentBytes) {
          item.note = `not logged: ${m.size} bytes`
          break
        }
        item.mediaType = m.mediaType
        chunks.push(m.base64)
        if (m.next === undefined) {
          item.data = chunks.join('')
          break
        }
        offset = m.next
      }
    } catch (err) {
      item.note = err instanceof Error ? err.message : String(err)
    }
  }
  return out
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + ' …' : s)

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'chat-search',
      description: 'Search saved prompts and responses: /chat-search <text>',
    })
    await resolveRemoteSessionId($)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (!e.isMeta) {
      const attachments = e.attachments !== undefined && e.attachments.length > 0 ? await readAttachments($, e.attachments) : []
      await logLine($, { kind: 'prompt', prompt: e.text, ...(attachments.length > 0 ? { attachments } : {}) })
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    for await (const c of next(e)) {
      if (c.kind === 'thinking' && c.text !== '' && e.agentId === undefined) {
        if (!thinkingByTurn.has(e.turnId) && thinkingByTurn.size >= 50) thinkingByTurn.clear()
        thinkingByTurn.set(e.turnId, (thinkingByTurn.get(e.turnId) ?? '') + c.text)
      }
      yield c
    }
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    // Main loop only. Subagent turns have agentId.
    if (!e.agentId) {
      const thinking = thinkingByTurn.get(e.turnId)
      thinkingByTurn.delete(e.turnId)
      if (e.answer !== '' || (thinking !== undefined && thinking !== '')) {
        await logLine($, {
          kind: 'response',
          turn_id: e.turnId,
          reason: e.reason,
          response: e.answer,
          ...(thinking !== undefined && thinking !== '' ? { thinking } : {}),
        })
      }
    }
    return result
  })

  on('command.run', { command: 'chat-search' }, async ($, e) => {
    const query = e.args.trim()
    if (query === '') return { text: 'Usage: /chat-search <text>' }
    try {
      const lines = await searchLines($, query)
      if (lines.length === 0) return { text: `No matches for "${query}".` }
      const blocks = lines.map((line) => {
        try {
          const x = JSON.parse(line) as Record<string, string>
          const sid = x['remote_session_id'] ?? x['session_id'] ?? ''
          if (x['kind'] === 'prompt') return `${x['ts']}  ${sid.slice(0, 24)}\n  prompt:   ${clip(x['prompt'] ?? '', CONFIG.search.promptChars)}${Array.isArray(x['attachments']) ? ` [+${x['attachments'].length} attachment(s)]` : ''}`
          return `${x['ts']}  ${sid.slice(0, 24)} (${x['reason']})\n  response: ${clip(x['response'] ?? '', CONFIG.search.responseChars)}${x['thinking'] !== undefined ? `\n  thinking: ${clip(x['thinking'], CONFIG.search.thinkingChars)}` : ''}`
        } catch {
          return clip(line, CONFIG.search.responseChars)
        }
      })
      return { text: `${blocks.length} match(es) for "${query}":\n\n${blocks.join('\n\n')}` }
    } catch (err) {
      return { text: `Search failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  })
}
