// Sessions of other coding agents (lib/agents.js): Codex and Antigravity
// layouts and line formats, the origin of a session (agent, provider, client,
// environment, model), and how listing, reading, exact search and the
// indexes use them.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const agents = require('../lib/agents');
const { listSessions, readSession, searchJsonl, projectInfo } = require('../lib/core');
const { SearchIndex } = require('../lib/index');
const { SemanticIndex } = require('../lib/semantic');

const jsonl = (objs) => objs.map((o) => JSON.stringify(o)).join('\n') + '\n';
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

const CODEX_ID = '019f0000-aaaa-7bbb-8ccc-0123456789ab';
const codexLines = [
  { timestamp: '2026-07-26T04:10:21.010Z', type: 'session_meta', payload: { id: CODEX_ID, timestamp: '2026-07-26T04:09:35.217Z', cwd: '/nowhere/repo', originator: 'Codex Desktop', cli_version: '0.146.0', source: 'vscode', model_provider: 'openai', base_instructions: { text: 'You are Codex' }, git: { commit_hash: 'abc', branch: 'v3', repository_url: 'git@github.com:acme/widgets.git' } } },
  { timestamp: '2026-07-26T04:10:21.011Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
  { timestamp: '2026-07-26T04:10:21.649Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>zebra context</environment_context>' }] } },
  { timestamp: '2026-07-26T04:10:21.649Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-5.6-sol', cwd: '/nowhere/repo' } },
  { timestamp: '2026-07-26T04:10:21.650Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'why is the phase four import slow' }] } },
  { timestamp: '2026-07-26T04:10:21.658Z', type: 'event_msg', payload: { type: 'user_message', message: 'why is the phase four import slow' } },
  { timestamp: '2026-07-26T04:10:26.452Z', type: 'event_msg', payload: { type: 'agent_message', message: 'Looking at the run tables.' } },
  { timestamp: '2026-07-26T04:10:26.452Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Looking at the run tables.' }], phase: 'commentary' } },
  { timestamp: '2026-07-26T04:10:27.000Z', type: 'response_item', payload: { type: 'reasoning', summary: [], encrypted_content: 'gAAAA' } },
  { timestamp: '2026-07-26T04:10:27.500Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: '**Checking timings**' }], encrypted_content: 'gAAAA' } },
  { timestamp: '2026-07-26T04:10:28.000Z', type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: 'c1' } },
  { timestamp: '2026-07-26T04:10:28.100Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'phase4.py' } },
  { timestamp: '2026-07-26T04:10:28.200Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: 'await tools.exec()', call_id: 'c2' } },
  { timestamp: '2026-07-26T04:10:28.300Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c2', output: [{ type: 'input_text', text: 'Script completed' }] } },
  { timestamp: '2026-07-26T04:10:29.000Z', type: 'event_msg', payload: { type: 'token_count', info: {} } },
  { timestamp: '2026-07-26T04:13:06.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The slow step is the row update.' }], phase: 'final_answer' } },
];

