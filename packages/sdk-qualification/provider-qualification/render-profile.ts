import { renderAdapter } from "@beachside/render";
import { Beachside } from "beachside";
import { z } from "zod";
import { defineProviderProfile } from "./profile";
import { renderSupport } from "./support";

const Routing = z.strictObject({
  imageId: z.literal("default"),
  networkPolicy: z.enum(["internet", "blocked", "allow"]),
  nativeLifetimeSeconds: z.literal(900),
});

export default defineProviderProfile({
  id: "render",
  nativeVersion: "renderinc/sdk 1.13.0",
  configuredEnvironment: true,
  fileNoClobber: true,
  credentialVariables: ["RENDER_API_KEY", "RENDER_WORKSPACE_ID", "RENDER_SANDBOX_GROUP_ID"],
  bounds: { nativeLifetimeSeconds: 900, exerciseMs: 240000, cleanupMs: 60000 },
  support: renderSupport,
  configure(environment, saved) {
    return Routing.parse(
      saved ?? {
        imageId: "default",
        networkPolicy: environment.BEACHSIDE_RENDER_NETWORK ?? "internet",
        nativeLifetimeSeconds: 900,
      },
    );
  },
  configuration(routing) {
    const config = Routing.parse(routing);

    return {
      imageClass: "prepared",
      imageVariant: config.imageId,
      sandboxVariant: "1c-2g",
      fileRoot: "/tmp",
      authorityClass: "api-key",
      network: `${config.networkPolicy}-requested`,
      regionClass: "oregon",
    };
  },
  connection(routing, credentials) {
    const config = Routing.parse(routing);

    const network =
      config.networkPolicy === "allow"
        ? { allow: ["example.com"] }
        : config.networkPolicy === "blocked"
          ? "blocked"
          : "internet";

    return (onReference, onDiagnostic) =>
      Beachside.connect({
        adapter: renderAdapter,
        credentials: { apiKey: credentials.RENDER_API_KEY! },
        config: {
          workspaceId: credentials.RENDER_WORKSPACE_ID!,
          sandboxGroupId: credentials.RENDER_SANDBOX_GROUP_ID,
          image: config.imageId,
          network,
          lifecycle: { lifetimeSeconds: config.nativeLifetimeSeconds },
        },
        onReference,
        onDiagnostic,
      });
  },
});
