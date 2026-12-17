import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { connection } from "./connect";
import type { Cli, Inbox } from "./operator";

export const ok = <T>(data: T) => ({ code: 0, output: JSON.stringify({ ok: true, data }) });

export const missing = {
  code: 1,
  output: JSON.stringify({ ok: false, error: { code: "NOT_FOUND" } }),
};

const request = z.object({
  action: z.enum(["probe", "prepare", "subscribe"]),
  base: z.string().optional(),
  instructions: z.string().optional(),
  script: z.string().optional(),
  taskOnly: z.object({ id: z.string(), url: z.string() }).optional(),
  revision: z.string().nullable().optional(),
  token: z
    .string()
    .regex(/^bci_[a-zA-Z0-9_-]{43}$/)
    .optional(),
});

export function fixture() {
  const inboxId = randomUUID();
  const origin = "https://cloud.example.org";
  const options = connection.parse({ sandbox: "box", inbox: "signals" });

  const item: Inbox = {
    name: options.inbox,
    inboxId,
    orgId: "team",
    org: "team",
    state: "running",
    endpoint: origin + "/api/hooks/inboxes/" + randomUUID(),
    mcp: origin + "/api/inboxes/" + inboxId + "/mcp",
    source: { kind: "custom" },
    subscription: { name: "webhook.received", arguments: { inboxId } },
    readers: [],
    destinations: [],
  };

  const target = "sub_" + "a".repeat(48);
  const key = "mcp-beachside-123";
  const scriptPattern = new RegExp("^beachside-" + key + "-[a-f0-9]{16}\\.py$");

  const settings = {
    fail: "",
    protected: false,
    base: "",
    task: "",
    script: "",
    get filtered() {
      return scriptPattern.test(this.script);
    },
  };

  const calls: string[] = [];

  let reader: string | null = null,
    id: string | null = null,
    url: string | null = null;

  let secret: string | undefined;
  let revision: string | null = null;

  const replied = <T>(receipt: T) =>
    ok({ exitCode: 0, truncated: false, stdout: JSON.stringify(receipt) });

  const cli: Cli = async (args, stdin) => {
    const [op, verb] = args;
    calls.push(op === "inbox" ? verb : op);

    if (op === "inspect")
      return ok({
        name: "box",
        id: "id-1",
        info: { idleStop: { status: "known", value: { wakesOnRequest: true } } },
      });

    if (op === "preview" && verb === "id-1" && args[2] === "8644")
      return ok({
        access: settings.protected ? "protected" : "public",
        url: "https://[2606:4700::1111]:9443/",
      });

    if (op === "inbox" && verb === "inspect") return ok(item);

    if (
      op === "inbox" &&
      verb === "grant" &&
      reader &&
      args.includes(reader) &&
      args.includes("--webhook") &&
      args.includes("--secret-stdin") &&
      stdin &&
      stdin === secret &&
      !args.join(" ").includes(stdin)
    ) {
      item.readers.push({ label: reader, webhook: true });

      return ok({
        action: "grant",
        orgId: item.orgId,
        inboxId: settings.fail === "identity" ? randomUUID() : inboxId,
      });
    }

    if (
      op !== "exec" ||
      verb !== "id-1" ||
      !args.includes("--stdin") ||
      !args.includes("--no-trace") ||
      !stdin
    )
      throw new Error("Unexpected CLI request");
    const req = request.parse(JSON.parse(stdin));
    calls.push(req.action);

    if (req.action === "probe")
      return replied({
        key,
        reader,
        url,
        port: 8644,
        base: settings.base,
        enabled: true,
        id,
        revision,
        filtered: settings.filtered,
      });

    if (req.revision !== revision) return replied({ error: "changed" });

    if (req.action === "prepare") {
      if (
        req.taskOnly &&
        (req.taskOnly.id !== id || req.taskOnly.url !== url || req.token || req.script)
      )
        return replied({ error: "changed" });

      if (req.script && !scriptPattern.test(req.script)) return replied({ error: "changed" });

      if (req.instructions) settings.task = req.instructions;

      if (req.script) settings.script = req.script;
      revision = createHash("sha256")
        .update(JSON.stringify([settings.task, settings.script]))
        .digest("hex");

      if (req.token) {
        secret = req.token;

        if (args.join(" ").includes(secret)) throw new Error("Credential on command line");
        reader = "hermes-" + createHash("sha256").update(secret).digest("hex").slice(0, 24);
      }

      return replied({ reader, revision });
    }

    if (settings.fail === "challenge") return replied({ error: "challenge" });

    if (!req.base) throw new Error("Callback missing");
    url = req.base + "/webhooks/" + key;
    id = target;
    item.destinations.push({
      id,
      mode: "mcp",
      host: new URL(url).host,
      expiresAt: settings.fail === "ttl" ? 1 : null,
      status: { active: true },
    });

    return replied({ id });
  };

  return { cli, item, options, settings, calls, target };
}
