---
title: How end-to-end encryption works in Scry
description: How Scry encrypts your Claude Code sessions before they leave Claude Code, why only your Mac can decrypt them, and why the Scry server cannot. In plain English, with diagrams.
date: 2026-12-06
---

# How end-to-end encryption works in Scry

This page tells how Scry keeps your Claude Code sessions private. You do not need to know cryptography to read it. A short technical summary is at the end.

> **In short.** The Scry plugin encrypts each line of your session before the line leaves Claude Code. Only your Mac has the key that decrypts it. The Scry server stores encrypted lines only. The server does not have the key, so it cannot read your sessions. Nobody who runs the server can read them.

## Words on this page

- **Encrypt**: change data so that nobody can read it without a key.
- **Decrypt**: change encrypted data back into data that you can read.
- **Key pair**: two keys that a computer makes together. One is the public key. The other is the private key.
- **Public key** (green in the diagrams): a key that can only encrypt. It cannot decrypt. It is safe to give it to other people and computers.
- **Private key** (purple in the diagrams): the key that decrypts the data that its public key encrypted. Keep it secret.
- **Recovery code**: a code of 32 letters and digits that only you have. It locks a copy of your private key.
- **Line**: one part of a session, for example one prompt or one reply from Claude.

## The big picture

Scry has three parts:

- **The Scry plugin** runs in Claude Code. It sends your prompts and Claude's replies to the Scry server.
- **The Scry server** holds the lines until your Mac gets them. Then it deletes them.
- **Scry for Mac** gets the lines from the server, keeps them on your Mac and lets you search them.

The plugin encrypts with your **public key**. Your Mac decrypts with your **private key**. The server is between them. It only moves encrypted data.

![The plugin in Claude Code encrypts each line with your public key. The Scry server stores only encrypted lines and has no private key. Scry for Mac decrypts the lines with your private key.](/blog/img/e2e-overview.svg)

*Figure 1. The data is encrypted from Claude Code to your Mac.*

## 1. Your Mac makes your keys

When you sign in to Scry for Mac for the first time, the app does these steps:

1. It makes a key pair on your Mac.
2. It keeps the **private key** on your Mac. The macOS Keychain protects it.
3. It sends the **public key** to the server.
4. It makes a **recovery code** and shows it to you. Write it down and keep it in a safe place.
5. It locks a copy of the private key with the recovery code. Then it sends this **locked copy** to the server.

