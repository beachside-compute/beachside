import { Beachside } from "beachside";
import { boxdAdapter } from "@beachside/boxd";
import { z } from "zod";
import { defineProviderProfile } from "./profile";
import { features, supportMetadataSchema } from "./support";

const Routing = z.object({
  org: z.string().min(1),
  imageId: z.string().min(1),
  networkPolicy: z.literal("internet"),
  nativeLifetimeSeconds: z.literal(900),
  previewAccess: z.enum(["protected", "public"]).default("protected"),
});

const implemented = new Set([
  "lifecycle",
  "execution",
  "finiteStdin",
  "directories",
  "previewPublic",
  "previewProtected",
  "files",
  "suspension",
  "renewal",
  "reopening",
  "volumes",
  "persistence",
  "snapshots",
  "fork",
  "ssh",
  "labels",
  "network",
  "egressAllowlist",
  "termination",
]);

const notes: Partial<Record<keyof typeof features, string>> = {
  lifecycle:
    "One microVM booted directly from an OCI image with atomic `deleteAfter` expiry; destroy waits until boxd no longer returns it.",
  execution:
    "Buffered argv and shell with `cwd`, `env` and create-time `env`; exact stdout/stderr bytes bounded to 1 MiB combined.",
  reopening:
    "References hold the machine UUID, org scope and region routing, never API keys or JWTs.",
  renewal:
    "Native wall-clock expiry reset (`setDeleteAfter`), at least 60 seconds with no upper bound.",
  files:
    "Bounded native binary reads/overwrite upload (up to 1 MiB), Python 3 atomic exclusive-create writes, and 1 MiB staged streams.",
  finiteStdin:
    "Native byte frames (at most 64 KiB each), up to 1 MiB input followed by native half-close/EOF.",
  previewPublic:
    'Pinned routes created with `auth: "off"`, which boxd\'s bot protection never checks; read-only lookup verifies route identity and `auth` off.',
  previewProtected:
    'Pinned routes created with `auth: "on"`, which boxd\'s bot protection never checks; lookup verifies `auth` on and mints a short-lived machine-scoped `bxdm_` Bearer token (which also allows exec/file/lifecycle access on that machine).',
  suspension:
    "Native pause/wake retain filesystem, RAM, processes and sockets. Inspect/reopen use metadata only; native inbound traffic may wake compute.",
  volumes:
    "Independent block disks with configured size (10 GiB by default); create/inspect/list/explicit delete. No native disk expiry.",
  persistence:
    "Whole-disk create-time read-only/read-write mounts, one machine per disk even read-only. Unknown durability requires explicit `allow-unconfirmed` cleanup.",
  snapshots:
    "Native memory + disk capture of a running machine without mounted disks, with a brief pause; restore pins `snapshotVersion` natively and resumes captured processes at the captured size with no mounts.",
  streaming:
    "Sustained byte and text output streams from native exec. On images that run systemd, detach leaves the process running on its own; elsewhere it is refused. Terminals and incremental stdin are unsupported, so the shared streams-and-terminals workflow does not apply.",
  termination:
    "On images that run systemd, SIGTERM to the process group, then SIGKILL after 5 seconds; elsewhere terminate cancels the native exec call, which ends the command.",
  network:
    "Internet (the setup default), blocked and `{ allow }` allowlists through the native egress allowlist. A create from an OCI image applies it right after create, before hand-out; restores send it in the machine spec, in force from first boot. Peer/metadata isolation is enabled either way.",
  egressAllowlist:
    "Hostnames, wildcards and IPv4 CIDRs via `network: { allow: [...] }`; checked live by hand.",
  fork: "Native memory + filesystem fork of a running machine with independent lifecycle; checked live by hand.",
  ssh: "Native SSH access via `box.sshTarget()` using boxd's SSH gateway; fixture-tested.",
  labels: "Native create, restore and fork key-value labels; fixture-tested.",
  oci: "OCI images boot directly; no Beachside image-build hook or retained image artifact.",
  directories:
    "Native complete bounded readDirectory, plus Python 3 complete list, lstat/stat/exists, recursive-opt-in mkdir/remove, copy and staged 1 MiB streams.",
};

// SAFETY: These keys are taken from the fixed features literal.
const featureIds = Object.keys(features) as (keyof typeof features)[];

export default defineProviderProfile({
  id: "boxd",
  nativeVersion: "boxd SDK 0.3.9",
  configuredEnvironment: true,
  fileNoClobber: true,
  credentialVariables: ["BEACHSIDE_BOXD_API_KEY"],
  bounds: { nativeLifetimeSeconds: 900, exerciseMs: 240000, cleanupMs: 60000 },
  support: {
    id: "boxd",
    name: "boxd",
    features: supportMetadataSchema.shape.features.parse(
      Object.fromEntries(
        featureIds.map((id) => [
          id,
          {
            support: implemented.has(id) ? "conditional" : "unsupported",
            note:
              notes[id] ??
              (implemented.has(id)
                ? "Implemented with deterministic native-boundary tests; no live qualification yet."
                : "Not implemented by this adapter."),
          },
        ]),
      ),
    ),
  },
  configure(environment, saved) {
    return Routing.parse(
      saved ?? {
        org: environment.BEACHSIDE_BOXD_ORG,
        imageId: environment.BEACHSIDE_BOXD_IMAGE ?? "python:3.12-slim",
        networkPolicy: "internet",
        nativeLifetimeSeconds: 900,
        previewAccess: environment.BEACHSIDE_BOXD_PREVIEW_ACCESS ?? "protected",
      },
    );
  },
  configuration() {
    return {
      imageClass: "oci",
      fileRoot: "/tmp",
      authorityClass: "verified-organization",
      network: "internet-requested",
      regionClass: "hosted-default",
    };
  },
  connection(routing, credentials) {
    const config = Routing.parse(routing);

    return (onReference, onDiagnostic) =>
      Beachside.connect({
        adapter: boxdAdapter,
        credentials: { apiKey: credentials.BEACHSIDE_BOXD_API_KEY },
        config: {
          org: config.org,
          resources: { vcpus: 1, memoryMiB: 4096 },
          volumes: { sizeBytes: 1024 ** 3 },
          image: config.imageId,
          network: config.networkPolicy,
          lifecycle: { lifetimeSeconds: config.nativeLifetimeSeconds },
          preview: { access: config.previewAccess, ports: [3000, 3001] },
        },
        cleanup: { storage: "allow-unconfirmed" },
        onReference,
        onDiagnostic,
      });
  },
});
