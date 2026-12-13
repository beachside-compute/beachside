# @beachside/boat

Beachside adapter for Boat: full Ubuntu VMs with commands, files, archive/resume, snapshots and renewal. Experimental.

```sh
npm install beachside @beachside/boat
```

```ts
import { Beachside } from "beachside";
import { boatAdapter } from "@beachside/boat";

const client = await Beachside.connect({
  adapter: boatAdapter,
  credentials: { apiKey: process.env.BOAT_API_KEY! },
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

See the [provider guide](https://beachside.run/docs/providers/boat/) for setup, defaults, limits and recovery, and the [support matrix](https://beachside.run/docs/providers/support/) for live test results.