const AG_ID = 'e736f714-656a-4356-ac00-d36174dd50bc';
const agLines = [
  { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-10T15:35:24Z', content: '<USER_REQUEST>\nhello gravity\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>' },
  { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-10T15:35:24Z', model: 'gemini-4-hydrogen-high', input_tokens: 1, output_tokens: 2, content: 'Hi! How can I help?' },
  { step_index: 2, source: 'MODEL', type: 'RUN_COMMAND', status: 'DONE', created_at: '2026-12-10T15:35:30Z', command: 'ls' },
  { step_index: 3, source: 'SYSTEM', type: 'COMMAND_OUTPUT', status: 'DONE', created_at: '2026-12-10T15:35:31Z', content: 'README.md' },
];

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-agents-'));
  const home = path.join(tmp, 'home');
  const dataDir = path.join(tmp, 'sessions');
  fs.mkdirSync(dataDir, { recursive: true });
  const lp = agents.defaultLocalProjects(home, {});
  assert.deepStrictEqual(Object.keys(lp), ['claude-code-local', 'codex-local', 'antigravity-local']);
  assert.strictEqual(agents.defaultLocalProjects(home, { CODEX_HOME: '/x/codex' })['codex-local'].dir, '/x/codex');

  // Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl. Other
  // .jsonl files in ~/.codex (history, logs) are not sessions.
  const codexFile = path.join(home, '.codex', 'sessions', '2026', '07', '26', `rollout-2026-07-26T09-39-35-${CODEX_ID}.jsonl`);
  write(codexFile, jsonl(codexLines));
  write(path.join(home, '.codex', 'history.jsonl'), '{"text":"phase four in history"}\n');
  // Antigravity: brain/<id>/.system_generated/logs/transcript_full.jsonl, the
  // same lines in three more files, and the title in annotations/<id>.pbtxt.
  const agRoot = path.join(home, '.gemini', 'antigravity');
  const logs = path.join(agRoot, 'brain', AG_ID, '.system_generated', 'logs');
  for (const f of ['transcript.jsonl', 'transcript_full.jsonl', 'chunks/transcript/00000000.jsonl', 'chunks/transcript_full/00000000.jsonl']) {
    write(path.join(logs, f), jsonl(agLines));
  }
  write(path.join(agRoot, 'annotations', `${AG_ID}.pbtxt`), 'title:"Casual \\"Greeting\\"" last_user_view_time:{seconds:1}');
  // A brain folder with no transcript is not a session.
  fs.mkdirSync(path.join(agRoot, 'brain', 'empty-conv'), { recursive: true });
  // Claude Code, from the VS Code extension.
  write(path.join(home, '.claude', 'projects', '-repo', 'cc1.jsonl'), jsonl([
    { type: 'user', sessionId: 'cc1', entrypoint: 'claude-vscode', version: '2.1.300', timestamp: '2026-03-01T10:00:00Z', message: { role: 'user', content: 'refactor the parser' } },
    { type: 'assistant', sessionId: 'cc1', timestamp: '2026-03-01T10:00:05Z', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Done.' }] } },
  ]));

  // ---------- detection and mapping ----------
  assert.strictEqual(agents.detectAgent(codexLines[0]), 'codex');
  assert.strictEqual(agents.detectAgent(agLines[0]), 'antigravity');
  assert.strictEqual(agents.detectAgent({ kind: 'prompt', prompt: 'x' }), 'claude-code');
  assert.strictEqual(agents.detectAgent({ type: 'assistant', message: {} }), 'claude-code');
  assert.strictEqual(agents.detectAgent({ msg: 'x' }), null);
  assert.strictEqual(agents.providerOfModel('gpt-5.6-sol'), 'openai');
  assert.strictEqual(agents.providerOfModel('claude-opus-5-5'), 'anthropic');
  assert.strictEqual(agents.providerOfModel('gemini-4-hydrogen-high'), 'google');
  assert.strictEqual(agents.providerOfModel('llama3'), null);
  assert.strictEqual(agents.claudeClient('cli'), 'cli');
  assert.strictEqual(agents.claudeClient('claude-vscode'), 'ide');
  assert.strictEqual(agents.claudeClient('claude-desktop'), 'desktop');
  assert.strictEqual(agents.claudeClient('sdk-ts'), 'sdk');
  assert.strictEqual(agents.claudeClient('remote'), 'web');
  assert.strictEqual(agents.codexClient('Codex Desktop', 'vscode'), 'desktop');
  assert.strictEqual(agents.codexClient('codex_cli_rs', 'cli'), 'cli');
  assert.strictEqual(agents.codexClient('codex_vscode', 'vscode'), 'ide');
  assert.strictEqual(agents.codexClient('codex_exec', 'exec'), 'sdk');
  assert.strictEqual(agents.codexClient('', 'cli'), 'cli');

  // ---------- projects and sessions ----------
  assert.deepStrictEqual(projectInfo(dataDir, lp).map((p) => [p.name, p.agent]),
    [['antigravity-local', 'antigravity'], ['claude-code-local', 'claude-code'], ['codex-local', 'codex']]);
  const list = listSessions({ dataDir, localProjects: lp });
  assert.deepStrictEqual(list.map((s) => [s.project, s.id]).sort(),
    [['antigravity-local', AG_ID], ['claude-code-local', 'cc1'], ['codex-local', CODEX_ID]]);
  const byId = Object.fromEntries(list.map((s) => [s.id, s]));

  const cx = byId[CODEX_ID];
  assert.strictEqual(cx.agent, 'codex');
  // The prompt as typed, not the context that Codex adds.
  assert.strictEqual(cx.title, 'why is the phase four import slow');
  assert.strictEqual(cx.createdAt, '2026-07-26T04:10:21.658Z');
  assert.deepStrictEqual(cx.origin, {
    agent: 'codex', provider: 'openai', client: 'desktop', environment: 'local',
    model: 'gpt-5.6-sol', version: '0.146.0', entrypoint: 'Codex Desktop',
  });
  assert.deepStrictEqual(cx.repos, [{ name: 'acme/widgets', url: 'https://github.com/acme/widgets', branch: 'v3' }]);
  assert.strictEqual(cx.webUrl, null);

  const ag = byId[AG_ID];
  assert.strictEqual(ag.title, 'Casual "Greeting"');
  assert.deepStrictEqual(ag.origin, {
    agent: 'antigravity', provider: 'google', client: 'desktop', environment: 'local',
    model: 'gemini-4-hydrogen-high', version: null, entrypoint: null,
  });
  assert.strictEqual(ag.createdAt, '2026-12-10T15:35:24.000Z');

  const cc = byId.cc1;
  assert.deepStrictEqual([cc.origin.agent, cc.origin.provider, cc.origin.client, cc.origin.environment, cc.origin.model, cc.origin.entrypoint],
    ['claude-code', 'anthropic', 'ide', 'local', 'claude-opus-5-5', 'claude-vscode']);

  // ---------- reading: canonical messages, hidden lines keep their numbers ----------
  const cs = await readSession({ dataDir, project: 'codex-local', id: CODEX_ID, localProjects: lp });
  assert.strictEqual(cs.totalLines, codexLines.length);
  const shape = cs.lines.map((l) => [l.line, l.data.type, l.data.message.content[0].type]);
  assert.deepStrictEqual(shape, [
    [6, 'user', 'text'], [8, 'assistant', 'text'], [10, 'assistant', 'thinking'],
    [11, 'assistant', 'tool_use'], [12, 'user', 'tool_result'], [13, 'assistant', 'tool_use'], [14, 'user', 'tool_result'],
    [16, 'assistant', 'text'],
  ]);
  assert.deepStrictEqual(cs.lines[3].data.message.content[0].input, { cmd: 'ls' });
  assert.strictEqual(cs.lines[6].data.message.content[0].content, 'Script completed');
  const tail = await readSession({ dataDir, project: 'codex-local', id: CODEX_ID, localProjects: lp, after: 12 });
  assert.deepStrictEqual(tail.lines.map((l) => l.line), [13, 14, 16]);

  const as = await readSession({ dataDir, project: 'antigravity-local', id: AG_ID, localProjects: lp });
  assert.deepStrictEqual(as.lines.map((l) => [l.data.type, l.data.message.content[0].type]),
    [['user', 'text'], ['assistant', 'text'], ['assistant', 'tool_use'], ['user', 'tool_result']]);
  assert.strictEqual(as.lines[0].data.message.content[0].text, 'hello gravity');
  assert.strictEqual(as.lines[1].data.model, 'gemini-4-hydrogen-high');
  assert.deepStrictEqual(as.lines[2].data.message.content[0], { type: 'tool_use', name: 'run_command', input: { command: 'ls' } });
  assert.strictEqual(await readSession({ dataDir, project: 'antigravity-local', id: '../x', localProjects: lp }), null);
  assert.strictEqual(await readSession({ dataDir, project: 'codex-local', id: 'nope', localProjects: lp }), null);

  // ---------- exact search: each session once, located by its id ----------
  const sources = [dataDir, ...Object.values(lp)];
  let hits = await searchJsonl({ dirs: sources, query: 'hello gravity', dataDir, localProjects: lp });
  assert.deepStrictEqual(hits.map((h) => [h.project, h.session, h.line]), [['antigravity-local', AG_ID, 1]]);
  hits = await searchJsonl({ dirs: sources, query: 'phase four', dataDir, localProjects: lp });
  // Not in ~/.codex/history.jsonl, which is not a session.
  assert.ok(hits.length >= 2 && hits.every((h) => h.project === 'codex-local' && h.session === CODEX_ID), JSON.stringify(hits));

  // ---------- synced sessions: the agent comes from the lines ----------
  write(path.join(dataDir, 'work', 'synced-codex.jsonl'), jsonl(codexLines));
  write(path.join(dataDir, 'work', 'synced-claude.jsonl'), jsonl([
    { ts: '2026-02-01T00:00:00Z', session_id: 'u', agent: 'claude-code', entrypoint: 'cli', kind: 'prompt', prompt: 'local plugin prompt' },
  ]));
  write(path.join(dataDir, 'work', 'session_01Abc.jsonl'), jsonl([
    { ts: '2026-02-01T00:00:00Z', session_id: 'u', agent: 'claude-code', entrypoint: 'remote', remote: true, kind: 'prompt', prompt: 'cloud prompt' },
  ]));
  write(path.join(dataDir, 'work', 'old-cloud.jsonl'), jsonl([
    { ts: '2026-02-01T00:00:00Z', session_id: 'u', remote_session_id: 'session_01Xyz', kind: 'prompt', prompt: 'old plugin cloud prompt' },
  ]));
  // Web chats from the Chrome extension: chat-logger lines with a `source`.
  write(path.join(dataDir, 'work', 'chatgpt-abc.jsonl'), jsonl([
    { ts: '2026-02-01T00:00:00Z', session_id: 'chatgpt-abc', source: 'chatgpt', web_url: 'https://chatgpt.com/c/abc', kind: 'prompt', prompt: 'web chat prompt' },
    { ts: '2026-02-01T00:00:05Z', session_id: 'chatgpt-abc', source: 'chatgpt', kind: 'response', reason: 'end_turn', response: 'hi', model: 'gpt-5' },
  ]));
  const work = Object.fromEntries(listSessions({ dataDir, project: 'work' }).map((s) => [s.id, s]));
  assert.strictEqual(work['synced-codex'].agent, 'codex');
  assert.strictEqual(work['synced-codex'].title, 'why is the phase four import slow');
  // A synced Codex session does not say where it ran.
  assert.strictEqual(work['synced-codex'].origin.environment, null);
  assert.deepStrictEqual([work['synced-claude'].origin.client, work['synced-claude'].origin.environment], ['cli', 'local']);
  assert.deepStrictEqual([work.session_01Abc.origin.client, work.session_01Abc.origin.environment], ['web', 'remote']);
  // Lines of plugin 0.1 (no entrypoint): a cloud session from its claude.ai id.
  assert.deepStrictEqual([work['old-cloud'].origin.client, work['old-cloud'].origin.environment], ['web', 'remote']);
  // A web chat's origin is its site, not Claude Code; its lines are still read
  // by the Claude Code adapter.
  assert.strictEqual(work['chatgpt-abc'].agent, 'claude-code');
  assert.deepStrictEqual(work['chatgpt-abc'].origin, {
    agent: 'chatgpt', provider: 'openai', client: 'web', environment: null, model: 'gpt-5', version: null, entrypoint: null,
  });
  assert.strictEqual(work['chatgpt-abc'].webUrl, 'https://chatgpt.com/c/abc');
  assert.strictEqual(work['chatgpt-abc'].title, 'web chat prompt');
  const sc = await readSession({ dataDir, project: 'work', id: 'synced-codex' });
  assert.strictEqual(sc.lines.length, cs.lines.length);

  // ---------- word index: only session files ----------
  const wi = new SearchIndex({ file: null, dirs: sources });
  await wi.update();
  const indexed = [...wi.files.keys()];
  assert.ok(indexed.includes(path.join(logs, 'transcript_full.jsonl')));
  assert.ok(!indexed.some((f) => f.includes('chunks') || f.endsWith(`${path.sep}transcript.jsonl`)), indexed.join('\n'));
  assert.ok(!indexed.some((f) => f.endsWith('history.jsonl')));
  assert.ok(indexed.includes(codexFile));

  // ---------- smart index: prompts and answers of each agent ----------
  const sem = new SemanticIndex({ file: null, dirs: sources, wordIndex: wi });
  await sem.update();
  const chunks = (f) => sem.sessions.get(f).chunks.map((c) => [c.kind, c.text]);
  assert.deepStrictEqual(chunks(codexFile), [
    ['p', 'why is the phase four import slow'],
    ['r', 'Looking at the run tables.'],
    ['r', 'The slow step is the row update.'],
  ]);
  assert.strictEqual(sem.sessions.get(codexFile).agent, 'codex');
  assert.strictEqual(sem.sessions.get(path.join(dataDir, 'work', 'synced-codex.jsonl')).agent, 'codex');
  assert.deepStrictEqual(chunks(path.join(logs, 'transcript_full.jsonl')), [['p', 'hello gravity'], ['r', 'Hi! How can I help?']]);
  const r = await sem.search({ query: 'phase four import', dirs: [lp['codex-local']] });
  assert.deepStrictEqual(r.results.map((x) => x.file), [codexFile]);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('agents test passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
