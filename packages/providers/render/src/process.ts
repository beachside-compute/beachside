import {
  AdapterError,
  type ExecValue,
  type NativeProcess,
  type NativeProcessExit,
  type ProcessSignal,
  type ProcessStartContext,
  type ProcessStartInput,
  type ReadContext,
} from "@beachside/adapter";
import { setImmediate as yieldOutput } from "node:timers/promises";
import { z } from "zod";
import { commandLine, quote } from "./exec";

export const PROCESS_RECORD = "BEACHSIDE-PROC-1";

const POLL_RECORD = "BEACHSIDE-POLL-1";

export const POLL_BYTES = 256 * 1024;

const DELIVERY_BYTES = 16_384;

export const MAX_WRITE_BYTES = 32 * 1024;

const POLL_FAILURES = 5;

const Directory = z.string().regex(/^\/tmp\/beachside-proc\.[A-Za-z0-9_-]{8}$/);

export const ProcessReference = z.strictObject({
  version: z.literal(1),
  kind: z.literal("render-job"),
  sandbox: z.string().min(1).max(128),
  directory: Directory,
  stdin: z.enum(["closed", "pipe"]),
});

export type ProcessReference = z.infer<typeof ProcessReference>;

/** Runs one guest control command and returns its UTF-8 stdout/stderr text. */
export type GuestRunner = (
  command: string,
  ctx: ReadContext,
) => Promise<{ stdout: string; stderr: string }>;

export type JobOptions = {
  run: GuestRunner;
  pollMs: number;
  requestSeconds: number;
  /** True while this client is suspending or holds the sandbox suspended. */
  held?: () => Promise<boolean>;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;

  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });

  void promise.catch(() => undefined);

  return { promise, resolve, reject };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();

      return;
    }

    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);

    const stop = () => {
      clearTimeout(timer);
      resolve();
    };

    signal.addEventListener("abort", stop, { once: true });
  });
}

const LAUNCHER_PY = String.raw`
import os,sys,tempfile,subprocess
cmd,piped_arg=sys.argv[1],sys.argv[2]
piped=piped_arg=='1'
d=tempfile.mkdtemp(prefix='beachside-proc.',dir='/tmp')
open(os.path.join(d,'out'),'wb').close()
open(os.path.join(d,'err'),'wb').close()
if piped:
 os.mkfifo(os.path.join(d,'in'))
 holder=subprocess.Popen(['sh','-c','echo $$ >"$1/holder"; exec sleep 2147483647 >"$1/in"','sh',d],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
runner="""
import os,sys,subprocess,signal
d,cmd,piped=sys.argv[1],sys.argv[2],sys.argv[3]=='1'
inf=open(os.path.join(d,'in'),'rb') if piped else open(os.devnull,'rb')
outf=open(os.path.join(d,'out'),'wb')
errf=open(os.path.join(d,'err'),'wb')
p=subprocess.Popen(['sh','-c',cmd],stdin=inf,stdout=outf,stderr=errf,start_new_session=True)
with open(os.path.join(d,'pid'),'w') as f: f.write(str(p.pid)+'\\n')
rc=p.wait()
code=rc if rc>=0 else 128+(-rc)
inf.close();outf.close();errf.close()
if piped:
 try:
  h=open(os.path.join(d,'holder')).read().strip()
  if h: os.kill(int(h),signal.SIGTERM)
  open(os.path.join(d,'holder'),'w').close()
 except Exception: pass
tmp=os.path.join(d,'exit.tmp')
with open(tmp,'w') as f: f.write(str(code)+'\\n')
os.replace(tmp,os.path.join(d,'exit'))
"""
subprocess.Popen(['python3','-c',runner,d,cmd,'1' if piped else '0'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
import time
for _ in range(200):
 pfile=os.path.join(d,'pid')
 if os.path.exists(pfile) and os.path.getsize(pfile)>0: break
 time.sleep(0.02)
else:
 sys.exit(98)
sys.stdout.write('BEACHSIDE-PROC-1 '+d+'\n')
`;

/** The guest launcher: creates a private job directory, starts a detached process group, and prints one record. */
export function launcherScript(input: ProcessStartInput): string {
  const piped = input.stdin === "pipe" ? "1" : "0";

  return ["python3", "-c", LAUNCHER_PY, commandLine(input), piped].map(quote).join(" ");
}

export function pollScript(directory: string, offsets: { stdout: number; stderr: number }): string {
  const dir = quote(directory);

  return [
    `cd ${dir} 2>/dev/null || { printf '${POLL_RECORD} gone\\n'; exit 0; }`,
    "beachside_x=-; if [ -f exit ]; then beachside_x=$(cat exit); fi",
    "beachside_o=$(($(wc -c <out))); beachside_e=$(($(wc -c <err)))",
    `printf '${POLL_RECORD} %s %s %s\\n' "$beachside_x" "$beachside_o" "$beachside_e"`,
    `tail -c +${offsets.stdout + 1} out | head -c ${POLL_BYTES} | base64 | tr -d '\\n'; printf '\\n'`,
    `tail -c +${offsets.stderr + 1} err | head -c ${POLL_BYTES} | base64 | tr -d '\\n'; printf '\\n'`,
  ].join("\n");
}

