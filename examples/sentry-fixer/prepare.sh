#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
test "$(id -u)" != 0
test -r /etc/os-release
. /etc/os-release
test "$ID" = ubuntu && test "$VERSION_ID" = 24.04 || exit 1
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=aarch64 ;;
  *) exit 1 ;;
esac
sudo -n apt-get -qq update
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq bubblewrap nodejs util-linux coreutils
if ! command -v npm >/dev/null 2>&1; then
  sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq npm
fi
if ! /usr/bin/node --test --test-reporter=tap --test-concurrency=1 /dev/null >/dev/null; then
  echo 'The system Node must support --test --test-reporter=tap --test-concurrency=1.' >&2
  exit 1
fi
npm install --prefix "$HOME/fixer-tools" --no-fund --no-audit --ignore-scripts "@oven/bun-linux-$arch@1.4.4"
bun="$HOME/fixer-tools/node_modules/@oven/bun-linux-$arch/bin/bun"
test "$("$bun" --version)" = 1.4.4
if test -L ./bun; then
  test "$(readlink ./bun)" = "$bun"
else
  ln -sT "$bun" ./bun
fi
/usr/bin/node --version
./bun --no-env-file install --frozen-lockfile --ignore-scripts
./bun --no-env-file test
setpriv --no-new-privs ./bun --no-env-file check-isolation.ts
