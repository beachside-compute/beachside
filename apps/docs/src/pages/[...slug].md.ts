import type { APIRoute, GetStaticPaths } from "astro";
import { root } from "astro:config/server";
import { getCollection, type CollectionEntry } from "astro:content";
import { readFile } from "node:fs/promises";

// Serves each docs page's Markdown source at its address with `.md`, for agents and `llms.txt`.
export const getStaticPaths = (async () =>
  (await getCollection("docs")).map((page) => ({
    params: { slug: page.id },
    props: { page },
  }))) satisfies GetStaticPaths;

async function markdownBody(page: CollectionEntry<"docs">): Promise<string> {
  const body = page.body ?? "";

  if (!page.filePath?.endsWith(".mdx")) return body;

  const source = new URL(page.filePath, root);
  const examples = new Map<string, string>();
  const lines: string[] = [];
  let fence: string | undefined;

  for (const line of body.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);

    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
      lines.push(line);
      continue;
    }

    if (marker) {
      fence = marker[1];
      lines.push(line);
      continue;
    }

    const rawImport = /^import (\w+) from (["'])(\.{1,2}\/[^"']+)\?raw\2;?\s*$/.exec(line);

    if (rawImport) {
      const [, name, , path] = rawImport;
      examples.set(name, await readFile(new URL(path, source), "utf8"));
      continue;
    }

    const codeTag = /^\s*<Code\s+code=\{(\w+)\}\s+lang="([^"]+)"(\s+title="[^"]*")?\s*\/>\s*$/.exec(
      line,
    );

    if (codeTag) {
      const [, name, lang, title = ""] = codeTag;
      const code = examples.get(name);

      if (code === undefined) throw new Error(`${page.id}: missing raw import for ${name}`);

      const delimiter = "`".repeat(
        Math.max(3, ...Array.from(code.matchAll(/`+/g), ([run]) => run.length + 1)),
      );

      const contents = code.endsWith("\n") ? code : `${code}\n`;
      lines.push("", `${delimiter}${lang}${title}\n${contents}${delimiter}`, "");
      continue;
    }

    if (/^import \{ Code, Tabs, TabItem \} from "@astrojs\/starlight\/components";$/.test(line))
      continue;

    if (/^\s*(?:<Tabs\b[^>]*>|<\/Tabs>|<\/TabItem>)\s*$/.test(line)) continue;

    const tab = /^\s*<TabItem label="([^"]+)">\s*$/.exec(line);
    lines.push(tab ? `\n**${tab[1]}**\n` : line);
  }

  return lines.join("\n").replace(/^(?:[ \t]*\n)+/, "");
}

export const GET: APIRoute<{ page: CollectionEntry<"docs"> }> = async ({ props }) => {
  const { page } = props;
  const { title, description } = page.data;
  const lead = description ? `\n\n${description}` : "";
  const body = `# ${title}${lead}\n\n${await markdownBody(page)}`;

  return new Response(body, { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
};
