import { CloudSandboxId, StateClientError, type FleetSandbox } from "beachside/reporting";
import { cloudError } from "./cloud-store";
import { requireCloudStateClient } from "./cloud-state";
import type { Flags } from "./commands";
import { CliError, usage } from "./output";
import { renderRows } from "./profiles";
import type { Session } from "./session";
import { checkName } from "./store";

function fleetRows(rows: FleetSandbox[]): string {
  return renderRows([
    ["ID", "OWNER", "STATUS", "LAST SEEN"],
    ...rows.map((row) => [row.id, row.user.name, row.status, row.lastSeenAt ?? "-"]),
  ]);
}

/** Archives a sandbox's record in the org's fleet; the sandbox at the provider is untouched. */
export async function archiveCommand(session: Session, flags: Flags): Promise<number> {
  if (flags.positionals.length !== 1) throw usage("archive takes one sandbox name or sbx_ id");
  const target = flags.positionals[0]!;
  const client = await requireCloudStateClient(session);
  let id = target;
  let name = target;

  try {
    if (!CloudSandboxId.safeParse(target).success) {
      name = checkName(target);
      const rows: FleetSandbox[] = [];
      let cursor: string | undefined;

      do {
        const page = await client.fleet({ name, ...(cursor && { cursor }) });
        rows.push(...page.sandboxes);
        cursor = page.nextCursor ?? undefined;
      } while (cursor && rows.length <= 1);

      if (!rows.length)
        throw new CliError(
          "NOT_FOUND",
          `No sandbox named ${name} in the Beachside Cloud fleet`,
          "archived rows are hidden; pass an sbx_ id from the dashboard",
        );

      if (rows.length > 1)
        throw new CliError(
          "CONFLICT",
          `${rows.length} sandboxes named ${name} in the Beachside Cloud fleet:\n${fleetRows(rows)}`,
          `run \`beachside archive <id>\` with one of these ids`,
        );

      id = rows[0]!.id;
    }

    const archived = await client.archive(id);
    await (await session.recordCache())?.forget(target);

    session.ctx.out.success(
      { id: archived.id, name: name === id ? null : name, archivedAt: archived.archivedAt },
      [
        `archived ${name === id ? id : `${name} (${id})`}`,
        `This removes ${name} from the Beachside Cloud fleet and does not touch the sandbox at the provider.`,
      ].join("\n"),
    );
  } catch (cause) {
    if (cause instanceof StateClientError && cause.code === "NOT_FOUND" && name === id)
      throw new CliError("NOT_FOUND", `No sandbox ${id} in the Beachside Cloud fleet`);
    throw cause instanceof StateClientError ? cloudError(cause, name) : cause;
  }

  return 0;
}