The server cannot open the locked copy, because it does not have your recovery code. The locked copy is only for you, when you get a new Mac (see [When you get a new Mac](#when-you-get-a-new-mac)).

![Scry for Mac makes a key pair. It sends the public key and a copy of the private key locked with the recovery code to the Scry server. It keeps the private key in the Keychain on your Mac. It shows the recovery code to you.](/blog/img/e2e-keys.svg)

*Figure 2. The private key stays on your Mac. The server gets only the public key and a locked copy.*

## 2. The project token

To send lines to Scry, the plugin needs a **project token**. You make the token in Scry for Mac and put it in your Claude Code environment. The token has two parts, with a dot between them:

![A project token has two parts. The first part is a secret that tells the server that you can send lines. The second part is your public key, which the plugin uses to encrypt.](/blog/img/e2e-token.svg)

*Figure 3. The parts of a project token.*

> **"The server makes the token. Why can it not decrypt my sessions?"**
>
> The server makes only part 1, the secret. The secret is like a password. It lets the plugin send lines to your account. It does not encrypt or decrypt anything.
>
> Part 2 is your public key. Your Mac made this key and sent it to the server. The server copies it into the token. A public key can encrypt, but it cannot decrypt. The private key is the only key that decrypts, and it is only on your Mac.
>
> Thus, the server can read every token, but it still cannot read your sessions.

## 3. The plugin encrypts each line

The plugin encrypts each line on the computer that runs Claude Code, before it sends the line. For each line, it does these steps:

1. It makes a new **temporary key pair**. It uses this key pair for this line only.
2. It mixes the temporary private key with your **public key**. The result is a **shared secret**.
3. It changes the shared secret into a **line key**.
4. It encrypts the line with the line key.
5. It sends the encrypted line and the temporary *public* key to the server.
6. It deletes the temporary private key and the line key.

![The plugin mixes a new temporary private key with your public key to get a shared secret. It changes the shared secret into a line key and encrypts the line with it. It sends the encrypted line and the temporary public key, and deletes the temporary private key.](/blog/img/e2e-encrypt.svg)

*Figure 4. How the plugin encrypts one line. Each line gets a different line key.*

The plugin also attaches the project name and the session ID to the encryption. If somebody moves an encrypted line to a different session, the line does not decrypt. Your Mac then knows that somebody changed it.

## 4. Your Mac decrypts each line

Scry for Mac gets the encrypted lines from the server. For each line, it mixes your **private key** with the temporary public key that came with the line. The result is the **same shared secret** that the plugin made. The Mac changes it into the same line key, and decrypts the line.

The mix works in two directions. To get the shared secret, you must have one of the two private keys:

- The temporary private key. The plugin deleted it.
- Your private key. Only your Mac has it.

The server has only the two public keys. Two public keys cannot make the shared secret. Thus, the server cannot make the line key, and it cannot decrypt the line.

![On your Mac, your private key and the temporary public key make the shared secret, so the Mac can decrypt. On the server, your public key and the temporary public key do not make the shared secret, so the server cannot decrypt.](/blog/img/e2e-decrypt.svg)

*Figure 5. Only a private key can make the shared secret.*

Your Mac keeps the decrypted sessions in `~/.jsonl-sessions`. Search runs on your Mac. The server deletes each line after your Mac has it.

## 5. The Mac checks each token

Think about a server that an attacker controls. It could try to put *its own* public key in your token. Then the plugin would encrypt to the attacker's key, and the attacker could decrypt your lines. Scry stops this in two ways:

- **Only Scry for Mac can get a new token.** The server refuses token requests from the website and from other programs.
- **Scry for Mac checks each new token.** It compares the public key in the token with the public key on your Mac. If the keys are not the same, the app refuses the token and does not show it to you.

![The server sends a new token to Scry for Mac. The Mac compares the public key in the token with its own public key. If they are the same, it shows the token. If they are different, it refuses the token.](/blog/img/e2e-token-check.svg)

*Figure 6. The Mac refuses a token that has a key that is not yours.*

## More protections

- **The server refuses data that is not encrypted.** If the plugin sends a line that is not encrypted, the server does not accept it.
- **The server refuses lines for an old key.** If you make a new key, the plugin must use a new token. This makes sure that new lines always use your current key.
- **The server deletes lines after your Mac has them.** It keeps a maximum of 50 MB for each user, and only until your Mac syncs.
- **Your Google Drive backups are encrypted.** Your Mac encrypts each backup before it sends it to your Drive. If somebody changes or cuts a backup file, it does not decrypt.
- **The server cannot see your Drive.** Only Scry for Mac connects to your Google Drive.

## When you get a new Mac

A new Mac does not have your private key. To get it back, do these steps:

1. Install Scry for Mac and sign in with the same Google account.
2. Type your recovery code when the app asks for it.

The app gets the locked copy from the server and opens it with your recovery code. Now the new Mac has your private key. The app then restores your Drive backup and syncs the lines that wait on the server. Your project tokens continue to work.

![The new Mac gets the locked copy of the private key from the server and the recovery code from you. It opens the locked copy with the code. Now the new Mac has your private key.](/blog/img/e2e-new-mac.svg)

*Figure 7. Your recovery code opens the locked copy of your private key.*

- **If an old Mac still has the key**, you can show a new recovery code on that Mac (**Account → New recovery code**).
- **If you lose the code and no Mac has the key**, nobody can decrypt your old sessions. This includes you and Scry. You can start again with a new key. Your old backup and the lines on the server stay encrypted.
- **Optional: keep the code in your Google Drive.** Then a new Mac can unlock with your Google sign-in only. But if somebody gets into your Google account, they can get your backup and your code. The Scry server still cannot read your sessions, because it cannot see your Drive. This option is off by default.

## What the server can see

The server must route the lines and count your storage. For this, it sees some data about your sessions. It does not see what you and Claude wrote.

| Data | Can the server see it? |
| --- | --- |
| Your prompts and Claude's replies, thinking, tool calls and results | **No** |
| Your private key and your recovery code | **No** |
| Your Google Drive backups | **No** |
| Your Google account ID, email and name | Yes |
| Your project names and session IDs | Yes |
| How many lines arrive, their size and when they arrive | Yes |
| Your public key and the locked copy of your private key | Yes |

## What encryption does not protect

- **Your own computers.** On your Mac, sessions are not encrypted in `~/.jsonl-sessions`, so that search can work. The plugin also writes a local log file, `~/.claude/chat-log.jsonl`, that is not encrypted. Protect these computers.
- **Changed software.** If somebody changes the Scry app or the plugin that you install, the changed software can send your data to a different place. Encryption cannot stop this. You must trust the software that you install. Because Scry is open source, you can read the code (see below).

## Verify it yourself

Scry is open source on [GitHub](https://github.com/gagangoku/scry). Do not only trust this page. Read the code:

- [`lib/e2e.js`](https://github.com/gagangoku/scry/blob/master/lib/e2e.js): the full encryption scheme. Scry for Mac uses it to make keys and to decrypt.
- [`claude-chat-logger/hooks/register.ts`](https://github.com/gagangoku/scry/blob/master/claude-chat-logger/hooks/register.ts): the plugin. It encrypts each line before it sends it.
- [`server/crypto.go`](https://github.com/gagangoku/scry/blob/master/server/crypto.go) and [`server/server.go`](https://github.com/gagangoku/scry/blob/master/server/server.go): the server. It stores only public keys and locked copies, and refuses lines that are not encrypted.
- [`lib/cloud.js`](https://github.com/gagangoku/scry/blob/master/lib/cloud.js): Scry for Mac. Look for `checkToken`, which refuses tokens with a different key.

## Technical summary

This part is for readers who know cryptography.

| Item | Method |
| --- | --- |
| Account key | ECDH P-256 key pair, made on the Mac. Key ID: the first 16 bytes of SHA-256 of the public key. |
| Project token | `scry_<secret>.<public key>`. Only the secret goes in `Authorization: Bearer`. The server stores its SHA-256. |
| Each line | New ephemeral P-256 key. ECDH with the account key, then HKDF-SHA256 (salt: ephemeral public key + account public key, info `scry/v1/line`), then AES-256-GCM. Associated data: project and session. |
| Line envelope | `{"v":1,"kid","epk","iv","ct"}`, all base64url. |
| Recovery code | 160 random bits, 32 Crockford base32 characters. HKDF-SHA256 gives an AES-256-GCM key that wraps the private key (the escrow). |
| Drive backup | tar.gz in 1 MiB AES-256-GCM chunks. Key from HKDF of the private key. The nonce has the chunk number and a last-chunk flag, so cut or reordered files fail. |
| Private key on the Mac | Kept in `e2e-keys.json`, encrypted with Electron `safeStorage` (macOS Keychain). |

Questions, or did you find a problem? Open an issue on [GitHub](https://github.com/gagangoku/scry/issues).
