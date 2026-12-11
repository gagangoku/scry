// All the settings of the chat-logger plugin, in one place. register.ts reads
// them from here; it has no other fixed limits, paths or timeouts. Change a
// value here, then re-install the plugin (re-run setup.sh in cloud
// environments) for it to take effect.
//
// The scry connection (URL, project, token) is not here: it comes from the
// environment variables SCRY_INGEST_URL, SCRY_PROJECT and SCRY_INGEST_TOKEN,
// because it differs for each user and the token is a secret.

const MB = 1024 * 1024

export const CONFIG = {
  // The local JSONL file that gets every prompt and response line. The shell
  // expands $HOME.
  logFile: '$HOME/.claude/chat-log.jsonl',

  // The largest pasted image or document whose bytes are logged. A bigger one
  // keeps only its kind, name and a note. Each logged byte counts against the
  // user's scry storage (20 MB free), and base64 adds a third to it. scry
  // refuses an upload over 50 MB (413); the plugin then re-sends the line
  // without its attachments' bytes.
  maxAttachmentBytes: 10 * MB,

  // The most lines waiting for upload to scry. Lines past this are kept only
  // in the local file.
  maxOutboxLines: 500,
  // Seconds from a new line to the next upload attempt.
  flushDelaySeconds: 1,

  // How many times to look for the session's git repositories before giving
  // up when none is found.
  repoLookupTries: 3,

  // Time limits of the shell commands the plugin runs, in milliseconds.
  timeoutsMs: {
    gitLookup: 5000,
    appendLine: 10000,
    encrypt: 15000,
    search: 15000,
  },

  // The /chat-search command: how many matching lines it shows, and how
  // many characters of each field.
  search: {
    maxResults: 10,
    promptChars: 200,
    responseChars: 300,
    thinkingChars: 200,
  },
} as const
