#!/usr/bin/env bash
# Asks for the app's secrets and writes them to ~/zemba/zemba.env (readable by you only).
# Run it on the server yourself: the values never leave the server.
set -euo pipefail
umask 077
mkdir -p "$HOME/zemba"
FILE="$HOME/zemba/zemba.env"
ask() {
  local name="$1" prompt="$2" value=""
  while [ -z "$value" ]; do read -r -s -p "$prompt: " value; echo; done
  printf '%s=%s\n' "$name" "$value" >> "$FILE.new"
}
: > "$FILE.new"
ask LINKS_API_KEY   "links.et API key (vk_live_...)"
ask WAITER_PASSWORD "Waiter password (shared by waiters)"
ask ADMIN_PASSWORD  "Admin password (different from the waiters')"
mv "$FILE.new" "$FILE"
chmod 600 "$FILE"
echo "Saved to $FILE"
