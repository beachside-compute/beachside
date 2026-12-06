# @beachside/render

Experimental Beachside adapter for [Render Sandboxes](https://render.com/docs/sandboxes). Covers lifecycle, reopening, binary exec with finite stdin, durable processes, atomic binary files and directories, egress policies (`internet`, `blocked`, and HTTPS host allowlists), public previews, suspend/resume, filesystem and runtime snapshots, and OCI image imports. See the [provider support matrix](https://beachside.run/docs/providers/support/).

```sh
npm install beachside @beachside/render
```

```ts
import { Beachside } from "beachside";
import { renderAdapter } from "@beachside/render";

const client = await Beachside.connect({
  adapter: renderAdapter,
  config: {
    workspaceId: process.env.RENDER_WORKSPACE_ID!,
    sandboxGroupId: process.env.RENDER_SANDBOX_GROUP_ID,
  },
  credentials: { apiKey: process.env.RENDER_API_KEY! },
});
try {
  const box = await client.sandboxes.create();
  try {
    const result = await box.exec(["python3", "--version"]);
    console.log(result.stdoutText());
  } finally {
    await box.destroy();
  }
} finally {
  await client.close();
}
```

See the [provider guide](https://beachside.run/docs/providers/render/) for defaults, bounds, prerequisites, and recovery limits.
