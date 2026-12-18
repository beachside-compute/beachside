import { z } from "zod";
import type { Flags } from "./commands";
import { registerSecret, usage } from "./output";
import { change, inboxName, receiptId, uuid, defaultEventName } from "./inbox-contract";
import type { Change } from "./inbox-contract";

export const inboxActions = [
  "list",
  "inspect",
  "activity",
  "create",
  "update",
  "test",
  "rotate",
  "grant",
  "revoke",
  "connect",
  "disconnect",
  "pause",
  "resume",
  "replay",
  "remove",
  "claim",
  "ack",
] as const;

const action = z.enum(inboxActions);

const option = (value: string, description: string) => ({
  type: "string" as const,
  value,
  description,
});

const toggle = (description: string) => ({ type: "boolean" as const, description });

export const inboxFlags = {
  storage: toggle("Check storage across active inboxes when listing"),
  days: option("count", "Activity over 1 (default), 7 or 30 days"),
  source: option("kind", "Set a custom, github or sentry source"),
  "event-name": option("name", "Custom event name (default webhook.received)"),
  auth: option("scheme", "Custom source authentication, hmac (default) or bearer"),
  field: {
    ...option(
      "key:type",
      "Select a custom field (json, string, integer, number or boolean). Append ? for optional. Omit to keep all JSON",
    ),
    multiple: true,
  },
  "repository-id": option("id", "GitHub repository ID, also optional with Sentry"),
  "github-event": option("event", "GitHub event, issues, pull_request or push"),
  project: option("id", "Sentry project ID"),
  installation: option("uuid", "Sentry integration installation UUID"),
  label: option("name", "Reader or managed destination name"),
  webhook: toggle("Allow this reader to register its own HTTPS callbacks"),
  url: option("https-url", "Public callback address without credentials or a query"),
  "url-env": option("variable", "Read the full callback address from this environment variable"),
  target: option("id", "Destination ID from inspection to disconnect or replay to"),
  "attempt-before": option(
    "sequence",
    "Inspect older delivery attempts for --event using nextAttemptBefore",
  ),
  before: option("sequence", "List older receipts using nextBefore from inspection"),
  event: option("id", "Receipt ID to inspect or replay"),
  data: toggle(
    "Include the full payload for an owner or inboxes:manage key in JSON receipt inspection",
  ),
  "dry-run": toggle("Preview without submitting credentials or applying the change"),
  yes: toggle("Confirm permanent inbox removal"),
  "secret-env": option("variable", "Read a credential from the named environment variable"),
  apply: option("plan-id", "Apply a reviewed plan while the identity and settings still match"),
  "secret-stdin": toggle(
    "Supply a source secret, signing key or reader token on stdin. Grant defaults to the OS keychain",
  ),
  "max-events": option("count", "Claim at most 1 to 50 events"),
  lease: option("uuid", "Acknowledge this claim after processing the batch"),
  "accept-gap": toggle("Confirm reconciliation of a truncated batch when acknowledging it"),
};

type Authorization = { apply?: string; dryRun: boolean; secret: boolean; secretEnv?: string };

export type Command =
  | { action: "list"; storage: boolean }
  | { action: "activity"; name: string; days: 1 | 7 | 30 }
  | {
      action: "inspect";
      name: string;
      before?: number;
      event?: string;
      attemptBefore?: number;
      data: boolean;
    }
  | {
      action: "claim" | "ack";
      inboxId: string;
      maxEvents?: number;
      lease?: string;
      acceptGap: boolean;
    }
  | ({ action: "write"; name: string; input: Change | { action: "test" } } & Authorization);

const decimal = z
  .string()
  .regex(/^[1-9]\d{0,14}$/)
  .transform(Number);

