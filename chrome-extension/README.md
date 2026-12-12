# Scry for web chats (Chrome extension)

Saves your chats on **claude.ai**, **ChatGPT** (chatgpt.com, chat.openai.com)
and **Gemini** (gemini.google.com) to scry, end-to-end encrypted, so you can
read and search them in Scry for Mac next to your Claude Code sessions.

```
chat page ──content script──▶ service worker ──encrypt, POST /ingest──▶ scry server ──sync──▶ Scry for Mac
(DOM)        (finished          (queue in                               (only encrypted
              messages)          chrome.storage)                          lines)
```

## Install (unpacked)

1. In Scry for Mac, make a project for your web chats (for example
   `web-chats`) with **New project**, and copy its token.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load
   unpacked**, and select this `chrome-extension/` folder.
3. The settings page opens. Type the project, paste the token, and click
   **Save and test**. The extension sends an empty upload to check the token
   and the encryption key.
4. Open a chat on one of the sites. The toolbar popup shows how many
   messages were saved, how many wait to upload, and the last error.

## What it saves

The same lines as [claude-chat-logger](../claude-chat-logger/), with a few
more fields:

```
{ kind: "prompt",   ts, session_id, project, source, web_url, title?, prompt }
{ kind: "response", ts, session_id, project, source, web_url, title?, reason, response, model? }
```

- `source` is `claude.ai`, `chatgpt` or `gemini`. `web_url` is the chat on
  that site. In Scry for Mac, the session's origin
  ([`lib/agents.js`](../lib/agents.js)) is that site, so it shows as
  *Claude*, *ChatGPT* or *Gemini* (client *Web*), not as Claude Code, with an
  **Open in Claude / ChatGPT / Gemini** button (only https URLs of those
  sites are used).
- The scry session id is `claude-web-<id>`, `chatgpt-<id>` or `gemini-<id>`,
  from the conversation id in the URL. All chats of one conversation go to
  one session, in the order they were sent.
- Answers are converted from HTML to Markdown (headings, lists, code blocks
  with their language, tables, links). Buttons, icons and hidden labels are
  left out. `model` is the model of a ChatGPT answer.
- A prompt is saved as soon as it is on the page. An answer is saved when the
  site has stopped writing it and its text has not changed for 2.5 s.
- **Earlier messages**: with *Also save the earlier messages of a chat when
  you open it* (on by default), the first time you open an old chat, the
  messages on the page are saved too. Off: only new messages are saved (a
  new chat with one prompt is still saved in full).

## How it works

- [`content/sites.js`](content/sites.js): one adapter for each site. It finds
  the conversation id, the messages and whether an answer is still being
  written. This is the only part that knows the markup of the sites, which
  changes often. If a site stops being saved, start here.
- [`content/capture.js`](content/capture.js): a `MutationObserver` scans the
  page, holds back the answer that is still being written, gives each message
  a key (the site's message id, or its role, a hash of its text and its count
  among equal messages) and sends the list to the service worker.
- [`background.js`](background.js): keeps the keys that it has saved for each
  session (`seen:<session>` in `chrome.storage.local`), so a reload, a second
  tab, or old messages that render again are not saved twice. An edited
  prompt or a regenerated answer has new text, so it is saved as a new line.
  New lines go into a queue (`outbox`). The queue is uploaded in batches of
  50 lines for each session, and again every minute after an error. 400 and
  413 drop the batch. Other errors keep it.
- [`e2e.js`](e2e.js): the encryption of [`lib/e2e.js`](../lib/e2e.js) with
  WebCrypto. Each line is encrypted to the public key in the project token
  just before upload. Only the secret part of the token goes to the server.
  The queue in `chrome.storage.local` is plain text: it is on your own
  computer, like the local log of the Claude Code plugin.

The extension reads only the page. It does not read cookies or call the
sites' APIs. It uploads only to the ingest URL: `https://usescry.com` is
allowed in the manifest, and for another server the settings page asks for
access to that host.

## Errors

| Popup shows | What to do |
| --- | --- |
| HTTP 401 | The token is not valid. Copy it again from Scry for Mac. |
| HTTP 402 | The storage plan is full. Add storage in Scry. The queue is sent after that. |
| HTTP 403 | The token is for a different project. |
| HTTP 409 | The account has a new encryption key. Make a new token in Scry for Mac. |
| HTTP 507 | The server has 50 MB that did not sync to the Mac. Open Scry on the Mac. |

## Limitations

- Images, files, artifacts, canvases and tool outputs are not saved, only
  the text of prompts and answers. Thinking and tool-use summaries are left
  out.
- Long chats can render only some of their messages (the sites load old
  messages when you scroll up). Those are saved when they are on the page.
- The selectors follow the sites' markup of late 2026. When a site changes
  it, that site stops being saved until `content/sites.js` is updated.

## Test

```bash
node test/extension.js
```

It checks that the encryption of `e2e.js` decrypts with `lib/e2e.js`. If
Playwright and Chromium are installed, it also loads the extension in
Chromium, opens fixture pages for the three sites and checks the lines that
a local ingest server gets: Markdown, no answer while it streams, and no
duplicates after a reload. Without Playwright that part is skipped.
