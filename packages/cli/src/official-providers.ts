/**
 * An official adapter: its id, package and export. What it needs from the environment comes from
 * the adapter's own `setup` once it is installed.
 *
 * Release status (`experimental`, and a short `note` such as "winding down") is checked against
 * `providerStatus` in `packages/sdk-qualification/provider-qualification/support.ts`, which
 * generates the provider support matrix. Order matches the docs' Choose a provider table:
 * supported adapters, then experimental ones.
 */
export type OfficialProvider = {
  id: string;
  module: string;
  export: string;
  experimental: boolean;
  /** Extra status shown with the experimental mark, such as "winding down". */
  note?: string;
  /** What the provider is, in a few words, for choice lists such as `beachside init`'s. */
  summary: string;
  /**
   * The variable holding the provider's key, so `init` can say what it found before the adapter
   * (and with it the full setup) is installed.
   */
  keyEnv: string;
};

const official = (
  id: string,
  exported: string,
  experimental: boolean,
  summary: string,
  keyEnv: string,
  note?: string,
): OfficialProvider => {
  const provider: OfficialProvider = {
    id,
    module: `@beachside/${id}`,
    export: exported,
    experimental,
    summary,
    keyEnv,
  };

  if (note) provider.note = note;

  return provider;
};

/** Official providers, supported first, in the order the docs' Choose a provider table lists them. */
export const providers: readonly OfficialProvider[] = [
  official("boxd", "boxdAdapter", false, "persistent VMs with memory snapshots", "BOXD_API_KEY"),
  official(
    "freestyle",
    "freestyleAdapter",
    false,
    "VMs that fork and snapshot",
    "FREESTYLE_API_KEY",
  ),
  official(
    "daytona",
    "daytonaAdapter",
    false,
    "sandboxes with snapshots and volumes",
    "DAYTONA_API_KEY",
  ),
  official("e2b", "e2bAdapter", false, "fast microVM sandboxes", "E2B_API_KEY"),
  official("archil", "archilAdapter", false, "Archil disks with sandboxes", "ARCHIL_API_KEY"),
  official(
    "upstash-box",
    "upstashBoxAdapter",
    false,
    "Upstash Box ephemeral and regular sandboxes",
    "UPSTASH_BOX_API_KEY",
  ),
  official("boat", "boatAdapter", true, "Boat sandboxes", "BOAT_API_KEY"),
  official(
    "runloop",
    "runloopAdapter",
    true,
    "Runloop devboxes",
    "RUNLOOP_API_KEY",
    "winding down",
  ),
  official("exe-dev", "exeDevAdapter", true, "exe.dev VMs", "EXE_API_KEY"),
  official("vercel", "vercelAdapter", true, "Vercel Sandbox microVMs", "VERCEL_TOKEN"),
  official("modal", "modalAdapter", true, "Modal sandboxes", "MODAL_TOKEN_ID"),
];

/** `experimental`, `experimental; winding down`, or empty when the provider is supported. */
export function statusMark(provider: { experimental: boolean; note?: string | null }): string {
  if (!provider.experimental) return "";

  return provider.note ? `experimental; ${provider.note}` : "experimental";
}
