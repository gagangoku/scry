# scry

Scry records Claude Code sessions and makes them searchable on your Mac.

```
Claude Code ──POST /ingest──▶ scry server ──sync──▶ Scry for Mac ──backup──▶ your Google Drive
 (plugin)                    (Go, holds only      (local files,
                              unsynced data)       index, search)
```

- **The server** ([`server/`](server/), Go, no dependencies) signs people in
  with Google, issues per-project ingest tokens, meters storage, takes
  payments, and holds each user's new session lines only until their Mac has
  them (at most 50 MB per user), then deletes them. It has no search and no
  session views.
- **The Mac app** (Electron) signs in with the same Google account, syncs
  continuously in the background into `~/.jsonl-sessions/`, indexes what
  arrives, and is where sessions are read and searched. It backs up to the
  user's own Google Drive on a schedule, like WhatsApp.
- **The plugin** ([`claude-chat-logger/`](claude-chat-logger/)) sends each
  prompt and turn from Claude Code to the server, encrypted.

Everything is **end-to-end encrypted** (below): the server stores and
forwards ciphertext only, and neither it nor its admins can read a session.

## End-to-end encryption

The scheme is in [`lib/e2e.js`](lib/e2e.js) (Mac app; the plugin's copy is in
[`register.ts`](claude-chat-logger/hooks/register.ts), the server's checks in
[`server/crypto.go`](server/crypto.go)).

- **Account key.** On the first sign-in, the Mac app makes a P-256 key pair
  and a **recovery code** (160 random bits, shown as
  `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`). It uploads the public key and
  the *escrow*: the private key encrypted (AES-256-GCM, key from HKDF of
  the code) with the recovery code. The server cannot open the escrow. The
  private key is kept on the Mac in `e2e-keys.json` (in
  `~/Library/Application Support/Scry/`, encrypted with the Keychain), per
  account, so it survives signing out and in, and app updates.
- **Tokens carry the public key**: `scry_<secret>.<public key>`. The plugin
  sends only the secret as `Authorization: Bearer` (the server keeps its
  SHA-256) and encrypts to the public key. The app checks that every token
  the server issues carries the account's own key, so a server cannot slip
  in a key of its own.
- **Every line is encrypted before it leaves Claude Code**: a fresh P-256
  key per line, ECDH with the account key, HKDF-SHA256, AES-256-GCM, with the
  project and session as associated data (a line moved to another session
  does not decrypt). The envelope is `{"v":1,"kid","epk","iv","ct"}`.
  `/ingest` refuses plaintext (`400`) and lines for a key the account no
  longer uses (`409`).
- **The Mac decrypts as it syncs**, so `~/.jsonl-sessions/` stays plaintext
  on the Mac and search works as before. Without the key, the app syncs
  nothing (and acks nothing): sessions wait, encrypted, on the server.
- **Drive backups are encrypted** with the account key (1 MiB authenticated
  chunks; truncation or tampering fails) and carry the escrow, so the backup
  plus the recovery code is everything needed.
- **What the server can see**: the account (Google id, email, name),
  project names, session ids, the number and size of lines, and when they
  arrived; that is what metering and `/analytics` use. Sizes are metered as
  the plaintext's size (the envelope's ciphertext minus the 16-byte tag), so
  encryption costs the user nothing.