export function parseInbox(
  flags: Flags,
  env: Record<string, string | undefined>,
  json: boolean,
): Command {
  const [verb, target, ...rest] = flags.positionals;
  const parsed = action.safeParse(verb);

  if (!parsed.success || rest.length)
    throw usage("Use beachside inbox <action> [name]. See beachside inbox --help.");
  const op = parsed.data;
  const text = (key: string) => flags.string(key);

  const only = (...allowed: string[]) => {
    for (const key of Object.keys(inboxFlags)) {
      if (flags.has(key) && !allowed.includes(key))
        throw usage("Unexpected --" + key + " for inbox " + op);
    }
  };

  if (op === "list") {
    only("storage");

    if (target !== undefined) throw usage("List takes no inbox name");

    return { action: op, storage: flags.bool("storage") };
  }

  if (op === "claim" || op === "ack") {
    const id = uuid.safeParse(target);

    if (!id.success)
      throw usage("Use the immutable inbox UUID from inspection for a reader operation");

    if (op === "claim") {
      only("max-events");
      const limit = decimal.pipe(z.int().max(50)).optional().safeParse(text("max-events"));

      if (!limit.success) throw usage("Use --max-events with a count from 1 to 50");

      return { action: op, inboxId: id.data, maxEvents: limit.data, acceptGap: false };
    }

    only("lease", "accept-gap");
    const lease = uuid.safeParse(text("lease"));

    if (!lease.success) throw usage("Pass the UUID returned by claim with --lease");

    return { action: op, inboxId: id.data, lease: lease.data, acceptGap: flags.bool("accept-gap") };
  }

  const name = inboxName.safeParse(target);

  if (!name.success)
    throw usage(
      "Choose a lowercase inbox name with up to 48 letters, digits or hyphens, starting with a letter",
    );

  if (op === "activity") {
    only("days");
    const days = decimal.pipe(z.literal([1, 7, 30])).safeParse(text("days") ?? "1");

    if (!days.success) throw usage("Use --days 1, 7 or 30 for inbox activity");

    return { action: op, name: name.data, days: days.data };
  }

  if (op === "inspect") {
    only("before", "event", "data", "attempt-before");
    const attempt = decimal.optional().safeParse(text("attempt-before"));
    const event = receiptId.optional().safeParse(text("event"));
    const before = decimal.optional().safeParse(text("before"));
    const data = flags.bool("data");

    if (!event.success || !before.success || (event.data && before.data))
      throw usage("Use either --event <receipt ID> or --before <nextBefore>");

    if (!attempt.success || (attempt.data && !event.data))
      throw usage("Use --attempt-before with --event and nextAttemptBefore from a receipt");

    if (data && (!event.data || !json)) throw usage("Use --data with --event and --json");

    return {
      action: op,
      name: name.data,
      event: event.data,
      before: before.data,
      attemptBefore: attempt.data,
      data,
    };
  }

  const apply = text("apply");

  if (
    apply !== undefined &&
    !/^[a-f0-9-]{36}\.\d{13}\.[A-Za-z0-9_-]{43}\.[0-9a-f]{64}$/.test(apply)
  )
    throw usage("Supply the complete plan ID returned by preview with --apply");
  const key = ["create", "rotate", "test", "connect"].includes(op);
  const dryRun = flags.bool("dry-run");
  const secretEnv = text("secret-env");
  const stdin = flags.bool("secret-stdin");

  if (secretEnv !== undefined && (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(secretEnv) || stdin))
    throw usage("Select one credential with --secret-env NAME or --secret-stdin");
  const secret = stdin || secretEnv !== undefined;

  if (dryRun && (apply || secret || flags.bool("yes")))
    throw usage("Use --dry-run without --apply, --yes or a credential");

  if (op === "remove" && !dryRun && !apply && !flags.bool("yes"))
    throw usage(
      "Permanent removal deletes this inbox and its history. Confirm with --yes or preview with --dry-run.",
    );

  if (op !== "update" && op !== "grant" && secret !== Boolean(!dryRun && key))
    throw usage(
      key
        ? "Use --secret-stdin or --secret-env NAME, or preview with --dry-run."
        : "This action does not use a secret.",
    );

  function accepts(...args: string[]) {
    only(
      "apply",
      "dry-run",
      "secret-stdin",
      "secret-env",
      ...(op === "remove" ? ["yes"] : []),
      ...args,
    );
  }

  function input() {
    switch (op) {
      case "create":
      case "update": {
        const kind = text("source");
        const repositoryId = text("repository-id");

        if (kind === "custom") {
          accepts("source", "event-name", "field", "auth");
          const fields = new Map<string, string>();

          for (const pair of flags.strings("field")) {
            const [field, type, ...tail] = pair.split(":");

            if (!field || !type || tail.length || fields.has(field))
              throw usage("Use --field <name>:<type> once per selected field");
            fields.set(field, type);
          }

          return {
            action: op,
            source: {
              kind,
              name: text("event-name") ?? defaultEventName,
              auth: text("auth") ?? "hmac",
              ...(fields.size > 0 && { fields: Object.fromEntries(fields) }),
            },
          };
        }

        if (kind === "github") {
          accepts("source", "repository-id", "github-event");

          return { action: op, source: { kind, event: text("github-event"), repositoryId } };
        }

        if (kind === "sentry") {
          accepts("source", "repository-id", "installation", "project");

          return {
            action: op,
            source: {
              kind,
              installation: text("installation"),
              project: text("project"),
              ...(repositoryId !== undefined && { repositoryId }),
            },
          };
        }

        throw usage("Choose --source custom, github or sentry");
      }

      case "grant":
        accepts("label", "webhook");

        return { action: op, label: text("label"), webhook: flags.bool("webhook") };
      case "revoke":
        accepts("label");

        return { action: op, label: text("label") };
      case "connect": {
        accepts("label", "url", "url-env");
        const variable = text("url-env");
        const literal = text("url");

        if (
          (variable === undefined) === (literal === undefined) ||
          (variable !== undefined && !/^[A-Za-z_][A-Za-z_0-9]*$/.test(variable)) ||
          literal?.includes("?")
        )
          throw usage(
            "Choose one public --url or use --url-env NAME for a URL containing sensitive values",
          );

        const url = variable ? env[variable] : literal;

        if (variable && url) {
          registerSecret(url);

          if (URL.canParse(url)) registerSecret(new URL(url).href);
        }

        return { action: op, label: text("label"), url };
      }

      case "disconnect":
        accepts("target");

        return { action: op, target: text("target") };
      case "replay":
        accepts("target", "event");

        return { action: op, target: text("target"), eventId: text("event") };
      default:
        accepts();

        return { action: op };
    }
  }

  const result = z
    .union([change, z.strictObject({ action: z.literal("test") })])
    .safeParse(input());

  if (!result.success) {
    if (op === "create" || op === "update")
      throw usage(
        "Check the source settings. Use --field key:type for optional selection, or omit it to retain all JSON. GitHub requires --repository-id and --github-event. Sentry requires --installation and --project.",
      );

    if (op === "connect")
      throw usage(
        "Connect requires --label and a public HTTPS hostname or IP address outside Beachside domains, without user information or a fragment",
      );

    if (op === "replay" || op === "disconnect")
      throw usage(
        "Use --target with a destination ID from inspect. Replay also needs --event with a retained receipt ID.",
      );
    throw usage("Use --label with a valid reader name");
  }

  return { action: "write", input: result.data, name: name.data, apply, dryRun, secret, secretEnv };
}
