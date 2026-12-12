import { AdapterImage } from "beachside";
import { main } from "../src/cli";
import { redact } from "../src/output";

export type CliResult = { code: number; stdout: string; stderr: string };

const passthroughProcessEnv = new Set(["NO_PROXY", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY"]);

type WriteCallback = (err?: Error | null) => void;

function appendChunk(target: Buffer[], chunk: string | Uint8Array): boolean {
  target.push(chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(chunk, "utf8"));

  return true;
}

function createWriteInterceptor(target: Buffer[]): typeof process.stdout.write {
  return (
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | WriteCallback,
    cb?: WriteCallback,
  ) => {
    appendChunk(target, chunk);

    const callback = encodingOrCb instanceof Function ? encodingOrCb : cb;

    callback?.();

    return true;
  };
}

export async function runCli(
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string | undefined>;
    stdin?: string | Uint8Array;
    stdinTerminal?: boolean;
    stderrTerminal?: boolean;
    signal?: AbortSignal;
  },
): Promise<CliResult> {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];

  const stdinBytes =
    options.stdin === undefined
      ? undefined
      : options.stdin instanceof Uint8Array
        ? options.stdin
        : new TextEncoder().encode(options.stdin);

  async function* stdin(): AsyncIterable<Uint8Array> {
    if (stdinBytes !== undefined && stdinBytes.byteLength > 0) yield stdinBytes;
  }

  // Expose BEACHSIDE_FAKE_* and proxy env on process.env for fake-adapter.ts and fetch().
  const previous = new Map<string, string | undefined>();
  const touched = new Set<string>();

  for (const key of Object.keys(process.env)) {
    if (key.startsWith("BEACHSIDE_FAKE_")) touched.add(key);
  }

  for (const key of Object.keys(options.env)) {
    if (key.startsWith("BEACHSIDE_FAKE_") || passthroughProcessEnv.has(key)) touched.add(key);
  }

  for (const key of touched) {
    previous.set(key, process.env[key]);
    const next = options.env[key];

    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }

  const originalImageDelete = AdapterImage.prototype.delete;
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);

  process.stdout.write = createWriteInterceptor(stdout);
  process.stderr.write = createWriteInterceptor(stderr);

  try {
    const code = await main(args, {
      allowBackgroundUpdateCheck: false,
      env: options.env,
      cwd: options.cwd,
      signal: options.signal ?? new AbortController().signal,
      stdin,
      stderrTerminal: options.stderrTerminal ?? false,
      stdinTerminal: options.stdinTerminal ?? false,
      streams: {
        stdout: (chunk) => appendChunk(stdout, chunk),
        stderr: (chunk) => appendChunk(stderr, chunk),
        ready: () => Promise.resolve(),
      },
    });

    return {
      code,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
    };
  } catch (error) {
    appendChunk(
      stderr,
      `beachside: internal error: ${redact(error instanceof Error ? (error.stack ?? error.message) : String(error))}\n`,
    );

    return {
      code: 125,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
    };
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    AdapterImage.prototype.delete = originalImageDelete;

    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
