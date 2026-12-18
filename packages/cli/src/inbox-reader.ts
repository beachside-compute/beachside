import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readerKey } from "./inbox-contract";
import type { Operator } from "./inbox-http";
import { CliError, registerSecret, usage } from "./output";
import {
  keychainAvailable,
  keychainReference,
  removeFromKeychain,
  storeInKeychain,
} from "./secrets";
import type { Session } from "./session";

const referencePrefix = "keychain://beachside/inbox.";

function scope(url: string, inboxId: string) {
  return createHash("sha256")
    .update(JSON.stringify([url, inboxId]))
    .digest("hex")
    .slice(0, 32);
}

export async function readerCredential(session: Session, url: string, inboxId: string) {
  const value = session.ctx.env.BEACHSIDE_INBOX_TOKEN;

  if (
    value?.startsWith(referencePrefix) &&
    !value.startsWith(referencePrefix + scope(url, inboxId) + ".")
  ) {
    throw usage("This reader reference belongs to a different Cloud origin or inbox");
  }

  const token = readerKey.safeParse(
    value && (await session.secret(value, "BEACHSIDE_INBOX_TOKEN")),
  );

  if (!token.success)
    throw new CliError(
      "UNAUTHENTICATED",
      "Set BEACHSIDE_INBOX_TOKEN to a reader credential or its secret store reference",
    );
  registerSecret(token.data);

  return token.data;
}

export async function grantLocalReader(
  { session, url }: Operator,
  inboxId: string,
  grant: (secret: string, readerRef: string) => Promise<number>,
) {
  const { env, signal } = session.ctx;

  if (!(await keychainAvailable(env)))
    throw new CliError(
      "SECRET_TOOL_MISSING",
      "No OS keychain is available to store the new reader credential",
      "Use --secret-stdin or --secret-env NAME with a token from the receiver's secret store.",
    );

  const readerRef = keychainReference("inbox", scope(url, inboxId), randomUUID());
  const token = "bci_" + randomBytes(32).toString("base64url");
  registerSecret(token);
  let stage: "storing" | "stored" | "submitting" = "storing";

  try {
    await storeInKeychain(readerRef, token, env, signal);
    stage = "stored";

    if ((await session.secret(readerRef, "inbox reader")) !== token) {
      throw new CliError(
        "SECRET_UNAVAILABLE",
        "Could not verify the new reader credential in the OS keychain",
      );
    }

    stage = "submitting";

    return await grant(token, readerRef);
  } catch (error) {
    // Preserve the token if a lost response could have left the grant active.
    if (stage === "submitting" && !(error instanceof CliError && error.outcome === "rejected"))
      throw error;

    const removed = await removeFromKeychain(readerRef, env, AbortSignal.timeout(5000)).catch(
      () => false,
    );

    if (stage !== "storing" && !removed && error instanceof CliError)
      throw new CliError(
        error.code,
        error.message,
        [error.hint, "Check the unused keychain item " + readerRef].filter(Boolean).join(" "),
      );
    throw error;
  }
}
