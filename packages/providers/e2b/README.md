# @beachside/e2b

Beachside adapter for E2B: template-based sandboxes with commands, files, streaming, pause/resume, snapshots and public or protected previews.

```sh
npm install beachside @beachside/e2b
```

```ts
import { Beachside } from "beachside";
import { e2bAdapter } from "@beachside/e2b";

const client = await Beachside.connect({
  adapter: e2bAdapter,
  credentials: { apiKey: process.env.E2B_API_KEY! },
  config: { lifecycle: { lifetimeSeconds: 600 } },
});

try {
  const box = await client.sandboxes.create();
  try {
    await box.exec(["/bin/sh", "-c", "printf ready"]);
    await box.renew();
  } finally {
    await box.destroy();
  }
} finally {
  await client.close();
}
```

See the [provider guide](https://beachside.run/docs/providers/e2b/) for setup, defaults, limits and recovery, and the [support matrix](https://beachside.run/docs/providers/support/) for live test results.
