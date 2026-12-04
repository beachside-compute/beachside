import { type AdapterDefinition, type HostContext, type RuntimeSession } from "./index";
import { z } from "zod";

const Empty = z.strictObject({});

const Requested = z.looseObject({
  resources: z.object({ vcpus: z.number(), memoryMiB: z.number() }).partial().optional(),
  region: z.string().optional().catch(undefined),
});

export type BoundAdapter = AdapterDefinition<typeof Empty, typeof Empty, RuntimeSession> & {
  readonly bound: true;
  /** The size the bound config asks for, if any; usage reports fall back to it. */
  readonly resources?: { vcpus?: number; memoryMiB?: number };
  /** The region the bound config asks for, if any; usage reports fall back to it. */
  readonly region?: string;
};

/** Bind first-party provider settings while retaining the public adapter connection lifecycle. */
export function bindAdapter<C extends z.ZodType, K extends z.ZodType, S extends RuntimeSession>(
  definition: AdapterDefinition<C, K, S>,
  config: z.input<C>,
  credentials: z.input<K>,
): BoundAdapter {
  const bound = {
    name: definition.name,
    displayName: definition.displayName,
    config: Empty,
    credentials: Empty,
    async connect({ host }: { host: HostContext }) {
      return definition.connect({
        config: definition.config.parse(config),
        credentials: definition.credentials.parse(credentials),
        host,
      });
    },
  };

  const { resources, region } = Requested.safeParse(config).data ?? {};

  return Object.freeze({
    ...bound,
    bound: true as const,
    ...(resources && { resources }),
    ...(region && { region }),
  });
}
