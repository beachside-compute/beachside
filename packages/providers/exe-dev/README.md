# @beachside/exe-dev

Beachside adapter for exe.dev: persistent Linux VMs with pause/resume, VM copies as forks, and protected or public HTTPS previews. Experimental.

```sh
npm install beachside @beachside/exe-dev
```

```ts
import { Beachside } from "beachside";
import { exeDevAdapter } from "@beachside/exe-dev";

const client = await Beachside.connect({
  adapter: exeDevAdapter,
  credentials: { token: process.env.EXE_API_KEY! },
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

See the [provider guide](https://beachside.run/docs/providers/exe-dev/) for setup, defaults, limits and recovery, and the [support matrix](https://beachside.run/docs/providers/support/) for live test results.
