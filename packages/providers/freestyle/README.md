# @beachside/freestyle

Beachside adapter for Freestyle: Ubuntu microVMs with egress controls, memory snapshots, pause/resume, terminals and public previews.

```sh
npm install beachside @beachside/freestyle
```

```ts
import { Beachside } from "beachside";
import { freestyleAdapter } from "@beachside/freestyle";

const client = await Beachside.connect({
  adapter: freestyleAdapter,
  credentials: { apiKey: process.env.FREESTYLE_API_KEY! },
  config: {},
});
try {
  const box = await client.sandboxes.create();
  try {
    console.log((await box.exec(["/bin/sh", "-c", "printf ready"])).stdoutText());
  } finally {
    await box.destroy();
  }
} finally {
  await client.close();
}
```

See the [provider guide](https://beachside.run/docs/providers/freestyle/) for setup, defaults, limits and recovery, and the [support matrix](https://beachside.run/docs/providers/support/) for live test results.