const Base64 = /^[A-Za-z0-9+/]*={0,2}$/;

const PollLine = new RegExp(`^${POLL_RECORD} (-|\\d{1,3}) (\\d{1,15}) (\\d{1,15})$`);

type Poll =
  | { gone: true }
  | {
      gone: false;
      exit: number | undefined;
      sizes: { stdout: number; stderr: number };
      stdout: Uint8Array;
      stderr: Uint8Array;
    };

export function parsePoll(text: string): Poll | null {
  if (text === `${POLL_RECORD} gone\n`) return { gone: true };
  const [header = "", out = "", err = "", rest] = text.split("\n");
  const match = PollLine.exec(header);

  if (!match || rest !== "" || !Base64.test(out) || !Base64.test(err)) return null;
  const stdout = Buffer.from(out, "base64");
  const stderr = Buffer.from(err, "base64");

  if (stdout.toString("base64") !== out || stderr.toString("base64") !== err) return null;

  return {
    gone: false,
    exit: match[1] === "-" ? undefined : Number(match[1]),
    sizes: { stdout: Number(match[2]), stderr: Number(match[3]) },
    stdout: new Uint8Array(stdout),
    stderr: new Uint8Array(stderr),
  };
}

const signalNames = { SIGTERM: "TERM", SIGKILL: "KILL" } as const;