- **Not covered**: the plugin's local `~/.claude/chat-log.jsonl` in the
  Claude environment, and the session files on the Mac, are plaintext (the
  user's own machines). A malicious app or plugin *build* could exfiltrate;
  that is the trust anyone places in the software they install.

### Keeping the recovery code in Google Drive (opt-in)

When the code is shown, **Also keep it in my Google Drive** (off by
default; later, **Account → Keep in Google Drive…**, which asks for the
code) saves it as `scry-recovery-code.json` in the same hidden app folder as
the backup. A new Mac then unlocks by signing in alone: it finds the code,
opens the escrow, and restores the backup. New recovery codes and starting
over update the Drive copy; **Remove from Google Drive** deletes it. A copy
for a key the account no longer uses is ignored.

The trade: the scry server still cannot read anything (it never has Drive
access), but anyone who gets into the user's Google account can, since the
backup and the code are then side by side. Without it, a stolen Google
account gets only an encrypted backup.

### Recovering after the app (or the Mac) is gone

What the user needs: **the same Google account** and **the recovery code**
(or only the Google account, with the code kept in Drive: sign in and the
app unlocks and restores by itself).

1. Install Scry (the DMG from usescry.com) and **Sign in** with the same
   Google account.
2. The app finds the account's key on the server but not on this Mac and
   asks for the **recovery code**. Enter it (case, spaces and dashes do not
   matter; `O`/`0` and `I`/`L`/`1` are interchangeable).
3. Done: the app unlocks the key, **restores the Google Drive backup**
   (merging, nothing local is overwritten with older data), and syncs the
   sessions that waited on the server meanwhile. Project tokens keep
   working: the Claude environments need no change.

Notes:

- Moving `Scry.app` to the Trash does not remove
  `~/Library/Application Support/Scry/`, so reinstalling on the same Mac
  usually finds the key and needs no code at all.
- Any Mac still signed in can show a new code: **Account → New recovery
  code** (the old code stops working; the key, tokens and data stay).
- **Recovery code lost and no Mac with the key left**: nothing encrypted can
  be read again, by the user or by scry. **I lost it → Start over** makes a
  new key (and code); the old Drive backup and anything waiting on the
  server stay unreadable (lines that fail to decrypt are kept in
  `~/.jsonl-sessions/.undecryptable/`), and every project needs a new token
  in its Claude environments. A backup made before starting over still opens
  with the old code if it turns up (Restore asks for it).

### Rolling it out

The server refuses apps below **1.1.0** (`e2eMinAppVersion`; whatever
LaunchDarkly says), since older apps cannot decrypt, and refuses plaintext
ingest. So, in order:

1. Build and publish the Mac app (1.1.x) with **Build macOS app**.
2. Deploy the server. Older apps show *Update required*.
3. Users update, sign in (the app sets up the key and shows the recovery
   code), and replace each project's token (**Token** → new token) in their
   Claude environments; the new plugin (from `/plugin`, re-run the setup
   script) encrypts. Old tokens get `409` until replaced; old plugins get
   `400`. Lines already in the spool from before stay readable (plaintext
   lines are written as they are), and the first new backup replaces the old
   plaintext one in Drive.

## Pricing

| | |
|---|---|
| First 20 MB of synced sessions | Free |
| Beyond that | $10 per GB per month |

What is metered is every session line accepted by the server, counted when it
arrives (it then lives on the Mac and in the Drive backup, not on the
server); the total only grows, like an archive. A user's allowance is the free
20 MB, plus the GB of their subscription while it is `active`, `trialing` or
`past_due` (Stripe retrying the card), plus any storage an admin granted. At
the limit, `/ingest` answers `402` and writes nothing; the plugin keeps the
lines queued and they go through once storage is added. If a subscription
ends, nothing synced is lost (it is on the Mac), but new sessions are refused
past the free allowance.

The subscription is one Stripe subscription per user on a recurring
`STRIPE_PRICE_GB` ($10 per unit per month), with the quantity as the number of
GB. The first subscription goes through Stripe Checkout; changing the GB, from
the app or the web account page, updates it in place with proration; it
cannot go below what is already synced. Cancelling, cards and invoices are in
the Stripe Billing Portal. `SCRY_FREE_MB` (20), `SCRY_SPOOL_MB` (50) and
`SCRY_PRICE_PER_GB_MONTH_USD` (10, what the UI shows; Stripe charges the price)
set the numbers.

## Server

```bash
cd server && go run .   # or see "Run it all locally" below
```

Configured by environment:

| Variable | |
|---|---|
| `SCRY_GOOGLE_CLIENT_ID` | OAuth client (*Web application*) of the `/app` page. Required. |
| `SCRY_GOOGLE_DESKTOP_CLIENT_ID` | OAuth client (*Desktop app*) of the Mac app; its ID tokens are accepted too. |
| `SCRY_ADMIN_EMAILS` | `,`-separated Google emails: unmetered, see every user's usage, can add storage by hand. |
| `SCRY_PUBLIC_URL` | e.g. `https://usescry.com`: Secure cookies, Stripe return URLs. |
| `SCRY_DATA_DIR` | `scry.db` and the spool (`/data`). |
| `SCRY_PUBLIC_DIR`, `SCRY_PLUGIN_DIR` | `public/` and `claude-chat-logger/` (set in the Docker image). |
| `LAUNCHDARKLY_SDK_KEY` | Server-side SDK key; the minimum Mac app version is the string flag `scry-mac-min-version`. |
| `SCRY_MAC_LATEST_URL` | `latest.json` of the newest Mac build (default: the `mac-latest` release, written by the build workflow). |
| `SCRY_MAC_MIN_VERSION`, `SCRY_MAC_LATEST_VERSION` | Overrides of both, for local development (no LaunchDarkly or release needed). |
| `STRIPE_SECRET_KEY`, `STRIPE_PRICE_GB`, `STRIPE_WEBHOOK_SECRET` | Payments. `STRIPE_PRICE_GB` is a recurring monthly $10 price (per unit = per GB); the webhook is `<public url>/billing/webhook` with `checkout.session.completed` and `customer.subscription.created`, `.updated` and `.deleted`. |
| `PORT`, `HOST` | `9999`; no `HOST` listens on every interface, IPv4 and IPv6 |

### Where data lives

Users, projects, subscriptions and sign-in sessions are in SQLite,
`<SCRY_DATA_DIR>/scry.db` (WAL mode, `synchronous=FULL`; the pure-Go
`modernc.org/sqlite`, so the binary stays static). Tables:

- `users`: id (`g_<Google id>`), email, name, picture, sign-up and last
  sign-in times, metered `ingested_bytes`, admin `granted_bytes`, the Stripe
  customer id and the subscription (`sub_id`, `sub_gb`, `sub_status`,
  `sub_period_end`, `sub_cancel_at_end`), and sync bookkeeping.
- `projects`: per user, with the SHA-256 of the ingest token.
- `sessions`: the SHA-256 of each browser cookie and Mac device token, its
  user, expiry and device name.
- `user_keys`: per user, the end-to-end encryption public key, its id, and
  the escrow (the private key locked with the recovery code, unreadable to
  the server).

The server keeps all rows in memory too and writes through on every change;
usage counters (ingested bytes, last sync) are written in batches every 2
seconds and on shutdown. No token is stored in the clear, and no payment
details at all: cards, invoices and payments are in Stripe. Session data is
never in the database: it is the spool, `<SCRY_DATA_DIR>/spool/<user>/`.
A `state.json` from earlier versions is imported on first start and renamed
`state.json.imported`.

`scry-server backup <scry.db> <copy.db>` writes a consistent copy of the live
database (`VACUUM INTO`, then an integrity check). In Kubernetes the
`scry-db-backup` CronJob runs it every 6 hours and uploads the copy to Google
Cloud Storage (`deploy/backup-gcs.yaml`); the header of
`deploy/hetzner.yaml` has the bucket, service account and restore steps.

### Routes

- `GET /` landing page, `GET /app` account page (sign-in, storage and buying
  it, projects and tokens, sync status, admin users), `GET /plugin`,
  `GET /healthz`, `GET /version`, favicons: public.
- `GET /blog` lists the posts, `GET /blog/<slug>` renders
  `public/blog/<slug>.md` (front matter `title`, `description`, `date`) into
  `public/blog/layout.html`, and `GET /blog/img/<name>` serves its images
  from `public/blog/img/`. To add a post, add a markdown file: no code changes.
- `GET /auth/config`; `POST /auth/google {credential, device?}`: verifies a
  Google ID token (RS256 against Google's keys, audience, issuer, expiry,
  verified email). A browser gets a 30-day `HttpOnly` `SameSite=Lax` cookie;
  with `device` (the Mac app) the answer carries a one-year device token for
  `Authorization: Bearer scryd_...`. `POST /auth/logout`.
- `GET /me`: usage, allowance, subscription, bytes waiting on the server,
  last sync.
- `GET /projects`: the user's projects. `POST /projects {name}` and
  `POST /projects/token {name}` create a project and rotate its token, **from
  the Mac app only** (its device token; a browser gets `403`), once the
  account has a key (`409` before). Projects are per user (two users can
  both have `work`); a token (`scry_<secret>.<public key>`) is shown once.
- `POST /projects/delete {name}` (also Mac app only) deletes a project: its
  token stops working at once, its lines still waiting in the spool are
  dropped (so they never reach the Mac), and its analytics go. Metered usage
  is not refunded.
- `GET /keys`: the account's public key, key id and escrow (`404` before
  one is set up). `PUT /keys {pub, escrow, replace?}`, Mac app only: sets
  it up, or stores a new escrow (new recovery code) for the same key; a
  different key needs `replace: true` (`409` otherwise).
