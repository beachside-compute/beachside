import { boxd } from "@beachside/boxd";
import { Beachside, NonzeroExitError } from "beachside";
import type { BeachsideClient, ExecInput, ExecOutput, SandboxHandle } from "beachside";

/** Every boxd machine this recipe creates carries this label so sweeps can find leftovers. */
export const LABEL_KEY = "beachside.test-pruner";

export const DEFAULT_LIFETIME_SECONDS = 1_800;

export const DEFAULT_FX_DIR = "$HOME/.fx/bin";

export const DEFAULT_GATEWAY: Gateway = "kilo";

export const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1017";

export type Gateway = "kilo" | "openrouter" | "vercel";

export const GATEWAYS = {
  kilo: { name: "Kilo AI Gateway", integration: "kilo", prefix: "KILO", mode: "openai" },
  openrouter: {
    name: "OpenRouter",
    integration: "openrouter",
    prefix: "OPENROUTER",
    mode: "openai",
  },
  vercel: {
    name: "Vercel AI Gateway",
    integration: "vercel",
    prefix: "AI_GATEWAY",
    mode: "vercel",
  },
} as const satisfies Record<
  Gateway,
  { name: string; integration: string; prefix: string; mode: "openai" | "vercel" }
>;

export interface SelectedGateway {
  id: Gateway;
  name: string;
  integration: string;
  prefixes: string[];
  mode: "openai" | "vercel";
  model: string;
}

export function selectGateway(env: Record<string, string | undefined>): SelectedGateway {
  const raw = env.TEST_PRUNER_GATEWAY?.trim() || DEFAULT_GATEWAY;

  if (raw !== "kilo" && raw !== "openrouter" && raw !== "vercel")
    throw new Error(
      `TEST_PRUNER_GATEWAY must be kilo, openrouter or vercel, not ${JSON.stringify(raw)}.`,
    );

  const gateway = GATEWAYS[raw];
  const integration = env.TEST_PRUNER_GATEWAY_INTEGRATION?.trim() || gateway.integration;
  const prefixes = [...new Set([integration.replaceAll("-", "_").toUpperCase(), gateway.prefix])];

  return {
    id: raw,
    name: gateway.name,
    integration,
    prefixes,
    mode: gateway.mode,
    model: env.TEST_PRUNER_MODEL?.trim() || DEFAULT_MODEL,
  };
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

/** Blank out broker grants, GitHub tokens, boxd secrets, and API keys before logging. */
export function redact(text: string): string {
  return text.replace(
    /\b(bsg_|bsi_|bxds_|bxdm_|github_pat_|gh[pousr]_|sk-|vck_)[A-Za-z0-9_-]{8,}/g,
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

export interface BoxdSetup {
  apiKey: string;
  org: string;
  region?: string;
  image?: string;
  allowHosts?: string[];
  lifetimeSeconds: number;
}

export function connectBoxd(setup: BoxdSetup, signal: AbortSignal): Promise<BeachsideClient> {
  return Beachside.connect(
    boxd({
      apiKey: setup.apiKey,
      org: setup.org,
      ...(setup.region !== undefined && { region: setup.region }),
      ...(setup.image !== undefined && { image: setup.image }),
      network:
        setup.allowHosts && setup.allowHosts.length > 0 ? { allow: setup.allowHosts } : "internet",
      lifecycle: { lifetimeSeconds: setup.lifetimeSeconds },
    }),
    { signal },
  );
}
