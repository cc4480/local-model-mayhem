#!/bin/bash
# uninstall.sh - undo install-launcher.sh, and optionally this install's runtime state.
#
#   ./uninstall.sh            stop the app, remove the menu and desktop entries
#   ./uninstall.sh --purge    also delete slots/, the logs and doctor.log
#
# Never deleted: the model, the llama.cpp builds, spark.env, mcp-servers.json, the scripts.
set -u
HERE=$(dirname "$(readlink -f "$0")")
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
DESKTOP_DIR=$(xdg-user-dir DESKTOP 2>/dev/null || echo "$HOME/Desktop")
PURGE=0
[ "${1:-}" = "--purge" ] && PURGE=1

cd "$HERE" || exit 1
if ./status.sh >/dev/null 2>&1 || [ $? -eq 2 ]; then ./stop-llamachat.sh; fi

for f in "$APPS/llamachat.desktop" "$DESKTOP_DIR/llamachat.desktop"; do
  if [ -f "$f" ]; then rm -f "$f" && echo "removed $f"; fi
done
command -v update-desktop-database >/dev/null && update-desktop-database "$APPS" 2>/dev/null
command -v kbuildsycoca6 >/dev/null && kbuildsycoca6 >/dev/null 2>&1

if [ "$PURGE" = 1 ]; then
  rm -rf slots warm-primer.log doctor.log server.log.1
  echo 'removed slots/ and the logs (rebuilding them costs one ~70 s primer prefill)'
fi
echo 'Left in place: the model, the builds, spark.env, mcp-servers.json, the scripts.'
