# @beachside/boxd

Beachside adapter for boxd: microVMs booted from OCI images, with suspend/resume, independent disks and public previews.

```sh
npm install beachside @beachside/boxd
```

```ts
import { Beachside } from "beachside";
import { boxdAdapter } from "@beachside/boxd";

const client = await Beachside.connect({
  adapter: boxdAdapter,
  credentials: { apiKey: process.env.BOXD_API_KEY! },
  config: { org: "my-org" },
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

See the [provider guide](https://beachside.run/docs/providers/boxd/) for setup, defaults, limits and recovery, and the [support matrix](https://beachside.run/docs/providers/support/) for live test results.
