import { Beachside } from "beachside";
import { renderAdapter } from "@beachside/render";

export async function renderExample() {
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

      return result.stdoutText();
    } finally {
      await box.destroy();
    }
  } finally {
    await client.close();
  }
}
