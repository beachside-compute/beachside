import type { APIRoute, GetStaticPaths } from "astro";
import { root } from "astro:config/server";
import { getCollection, type CollectionEntry } from "astro:content";
import { readFile } from "node:fs/promises";
import { mdxToMarkdown } from "../lib/mdx-to-markdown";

// Serves each docs page's Markdown source at its address with `.md`, for agents and `llms.txt`.
export const getStaticPaths = (async () =>
  (await getCollection("docs")).map((page) => ({
    params: { slug: page.id },
    props: { page },
  }))) satisfies GetStaticPaths;

export const GET: APIRoute<{ page: CollectionEntry<"docs"> }> = async ({ props }) => {
  const { page } = props;
  const { title, description } = page.data;
  const lead = description ? `\n\n${description}` : "";
  let markdown = page.body ?? "";

  if (page.filePath?.endsWith(".mdx")) {
    const source = new URL(page.filePath, root);
    markdown = await mdxToMarkdown(markdown, (path) =>
      readFile(new URL(path, source), "utf8"),
    ).catch((error) => {
      throw new Error(`Unable to generate Markdown for ${page.id}`, { cause: error });
    });
  }

  const body = `# ${title}${lead}\n\n${markdown}`;

  return new Response(body, { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
};
