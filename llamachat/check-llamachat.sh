#!/bin/bash
# check-llamachat.sh - the "Check llamachat" desktop action: run doctor.sh and keep the
# output readable. Pass --deep to also send one question through the whole tool path.
cd "$(dirname "$(readlink -f "$0")")" || exit 1
if [ -t 1 ]; then
  ./doctor.sh "$@"
  status=$?
  echo
  read -r -p "Press Enter to close this window" _
  exit $status
fi
# Some desktops ignore Terminal=true in a desktop action: keep the full report and notify.
LOG=$PWD/doctor.log
./doctor.sh "$@" > "$LOG" 2>&1
status=$?
summary=$(sed -e "s/$(printf "\033")\[[0-9;]*m//g" "$LOG" | grep -E "READY|NOT READY" | tail -1)
[ -n "$summary" ] || summary="doctor.sh finished (exit $status)"
if command -v notify-send >/dev/null; then notify-send -a llamachat -i internet-chat "llamachat: $summary" "Full report: $LOG"
elif command -v kdialog >/dev/null; then kdialog --title "llamachat" --msgbox "$summary\n\nFull report: $LOG"
else echo "$summary (full report: $LOG)"; fi
exit $status
