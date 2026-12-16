#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
test "$(id -u)" != 0
test -x ./bun
ulimit -c 0
./bun --no-env-file main.ts --check
nohup flock -n -E 73 -F .listener.lock setpriv --no-new-privs ./bun --no-env-file main.ts </dev/null >/dev/null 2>&1 &
pid=$!
sleep 1
if ! kill -0 "$pid" 2>/dev/null; then
  status=0
  wait "$pid" || status=$?
  case "$status" in
    73) echo "Another listener holds .listener.lock." ;;
    74) echo "Could not access jobs.sqlite. Check the listener directory and permissions." ;;
    75) echo "Listener port 3000 is already in use." ;;
    *) echo "Listener startup failed. Check the installation and listener settings." ;;
  esac >&2
  exit 1
fi
printf 'Listener PID %s\n' "$pid"
