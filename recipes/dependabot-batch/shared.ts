import { upstashBox } from "@beachside/upstash-box";
import { Beachside, NonzeroExitError } from "beachside";
import type { BeachsideClient, ExecInput, ExecOutput, SandboxHandle } from "beachside";

/** Upstash Box enforces a 20-character `key:value` limit per label. */
export const BOX_LABELS = { job: "dep-batch" } as const satisfies Record<string, string>;

export const DEFAULT_LIFETIME_SECONDS = 1_800;

export const PI_VERSION = "1.8.0";

export const TOOLS_DIR = "/workspace/home/.pi-tools";

export const PI_BIN = `${TOOLS_DIR}/bin/pi`;

export const PI_CONFIG_PATH = "/workspace/home/.pi/agent/models.json";

export const DEFAULT_GATEWAY: Gateway = "kilo";

export const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1017";

export type Gateway = "kilo" | "openrouter";

export const GATEWAYS = {
  kilo: { name: "Kilo AI Gateway", integration: "kilo", prefix: "KILO" },
  openrouter: { name: "OpenRouter", integration: "openrouter", prefix: "OPENROUTER" },
} as const satisfies Record<Gateway, { name: string; integration: string; prefix: string }>;

export interface SelectedGateway {
  id: Gateway;
  name: string;
  integration: string;
  prefixes: string[];
  model: string;
}

export function selectGateway(env: Record<string, string | undefined>): SelectedGateway {
  const raw = env.DEPENDABOT_BATCH_GATEWAY?.trim() || DEFAULT_GATEWAY;

  if (raw !== "kilo" && raw !== "openrouter")
    throw new Error(
      `DEPENDABOT_BATCH_GATEWAY must be kilo or openrouter, not ${JSON.stringify(raw)}.`,
    );

  const gateway = GATEWAYS[raw];
  const integration = env.DEPENDABOT_BATCH_GATEWAY_INTEGRATION?.trim() || gateway.integration;
  const prefixes = [...new Set([integration.replaceAll("-", "_").toUpperCase(), gateway.prefix])];

  return {
    id: raw,
    name: gateway.name,
    integration,
    prefixes,
    model: env.DEPENDABOT_BATCH_MODEL?.trim() || DEFAULT_MODEL,
  };
}

/**
 * Node snippet run inside the sandbox to write Pi's `models.json` from the broker grant's
 * environment variables without exposing the base URL or token to the host script.
 */
export function modelsScript(gateway: SelectedGateway, path: string = PI_CONFIG_PATH): string {
  const config = {
    providers: {
      [gateway.id]: {
        name: gateway.name,
        api: "openai-completions",
        apiKey: `$${gateway.prefixes[0]}_API_KEY`,
        models: [
          {
            id: gateway.model,
            name: gateway.model,
            input: ["text"],
            contextWindow: 128_000,
            maxTokens: 8_192,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            compat: {
              maxTokensField: "max_tokens",
              supportsDeveloperRole: false,
              supportsStore: false,
            },
          },
        ],
      },
    },
  };

  return [
    'const fs = require("node:fs");',
    `const prefix = ${JSON.stringify(gateway.prefixes)}.find((p) => process.env[p + "_BASE_URL"]);`,
    `if (!prefix) { console.error(${JSON.stringify(`The grant did not set ${gateway.prefixes.map((p) => `${p}_BASE_URL`).join(" or ")}; check the ${gateway.integration} integration.`)}); process.exit(1); }`,
    `const config = ${JSON.stringify(config)};`,
    `config.providers[${JSON.stringify(gateway.id)}].baseUrl = process.env[prefix + "_BASE_URL"];`,
    `config.providers[${JSON.stringify(gateway.id)}].apiKey = "$" + prefix + "_API_KEY";`,
    `fs.mkdirSync(${JSON.stringify(path.slice(0, path.lastIndexOf("/")))}, { recursive: true, mode: 0o700 });`,
    `fs.writeFileSync(${JSON.stringify(path)}, JSON.stringify(config, null, 2), { mode: 0o600 });`,
  ].join("\n");
}

/** Minimal sandbox surface used by this recipe so offline tests can pass a scripted fake. */
export type Box = Pick<SandboxHandle, "exec" | "readFile" | "writeFile">;

export async function run(box: Box, input: ExecInput, signal: AbortSignal): Promise<ExecOutput> {
  try {
    return await box.exec(input, { signal });
  } catch (error) {
    if (error instanceof NonzeroExitError) return error.result;

    throw error;
  }
}

export function redact(text: string): string {
  return text.replace(
    /\b(bsg_|bsi_|github_pat_|gh[pousr]_|sk-)[A-Za-z0-9_-]{8,}/g,
    (_, prefix: string) => `${prefix}[redacted]`,
  );
}

export function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim();

  if (!value) throw new Error(`Set ${name}.`);

  return value;
}

export async function sh(
  box: Box,
  script: string,
  stage: string,
  signal: AbortSignal,
  options: { cwd?: string; env?: Record<string, string>; deadlineSeconds?: number } = {},
): Promise<ExecOutput> {
  const result = await run(
    box,
    {
      command: { kind: "argv", argv: ["/bin/sh", "-c", script] },
      ...(options.cwd !== undefined && { cwd: options.cwd }),
      ...(options.env !== undefined && { env: options.env }),
      deadlineSeconds: options.deadlineSeconds ?? 300,
      maxOutputBytes: 131_072,
    },
    signal,
  );

  if (result.exitCode !== 0) {
    const reason = redact(
      result.stderrText({ full: true }).trim().split("\n").at(-1)?.slice(0, 300) ?? "",
    );

    throw new Error(`${stage} failed (exit ${result.exitCode}).${reason ? ` ${reason}` : ""}`);
  }

  return result;
}

export interface UpstashSetup {
  apiKey: string;
  lifetimeSeconds: number;
  allowHosts?: string[];
}

export function connectUpstash(setup: UpstashSetup, signal: AbortSignal): Promise<BeachsideClient> {
  return Beachside.connect(
    upstashBox({
      apiKey: setup.apiKey,
      boxKind: "ephemeral",
      image: "node",
      network:
        setup.allowHosts && setup.allowHosts.length > 0 ? { allow: setup.allowHosts } : "internet",
      lifecycle: { lifetimeSeconds: setup.lifetimeSeconds },
    }),
    { signal },
  );
}