export async function observeJob(
  options: JobOptions,
  reference: ProcessReference,
  input: {
    format: "text" | "bytes";
    capture?: { maxBytes: number };
    fromEnd: boolean;
  },
  ctx: ProcessStartContext,
): Promise<NativeProcess> {
  if (input.format === "bytes" && !ctx.onOutputBytes)
    throw new AdapterError("UNSUPPORTED", "Render binary output requires a byte consumer hook");

  const { run } = options;
  const dir = quote(reference.directory);
  const controller = new AbortController();
  const exited = deferred<NativeProcessExit>();
  const output = deferred<void>();
  const capture = input.capture ? deferred<ExecValue>() : undefined;
  const captureLimit = input.capture?.maxBytes ?? 0;
  const captured = { stdout: new Array<Uint8Array>(), stderr: new Array<Uint8Array>() };
  let capturedBytes = 0;
  let truncated = false;
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const offsets = { stdout: 0, stderr: 0 };
  let confirmedExit: NativeProcessExit | undefined;
  let outputDetached = false;
  let detached = false;
  const fail = () => new AdapterError("UNAVAILABLE", "Render process observation failed");

  const request = (): ReadContext => ({
    signal: controller.signal,
    deadline: Date.now() + options.requestSeconds * 1000,
  });

  const poll = async (context: ReadContext) => {
    const parsed = parsePoll((await run(pollScript(reference.directory, offsets), context)).stdout);

    if (!parsed) throw fail();

    return parsed;
  };

  if (input.fromEnd) {
    const first = await poll({ signal: ctx.signal, deadline: ctx.deadline });

    if (first.gone) throw new AdapterError("NOT_FOUND", "Render process is absent");
    offsets.stdout = first.sizes.stdout;
    offsets.stderr = first.sizes.stderr;
  }

  const deliver = async (stream: "stdout" | "stderr", bytes: Uint8Array) => {
    for (let index = 0; index < bytes.length; index += DELIVERY_BYTES) {
      deliverSegment(stream, bytes.subarray(index, index + DELIVERY_BYTES));
      await yieldOutput();
    }
  };

  const deliverSegment = (stream: "stdout" | "stderr", bytes: Uint8Array) => {
    if (!bytes.length) return;

    if (capture) {
      const take = Math.min(bytes.length, captureLimit - capturedBytes);

      if (take > 0) captured[stream].push(bytes.slice(0, take));
      capturedBytes += take;

      if (take < bytes.length) truncated = true;
    }

    if (outputDetached || detached) return;

    try {
      if (input.format === "bytes") ctx.onOutputBytes!({ stream, bytes });
      else {
        const text = decoders[stream].decode(bytes, { stream: true });

        if (text) ctx.onOutput({ stream, text });
      }
    } catch (error) {
      outputDetached = true;
      output.reject(error instanceof Error ? error : fail());
    }
  };

  async function observe() {
    let failures = 0;

    while (!controller.signal.aborted) {
      let result: Poll;

      if (await options.held?.()) {
        await sleep(options.pollMs, controller.signal);
        continue;
      }

      try {
        result = await poll(request());
        failures = 0;
      } catch (error) {
        if (controller.signal.aborted) return;

        if (++failures >= POLL_FAILURES) throw error;
        await sleep(options.pollMs, controller.signal);
        continue;
      }

      if (result.gone) throw fail();
      await deliver("stdout", result.stdout);
      await deliver("stderr", result.stderr);
      offsets.stdout += result.stdout.length;
      offsets.stderr += result.stderr.length;

      const drained =
        offsets.stdout >= result.sizes.stdout && offsets.stderr >= result.sizes.stderr;

      if (result.exit !== undefined && drained) {
        confirmedExit = { exitCode: result.exit };

        if (input.format === "text" && !outputDetached && !detached)
          for (const stream of ["stdout", "stderr"] as const) {
            const text = decoders[stream].decode();

            if (text) ctx.onOutput({ stream, text });
          }

        exited.resolve(confirmedExit);

        capture?.resolve({
          exitCode: confirmedExit.exitCode,
          stdout: new Uint8Array(Buffer.concat(captured.stdout)),
          stderr: new Uint8Array(Buffer.concat(captured.stderr)),
          truncated,
        });
        output.resolve();

        return;
      }

      if (!drained) continue;
      await sleep(options.pollMs, controller.signal);
    }
  }

  void observe()
    .catch(() => undefined)
    .then(() => {
      if (confirmedExit) return;
      const error = fail();
      exited.reject(error);
      output.reject(error);
      capture?.reject(error);
    });

  const control = async (script: string, context: ReadContext) => {
    if (detached) throw fail();

    if (await options.held?.())
      throw new AdapterError(
        "CONFLICT",
        "Render sandbox is suspended; resume it before controlling the process",
      );

    return (await run(`cd ${dir} 2>/dev/null || { echo gone; exit 0; }\n${script}`, context))
      .stdout;
  };

  async function sendSignal(signal: ProcessSignal, context: ReadContext) {
    const name = signalNames[signal];

    const answer = await control(
      `if [ -f exit ] || [ ! -s pid ]; then echo gone; elif kill -${name} "-$(cat pid)" 2>/dev/null; then echo ok; else echo gone; fi`,
      context,
    );

    return { status: answer.trim() === "ok" ? ("requested" as const) : ("not-found" as const) };
  }

  async function disconnect() {
    if (detached) return;
    detached = true;
    controller.abort();

    if (!confirmedExit) exited.reject(fail());
    output.reject(fail());
    capture?.reject(fail());
  }

  return {
    reference,
    signal: sendSignal,
    terminate: (context) => sendSignal("SIGKILL", context),
    disconnect,
    detach: disconnect,
    async detachOutput() {
      outputDetached = true;
      output.reject(fail());
    },
    get confirmedExit() {
      return confirmedExit;
    },
    outputDone: output.promise,
    capture: capture?.promise,
    wait: () => exited.promise,
    async status(context) {
      const observedAt = new Date().toISOString();

      if (confirmedExit) return { state: "exited", exit: confirmedExit, observedAt };

      const answer = (
        await control(
          'if [ -f exit ]; then printf "exit %s\\n" "$(cat exit)"; elif [ -s pid ] && kill -0 "-$(cat pid)" 2>/dev/null; then echo running; else echo unknown; fi',
          context,
        )
      ).trim();

      const code = /^exit (\d{1,3})$/.exec(answer);

      if (code) return { state: "exited", exit: { exitCode: Number(code[1]) }, observedAt };

      return { state: answer === "running" ? "running" : "unknown", observedAt };
    },
    async write(bytes, context) {
      if (reference.stdin !== "pipe")
        throw new AdapterError("UNSUPPORTED", "This Render process has closed stdin");

      for (let index = 0; index < bytes.length; index += MAX_WRITE_BYTES) {
        const answer = (
          await control(
            `if [ -f exit ] || [ ! -s holder ]; then echo gone; else printf %s ${quote(Buffer.from(bytes.subarray(index, index + MAX_WRITE_BYTES)).toString("base64"))} | base64 -d | timeout 10 sh -c 'cat >>in'; beachside_s=$?; if [ $beachside_s = 0 ]; then echo ok; elif [ $beachside_s = 124 ]; then echo timeout; else echo failed; fi; fi`,
            context,
          )
        ).trim();

        if (answer === "gone")
          throw new AdapterError("NOT_FOUND", "Render process stdin is closed or absent");

        if (answer === "timeout")
          throw new AdapterError(
            "TIMEOUT",
            "Render process did not read its stdin in time; part of the input may have been written",
          );

        if (answer !== "ok")
          throw new AdapterError(
            "UNAVAILABLE",
            "Render process stdin write failed; part of the input may have been written",
          );
      }
    },
    async closeStdin(context) {
      if (reference.stdin !== "pipe")
        throw new AdapterError("UNSUPPORTED", "This Render process has closed stdin");

      const answer = await control(
        'if [ -s holder ] && kill "$(cat holder)" 2>/dev/null; then : >holder; echo ok; elif [ -f holder ]; then echo ok; else echo gone; fi',
        context,
      );

      if (answer.trim() !== "ok") throw new AdapterError("NOT_FOUND", "Render process is absent");
    },
  };
}

export function parseLauncher(text: string): string | null {
  const match = new RegExp(`^${PROCESS_RECORD} (\\S+)\\n$`).exec(text);
  const directory = Directory.safeParse(match?.[1]);

  return directory.success ? directory.data : null;
}