- `GET /analytics[?days=30]`: per project, sessions, sessions active in the
  last 7 days, lines, bytes and last activity, and per-day lines and bytes.
  The web account page shows them as tiles, a 30-day chart and a table.
  Only session ids and counts are kept (`project_sessions`, `usage_daily`),
  never session content.
- `POST /ingest` with `Authorization: Bearer <project token>` (the secret
  before the dot is enough): JSONL lines, each an encrypted envelope for the
  account's key (`400` for plaintext, `409` for another key). The project
  (`X-Project`) must be the token's (400/403); the session is
  `X-Session-Id`, else `default`. All or nothing; `402` over the allowance,
  `507` when 50 MB are already waiting for the user's Mac.
- Sync, for the Mac app: `POST /sync/pull?wait=25` seals what has arrived and
  lists waiting segments, holding the request until something arrives (long
  poll); `GET /sync/segment?id=` returns one as JSONL records
  `{"project","session","line"}` (`line` is the envelope as sent);
  `POST /sync/ack {ids}` deletes them from the server.
- `POST /billing/storage {gb}`: without a subscription, answers `{url}` of
  Stripe Checkout; with one, changes its quantity (prorated) and answers
  `/me`. `POST /billing/portal` → `{url}` of the Billing Portal.
  `POST /billing/webhook` mirrors the subscription onto the user: events are
  applied as absolute state, and one older than what the user already has is
  ignored (Stripe does not guarantee order).
