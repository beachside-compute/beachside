import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { docsLoader } from "@astrojs/starlight/loaders";
import { docsSchema } from "@astrojs/starlight/schema";
import { z } from "astro/zod";

export const collections = {
  docs: defineCollection({ loader: docsLoader(), schema: docsSchema() }),
  // One `YYYY-MM-DD.md` per week, drafted by examples/changelog. The filename is the date and the anchor.
  changelog: defineCollection({
    loader: glob({ pattern: "*.md", base: "./src/content/changelog" }),
    schema: z.object({ title: z.string().min(1), description: z.string().min(1) }),
  }),
};
