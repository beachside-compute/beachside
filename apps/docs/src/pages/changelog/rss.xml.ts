import rss from "@astrojs/rss";
import type { APIRoute } from "astro";
import { getCollection } from "astro:content";

export const GET: APIRoute = async (context) => {
  const entries = (await getCollection("changelog")).sort((a, b) => b.id.localeCompare(a.id));

  const items = entries.map((entry) => ({
    title: entry.data.title,
    pubDate: new Date(`${entry.id}T12:00:00.000Z`),
    description: entry.data.description,
    link: `/changelog/#${entry.id}`,
  }));

  return rss({
    title: "Beachside changelog",
    description: "User-visible changes to Beachside.",
    site: context.site ?? "https://beachside.run",
    items,
    // Links are anchors, so no slash after them.
    trailingSlash: false,
  });
};
