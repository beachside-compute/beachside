#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
test "$(id -u)" != 0
test -x ./bun
ulimit -c 0
./bun --no-env-file main.ts --check
nohup flock -n -F .listener.lock setpriv --no-new-privs ./bun --no-env-file main.ts </dev/null >/dev/null 2>&1 &
pid=$!
sleep 1
kill -0 "$pid"
printf 'Listener PID %s\n' "$pid"
