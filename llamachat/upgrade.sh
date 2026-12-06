#!/bin/bash
# upgrade.sh - take an install to the code in the repository, keeping the fast start.
#
# An install folder (e.g. ~/spark-test) holds the scripts plus files the repository does not
# track: spark.env, mcp-servers.json, ui-config.json, the model, the builds, slots/. The
# upgrade copies only tracked files, so none of that is touched.
#
#   ./upgrade.sh                 pull the repository, copy, rebuild the template, restart
#   LLAMACHAT_REPO=~/src/x ./upgrade.sh
#   ./upgrade.sh --no-restart    only update the files and the template
set -u
INSTALL=$(dirname "$(readlink -f "$0")")
REPO=${LLAMACHAT_REPO:-$HOME/local-model-mayhem}
RESTART=1
[ "${1:-}" = "--no-restart" ] && RESTART=0
cd "$INSTALL" || exit 1

step() { printf '\n== %s\n' "$*"; }

if [ -d "$REPO/.git" ] && [ "$(readlink -f "$REPO/llamachat")" != "$INSTALL" ]; then
  step "pull in $REPO"
  git -C "$REPO" pull --ff-only || { echo "upgrade: git pull failed; fix that first" >&2; exit 1; }
  step 'copy the tracked files (spark.env, models, builds, slots/ are left alone)'
  # --files-from with git ls-files: only what the repository tracks, nothing local.
  ( cd "$REPO" && git ls-files llamachat ) | sed 's|^llamachat/||' > /tmp/llamachat-files.$$
  rsync -a --files-from=/tmp/llamachat-files.$$ "$REPO/llamachat/" "$INSTALL/" || { rm -f /tmp/llamachat-files.$$; exit 1; }
  rm -f /tmp/llamachat-files.$$
  chmod +x "$INSTALL"/*.sh 2>/dev/null
else
  step 'this folder is the repository itself: nothing to copy'
fi

step 'rebuild the chat template from the primer and the app notes'
python3 build-template.py || exit 1

step 'the primer cache is now stale; the next start rebuilds it in the background'
rm -f slots/primer-key.json

if [ "$RESTART" = 1 ]; then
  step 'restart'
  ./stop-llamachat.sh
  sleep 2
  LLAMACHAT_NO_BROWSER=1 ./start-llamachat.sh
  sleep 2
  ./status.sh
fi
printf '\nversion: %s\n' "$(cat VERSION 2>/dev/null || echo unknown)"
