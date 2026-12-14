import { z } from "zod";

/**
 * What resets a sandbox's idle timer: requests arriving from outside (`inbound`), traffic the
 * sandbox opens itself (`outbound`), or Beachside calls such as exec and file transfers (`calls`).
 */
export const IdleActivity = z.enum(["inbound", "outbound", "calls"]);

export type IdleActivity = z.infer<typeof IdleActivity>;

/** How a connection sleeps an idle sandbox and whether an inbound request wakes it again. */
export const IdleSupport = z.strictObject({
  /** Per-create `idleSeconds` range, in whole seconds; null when the provider's timer is fixed. */
  seconds: z
    .strictObject({
      minSeconds: z.number().int().positive().safe(),
      maxSeconds: z.number().int().positive().safe(),
    })
    .nullable(),
  /** A request to a preview URL wakes the sleeping sandbox and the same server answers it. */
  wakeOnRequest: z.boolean(),
  /** What keeps the sandbox awake; empty when nothing extends the timer. */
  activity: z.array(IdleActivity).max(3),
  /** `idle` counts from the last activity; `run` counts from the last start or wake. */
  timer: z.enum(["idle", "run"]),
});

export type IdleSupport = z.infer<typeof IdleSupport>;

/** Why per-create idle settings cannot be applied, or null when they can. Never rounds down. */
export function idleProblem(
  support: IdleSupport | undefined,
  seconds: number | undefined,
  wakeOnRequest: boolean | undefined,
): string | null {
  if (seconds === undefined && !wakeOnRequest) return null;

  if (!support) return "Sleeping when idle is unsupported by this adapter";

  if (seconds !== undefined) {
    if (!support.seconds)
      return "This adapter's idle timer is fixed by the provider; leave idleSeconds out";

    if (seconds < support.seconds.minSeconds || seconds > support.seconds.maxSeconds)
      return `Idle time ${seconds}s is outside this adapter's range of ${support.seconds.minSeconds}-${support.seconds.maxSeconds} seconds`;
  }

  if (wakeOnRequest && !support.wakeOnRequest)
    return "Waking a sleeping sandbox on an inbound request is unsupported by this adapter";

  return null;
}
