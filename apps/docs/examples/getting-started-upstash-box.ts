import { Beachside } from "beachside";
import { upstashBoxAdapter } from "@beachside/upstash-box";

const apiKey = process.env.UPSTASH_BOX_API_KEY;

if (!apiKey) throw new Error("Set UPSTASH_BOX_API_KEY before running this example");

const beachside = await Beachside.connect({
  adapter: upstashBoxAdapter,
  credentials: { apiKey },
  config: {},
});

try {
  await beachside.sandboxes.with({}, async (box) => {
    const output = await box.exec(["printf", "Hello from Beachside!\n"]);
    console.log(output.stdoutText());
  });
} finally {
  await beachside.close();
}
