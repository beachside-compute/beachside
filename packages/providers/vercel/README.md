# @beachside/vercel

Beachside adapter for Vercel Sandbox: run commands, work with files, suspend persistent sandboxes and restore filesystem snapshots on Vercel. Experimental.

```sh
npm install beachside @beachside/vercel
```

```ts
import { Beachside } from "beachside";
import { vercelAdapter } from "@beachside/vercel";

const client = await Beachside.connect({
  adapter: vercelAdapter,
  credentials: { token: process.env.VERCEL_TOKEN! },
  config: {
    teamId: process.env.VERCEL_TEAM_ID!,
    projectId: process.env.VERCEL_PROJECT_ID!,
  },
});
try {
  const box = await client.sandboxes.create();
  try {
    await box.writeFile("/tmp/example.bin", new Uint8Array([0, 255, 129]), { overwrite: true });
    console.log((await box.exec(["node", "-e", "console.log('ready')"])).stdoutText());
  } finally {
    await box.destroy();
  }
} finally {
  await client.close();
}
```

See the [provider guide](https://beachside.run/docs/providers/vercel/) for setup, defaults, limits and recovery, and the [support matrix](https://beachside.run/docs/providers/support/) for live test results.
