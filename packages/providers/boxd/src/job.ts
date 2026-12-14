import { randomUUID } from "node:crypto";

/**
 * boxd ties a command to its native `Exec` call: cancelling the call, or losing the client, sends
 * SIGTERM to the command's process group. On images that run systemd, commands share the machine's
 * process namespace, so a process in its own session outlives the call. A Beachside process is
 * started that way there, and the call only relays its output: dropping the call detaches from it.
 * On other images boxd gives each command a private namespace that ends with it, and nothing a
 * command starts can outlive it.
 */

/** Exits 0 where a command can outlive its call, 1 where it cannot. */
export const CAN_DETACH = [
  "/bin/sh",
  "-c",
  '[ "$(cat /proc/1/comm 2>/dev/null)" = systemd ] && command -v setsid >/dev/null && command -v mkfifo >/dev/null && tee -p /dev/null </dev/null >/dev/null 2>&1 || exit 1',
];

export function jobDirectory(): string {
  return `/tmp/beachside-proc.${randomUUID()}`;
}

/**
 * `tee -p` with `/dev/null` as its other output keeps reading after the call is gone, so a
 * detached process that still writes never blocks or gets SIGPIPE.
 */
const relay = (stream: string, after = "") =>
  `setsid sh -c 'tee -p /dev/null; { : >"$1"; } 2>/dev/null${after}' sh "$beachside_d/${stream}.done" "$$" <"$beachside_d/${stream}"`;

/**
 * boxd ends the launcher when the call is dropped, so a relay removes the directory instead. It
 * waits for the launcher, which reads the directory until it exits, and for the process group:
 * `terminate()` needs the pid for as long as anything runs.
 */
const SWEEP =
  '; exec >/dev/null 2>&1; d=${1%/*}; while [ -d "$d" ] && { kill -s 0 "$2" || kill -s 0 -- "-$(cat "$d/pid")"; }; do sleep 1; done; rm -rf "$d"';

const LAUNCH = [
  "beachside_d=$1; shift",
  'mkdir -m 700 "$beachside_d" && mkfifo "$beachside_d/out" "$beachside_d/err" || exit 97',
  `${relay("out", SWEEP)} &`,
  `${relay("err")} >&2 &`,
  // The session leader records its pid, which is also its process group, then becomes the command.
  `setsid sh -c 'echo $$ >"$1/pid"; shift; exec "$@"' sh "$beachside_d" "$@" </dev/null >"$beachside_d/out" 2>"$beachside_d/err" &`,
  'wait "$!"; beachside_x=$?',
  // What is left is at most two pipe buffers. A child that kept the pipes open never ends them,
  // and a plain command would not wait for it either, so the wait is bounded.
  "beachside_i=0",
  'while { [ ! -e "$beachside_d/out.done" ] || [ ! -e "$beachside_d/err.done" ]; } && [ "$beachside_i" -lt 60 ]; do sleep 0.05; beachside_i=$((beachside_i + 1)); done',
  'rm -rf "$beachside_d"; exit "$beachside_x"',
].join("\n");

/** The command as an independent session whose output and exit code the call relays. */
export function launchJob(directory: string, argv: readonly string[]): string[] {
  return ["/bin/sh", "-c", LAUNCH, "beachside", directory, ...argv];
}

const AWAIT_PID =
  'i=0; while [ ! -s "$1/pid" ]; do [ "$i" -lt 100 ] || exit 3; sleep 0.05; i=$((i + 1)); done';

/** Exits 0 once the command runs on its own, 3 if it never did (or has already ended). */
export function awaitJob(directory: string): string[] {
  return ["/bin/sh", "-c", AWAIT_PID, "beachside", directory];
}

/** SIGTERM to the command's process group, then SIGKILL after 5 seconds; exits 3 if it is gone. */
export function terminateJob(directory: string): string[] {
  return [
    "/bin/sh",
    "-c",
    [
      '[ -s "$1/pid" ] || exit 3',
      'p=$(cat "$1/pid"); kill -s TERM -- "-$p" 2>/dev/null || exit 3',
      `setsid sh -c 'i=0; while kill -s 0 -- "-$1" 2>/dev/null; do [ "$i" -lt 50 ] || { kill -s KILL -- "-$1"; exit; }; sleep 0.1; i=$((i + 1)); done' sh "$p" </dev/null >/dev/null 2>&1 &`,
    ].join("\n"),
    "beachside",
    directory,
  ];
}
