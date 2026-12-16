/** Model gateways the reviewer can use, both reached through the credential broker. */
export type Gateway = "kilo" | "openrouter";

export const DEFAULT_GATEWAY: Gateway = "kilo";

const DEEPSEEK_FLASH = "deepseek/deepseek-v4.1-flash-1017";

export const DEFAULT_MODEL = DEEPSEEK_FLASH;

/**
 * Each gateway is one broker integration. The grant sets `<PREFIX>_BASE_URL` (the broker's
 * OpenAI-compatible base for it) and `<PREFIX>_API_KEY` (the grant token) in every command.
 * `kilo` is what `beachside broker integration setup` creates for Kilo AI Gateway; `openrouter`
 * works whether the integration is the `openrouter` kind or an HTTP endpoint.
 */
export const GATEWAYS = {
  kilo: { name: "Kilo AI Gateway", integration: "kilo", prefix: "KILO" },
  openrouter: { name: "OpenRouter", integration: "openrouter", prefix: "OPENROUTER" },
} as const satisfies Record<Gateway, { name: string; integration: string; prefix: string }>;

export function selectGateway(env: Record<string, string | undefined>) {
  const value = env.REVIEW_GATEWAY?.trim() || DEFAULT_GATEWAY;

  if (value !== "kilo" && value !== "openrouter")
    throw new Error(`REVIEW_GATEWAY must be kilo or openrouter, not ${JSON.stringify(value)}.`);

  const gateway = GATEWAYS[value];
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  const integration = env.REVIEW_GATEWAY_INTEGRATION?.trim() || gateway.integration;
  // An HTTP endpoint's variables are named after its id (`kilo-gateway` sets KILO_GATEWAY_*); the
  // `openrouter` kind always sets OPENROUTER_*.
  const prefixes = [...new Set([integration.replaceAll("-", "_").toUpperCase(), gateway.prefix])];

  return {
    id: value,
    ...gateway,
    integration,
    prefixes,
    model: env.REVIEW_MODEL?.trim() || DEFAULT_MODEL,
    recoverOutputLimit:
      env.REVIEW_OUTPUT_LIMIT_RETRY === "true" && Number.isSafeInteger(attempt) && attempt > 1,
  };
}

export type SelectedGateway = ReturnType<typeof selectGateway>;

/**
 * A Node script, run in the sandbox, that writes Pi's `models.json` from the grant's variables.
 * The base URL only exists in the sandbox's command environment, and Pi reads the key itself
 * through `$<PREFIX>_API_KEY`, so neither value passes through this process. The first prefix
 * the grant set wins.
 */
export function modelsScript(
  gateway: SelectedGateway,
  path: string,
  purpose: "review" | "changelog",
) {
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
            // Leave room for tool calls and the review within the same output limit.
            samplingParams:
              purpose === "review" &&
              gateway.id === "openrouter" &&
              gateway.model === DEEPSEEK_FLASH
                ? { reasoning: { effort: gateway.recoverOutputLimit ? "none" : "low" } }
                : undefined,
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
