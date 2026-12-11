# claude-chat-logger

A Claude Code plugin that saves each user prompt and agent response to a JSONL file. It also sends each line, end-to-end encrypted, to the scry server, so you can search your sessions in the Scry Mac app. The `/chat-search` slash command searches the local file.

## What it does

- Logs two kinds of JSON lines:
  - `{kind: "prompt", ts, session_id, agent, entrypoint?, remote?, project?, remote_session_id?, repos?, prompt, attachments?}` when you send a prompt. Thus a long or stopped turn does not lose the prompt. `attachments` lists the pasted images and documents as `{type, mediaType?, filename?, data?}`. `data` is the base64 bytes that the model got. An item over 10 MB (`maxAttachmentBytes`), or one that the engine could not read, keeps only its kind and a `note`. Scry shows the images in the session and does not search their bytes.
  - `{kind: "response", ts, session_id, agent, entrypoint?, remote?, project?, remote_session_id?, repos?, turn_id, reason, response, thinking?}` when the turn ends, for all reasons (`reason` tells which, also for stopped turns and errors). `thinking` is the streamed thinking of the model for that turn. A pass-through `turn.step` hook gets it. Subagent turns are not logged.
- `remote_session_id` is the claude.ai/code session id (`session_01...`). In cloud sessions, the plugin gets it from the `claude-code-remote` MCP server. It is also the scry session key, so Scry can open the session on claude.ai/code. Outside cloud sessions, the plugin uses the local session UUID.
- `repos` is the list of git repositories of the session, `[{name: "owner/repo", url, branch?}]`. In cloud sessions, it comes from `get_session` of the `claude-code-remote` MCP server. In other sessions, it is the `origin` remote and current branch of the working directory. Scry shows it on the session. If there are no repos, the field is not included.
- `agent` is always `"claude-code"`. `entrypoint` is `CLAUDE_CODE_ENTRYPOINT` (the client: `cli`, `claude-vscode`, `claude-desktop`, `sdk-ts`, ...), and `remote` is `true` when `CLAUDE_CODE_REMOTE` is set (a cloud container). Scry shows them as the origin of the session (*Claude Code · CLI*, *Claude Code · Web · Cloud*). They are not included when they are not known (plugin 0.2.0 and later).
- Adds each line to `~/.claude/chat-log.jsonl`.
- Sends each line to scry (see [Environment variables](#environment-variables)).
- Adds `/chat-search <text>`: a case-insensitive fixed-string search of the local log. It shows the last 10 matches.

## Environment variables

| Variable | Value |
| --- | --- |
| `SCRY_INGEST_URL` | `https://usescry.com/ingest`. If it is not set, the plugin writes only the local file. |
| `SCRY_PROJECT` | The scry project of these sessions, sent as `X-Project`. scry requires it. If it is not set, the plugin shows a warning one time and writes only the local file. Use one project for each Claude account (for example `work` and `personal`) to keep their sessions separate. |
| `SCRY_INGEST_TOKEN` | The project token that the Scry Mac app showed (New project or Token): `scry_<secret>.<public key>`. It can write only to its project. Keep it as a secret. |

**End-to-end encryption.** The plugin encrypts each line before it sends it. Each line gets a new P-256 key. ECDH with the public key of the account (from the token) gives an AES-256-GCM key. The plugin uses WebCrypto, or `node` if the engine has no WebCrypto. Only the secret part of the token goes to the server, as `Authorization: Bearer <secret>`. The scry server never sees plain text. Only the user's Scry Mac app can decrypt the lines. The plugin refuses a token without the public key (a token from before encryption), so it never sends plain text.

If scry is not available or refuses the token, the plugin shows a warning one time in each session and continues to write the local file. The warning tells you what to do for common errors, for example:

- **402**: the storage plan of the account is full. Add storage in Scry. The plugin sends the lines after that.
- **507**: the server has 50 MB that did not sync to the Mac. Open Scry on the Mac.
- **409**: the encryption key of the account was replaced. Get a new token in Scry.

The plugin's limits, paths and timeouts are all in [`hooks/config.ts`](hooks/config.ts). Change them there and re-install the plugin.

If scry refuses a prompt line because it is too large (413) or the storage is full (402), the plugin sends the line again without the bytes of its attachments. The local file keeps the bytes. Thus the line does not stop the lines after it.

## Install in Claude Code cloud environments

Cloud sessions do not use plugins that a repository enables in `.claude/settings.json`. Thus you install the plugin for each environment. The plugin comes from `GET /plugin` on the scry server, so you do not need a git checkout or a Repositories entry. In the settings of each environment (the cloud environment menu in the session title bar → Edit):

1. **Setup script**: paste [`setup.sh`](setup.sh), or call it from your setup script. It downloads the plugin from `https://usescry.com/plugin` and puts it in `~/.claude-plugins/chat-logger`. The URL is in the script, because setup scripts cannot read environment variables. If the download fails, the script shows a warning and exits with 0. The session then starts without the plugin.
2. **Environment variables**: add
   ```
   CLAUDE_CODE_PLUGIN_DIRS=~/.claude-plugins/chat-logger
   SCRY_INGEST_URL=https://usescry.com/ingest
   SCRY_PROJECT=<a project that you made in Scry>
   SCRY_INGEST_TOKEN=<the token of that project>
   ```
   Use `:` between plugin paths. Keep the token as a secret.

New sessions in that environment then load the plugin when they start. To check, ask the session to run `claude -p "ok" --output-format stream-json --verbose`, and find `chat-logger@inline` in the `plugins` list of the init event.

Do these steps for each environment that must log chats. You do not need to do anything for each repo.

## Install locally

```bash
claude --plugin-dir /path/to/scry/claude-chat-logger
```

Or set `CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of `~/.claude/settings.json`.

## Limitations

- The local log, `~/.claude/chat-log.jsonl`, is on one computer only. In a cloud container, it is deleted with the container. scry keeps the lines and makes them searchable. If scry is not available, the lines of those turns are only in the local file.
- `/chat-search` is a substring search of the local file. It does not rank results. To search all sessions, use the Scry app.
- The plugin logs the prompt that the user sent in the session. It does not log prompts that the harness adds during a turn.

## Requirements

- Claude Code **v2.1.280 or later**. `CLAUDE_CODE_PLUGIN_DIRS` loading starts in 2.1.280. Tested on 2.1.325 (hooks module, `/chat-search`, and `CLAUDE_CODE_PLUGIN_DIRS` loading in a cloud container).
- No other dependencies: the hook uses `sh`, `cat`, `grep` and `tail`.
