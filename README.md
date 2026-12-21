# scry

Scry records Claude Code sessions, and your Claude, ChatGPT and Gemini web
chats, and makes them searchable on your Mac. It also shows and searches the
local sessions of OpenAI **Codex** and Google **Antigravity** (see
[Agents](#agents)).

```
Claude Code ──POST /ingest──▶ scry server ──sync──▶ Scry for Mac ──backup──▶ your Google Drive
 (plugin)                ▲   (Go, keeps only      (local files,
                         │    unsynced data)       index, search)
Chrome ──────────────────┘
 (extension: claude.ai, ChatGPT, Gemini)
```

- **The server** ([`server/`](server/), Go) signs users in with Google, makes
  an ingest token for each project, counts storage and takes payments. It
  keeps the new session lines of each user only until the user's Mac has
  them (at most 50 MB for each user). Then it deletes them. It cannot search
  or show sessions.
- **The Mac app** (Electron) signs in with the same Google account. It syncs
  in the background into `~/.jsonl-sessions/` and indexes the new lines. You
  read and search sessions in the Mac app. It backs up to your own Google
  Drive on a schedule.
- **The plugin** ([`claude-chat-logger/`](claude-chat-logger/)) sends each
  prompt and response from Claude Code to the server, encrypted.
- **The Chrome extension** ([`chrome-extension/`](chrome-extension/)) does
  the same for your web chats on claude.ai, ChatGPT and Gemini: it reads each
  finished prompt and answer from the page and sends it to the server,
  encrypted. Each chat shows in the Mac app as a session with a link back to
  the chat.

All data is **end-to-end encrypted** (see below). The server keeps and
sends only encrypted data. The server and its admins cannot read a session.

## End-to-end encryption

The scheme is in [`lib/e2e.js`](lib/e2e.js) (Mac app). The plugin has a copy
in [`register.ts`](claude-chat-logger/hooks/register.ts). The server checks
are in [`server/crypto.go`](server/crypto.go).

- **Account key.** At the first sign-in, the Mac app makes a P-256 key pair
  and a **recovery code** (160 random bits, shown as
  `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`). It uploads the public key and
  the *escrow*: the private key, encrypted with the recovery code
  (AES-256-GCM, with a key from HKDF of the code). The server cannot open the
  escrow. The Mac keeps the private key in `e2e-keys.json` (in
  `~/Library/Application Support/Scry/`, encrypted with the Keychain), one
  entry for each account. Thus the key stays after sign-out, sign-in and app
  updates.
- **Tokens contain the public key**: `scry_<secret>.<public key>`. The
  plugin sends only the secret, as `Authorization: Bearer`. The server keeps
  only its SHA-256. The plugin encrypts to the public key. The app checks
  that each token from the server has the account's own key. Thus a server
  cannot put its own key in a token.
- **Each line is encrypted before it leaves Claude Code**: a new P-256 key
  for each line, ECDH with the account key, HKDF-SHA256 and AES-256-GCM. The
  project and session are the associated data, so a line that is moved to a
  different session does not decrypt. The envelope is
  `{"v":1,"kid","epk","iv","ct"}`. `/ingest` refuses plain text (`400`) and
  lines for a key that the account does not use any more (`409`).
- **The Mac decrypts the lines when it syncs**, so the files in
  `~/.jsonl-sessions/` are plain text on the Mac and search works on them.
  Without the key, the app does not sync and does not ack. The sessions stay
  encrypted on the server.
- **Drive backups are encrypted** with the account key, in authenticated
  chunks of 1 MiB. A backup that is cut short or changed does not decrypt.
  Each backup contains the escrow, so the backup and the recovery code are
  sufficient to get the data back.
- **What the server can see**: the account (Google id, email, name), project
  names, session ids, the number and size of lines, and when they arrived.
  Usage and `/analytics` use this data. Usage counts the plain-text size
  (the ciphertext size minus the 16-byte tag), so encryption does not cost
  the user more.
- **Not encrypted**: the local log of the plugin
  (`~/.claude/chat-log.jsonl`) in the Claude environment, and the session
  files on the Mac. These are on the user's own computers. A bad build of
  the app or plugin could send data to a different place. You must trust the
  software that you install.

The server refuses Mac apps below **1.1.0** (`e2eMinAppVersion`), whatever
LaunchDarkly says, because older apps cannot decrypt.

### Keep the recovery code in Google Drive (optional)

When the app shows the code, you can select **Also keep it in my Google
Drive**. This is off by default. You can also turn it on later in **Account →
Keep in Google Drive…** (the app asks for the code). The app then saves the
code as `scry-recovery-code.json` in the same hidden app folder as the
backup. A new Mac then gets the key when you sign in: it finds the code,
opens the escrow and restores the backup. A new recovery code, or a new key,
also changes the Drive copy. **Remove from Google Drive** deletes it. The app
ignores a copy for a key that the account does not use.

The risk: the scry server still cannot read anything, because it has no
access to Drive. But a person who gets into your Google account can read
your sessions, because the backup and the code are in the same place.
Without this setting, a person with your Google account gets only an
encrypted backup.

### Recover after you lose the app or the Mac

You need **the same Google account** and **the recovery code**. If you keep
the code in Drive, you need only the Google account: sign in, and the app
gets the key and restores the backup.

1. Install Scry (the DMG from usescry.com) and **Sign in** with the same
   Google account.
2. The app finds the account key on the server but not on this Mac. It asks
   for the **recovery code**. Type it. Case, spaces and dashes are not
   important, and `O`/`0` and `I`/`L`/`1` are the same.
3. The app gets the key, **restores the Google Drive backup** (it merges the
   backup and does not replace local data with older data), and syncs the
   sessions that are on the server. Project tokens continue to work, so you
   do not change the Claude environments.

Notes:

- When you move `Scry.app` to the Trash, macOS does not remove
  `~/Library/Application Support/Scry/`. Thus, if you install the app again
  on the same Mac, it usually finds the key and does not ask for the code.
- A Mac that is still signed in can show a new code: **Account → New
  recovery code**. The old code stops working. The key, tokens and data do
  not change.
- **If you lost the recovery code and no Mac has the key**: nobody can read
  the encrypted data again, not you and not scry. **I lost it → Start over**
  makes a new key and code. The old Drive backup and the lines on the server
  cannot be read. (Lines that do not decrypt go to
  `~/.jsonl-sessions/.undecryptable/`.) Each project needs a new token in its
  Claude environments. If you find the old code, a backup from before you
  started over still opens with it (Restore asks for it).

## Pricing

| | |
|---|---|
| First 20 MB of synced sessions | Free |
| More than 20 MB | $10 for each GB each month |

Usage counts each session line that the server accepts, when it arrives.
(After sync, the line is on the Mac and in the Drive backup, not on the
server.) The total only increases, like an archive. The allowance of a user
is:

- the free 20 MB,
- plus the GB of the subscription while it is `active`, `trialing` or
  `past_due` (Stripe tries the card again),
- plus storage that an admin gave.

At the limit, `/ingest` sends `402` and writes nothing. The plugin keeps the
lines in its queue and sends them after the user adds storage. If a
subscription ends, the user loses no synced data (it is on the Mac), but the
server refuses new sessions above the free allowance.

Each user has one Stripe subscription to a recurring `STRIPE_PRICE_GB` ($10
for each unit each month). The quantity is the number of GB. The first
subscription uses Stripe Checkout. A change of GB, from the app or the web
account page, changes the subscription (prorated). The GB cannot be less
than the data that is already synced. Cancellation, cards and invoices are
in the Stripe Billing Portal. `SCRY_FREE_MB` (20), `SCRY_SPOOL_MB` (50) and
`SCRY_PRICE_PER_GB_MONTH_USD` (10, the price that the pages show; Stripe
charges its own price) set the numbers.

## Server

```bash
cd server && go run .   # or see "Run it all locally" below
```

Environment variables:

| Variable | |
|---|---|
| `SCRY_GOOGLE_CLIENT_ID` | The OAuth client (*Web application*) of the `/app` page. Necessary. |
| `SCRY_GOOGLE_DESKTOP_CLIENT_ID` | The OAuth client (*Desktop app*) of the Mac app. The server also accepts its ID tokens. |
| `SCRY_ADMIN_EMAILS` | Admin Google emails, separated by `,`. Admins have no usage limit, see the usage of all users and can give storage. |
| `SCRY_PUBLIC_URL` | For example `https://usescry.com`. For Secure cookies and Stripe return URLs. |
| `SCRY_DATA_DIR` | `scry.db` and the spool (`/data`). |
| `SCRY_PUBLIC_DIR`, `SCRY_PLUGIN_DIR` | `public/` and `claude-chat-logger/` (set in the Docker image). |
| `LAUNCHDARKLY_SDK_KEY` | Server-side SDK key. The minimum Mac app version is the string flag `scry-mac-min-version`. |
| `SCRY_MAC_LATEST_URL` | `latest.json` of the newest Mac build (default: the `mac-latest` release, which the build workflow writes). |
| `SCRY_MAC_MIN_VERSION`, `SCRY_MAC_LATEST_VERSION` | Override both, for local development (no LaunchDarkly or release necessary). |
| `STRIPE_SECRET_KEY`, `STRIPE_PRICE_GB`, `STRIPE_WEBHOOK_SECRET` | Payments. `STRIPE_PRICE_GB` is a recurring monthly price of $10 (one unit is one GB). The webhook is `<public url>/billing/webhook`, with `checkout.session.completed` and `customer.subscription.created`, `.updated` and `.deleted`. |
| `PORT`, `HOST` | `9999`. Without `HOST`, the server listens on all interfaces, IPv4 and IPv6. |

The server uses these Go modules: `modernc.org/sqlite` (pure Go, so the
binary is static), `goldmark` for the blog, and the LaunchDarkly SDK.

### Where the data is

Users, projects, subscriptions and sign-in sessions are in SQLite,
`<SCRY_DATA_DIR>/scry.db` (WAL mode, `synchronous=FULL`). Tables:

- `users`: id (`g_<Google id>`), email, name, picture, sign-up and last
  sign-in times, usage (`ingested_bytes`), admin storage (`granted_bytes`),
  the Stripe customer id, the subscription (`sub_id`, `sub_gb`,
  `sub_status`, `sub_period_end`, `sub_cancel_at_end`), and sync data.
- `projects`: the projects of each user, with the SHA-256 of the ingest
  token.
- `sessions`: the SHA-256 of each browser cookie and Mac device token, its
  user, expiry and device name.
- `user_keys`: for each user, the end-to-end encryption public key, its id,
  and the escrow (the private key, locked with the recovery code; the server
  cannot read it).
- `project_sessions`, `usage_daily`: analytics (only session ids and counts).

The server also keeps all rows in memory, and writes each change
immediately. Usage counters (ingested bytes, last sync) are written together
every 2 seconds and at shutdown. No token is stored as plain text, and the
server keeps no payment details: cards, invoices and payments are in Stripe.
Session lines are not in the database. They are in the spool,
`<SCRY_DATA_DIR>/spool/<user>/`.

`scry-server backup <scry.db> <copy.db>` writes a consistent copy of the
database while it is in use (`VACUUM INTO`, then an integrity check). In
Kubernetes, the `scry-db-backup` CronJob runs it every 6 hours and uploads
the copy to Google Cloud Storage (`deploy/backup-gcs.yaml`). The header of
`deploy/hetzner.yaml` tells how to set up the bucket and service account,
and how to restore.

### Routes

- `GET /` landing page, `GET /app` account page (sign-in, storage, projects
  and tokens, sync status, admin users), `GET /plugin`, `GET /healthz`,
  `GET /version`, favicons. No sign-in is necessary.
- `GET /blog` lists the posts. `GET /blog/<slug>` renders
  `public/blog/<slug>.md` (front matter `title`, `description`, `date`) in
  `public/blog/layout.html`. `GET /blog/img/<name>` sends images from
  `public/blog/img/`. To add a post, add a markdown file. You do not change
  code.
- `GET /auth/config`. `POST /auth/google {credential, device?}` checks a
  Google ID token (RS256 with the Google keys, audience, issuer, expiry,
  verified email). A browser gets a 30-day `HttpOnly` `SameSite=Lax` cookie.
  With `device` (the Mac app), the response has a one-year device token for
  `Authorization: Bearer scryd_...`. `POST /auth/logout`.
- `GET /me`: usage, allowance, subscription, bytes on the server that are
  not synced, last sync.
- `GET /projects`: the projects of the user. `POST /projects {name}` makes a
  project and `POST /projects/token {name}` makes a new token. **Only the Mac
  app** can do this (with its device token; a browser gets `403`), and only
  after the account has a key (`409` before). Project names are for each
  user (two users can each have `work`). The server shows a token
  (`scry_<secret>.<public key>`) one time.
- `POST /projects/delete {name}` (also only the Mac app) deletes a project.
  Its token stops working immediately. Its lines in the spool are deleted,
  so they never get to the Mac. Its analytics are deleted. Usage does not go
  down.
- `GET /keys`: the public key, key id and escrow of the account (`404`
  before the Mac app sets up a key). `PUT /keys {pub, escrow, replace?}`,
  only from the Mac app: sets up the key, or keeps a new escrow (new
  recovery code) for the same key. A different key needs `replace: true`
  (`409` if not).
- `GET /analytics[?days=30]`: for each project: sessions, sessions active in
  the last 7 days, lines, bytes and last activity, and lines and bytes for
  each day. The web account page shows them as tiles, a 30-day chart and a
  table.
- `POST /ingest` with `Authorization: Bearer <project token>` (the secret
  before the dot is sufficient): JSONL lines. Each line must be an encrypted
  envelope for the account key (`400` for plain text, `409` for a different
  key). The project comes from `X-Project`, or else from the `project` field
  of the line. It must be the project of the token (`400` if there is none,
  `403` if it is different). The session comes from `X-Session-Id`, or else
  from the `sessionId` field, or else it is `default`. If one line is bad,
  the server writes no lines. `402` when the user is over the allowance.
  `507` when 50 MB are already on the server for the user's Mac.
- Sync, for the Mac app: `POST /sync/pull?wait=25` seals the new lines and
  lists the segments. It keeps the request open until lines arrive (long
  poll). `GET /sync/segment?id=` returns one segment as JSONL records
  `{"project","session","line"}` (`line` is the envelope as the plugin sent
  it). `POST /sync/ack {ids}` deletes the segments from the server.
- `POST /billing/storage {gb}`: without a subscription, returns the `{url}`
  of Stripe Checkout. With a subscription, changes its quantity (prorated)
  and returns `/me`. `POST /billing/portal` returns the `{url}` of the
  Billing Portal. `POST /billing/webhook` copies the subscription to the
  user. Each event sets the full state, and the server ignores an event that
  is older than the data of the user (Stripe can send events in a different
  order).
- `GET /admin/users`, `POST /admin/users/credit {email, gb}` (admins: give
  storage that does not expire).
- `GET /mac/version[?version=]` (no sign-in): the update policy of the Mac
  app (see below). App requests below the minimum get `426`.

POST routes that use the cookie accept only `application/json`. Thus a form
on a different site cannot send them.

## Mac app

```bash
npm install
npm start
```

A checkout that you run like this sends its version to the scry server as
`dev`, because there is no `build-info.json`. Thus the minimum app version
does not block it, and the app does not show updates. Set
`SCRY_APP_VERSION=1.0.0` (any version) to send that version, for example to
see the update screens.

The window shows the local server of the app (`http://127.0.0.1:9998/app`,
only on localhost). When another program uses port 9998, the app uses the
port it used last time, else any free port (the log says which, in
`scry: local server at ...`); `SCRY_PORT` sets the preferred port. Only one
copy of the app runs: a second launch shows the window of the first. This server shows the sessions in `~/.jsonl-sessions/`
and the local sessions of each agent (`~/.claude/projects/`, `~/.codex/`,
`~/.gemini/antigravity/`; see [Agents](#agents)).

- **Sign in** (header, **Sign in to sync**): Google OAuth for installed apps
  in the system browser, with a loopback redirect and PKCE
  ([`lib/google-oauth.js`](lib/google-oauth.js)). The user gives consent one
  time, for the scry server (the app exchanges the ID token for a device
  token) and for Drive (scope `drive.appdata`: only the hidden folder of the
  app). The device token and the Google refresh token are encrypted with
  Electron `safeStorage` (Keychain) in
  `~/Library/Application Support/Scry/account.json`. After sign-in, the app
  starts at login, hidden, so it continues to sync.
- **Sync** ([`lib/sync.js`](lib/sync.js)): a loop calls `/sync/pull` (long
  poll), downloads each segment, decrypts its lines and adds them to
  `~/.jsonl-sessions/<project>/<session>.jsonl` (with fsync). Then it records
  the segment as applied and acks it, so the server deletes it. If the app
  stops after it applies a segment but before it acks it, the app skips that
  segment by id when it comes again. Thus no line is added two times. After
  an error, the loop waits 5 seconds, then longer each time, up to 5
  minutes. Sync continues when the window is closed (the app stays in the
  Dock).
- **Search index** ([`lib/index.js`](lib/index.js)): records which files
  contain which words, in `search-index.json`. Each update reads only the
  bytes that were added since the last update. Updates run after each sync,
  every minute for `~/.claude/projects`, and before each search. Search is a
  substring match on lines. The index only makes the list of files shorter,
  and it never removes a file that can match.
- **Google Drive backup** ([`lib/backup.js`](lib/backup.js)): daily by
  default (or weekly, or off). The app checks each hour, and skips the
  backup when no file changed. It uploads one `scry-backup.tar.gz` of all
  session files, encrypted with the account key, to the Drive
  `appDataFolder` (resumable upload from disk). The new backup replaces the
  last one. **Restore** downloads the backup and merges it: the app uses a
  session from the backup when the local file is missing or shorter.
- **Account** (the chip in the header): storage used, subscribe (opens
  Stripe Checkout in the browser) or change the GB, the Billing Portal, sync
  state and the data on the server, backup status and schedule, sign out.
  **New project** and **Token** make projects and tokens on the server.
- **Menu** (top right): **Analytics** (on this Mac: sessions, activity,
  projects and size on disk; synced to the account: totals for each project
  and a 30-day chart, from `/analytics` on the server), **Appearance**
  (System, Light or Dark; the native window also changes), and **About
  Scry** (version, build, commit, build time, platform, server, account,
  sessions folder, update status and **Check for updates**).
- **Auto refresh** every 5 seconds while the window is visible: the session
  list (rendered again only when it changed), the new lines of the open
  session (if you were at the bottom, the view stays at the bottom), and the
  account. The refresh icon in the header turns while it refreshes. It is red
  when it cannot refresh (the reason shows on hover). Click it to refresh
  now. Projects refresh every 30 seconds.
- When you are signed out, the app still works with local data. To make a
  project or a token, you must sign in, because projects and tokens are on
  the scry server. The token dialog shows
  `SCRY_INGEST_URL=https://usescry.com/ingest`, because Claude sessions in
  the cloud cannot get to `127.0.0.1:9998` on the Mac.
- **Logs**: the app writes all its log messages (startup, sign-in, sync,
  backups, updates) to `~/Library/Logs/Scry/scry.log`. At 5 MB, the file
  becomes `scry.log.1`. About Scry shows the path, with Show in Finder.

### Build the DMG

The download buttons of the landing page link to
[`Scry-mac-arm64.dmg`](https://github.com/gagangoku/scry/releases/download/mac-latest/Scry-mac-arm64.dmg)
(Apple Silicon) and
[`Scry-mac-x64.dmg`](https://github.com/gagangoku/scry/releases/download/mac-latest/Scry-mac-x64.dmg)
(Intel). [`.github/workflows/mac-app.yaml`](.github/workflows/mac-app.yaml)
builds them on a macOS runner with `npm run dist:mac` (electron-builder) and
replaces the DMGs on the `mac-latest` release. It runs only when you start
it: Actions → **Build macOS app** → **Run workflow**.

To make the download small, each DMG has one architecture (a universal build
has Electron two times), only the English locale of Electron, and LZFSE
compression (`ULFO`). The version and build of the app (workflow run number,
commit, build time) show in the header, in **Scry → About Scry**, and at
`GET /version`.

To install:

1. Open the DMG and drag **Scry** into **Applications**.
2. The app is ad-hoc signed but not notarized, so Gatekeeper blocks the first
   launch. Open it one time and click **Done**. Then, in **System Settings →
   Privacy & Security**, click **Open Anyway** next to Scry and confirm. Or
   remove the quarantine flag and open it normally:

   ```bash
   xattr -dr com.apple.quarantine /Applications/Scry.app
   ```

3. Click **Sign in to sync** and sign in with Google.

The workflow writes the Google OAuth client of the app into
`build-info.json`, from the `GOOGLE_DESKTOP_CLIENT_ID` and
`GOOGLE_DESKTOP_CLIENT_SECRET` repository secrets (a *Desktop app* client;
its secret is not confidential, because it is in the app). If these secrets
are missing, the workflow does not build.

To notarize (then step 2 is not necessary), you need an Apple Developer ID
certificate and the `CSC_LINK`/`APPLE_ID` secrets of electron-builder in the
workflow, in place of `mac.identity: "-"`.

### Viewer

- **Project menu** in the header: one project, or **All projects**. It
  applies to the session list and to search.
- **Local projects**: read-only projects that show the sessions that each
  coding agent keeps on this Mac. They have no token. See [Agents](#agents).
  - **claude-code-local**: `~/.claude/projects/<folder>/<id>.jsonl`.
    (Subagent transcripts in deeper folders are searched but not listed.)
  - **codex-local**: `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`
    and `~/.codex/archived_sessions/` (`$CODEX_HOME` if it is set).
  - **antigravity-local**:
    `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript_full.jsonl`
    (or `transcript.jsonl`), with the title from
    `annotations/<id>.pbtxt`. (`SCRY_ANTIGRAVITY_DIR` changes the folder.)
  - **claude-chat-local**: chats in the Claude app (Chat, not Claude Code).
    The app keeps them on Anthropic's servers and caches the conversations
    you open in its IndexedDB, in
    `~/Library/Application Support/Claude/IndexedDB/https_claude.ai_0.indexeddb.{leveldb,blob}`
    (and `Partitions/*/IndexedDB/`). Every minute, if those files changed,
    Scry reads them in a worker thread ([`lib/claude-chat.js`](lib/claude-chat.js))
    and writes each conversation it finds to
    `~/Library/Application Support/Scry/claude-chat/<uuid>.jsonl`. Its title
    is the conversation's name in Claude, and it shows the branch you last
    looked at. Scry keeps a file after the app drops the conversation from
    its cache, and does not replace it with a shorter copy. A chat that was
    never opened in the Claude app on this Mac (only in a browser or on
    another device) is not in the cache. To add one, open it once in the
    Claude app: Scry finds it in the next minute. The cache can have a
    conversation without its name (`"name":""` in the first line); then the
    session does not get its Claude title. To check that a chat is found,
    search for a word of it in all projects (or
    `curl 'http://127.0.0.1:<port>/search?q=<word>&chat=1'`, port from
    `scry: local server at ...` in the log): a match in
    `claude-chat-local` is the chat. `SCRY_CLAUDE_APP_DIR` changes the
    app's folder. The cache format is not documented and can change with an
    app update: if chats are missing, run
    `node scripts/claude-chat-inspect.js` on the Mac. It prints what it
    finds (key names and counts, no chat text).
- **Origin** of each session, as chips in the sidebar and the session header:
  the agent (a dot in the color of its model vendor), the client, the
  environment and the model, for example *Codex · App · Local ·
  gpt-5.6-sol* or *Claude Code · Web · Cloud*. The sidebar filter matches
  them too (type `codex`, `gemini`, `cloud`, `ide`, `opus`...).
  `/sessions` and `/session` return it as `agent` and `origin` (see
  [Agents](#agents)).
- **Sessions** sidebar: all sessions with their name (the first prompt, or
  else the id), id, created time (the `ts` of the first line) and last
  update, newest first, with a filter box.
- Click a session to open its full log as a chat: user prompts on the
  right, agent responses on the left with Markdown, thinking that you can
  open and close, tool calls and results (in agent transcripts), and a
  badge on stopped turns and turns with errors. The viewer reads the
  chat-logger format and Claude Code transcript lines. The local server
  converts the lines of other agents to Claude Code transcript lines, and
  leaves out the lines that are not part of the chat (token counts,
  settings, the context that Codex adds to each turn).
- Cloud (claude.ai/code) sessions have an **Open in Claude** button in the
  session header. It opens the web chat of the session,
  `https://claude.ai/code/session_01...`, in the default browser. A session
  is a cloud session when its id is a `session_01...` id (the key that the
  chat-logger plugin uses in cloud sessions), or when one of its first lines
  has a `remote_session_id`. `/sessions` and `/session` return the link as
  `webUrl` (null for other sessions).
- Sessions show their **git repo** as `⎇ owner/repo @ branch`: in the
  sidebar, and in the session header as a link to the repo at that branch.
  For plugin sessions, it comes from the `repos` field of the plugin. For
  `claude-code-local` transcripts, it comes from the `origin` remote at the
  `cwd` of the transcript and its `gitBranch`. `/sessions` and `/session`
  return it as `repos: [{ name, url, branch? }]` (`[]` when it is not known).
  The sidebar filter also matches repo names and branches.
- **Archive** (session header): hides a session from the sidebar and from
  search, after you confirm. It deletes nothing. **Archived** (top of the
  sidebar) shows the archived sessions. **Unarchive** restores one. The marks
  are on each Mac, in `~/.jsonl-sessions/.scry/archived.json`. A session
  stays archived when new lines sync into it. Local API:
  `GET /sessions?archived=1`, `POST /sessions/archive {project, id, archived}`.
- **Delete** (header, when a project is selected): deletes the project after
  you type its name to confirm. The app deletes it on the scry server first
  (its token stops working, and its lines on the server are deleted), then
  deletes its sessions on this Mac. If you restore an older Drive backup, its
  sessions come back. You cannot delete `claude-code-local`.
- **Search** (press `/` to go to it) has two modes. Select one in the search
  box. The app remembers your choice. With **All projects**, both modes
  search all synced sessions and `~/.claude/projects/`. Otherwise they search
  only the selected project. They do not search archived sessions.
  - **Smart** (the default): describe the session in your own words, for
    example *"i was working on the login feature sometime last week, it was
    late at night"*. The results are sessions, best match first. Each result
    shows when the session was active and the text that matched. Click a
    result to open the session at that text. The header shows how the app
    read the query (the topic, and the times as chips). See **Smart search**
    below.
  - **Exact**: case-insensitive substring match on lines. The local word
    index makes the list of files to read shorter. Click a result to open the
    session at that line.
- Old files that have no project (directly in `~/.jsonl-sessions/`) show as
  **(no project)**.

### Smart search

Smart search runs only on the Mac, in the process of the search index
([`lib/index-process.js`](lib/index-process.js)). No data leaves the Mac.

- **Read the query** ([`lib/nlq.js`](lib/nlq.js), rules, no model): dates
  (*today, yesterday, last night, 3 days ago, a couple of weeks ago,
  last/this week, the week before last, early last month, in march, dec 3,
  on tuesday, last weekend, recently, the other day, 2026-11-30*), times of
  day on the local clock (*late at night, around midnight, in the small
  hours, early morning, morning, around noon, afternoon, after work,
  evening, at night, around 3pm*), *on a weekend / weekday*, and filler
  words (*i was working on, find the session where, sometime, i think*). The
  remaining text is the topic.
- **Match the topic** ([`lib/semantic.js`](lib/semantic.js)): the prompts,
  the start of each answer and the Claude Code summaries of each session get
  embeddings from **bge-small-en-v1.5** (BAAI, 33M parameters, int8 ONNX,
  about 34 MB). The app downloads the model at set-up (see below).
  [`lib/embedder.js`](lib/embedder.js) has BERT WordPiece in JavaScript and
  uses the WebAssembly build of onnxruntime-web (one binary for Apple
  Silicon and Intel). Similar meanings get a high score also without the
  same words (*payments* finds a Stripe Checkout session, *the app crashed*
  finds an unhandled exception). This score is mixed with a word match from
  the word index. The word match uses a list of synonyms for coding words
  ([`lib/synonyms.js`](lib/synonyms.js): *auth/login/OAuth/sign-in*,
  *bug/error/regression*, *deploy/release/ship*, ...), and rare words count
  more. Subagent transcripts count for their session.
- **Match the times**: a session matches by the minutes when it was active.
  Times are not strict. A session just before *last week*, or at 9pm for
  *late at night*, gets a lower rank but is still in the results. A session
  with the correct topic at a different time is also in the results.
- **Set-up**: the model is not in the app, to keep the app small. At the
  first launch, the app offers to set up smart search (one time; after that,
  use the header chip or **Menu → Smart search**). This downloads the model
  from Hugging Face into `~/Library/Application Support/Scry/models/` with
  `net.fetch` of Electron. (It uses the network stack of Chromium, so the
  proxy settings, PAC files and certificates of the Mac apply.)
  [`lib/model-download.js`](lib/model-download.js) uses one fixed revision,
  checks the SHA-256 of each file, tries again after errors, and writes
  `MODEL.json` last. Then the app reads all sessions in the background.
  Until then, smart search matches words (with synonyms) and times, and
  tells you so. The app records the choice (`models/smart-search.json`). If
  you quit the app during the download, the download continues at the next
  launch. **Cancel download** removes the choice.
- **Status**: a chip in the header while smart search is not ready: *Set up
  smart search*, *Downloading model 43%*, *Indexing 62%*, or *needs
  attention* (a failed download, with **Try again**). It goes away when
  smart search is ready. It opens the Smart search dialog, which shows the
  two steps (download, read your sessions) and their progress every second.
  Local API: `GET /smart/status` → `{ phase: off | downloading | indexing |
  ready | error, error, download: { received, total }, sessions, chunks,
  embedded }`, `POST /smart/setup`, `POST /smart/cancel`.
- **Index**: `smart-index.json` in the data folder of the app (prompts and
  the start of answers, up to 700 characters, int8 vectors, active minutes).
  Like the word index, it reads only new lines. The app reads sessions for
  times and words immediately. After set-up, it makes embeddings in the
  background, newest sessions first, with at most half of the cores (at
  most 4 threads). Search uses the embeddings that are done. If the model
  changes, the app makes all embeddings again.
- **Development**: `npm run fetch-model` puts the model in `models/`
  (git-ignored) for the tests. The app always uses its data folder, so you
  can try set-up from `npm start`. The app package has only the three
  onnxruntime-web files that it loads (about 15 MB) and never `models/`.

The port, data folder, local projects, server URL and Google client are in
`CONFIG` at the top of `main.js`.

## Agents

[`lib/agents.js`](lib/agents.js) has one adapter for each coding agent.
Everything that reads session files (the session list, the viewer, exact
search, the word index and smart search) goes through it, so a new agent is
one new adapter.

| Agent | Model vendor | Local folder | Line format |
|---|---|---|---|
| `claude-code` | Anthropic | `~/.claude/projects` | Claude Code transcript; chat-logger lines (synced) |
| `codex` | OpenAI | `~/.codex` (`sessions/`, `archived_sessions/`) | Codex rollout: `session_meta`, `turn_context`, `response_item`, `event_msg` |
| `antigravity` | Google | `~/.gemini/antigravity` (`brain/<id>/…`) | Antigravity steps: `USER_INPUT`, `PLANNER_RESPONSE`, ... |
| `claude-chat` | Anthropic | Scry's copy of the Claude app's cache (see **claude-chat-local**) | A `claude-chat` line (uuid, name, model, project), then canonical messages |
| `claude.ai`, `chatgpt`, `gemini` | Anthropic, OpenAI, Google | none: synced from the [Chrome extension](chrome-extension/README.md) | chat-logger lines with `source` and `web_url`; read by the `claude-code` adapter, which gives them their site as origin |

An adapter knows:

- **Layout**: which files under its folder are sessions, and the session id
  of each file (the file name for Claude Code, the UUID at the end of the
  rollout file for Codex, the `brain/` folder for Antigravity). Other files
  (Codex's `history.jsonl`, Antigravity's copies of the transcript in
  `chunks/`) are not listed, indexed or searched.
- **Format**: whether a line is in its format (`sniff`), and how to convert
  it to a canonical message, which has the shape of a Claude Code
  transcript line (`{type: user|assistant, timestamp, message: {content:
  [text | thinking | tool_use | tool_result]}}`). The synced folder
  (`~/.jsonl-sessions`) is not tied to one agent: the agent of each file
  comes from its first lines. Thus lines of any agent can be synced.
- **Origin**: where a session came from, from its first 256 KB:

  | Field | Values | Claude Code | Codex | Antigravity |
  |---|---|---|---|---|
  | `agent` | `claude-code`, `codex`, `antigravity` | | | |
  | `provider` | `anthropic`, `openai`, `google` (or another `model_provider` id) | from the model | from the model, else `session_meta.model_provider` | from the model |
  | `client` | `cli`, `desktop`, `ide`, `web`, `sdk`, `ci` | `entrypoint` (`CLAUDE_CODE_ENTRYPOINT`: `cli`, `claude-vscode`, `claude-desktop`, `sdk-ts`, ...); `web` for cloud sessions | `session_meta.originator` (`codex_cli_rs`, `codex_vscode`, `Codex Desktop`, `codex_exec`), else `.source` | `desktop` |
  | `environment` | `local`, `remote` | `remote` for a claude.ai/code session (a `session_01...` id, `remote_session_id`, or `remote: true`); `local` in a local project or with an `entrypoint` | `local` in a local project | `local` in a local project |
  | `model` | the model id | `message.model` | `turn_context.model` | `model` of a step |

  `version` (the agent's version) and `entrypoint` (the raw value of the
  client) are also returned. A value that is not known is `null`.

To add an agent, add an adapter to `ADAPTERS` (layout, `sniff`, `normalize`,
`describe`, and optionally `title`, `remote` and `cwd` for the session title
and git repo) and its folder to `defaultLocalProjects`. Then add its avatar
and label to `AGENTS` in `public/app.html`.

Only Claude Code sessions sync through the scry server today (with the
plugin). Codex and Antigravity sessions are read from the folders on the
Mac, and Claude chats from the Claude app's cache on the Mac.

The Claude app's cache is read with no dependencies: a LevelDB reader
([`lib/leveldb.js`](lib/leveldb.js): logs, tables, Snappy), Chromium's
IndexedDB value wrapping (compressed values, blob files) and a V8
deserializer ([`lib/v8-deserialize.js`](lib/v8-deserialize.js)) that does
not depend on the V8 version of Scry. It does not rely on the names of the
app's object stores: it finds arrays of messages (`sender` `human` or
`assistant`, as in the claude.ai API) anywhere in the decoded values, and
merges copies of a conversation by its uuid and its message uuids.

## Plugin

[`claude-chat-logger/`](claude-chat-logger/) is the Claude Code plugin that
sends sessions to `/ingest`. `GET /plugin` on the server sends it as a
tar.gz. The setup scripts of cloud environments install it from there (see
the [plugin README](claude-chat-logger/README.md)). No sign-in is necessary
for `/plugin`, because setup scripts cannot read secrets, and the file
contains only the plugin code.

## Mac app updates

The server decides which app versions can run. It uses two versions. Admins
see both on the web account page, under **Mac app versions**.

- **Minimum**: an app below it must update. The app shows a full-screen
  *Update required* screen with a download button, and stops sync. The
  server sends `426` and the reason for each request that has the app
  version (`X-Scry-App-Version`). Thus the update is required also if the app
  does not show the screen. After the update, the sessions on the Mac are
  still there. **Set it in LaunchDarkly**: the string flag
  `scry-mac-min-version` (for example `1.0.40`; empty, or not a version,
  means no minimum). The server uses one context, kind `service`, key
  `scry-server`. LaunchDarkly sends flag changes to the server immediately,
  so a change applies in seconds. If LaunchDarkly is not available, or the
  flag does not exist, there is no minimum. Thus an outage never blocks an
  app. (The server always requires at least 1.1.0, see above.)
- **Latest**: an app below it shows a banner with the update and the notes.
  **Later** hides the banner until a newer version is available. **The build
  workflow sets it**: each **Build macOS app** run uploads `latest.json` to
  the `mac-latest` release after the DMGs. The server reads it every 30
  seconds, and keeps the last good value if it cannot read it.

The app checks `GET /mac/version?version=<its version>` at launch, every
30 seconds (`updateCheckIntervalMs` in `lib/config.js`), and immediately
after a `426`. If you lower the minimum again, a blocked app starts again at
its next check (**Check again**). Browsers and the plugin do not send a
version, and the server never refuses them.

Versions are the `package.json` version of the app (major.minor.patch). Each
build gets a new version: the `version` input of the workflow, or, if it is
empty, `<major>.<minor>.<run number>` from `package.json`. (Change major or
minor there by hand when necessary.) The workflow refuses a version that is
not above the published version. To release: run **Build macOS app** (with
notes if you want), and the latest version changes. Increase
`scry-mac-min-version` in LaunchDarkly only when older apps must stop.
"Update" opens the DMG download for the architecture of the Mac
(`SCRY_MAC_DOWNLOAD_ARM64`/`_X64`, by default the `mac-latest` release).
The user installs the DMG to replace the app in Applications.

### Hot updates (no DMG)

Most releases change only the app's JavaScript and HTML, so the app updates
that in place without a reinstall (and without an Apple Developer ID):

- Scry.app is the *shell*: Electron, the loader (`main.js`) and a copy of the
  app's code (`app.js`, `lib/` and `public/`). The build
  workflow also publishes that code as `scry-bundle.tar.gz`, signed with
  ed25519, and puts its manifest in `latest.json` (`bundle`); the server
  passes it on in `/mac/version`.
- When a newer version is on offer, the app checks the bundle's signature
  against the public key built into the shell, downloads it, checks its size
  and sha256, and unpacks it to `<userData>/bundles/<version>/`
  (`~/Library/Application Support/Scry/bundles`). The banner says
  *Restart to update*. If you don't restart, it installs the next time Scry
  starts. A required update restarts by itself.
- At launch the loader runs the newest installed bundle that verifies, is
  newer than the shell and is compatible, and otherwise the shell's own code.
  A bundle that throws while loading, or does not start cleanly twice in a
  row, is marked bad and skipped. `SCRY_NO_BUNDLES=1` always runs the
  shell's code. About Scry shows *Installed app* and the code update running
  on it.
- A bundle is compatible when it has the same Electron major version and the
  same `package.json` `dependencies` as the shell. It carries no `node_modules`: the
  loader links `<bundle>/node_modules` to the shell's at each launch. Anything else needs the
  DMG, which the app then offers as before: an Electron upgrade, a new npm
  dependency or native module, or a change to `main.js`, `Info.plist` or the
  icon.

One-time setup: make the signing key and store it as a repository secret.
Without it the workflow builds as before, with no hot updates.

```bash
openssl genpkey -algorithm ed25519 -out scry-bundle-key.pem
```

```bash
gh secret set SCRY_BUNDLE_SIGNING_KEY < scry-bundle-key.pem
```

Keep the key file safe and private. Apps only accept bundles signed with the
key they were built with, so everyone needs one DMG built with the key before
hot updates reach them, and again if the key ever changes.

## Deployment

The `Dockerfile` builds the Go server into a static binary on distroless
(about 7 MB; about 10 MB of memory when idle), with `public/` and
`claude-chat-logger/`. The database and the spool are in the `/data`
volume. `.github/workflows/docker.yaml` runs the Go tests and the app tests,
then pushes `teltrix/scry:latest` and `:<sha>` for each push to `master`.
`deploy/hetzner.yaml` runs it on Kubernetes behind Traefik at
`https://usescry.com`. Its header lists the keys of the `scry-env` secret
and the order in which to apply the other manifests:

- `deploy/scry-ingress.yaml`: TLS for `usescry.com` and `www.usescry.com`.
  `www` redirects to `usescry.com`, because Google sign-in and the session
  cookie need one origin.
- `deploy/cluster-issuer.yaml`: Let's Encrypt with cert-manager.
- `deploy/backup-gcs.yaml`: the database backup.

Setup:

1. Google Cloud Console: an OAuth client of type *Web application* with
   `https://usescry.com` as an authorized JavaScript origin
   (`SCRY_GOOGLE_CLIENT_ID`), and one of type *Desktop app*
   (`SCRY_GOOGLE_DESKTOP_CLIENT_ID`, and the repository secrets for the Mac
   build). Enable the Google Drive API, and add the `drive.appdata` scope to
   the consent screen.
2. Stripe: a product "Scry storage" with a recurring monthly price of $10
   for each unit (`STRIPE_PRICE_GB`), a webhook to `/billing/webhook` with
   the events above, and the Billing Portal (cancellation, payment methods,
   invoices; the webhook also gets quantity changes from the portal).

## Run it all locally

The local server of the Mac app uses port 9998, so run the scry server on a
different port (8080 here). Google sign-in needs real OAuth clients, also
locally (step 1, one time).

1. **Google Cloud Console** (any project): enable the **Google Drive API**.
   On the OAuth consent screen, add the `drive.appdata` scope, and add
   yourself as a test user. Make two OAuth clients:
   - *Web application*, authorized JavaScript origin `http://localhost:8080`
     (use `localhost`, not `127.0.0.1`);
   - *Desktop app* (its loopback redirect needs no setup).

2. **Server**, from the repository root:

   ```bash
   (cd server && go build -o ../scry-server .)
   SCRY_DATA_DIR=$PWD/.dev-data PORT=8080 \
   SCRY_GOOGLE_CLIENT_ID=<web client id> \
   SCRY_GOOGLE_DESKTOP_CLIENT_ID=<desktop client id> \
   SCRY_ADMIN_EMAILS=<your gmail> \
   ./scry-server
   ```

   (`cd server && go run .` also works: it finds `../public` and
   `../claude-chat-logger`.) To see the update screens without LaunchDarkly,
   add `SCRY_MAC_MIN_VERSION=` / `SCRY_MAC_LATEST_VERSION=`, and set
   `SCRY_APP_VERSION` on the app (a checkout sends `dev`). Open
   `http://localhost:8080/app` and sign in. You make projects and tokens in
   the app (step 3).

3. **Mac app**, in development (quit an installed Scry first: only one copy
   of the app runs at a time). After you sign in, **New project** makes a project. Copy
   its token.

   ```bash
   npm install
   SCRY_SERVER_URL=http://localhost:8080 \
   SCRY_GOOGLE_DESKTOP_CLIENT_ID=<desktop client id> \
   SCRY_GOOGLE_DESKTOP_CLIENT_SECRET=<desktop client secret> \
   npm start
   ```

   Or as a real app bundle: write `build-info.json` (git-ignored) with
   `{"serverUrl":"http://localhost:8080","googleClientId":"...","googleClientSecret":"..."}`,
   then run `npx electron-builder --mac --dir` and open
   `dist/mac-arm64/Scry.app` (`dist/mac/Scry.app` on Intel).
   `npm run dist:mac` builds the DMGs.

4. **Send sessions**: set up Claude Code with the plugin from
   `http://localhost:8080/plugin` and `SCRY_INGEST_URL=http://localhost:8080/ingest`,
   `SCRY_PROJECT` and `SCRY_INGEST_TOKEN`. The server accepts only encrypted
   lines, so use the plugin; `curl` with plain text gets `400`.

If sign-in in the app fails, the dialog shows the step and the reason, for
example `scry server: could not reach localhost:8080 (ECONNREFUSED ::1:8080)`.
Make sure that the server runs and that `SCRY_SERVER_URL` is correct
(`curl http://localhost:8080/healthz`). `Google sign-in: ...` means the app
could not get to the Google token endpoint (a proxy or VPN). A `401` that
says the credential "is for another app" means the server's
`SCRY_GOOGLE_DESKTOP_CLIENT_ID` is not the client id of the app. To see the
data: `sqlite3 .dev-data/scry.db 'select email, ingested_bytes from users'`.

What to check:

- The session shows in the app in a few seconds, and search finds it.
- `.dev-data/spool/g_*/` is empty again (deleted after sync), and the web
  page shows 0 KB on the server.
- Quit the app, send more, and the app syncs at the next launch.
- In the account dialog, click **Back up now**. Delete a file in
  `~/.jsonl-sessions/`, then click **Restore**. Your backup shows in
  drive.google.com → Settings → Manage apps → Scry (hidden app data).
- Limits: start the server with `SCRY_FREE_MB=1` and send more than 1 MB to
  get `402`, or with `SCRY_SPOOL_MB=1` while the app is closed to get `507`.

Billing, with Stripe in test mode: make the price with
`stripe prices create --unit-amount 1000 --currency usd -d "recurring[interval]=month" -d "product_data[name]=Scry storage"`.
Turn on the customer portal in the test dashboard (Settings → Billing →
Customer portal). Run `stripe listen --forward-to localhost:8080/billing/webhook`,
and start the server with `STRIPE_SECRET_KEY=sk_test_...`,
`STRIPE_PRICE_GB=price_...` and the `whsec_...` that `stripe listen` shows.
Pay with the card `4242 4242 4242 4242`.

## Test

```bash
(cd server && go test -race ./...)
npm test
```

- `server/server_test.go`: sign-in (bad signatures, audiences, expiry,
  issuers), projects and tokens for each user, ingest, the spool, long poll,
  acks that delete data, the 402 and 507 limits, the storage subscription
  (Checkout, quantity changes, webhooks out of order and repeated, past_due,
  cancellation), admin routes, the database backup, and a restart.
- `server/e2e_test.go`: end-to-end encryption on the server (keys, escrow,
  envelopes, tokens).
- `server/blog_test.go`: the blog, from the real `public/` folder.
- `test/e2e.js`: [`lib/e2e.js`](lib/e2e.js): lines, recovery codes and the
  encrypted backup format.
- `test/smoke.js`: the local server of the app: projects, sessions, search,
  archive and project delete.
- `test/index.js`: the search index (incremental updates, files that get
  shorter, long words, and a random check that it never misses a match).
- `test/smart.js`: smart search: the query parser, and ranking by topic and
  time. With the model (`npm run fetch-model`), it also checks matches by
  meaning.
- `test/cloud.js`: end to end, with the Go server built and running: Google
  sign-in through a fake OAuth endpoint (PKCE checked), project creation,
  ingest, background sync and delete on the server, local search, Drive
  backup and restore with a fake Drive, restart, sign-out. Skipped without
  Go.
- `test/extension.js`: the Chrome extension: its encryption decrypts with
  `lib/e2e.js`. With Playwright, it also loads the extension in Chromium on
  fixture pages of claude.ai, ChatGPT and Gemini and checks what a local
  ingest server gets. See [`chrome-extension/`](chrome-extension/README.md).
