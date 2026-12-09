import { getCollection } from "astro:content";

/** Dated entries, newest first. The filename is the anchor, so it has to match `date`. */
export async function changelogEntries() {
  const entries = await getCollection("changelog");

  const sorted = entries
    .slice()
    .sort((left, right) => (left.id < right.id ? 1 : left.id > right.id ? -1 : 0));

  const published = [];

  for (const entry of sorted) {
    if (entry.data.fixture === true) continue;

    if (entry.data.date !== entry.id) {
      throw new Error(
        `Changelog file ${entry.id}.md has date ${entry.data.date}. The filename is the anchor and must match the date.`,
      );
    }

    published.push(entry);
  }

  return published;
}
