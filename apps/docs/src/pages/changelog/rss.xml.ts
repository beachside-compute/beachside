import rss from "@astrojs/rss";
import type { APIRoute } from "astro";
import { changelogEntries } from "../../lib/changelog";

export const GET: APIRoute = async (context) => {
  const entries = await changelogEntries();
  const items = [];

  for (const entry of entries) {
    items.push({
      title: entry.data.title,
      pubDate: new Date(`${entry.data.date}T12:00:00.000Z`),
      description: entry.data.description,
      link: `/changelog/#${entry.id}`,
    });
  }

  return rss({
    title: "Beachside changelog",
    description: "User-visible changes to Beachside.",
    site: context.site ?? "https://beachside.run",
    items,
  });
};
