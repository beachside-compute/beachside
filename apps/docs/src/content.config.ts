import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { docsLoader } from "@astrojs/starlight/loaders";
import { docsSchema } from "@astrojs/starlight/schema";
import { z } from "astro/zod";

// YAML reads an unquoted `YYYY-MM-DD` as a UTC timestamp. Keep the calendar date either way.
function utcDate(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");

  return `${year}-${month}-${day}`;
}

const changelogDate = z
  .union([z.string(), z.date()])
  .transform((value) => (value instanceof Date ? utcDate(value) : value))
  .pipe(z.string().regex(/^\d{4}-\d{2}-\d{2}$/));

export const collections = {
  docs: defineCollection({ loader: docsLoader(), schema: docsSchema() }),
  // One file per week. The filename is the permanent anchor (`#2026-12-11`), so a later title edit does not break a link.
  changelog: defineCollection({
    loader: glob({
      pattern: "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].md",
      base: "./src/content/changelog",
    }),
    schema: z.object({
      title: z.string().min(1),
      date: changelogDate,
      description: z.string().min(1),
      fixture: z.boolean().optional(),
    }),
  }),
};
