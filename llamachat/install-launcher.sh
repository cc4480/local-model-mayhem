#!/bin/bash
# Add a "llamachat" start button to the application menu and the desktop.
# Click: start-llamachat.sh. Right-click: "Stop llamachat" (stop-llamachat.sh).
# Run it from the folder that holds start-llamachat.sh (e.g. ~/spark-test).
HERE=$(dirname "$(readlink -f "$0")")
chmod +x "$HERE"/*.sh 2>/dev/null   # start/stop/doctor/check/preflight/status/upgrade/uninstall
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
DESKTOP_DIR=$(xdg-user-dir DESKTOP 2>/dev/null || echo "$HOME/Desktop")
mkdir -p "$APPS"
cat > "$APPS/llamachat.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=llamachat
GenericName=Local AI chat with PC tools
Comment=Start Spark-X2.6 + Llama Chat with codemode / AlterEgo tools
Exec=$HERE/start-llamachat.sh
Icon=internet-chat
Terminal=false
Categories=Utility;
Keywords=llama;chat;spark;codemode;alterego;
Actions=check;stop;

[Desktop Action check]
Name=Check llamachat
Exec=$HERE/check-llamachat.sh
Terminal=true

[Desktop Action stop]
Name=Stop llamachat
Exec=$HERE/stop-llamachat.sh
EOF
chmod +x "$HERE/doctor.sh" 2>/dev/null
chmod +x "$HERE/check-llamachat.sh" 2>/dev/null
chmod +x "$APPS/llamachat.desktop"
if [ -d "$DESKTOP_DIR" ]; then
  cp "$APPS/llamachat.desktop" "$DESKTOP_DIR/llamachat.desktop"
  chmod +x "$DESKTOP_DIR/llamachat.desktop"
  gio set "$DESKTOP_DIR/llamachat.desktop" metadata::trusted true 2>/dev/null || true
fi
command -v update-desktop-database >/dev/null && update-desktop-database "$APPS" 2>/dev/null
command -v kbuildsycoca6 >/dev/null && kbuildsycoca6 >/dev/null 2>&1
echo "installed: $APPS/llamachat.desktop${DESKTOP_DIR:+ and $DESKTOP_DIR/llamachat.desktop}"