- `GET /admin/users`, `POST /admin/users/credit {email, gb}` (admins: grant
  storage that does not expire, e.g. comps).
- `GET /mac/version[?version=]` (public): the Mac app update policy (see
  below); app requests below the minimum get `426`.

POST routes that use the cookie only accept `application/json`, so a
cross-site form cannot drive them.

## Mac app

```bash
npm install
npm start
```

A checkout run this way reports its version to the scry server as `dev`
(there is no `build-info.json`), so the server's minimum app version does
not block it and no update is offered: its code is what is checked out,
not an old release. Set `SCRY_APP_VERSION=1.0.0` (any version) to report
that version instead, e.g. to try the update screens.

The window is a browser on the app's own local server
(`http://127.0.0.1:9999/app`, localhost only), which serves the sessions
viewer over `~/.jsonl-sessions/` and `~/.claude/projects/`.

- **Sign in** (header, **Sign in to sync**): Google OAuth for installed apps
  in the system browser, with a loopback redirect and PKCE
  ([`lib/google-oauth.js`](lib/google-oauth.js)). One consent covers the scry
  server (the ID token is exchanged for a device token) and Drive (scope
  `drive.appdata`: only the app's own hidden folder). The device token and the
  Google refresh token are encrypted with Electron `safeStorage` (Keychain) in
  `~/Library/Application Support/Scry/account.json`. After sign-in the app
  registers itself to open at login, hidden, so it keeps syncing.
- **Sync** ([`lib/sync.js`](lib/sync.js)): a loop long-polls `/sync/pull`,
  downloads each segment, decrypts and appends its lines to
  `~/.jsonl-sessions/<project>/<session>.jsonl` (fsynced), records the segment
  as applied, then acks it so the server deletes it. A segment applied but not
  acked (the app quit in between) is skipped by id when it comes again, so
  lines are never doubled. Errors back off from 5 s to 5 minutes. It keeps
  running with the window closed (the app stays in the Dock).
- **Search index** ([`lib/index.js`](lib/index.js)): which files contain which
  words, kept in `search-index.json`. Updates are incremental (only bytes
  appended since the last update are read), run after each sync, every minute
  for `~/.claude/projects`, and before each search. Search stays a
  substring match over lines; the index only narrows the files, and never
  drops a file that could match.
- **Google Drive backup** ([`lib/backup.js`](lib/backup.js)): daily by
  default (or weekly, or off), checked hourly, skipped when nothing changed.
  It uploads one `scry-backup.tar.gz`, encrypted with the account key, of
  all session files to the Drive `appDataFolder` (resumable upload, streamed
  from disk), replacing the last one. **Restore** downloads it and merges: a session comes back when it is
  missing locally or the local copy is shorter.
- **Account** (the chip in the header): storage used, subscribing (opens
  Stripe Checkout in the browser) or changing the GB, the Billing Portal, sync state and what is waiting on the
  server, backup status and schedule, sign out. **New project** and **Token**
  create and rotate tokens on the server when signed in.
- **Menu** (top right): **Analytics** (on this Mac: sessions, activity,
  projects and size on disk; synced to the account: per-project totals and a
  30-day chart, from the server's `/analytics`), **Appearance** (System,
  Light or Dark; remembered, and the native window follows), and **About
  Scry** (version, build, commit, build time, platform, server, account,
  sessions folder, update status and **Check for updates**).
- **Auto refresh** every 5 seconds while the window is visible: the session
  list (re-rendered only when it changed), new lines of the open session
  (appended in place; the view follows them only if you were at the bottom),
  and the account. The refresh icon in the header spins while it works and
  is still otherwise (red, with the reason on hover, when it cannot
  refresh); click it to refresh now. Projects refresh every 30 seconds.
- Signed out, the app still works on local data. Creating a project or
  generating a token asks you to sign in first: both live on the scry
  server, and the token dialog shows `SCRY_INGEST_URL=https://usescry.com/ingest`,
  since Claude sessions in the cloud cannot reach the Mac's
  `127.0.0.1:9999`.

- **Logs**: the app writes everything it logs (startup, sign-in, sync,
  backups, updates) to `~/Library/Logs/Scry/scry.log` (rotated to
  `scry.log.1` at 5 MB). About Scry shows the path, with Show in Finder.

### Building the DMG

The landing page's download buttons link to
[`Scry-mac-arm64.dmg`](https://github.com/gagangoku/scry/releases/download/mac-latest/Scry-mac-arm64.dmg)
(Apple Silicon) and
[`Scry-mac-x64.dmg`](https://github.com/gagangoku/scry/releases/download/mac-latest/Scry-mac-x64.dmg)
(Intel). [`.github/workflows/mac-app.yaml`](.github/workflows/mac-app.yaml)
builds them on a macOS runner with `npm run dist:mac` (electron-builder) and
replaces the DMGs on the `mac-latest` release. It runs only when triggered by
hand: Actions → **Build macOS app** → **Run workflow**.

To keep the download small, each DMG holds one architecture (a universal build
ships Electron twice), only Electron's English locale, and is LZFSE-compressed
(`ULFO`). The app's version and build (workflow run number, commit, build time)
show in the header of the UI, in **Scry → About Scry**, and at `GET /version`.

It does not install itself:

1. Open the DMG and drag **Scry** into **Applications**.
2. The app is ad-hoc signed but not notarized, so Gatekeeper blocks the first
   launch. Open it once, click **Done**, then in **System Settings → Privacy &
   Security** click **Open Anyway** next to Scry and confirm. Or clear the
   quarantine flag and open it normally:

   ```bash
   xattr -dr com.apple.quarantine /Applications/Scry.app
   ```

3. Click **Sign in to sync** and sign in with Google.

The workflow stamps `build-info.json` with the Google OAuth client the app
signs in with, from the `GOOGLE_DESKTOP_CLIENT_ID` and
`GOOGLE_DESKTOP_CLIENT_SECRET` repository secrets (a *Desktop app* client; its
secret is not confidential, it ships in the app). Without them the app works
locally but cannot sign in.

Notarizing (so step 2 goes away) needs an Apple Developer ID certificate and
electron-builder's `CSC_LINK`/`APPLE_ID` secrets in the workflow, in place of
`mac.identity: "-"`. The app is packaged without asar because `/plugin` runs
`tar` on `claude-chat-logger/`, which must be a real directory.

### Viewer

- **Project menu** in the header: one project, or **All projects**. It scopes
  both the session list and search.
- **claude-code-local**: a read-only project over the
  Claude Code transcripts in `~/.claude/projects/` on this machine. Its
  sessions are `~/.claude/projects/<folder>/<id>.jsonl` (subagent transcripts
  deeper down are searchable but not listed). It has no token, and nothing is
  ingested into it.
- **Sessions** sidebar: every session with its name (first prompt, else id),
  id, created time (first line's `ts`) and last-updated time, newest first,
  with a filter box. Refreshes every 20s.
- Clicking a session opens its full log as a chat: user prompts right-aligned,
  agent responses on the left with Markdown, collapsible thinking, tool calls
  and results, and a badge on aborted/errored turns. Understands both the
  chat-logger format and raw Claude Code transcript lines.
- Cloud (claude.ai/code) sessions get an **Open in Claude** button in the
  session header that opens the session's web chat,
  `https://claude.ai/code/session_01...`. A session counts as a cloud session
  when its id is a `session_01...` id (the chat-logger plugin's key in cloud
  sessions) or one of its first lines has a `remote_session_id`; `/sessions`
  and `/session` answer that link as `webUrl` (null otherwise). In the
  Electron app it opens in the default browser.
- Sessions show the **git repo** they work on, as `⎇ owner/repo @ branch`:
  in the sidebar, and in the session header as a link to the repo at that
  branch. For cloud sessions it comes from the chat-logger plugin's `repos`
  field (the session's repositories and working branch from claude.ai/code,
  else the working directory's `origin` remote); for `claude-code-local`
  transcripts, from the `origin` remote in the transcript's `cwd` and its
  `gitBranch`. `/sessions` and `/session` answer it as
  `repos: [{ name, url, branch? }]` (`[]` when unknown). Sessions logged before
  the plugin sent `repos` show none. The sidebar filter matches repo names and
  branches.
- **Archive** (session header): hides a session from the sidebar and from
  search, after a confirmation; nothing is deleted. **Archived** (top of the
  sidebar) lists archived sessions, where **Unarchive** brings one back.
  Marks are kept per Mac in `~/.jsonl-sessions/.scry/archived.json`; lines
  synced into an archived session keep it archived. Local API:
  `GET /sessions?archived=1`, `POST /sessions/archive {project, id, archived}`.
- **Delete** (header, with a project selected): deletes the project after
  you type its name to confirm. It is deleted on the scry server first (its
  ingest token stops working, pending lines are dropped), then its sessions
  on this Mac. Sessions in an older Drive backup come back if you restore it.
  Projects only on this Mac (from before the server) are deleted locally;
  `claude-code-local` cannot be deleted.
- **Search** (`/` to focus) has two modes, switched in the search box and
  remembered. Both cover every synced session and `~/.claude/projects/` with
  **All projects**, or only the chosen project; archived sessions are left
  out.
  - **Smart** (the default): describe the session in your own words, e.g.
    *"i was working on the login feature sometime last week, it was late at
    night"*. Results are sessions, best match first, each with when it was
    active and the passage that matched; clicking opens the session at it.
    The header shows what was understood (the topic, and times as chips).
    See **Smart search** below.
  - **Exact**: case-insensitive substring match over lines. A local word
    index (below) narrows which files are read. Clicking a hit opens the
    session scrolled to that line.

### Smart search

Runs entirely on the Mac, in the search index's process
([`lib/index-process.js`](lib/index-process.js)); nothing leaves the machine.

- **Understanding the query** ([`lib/nlq.js`](lib/nlq.js), rules, no model):
  dates (*today, yesterday, last night, 3 days ago, a couple of weeks ago,
  last/this week, the week before last, early last month, in march, dec 3,
  on tuesday, last weekend, recently, the other day, 2026-11-30*), times of
  day on the local clock (*late at night, around midnight, in the small
  hours, early morning, morning, around noon, afternoon, after work,
  evening, at night, around 3pm*), *on a weekend / weekday*, and filler (*i
  was working on, find the session where, sometime, i think*). What is
  left is the topic.
- **Matching the topic** ([`lib/semantic.js`](lib/semantic.js)): each
  session's prompts, the start of each answer and Claude Code's summaries are
  embedded with **bge-small-en-v1.5** (BAAI, 33M parameters, int8 ONNX, about
  34 MB), downloaded at set-up (below) ([`lib/embedder.js`](lib/embedder.js): BERT
  WordPiece in JavaScript, onnxruntime-web's WebAssembly build, one binary
  for Apple Silicon and Intel). Similar meanings score high without shared
  words (*payments* finds a Stripe Checkout session, *the app crashed* an
  unhandled exception). That is blended with a word match from the word
  index that counts synonyms from a list of coding vocabulary
  ([`lib/synonyms.js`](lib/synonyms.js): *auth/login/OAuth/sign-in*,
  *bug/error/regression*, *deploy/release/ship*, ...), weighted by how rare
  the word is. Subagent transcripts count for their session.
- **Matching the times**: a session fits by the minutes it was active.
  Times are soft: a session just outside *last week*, or at 9pm for *late at
  night*, ranks lower but still shows, as does the right topic at another
  time.
- **Set-up**: the app does not ship the model, to stay small. On first
  launch it offers to set smart search up (once; later from the header chip
  or **Menu → Smart search**): that downloads the model from Hugging Face
  into `~/Library/Application Support/Scry/models/` with Electron's
  `net.fetch` (Chromium's network stack, so the Mac's proxy settings, PAC
  files and certificate store apply)
  ([`lib/model-download.js`](lib/model-download.js): a pinned revision,
  each file SHA-256 checked, retried, `MODEL.json` written last), then reads
  every session in the background. Until then smart search matches words
  (with synonyms) and times, and says so. The choice is recorded
  (`models/smart-search.json`), so a download cut short by quitting resumes
  at the next launch; **Cancel download** forgets it.
- **Status**: a chip in the header while it is not ready: *Set up smart
  search*, *Downloading model 43%*, *Indexing 62%*, or *needs attention* (a
  failed download, with **Try again**); it goes away once ready. It opens the
  Smart search dialog: the two steps (download, read your sessions) with
  progress, which updates every second. The local API:
  `GET /smart/status` → `{ phase: off | downloading | indexing | ready | error,
  error, download: { received, total }, sessions, chunks, embedded }`,
  `POST /smart/setup`, `POST /smart/cancel`.
- **Index**: `smart-index.json` in the app's data folder (prompts and
  answer starts up to 700 characters, int8 vectors, active minutes),
  incremental like the word index. Sessions are read for times and words at
  once; embedding runs after set-up, newest first, on at most half the
  cores (4 threads), and search uses what is done. A change of model
  re-embeds.
- **Development**: `npm run fetch-model` puts the model in `models/`
  (git-ignored) for the tests; the app itself always uses its data folder,
  so set-up can be tried from `npm start`. The app packages only the three
  onnxruntime-web files it loads (about 15 MB) and never `models/`.

Port, data directory, local projects, the server URL and the Google client
are set in `CONFIG` at the top of `main.js`.

## Plugin

The server's `GET /plugin` answers a tar.gz of [`claude-chat-logger/`](claude-chat-logger/),
the Claude Code plugin that sends session transcripts to `/ingest`. Cloud
environment setup scripts install the plugin from this endpoint (see the
plugin's README); it is unauthenticated because setup scripts cannot read
secrets, and the tarball is just the plugin's code.

### Migrating pre-project data

Files ingested before projects existed sit directly in the data dir. The UI
still shows them under **(no project)**; to assign them a project, move them
into a subdirectory:

```bash
mkdir -p ~/.jsonl-sessions/work && mv ~/.jsonl-sessions/*.jsonl ~/.jsonl-sessions/work/
```

On `402` (storage full) and `507` (the Mac has not synced for a while) it
shows a toast and keeps the lines queued.

## Mac app updates

The server decides which app versions may run, from two versions (admins
see both on the web account page, under **Mac app versions**):

- **Minimum**: an app below it must update. It shows a full-screen *Update
  required* screen with a download button, stops syncing, and the server
  answers every request carrying its version (`X-Scry-App-Version`) with
  `426` and the reason, so it holds even if the screen is bypassed. Sessions
  already on the Mac stay readable once updated. **Set it in LaunchDarkly**:
  the string flag `scry-mac-min-version` (e.g. `1.0.40`; empty or not a
  version means no minimum). The server evaluates it with one context,
  kind `service`, key `scry-server`, and gets changes by LaunchDarkly's
  stream, so a change applies within seconds. If LaunchDarkly is unreachable
  or the flag is missing, there is no minimum: an outage never locks anyone
  out.
- **Latest**: an app below it shows a banner offering the update, with the
  notes; **Later** hides it until a newer version is out. **Set by the build
  workflow**: every **Build macOS app** run uploads `latest.json` to the
  `mac-latest` release after the DMGs, and the server reads it every 5
  minutes (keeping the last good one if it can't).

The app checks `GET /mac/version?version=<its version>` at launch and every
hour, and reacts at once to a `426`. Lowering the minimum again lets a
blocked app resume on its next check (**Check again**). Browsers and the
plugin send no version and are never refused.

Versions are the app's `package.json` version (major.minor.patch). Every
build gets a new one: the workflow's `version` input, or, left empty,
`<major>.<minor>.<run number>` from `package.json` (bump major or minor
there by hand when you want). The workflow refuses a version that is not
above the published one. To release: run **Build macOS app** (optionally
with notes), and the latest updates itself; raise `scry-mac-min-version` in
LaunchDarkly only when older apps must stop. "Update" opens the DMG download for the
Mac's architecture (`SCRY_MAC_DOWNLOAD_ARM64`/`_X64`, default the
`mac-latest` release); installing replaces the app in Applications.

### Hot updates (no DMG)

Most releases change only the app's JavaScript and HTML, so the app updates
that in place without a reinstall (and without an Apple Developer ID):

- Scry.app is the *shell*: Electron, the loader (`main.js`) and a copy of the
  app's code (`app.js`, `lib/`, `public/`, `claude-chat-logger/`). The build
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
(about 7 MB; idle memory around 10 MB), with `public/` and
`claude-chat-logger/`, storing state and the spool in the `/data` volume.
`.github/workflows/docker.yaml` runs the Go tests and the app's tests, then
pushes `teltrix/scry:latest` and `:<sha>` on every push to `master`.
`deploy/hetzner.yaml` runs it on Kubernetes behind Traefik at
`https://usescry.com`; its header lists the `scry-env` secret's keys and the
apply order of the other manifests: `deploy/scry-ingress.yaml` (TLS for
`usescry.com` and `www.usescry.com`, with `www` redirected to the apex, since
Google sign-in and the session cookie need one origin),
`deploy/cluster-issuer.yaml` (Let's Encrypt via cert-manager; set its email)
and `deploy/backup-gcs.yaml` (the database backup).

Setup:

1. Google Cloud Console: an OAuth client of type *Web application* with
   `https://usescry.com` as an authorized JavaScript origin
   (`SCRY_GOOGLE_CLIENT_ID`), and one of type *Desktop app*
   (`SCRY_GOOGLE_DESKTOP_CLIENT_ID`, and the repository secrets for the Mac
   build). Enable the Google Drive API, and add the `drive.appdata` scope to
   the consent screen.
2. Stripe: a product "Scry storage" with a recurring monthly price of $10 per
   unit (`STRIPE_PRICE_GB`); a webhook to `/billing/webhook` with the events
   above; and the Billing Portal enabled (cancellation, payment methods,
   invoices; quantity changes there are picked up by the webhook too).

The Go server does not read the old Node server's files (`/data/<project>/*.jsonl`,
`/data/.scry/`); copy them into a Mac's `~/.jsonl-sessions/` to keep them.

## Run it all locally

The Mac app's own local server uses port 9999, so run the scry server on
another port (8080 here). Google sign-in needs real OAuth clients, even
locally (one-time setup, step 1).

1. **Google Cloud Console** (any project): enable the **Google Drive API**;
   on the OAuth consent screen add the `drive.appdata` scope and yourself as a
   test user; create two OAuth clients:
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

   (`cd server && go run .` works too: it finds `../public` and
   `../claude-chat-logger`.) Add `SCRY_MAC_MIN_VERSION=` /
   `SCRY_MAC_LATEST_VERSION=` to try the update screens without LaunchDarkly
(with `SCRY_APP_VERSION` set on the app: a checkout reports `dev`).
   Open `http://localhost:8080/app` and sign in; projects and tokens are
   created in the app (step 3).

3. **Mac app**, in development (quit any installed Scry first; it holds 9999).
   After signing in, **New project** creates a project; copy its token:

   ```bash
   npm install
   SCRY_SERVER_URL=http://localhost:8080 \
   SCRY_GOOGLE_DESKTOP_CLIENT_ID=<desktop client id> \
   SCRY_GOOGLE_DESKTOP_CLIENT_SECRET=<desktop client secret> \
   npm start
   ```

   Or as a real app bundle: write `build-info.json` (git-ignored) with
   `{"serverUrl":"http://localhost:8080","googleClientId":"...","googleClientSecret":"..."}`,
   then `npx electron-builder --mac --dir` and open `dist/mac-arm64/Scry.app`
   (`dist/mac/Scry.app` on Intel). `npm run dist:mac` builds the DMGs.

4. **Send sessions**: point a Claude Code at it (`SCRY_INGEST_URL=http://localhost:8080/ingest`,
   `SCRY_PROJECT`, `SCRY_INGEST_TOKEN`, with the plugin from
   `http://localhost:8080/plugin`), or post lines by hand:

   ```bash
   curl -X POST http://localhost:8080/ingest \
     -H "Authorization: Bearer $TOKEN" -H 'X-Project: work' -H 'X-Session-Id: s1' \
     --data-binary '{"kind":"prompt","prompt":"hello flamingo"}'
   ```

If sign-in in the app fails, the dialog names the step and the reason, e.g.
`scry server: could not reach localhost:8080 (ECONNREFUSED ::1:8080)`: check
the server is running and `SCRY_SERVER_URL` matches it (`curl
http://localhost:8080/healthz`). `Google sign-in: ...` means the app could
not reach Google's token endpoint (a proxy or VPN). A `401` saying the
credential "is for another app" means the server's
`SCRY_GOOGLE_DESKTOP_CLIENT_ID` is not the app's client id. To look at the
data: `sqlite3 .dev-data/scry.db 'select email, ingested_bytes from users'`.

What to check: the session shows up in the app within seconds and search
finds `flamingo`; `.dev-data/spool/g_*/` is empty again (deleted once synced)
and the web page says 0 KB waiting; quit the app, send more, and it syncs on
the next launch; **Back up now** then **Restore** (after deleting a file in
`~/.jsonl-sessions/`) in the account dialog; your backup shows under
drive.google.com → Settings → Manage apps → Scry (hidden app data). Limits:
restart the server with `SCRY_FREE_MB=1` and post over 1 MB for the `402`,
or with `SCRY_SPOOL_MB=1` and the app quit for the `507`.

Billing, with Stripe in test mode: create the price with
`stripe prices create --unit-amount 1000 --currency usd -d "recurring[interval]=month" -d "product_data[name]=Scry storage"`,
enable the customer portal in the test dashboard (Settings → Billing →
Customer portal), run `stripe listen --forward-to localhost:8080/billing/webhook`,
and start the server with `STRIPE_SECRET_KEY=sk_test_...`,
`STRIPE_PRICE_GB=price_...` and the `whsec_...` that `stripe listen` prints.
Pay with card `4242 4242 4242 4242`.

## Test

```bash
(cd server && go test -race ./...)
npm test
```

- `server/server_test.go`: sign-in (bad signatures, audiences, expiry,
  issuers), per-user projects and tokens, ingest, the spool, long polling,
  acks deleting data, the 402 and 507 limits, the storage subscription
  (Checkout, quantity changes, out-of-order and retried webhooks, past_due,
  cancellation), admin routes, and a restart.
- `test/smoke.js`: the app's local server: ingest, projects, sessions, search.
- `test/index.js`: the search index (incremental updates, truncation, long
  words, and a randomized check that it never misses a match).
- `test/cloud.js`: end to end, building and running the Go server: Google
  sign-in through a fake OAuth endpoint (PKCE checked), project creation,
  ingest, background sync and server-side deletion, local search, Drive
  backup and restore against a fake Drive, restart, sign-out. Skipped
  without Go.
