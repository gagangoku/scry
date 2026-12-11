#!/bin/bash
# Installs the chat-logger Claude Code plugin in a cloud container. It
# downloads the plugin from /plugin on the scry server. You do not need a
# git checkout.
#
# Use it as the Setup script of a Claude Code cloud environment, or call it
# from that script. The URL is in the script, because setup scripts cannot
# read the variables of the environment. To use a different URL, set
# SCRY_PLUGIN_URL in the text of the script.
#
# If the download fails, the script shows a warning and does not fail. The
# session then starts without the plugin.
#
# Set these environment variables (the plugin reads them when it runs):
#   CLAUDE_CODE_PLUGIN_DIRS=~/.claude-plugins/chat-logger
#   SCRY_INGEST_URL=https://usescry.com/ingest   (unset = local-only)
#   SCRY_PROJECT=<project created in scry; one per Claude account>
#   SCRY_INGEST_TOKEN=<that project's token, from scry>                (secret)
set -euo pipefail

URL="${SCRY_PLUGIN_URL:-https://usescry.com/plugin}"
DEST="$HOME/.claude-plugins/chat-logger"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if ! curl -fsSL --max-time 30 "$URL" -o "$TMP/plugin.tgz"; then
  echo "warning: could not download the chat-logger plugin from $URL." >&2
  echo "chat-logger plugin not installed; the session starts without it." >&2
  exit 0
fi

# Some web servers send 200 with HTML for all paths. Only the real file from
# /plugin on scry extracts to claude-chat-logger/.
if ! tar -xzf "$TMP/plugin.tgz" -C "$TMP" 2>/dev/null || [ ! -d "$TMP/claude-chat-logger" ]; then
  echo "warning: $URL did not answer a chat-logger tarball (is scry running and the URL routed to it?)." >&2
  echo "chat-logger plugin not installed; the session starts without it." >&2
  exit 0
fi

mkdir -p "$(dirname "$DEST")"
rm -rf "$DEST"
cp -r "$TMP/claude-chat-logger" "$DEST"
echo "chat-logger installed at $DEST"
