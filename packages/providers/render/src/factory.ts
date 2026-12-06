import { bindAdapter, type BoundAdapter } from "@beachside/adapter";
import type { z } from "zod";
import { renderAdapter } from "./adapter";

/** Credentials and setup in one object: `render({ apiKey, workspaceId, ... })`. */
export type RenderOptions = z.input<typeof renderAdapter.credentials> &
  z.input<typeof renderAdapter.config>;

/** Render Sandboxes adapter shortcut. Same as `Beachside.connect({ adapter: renderAdapter, credentials, config })`. */
export function render(options: RenderOptions): BoundAdapter {
  const { apiKey, ...config } = options;

  return bindAdapter(renderAdapter, config, { apiKey });
}
