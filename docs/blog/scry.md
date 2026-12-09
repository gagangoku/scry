---
title: "Scry: search every Claude Code session you ever had"
description: Scry records your Claude Code sessions, keeps them on your Mac and lets you find any session again. The data is end-to-end encrypted, so the server cannot read it.
date: 2026-12-09
---

# Scry: search every Claude Code session you ever had

Scry records your Claude Code sessions. It keeps them on your Mac, and it lets you search them. The data is end-to-end encrypted. The Scry server cannot read your sessions.

- Website: [usescry.com](https://usescry.com)
- Source code: [github.com/gagangoku/scry](https://github.com/gagangoku/scry)

* * *

## 1. The problem

### Sessions disappear

I do a lot of work in Claude Code. Each session has good information: the prompts, the plans, the errors and the fixes. But it is difficult to find a session again after some days.

- Local sessions are in `~/.claude/projects/` as JSONL files. You cannot easily read or search them.
- Cloud sessions (claude.ai/code) run in a container. When the container stops, its local files are gone.
- I use many machines and many Claude accounts. The sessions are in many places.

### You remember the feeling, not the words

You usually do not remember the exact words of a session. You remember something like this: *"I worked on the login feature last week. It was late at night."* A text search does not help with this type of memory.

### Session data is private

A session contains your code, your ideas and sometimes your secrets. I did not want to send this data to a server that can read it. That includes my own server.

* * *

## 2. The idea

Treat your Claude Code sessions like your email: keep all of them, and search them when you need them.

Scry has three parts:

```
Claude Code ──encrypted──▶ Scry server ──sync──▶ Scry for Mac ──backup──▶ your Google Drive
 (plugin)                  (keeps a line          (your files,
                            only until your        index and
                            Mac has it)            search)
```

- **The plugin** runs in Claude Code. It encrypts each prompt and each reply, and sends it to the server.
- **The server** keeps the encrypted lines only until your Mac gets them. Then it deletes them.
- **Scry for Mac** gets the lines, decrypts them and keeps them on your Mac. You read and search your sessions in the app. The app also backs up your sessions to your own Google Drive.

* * *

## 3. What's special in Scry

### 3.1 End-to-end encryption

The plugin encrypts each line **before** the line leaves Claude Code. Only your Mac has the key that decrypts it.

1. At your first sign-in, your Mac makes a key pair. The private key stays on your Mac, in the macOS Keychain.
2. The project token contains your public key. The plugin uses it to encrypt each line.
3. The server keeps only encrypted lines. It does not have the private key, so it cannot read them.
4. Your Mac decrypts the lines when it syncs.

The server also cannot put its own key into a token. The app checks that each token from the server contains the account's own public key.

The app also gives you a **recovery code**. Keep it in a safe place. With the recovery code and your Google account, you can get your key back on a new Mac.

The server can see only a small amount of data: your account, your project names, session ids, and the number and size of lines. It cannot see what is in them.

You do not have to trust what I say about this. All the code is on [GitHub](https://github.com/gagangoku/scry): the server, the Mac app and the plugin. You can read it.

More details: [How end-to-end encryption works in Scry](https://usescry.com/blog/how-e2e-encryption-works).

### 3.2 The server keeps almost nothing

Most cloud tools keep your data forever. Scry does the opposite. The server keeps a line only until your Mac has it. Then it deletes the line. The server keeps at most 50 MB for each user at a time.

Your sessions live in two places that you control: your Mac and your own Google Drive. The Drive backup is also encrypted with your key. The Scry server has no access to your Drive.

### 3.3 Search by meaning and by time

Smart search runs only on your Mac. No session data leaves the Mac for search. It does two things:

- **It reads the time from your words.** It understands words like *yesterday*, *last week*, *in March*, *late at night*, *after work* and *on a weekend*. It uses the times when the session was active.
- **It matches the topic by meaning.** A small language model on your Mac (bge-small-en-v1.5, about 34 MB) turns each session into numbers. Sessions with a similar meaning get similar numbers. Thus *payments* finds a session about Stripe Checkout, and *the app crashed* finds a session about an unhandled exception. Scry also uses a list of coding synonyms, for example *auth*, *login*, *OAuth* and *sign-in*.

Time is not a strict filter. A session at a slightly different time gets a lower rank, but it stays in the results. Your memory of the time is often not exact.

* * *

## 4. Try it

1. Download Scry for Mac from [usescry.com](https://usescry.com). There are builds for Apple Silicon and Intel.
2. Sign in with Google. Write down your recovery code.
3. Make a project, and copy its token.
4. Install the plugin in Claude Code, and set the token.

Your next session shows in Scry in a few seconds.
