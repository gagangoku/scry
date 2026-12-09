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

## 3. How it works

### 3.1 Projects and tokens

A **project** keeps a group of sessions apart from other sessions. For example, use `work` for one Claude account and `personal` for another.

You make a project in Scry for Mac. The app gives you a **project token**. You put the token in your Claude Code environment. The token can only write to its own project. It cannot read data.

### 3.2 Capture

The plugin records two types of lines:

- a **prompt** line when you send a prompt,
- a **response** line when the turn ends. This includes the thinking, and turns that stopped or failed.

Each line also records the git repo and the branch of the session. Scry shows them next to the session.

The plugin works in Claude Code on your Mac and in Claude Code on the web. For cloud sessions, Scry shows an **Open in Claude** button that opens the session on claude.ai.

### 3.3 Sync

Scry for Mac asks the server for new lines. The server holds the request open until new lines arrive, so new lines show in seconds. The app writes the lines to `~/.jsonl-sessions/`. Then it tells the server to delete them.

If the app stops before it tells the server, it gets the same lines again. The app knows that it already has them, so it does not add a line two times.

### 3.4 Search

Scry has two search modes.

| Mode | What it does | Example |
|---|---|---|
| **Smart** (default) | Finds sessions from a description in your own words. It reads the topic and the time from your words. | *"the login feature last week, late at night"* |
| **Exact** | Finds lines that contain the text. Case is not important. | `ECONNREFUSED` |

Smart search runs only on your Mac. No session data leaves the Mac for search.

### 3.5 Backup and restore

The app backs up all your sessions to your Google Drive, daily or weekly. It uses a hidden app folder. Only Scry can see this folder. The backup is encrypted. When you get a new Mac, you sign in, and Scry restores your sessions.

* * *

## 4. What's new

### 4.1 End-to-end encryption

The plugin encrypts each line **before** the line leaves Claude Code. Only your Mac has the key that decrypts it.

1. At your first sign-in, your Mac makes a key pair. The private key stays on your Mac, in the macOS Keychain.
2. The project token contains your public key. The plugin uses it to encrypt each line.
3. The server keeps only encrypted lines. It does not have the private key, so it cannot read them.
4. Your Mac decrypts the lines when it syncs.

The app also gives you a **recovery code**. Keep it in a safe place. With the recovery code and your Google account, you can get your key back on a new Mac.

The server can see only a small amount of data: your account, your project names, session ids, and the number and size of lines. It cannot see what is in them.

More details: [How end-to-end encryption works in Scry](https://usescry.com/blog/how-e2e-encryption-works).

### 4.2 The server keeps almost nothing

Most cloud tools keep your data forever. Scry does the opposite. The server keeps a line only until your Mac has it. Then it deletes the line. The server keeps at most 50 MB for each user at a time.

Your sessions live in two places that you control: your Mac and your Google Drive.

### 4.3 Search by meaning and by time

Smart search does two things:

- **It reads the time from your words.** It understands words like *yesterday*, *last week*, *in March*, *late at night*, *after work* and *on a weekend*. It uses the times when the session was active.
- **It matches the topic by meaning.** A small language model on your Mac (bge-small-en-v1.5, about 34 MB) turns each session into numbers. Sessions with a similar meaning get similar numbers. Thus *payments* finds a session about Stripe Checkout, and *the app crashed* finds a session about an unhandled exception. Scry also uses a list of coding synonyms, for example *auth*, *login*, *OAuth* and *sign-in*.

Time is not a strict filter. A session at a slightly different time gets a lower rank, but it stays in the results. Your memory of the time is often not exact.

The model is not in the app, so the app stays small. The app downloads the model one time, when you set up smart search.

### 4.4 Fast on a large history

The search index reads only the new bytes of each file. It does not read all files again. The index runs in its own process, so the window does not stop when the index is busy. The app makes the smart search data for the newest sessions first, and uses at most half of the CPU cores.

### 4.5 Open source

All the code is on [GitHub](https://github.com/gagangoku/scry): the server, the Mac app and the plugin. You do not have to trust what I say about encryption. You can read the code.

* * *

## 5. Pricing

| | |
|---|---|
| First 20 MB of synced sessions | Free |
| More than 20 MB | $10 for each GB each month |

20 MB is a lot of text. Most people can use Scry for a long time and pay nothing. If you stop paying, you do not lose your synced sessions. They are on your Mac and in your Google Drive.

* * *

## 6. Try it

1. Download Scry for Mac from [usescry.com](https://usescry.com). There are builds for Apple Silicon and Intel.
2. Sign in with Google. Write down your recovery code.
3. Make a project, and copy its token.
4. Install the plugin in Claude Code, and set the token.

Your next session shows in Scry in a few seconds.
