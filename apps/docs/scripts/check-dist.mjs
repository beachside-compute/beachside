import { stat, readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));

for (const relative of [
  "index.html",
  "docs/index.html",
  "404.html",
  "pagefind/pagefind.js",
  "llms.txt",
  "docs.md",
  "docs/guides/recovery.md",
  "changelog/index.html",
  "changelog/rss.xml",
]) {
  await stat(dist + relative).catch(() => {
    throw new Error(`Missing static output: ${relative}`);
  });
}

const page = await readFile(dist + "docs/index.html", "utf8");

for (const slug of ["direct-quickstart", "observability"]) {
  const markdownPath = `docs/${slug}.md`;
  const markdown = await readFile(dist + markdownPath, "utf8");
  const mdxPath = new URL(`../src/content/docs/docs/${slug}.mdx`, import.meta.url);
  const mdx = await readFile(mdxPath, "utf8");
  const imports = [...mdx.matchAll(/^import \w+ from "([^"]+)\?raw";$/gm)];

  const codeBlocks = new Set(
    Array.from(markdown.matchAll(/^(`{3,})ts[^\n]*\n([\s\S]*?)^\1$/gm), ([, , code]) =>
      code.trimEnd(),
    ),
  );

  if (imports.length === 0) throw new Error(`${mdxPath.pathname}: expected raw examples`);

  for (const [, relative] of imports) {
    const example = await readFile(new URL(relative, mdxPath), "utf8");

    if (!codeBlocks.has(example.trimEnd()))
      throw new Error(`${markdownPath}: missing fenced example from ${relative}`);
  }

  if (/^import .*\?raw["']|^\s*<Code\s/gm.test(markdown))
    throw new Error(`${markdownPath}: contains MDX example references`);
}

// Starlight adds @astrojs/sitemap because `site` is set; the landing page must be listed too.
const sitemapIndex = await readFile(dist + "sitemap-index.xml", "utf8").catch(() => {
  throw new Error("Missing static output: sitemap-index.xml");
});

const sitemapUrls = new Set();

for (const [, loc] of sitemapIndex.matchAll(/<loc>([^<]+)<\/loc>/g)) {
  const file = dist + new URL(loc).pathname.replace(/^\//, "");

  const sitemap = await readFile(file, "utf8").catch(() => {
    throw new Error(`Sitemap index lists missing file: ${loc}`);
  });

  for (const [, url] of sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)) sitemapUrls.add(url);
}

for (const url of [
  "https://beachside.run/",
  "https://beachside.run/docs/",
  "https://beachside.run/changelog/",
]) {
  if (!sitemapUrls.has(url)) throw new Error(`Sitemap lacks ${url}`);
}

const changelog = await readFile(dist + "changelog/index.html", "utf8");

if (!changelog.includes("No changelog entries yet") && !/id="\d{4}-\d{2}-\d{2}"/.test(changelog))
  throw new Error("Changelog page has neither an empty state nor a dated entry.");

if (!changelog.includes("/changelog/rss.xml"))
  throw new Error("Changelog page is missing the RSS link.");

const feed = await readFile(dist + "changelog/rss.xml", "utf8");

if (!feed.includes("<rss") || !feed.includes("Beachside changelog"))
  throw new Error("Changelog RSS feed is missing.");

if (changelog.includes("9999-12-31") || feed.includes("9999-12-31"))
  throw new Error("Changelog fixture was published.");

const robots = await readFile(dist + "robots.txt", "utf8");

if (!robots.includes("Sitemap: https://beachside.run/sitemap-index.xml"))
  throw new Error("robots.txt does not point at the sitemap");

if (/^Disallow:\s*\S/m.test(robots)) throw new Error("robots.txt blocks crawlers");

if (!page.includes("<title>") || !page.includes("beachside.run"))
  throw new Error("Docs metadata missing");

const notFound = await readFile(dist + "404.html", "utf8");

if (!notFound.includes("404")) throw new Error("404 page missing");

async function htmlFiles(directory) {
  const output = [];

  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) output.push(...(await htmlFiles(path)));
    else if (entry.name.endsWith(".html")) output.push(path);
  }

  return output;
}

const pages = await htmlFiles(dist);

const pageText = new Map(
  await Promise.all(pages.map(async (path) => [path, await readFile(path, "utf8")])),
);

const llms = await readFile(dist + "llms.txt", "utf8");
const errors = [];

for (const [source, html] of pageText) {
  const docsId = source.slice(dist.length).match(/^(docs(?:\/.*)?)\/index\.html$/)?.[1];

  if (docsId && !html.includes('http-equiv="refresh"')) {
    const href = `/${docsId}.md`;
    const markdownLinks = html.matchAll(/<a\b[^>]*\bhref="([^"]+)"[^>]*>Markdown<\/a>/g);

    if (!Array.from(markdownLinks).some(([, target]) => target === href))
      errors.push(`${source}: missing Markdown link`);

    if (!html.includes(`rel="alternate" type="text/markdown" href="${href}"`))
      errors.push(`${source}: missing Markdown metadata`);

    if (!html.includes('rel="describedby" href="/llms.txt"'))
      errors.push(`${source}: missing llms.txt metadata`);

    if (!llms.includes(`](https://beachside.run${href})`)) errors.push(`llms.txt: missing ${href}`);
  }

  for (const [, raw] of html.matchAll(/\bhref="([^"]+)"/g)) {
    if (!raw.startsWith("/") || raw.startsWith("//")) continue;
    const url = new URL(raw.replaceAll("&amp;", "&"), "https://beachside.run");
    const relative = decodeURIComponent(url.pathname).replace(/^\//, "");

    const target =
      dist + (relative.endsWith("/") || relative === "" ? relative + "index.html" : relative);

    const actual = pageText.has(target)
      ? target
      : pageText.has(target + "/index.html")
        ? target + "/index.html"
        : target;

    try {
      await stat(actual);
    } catch {
      errors.push(`${source}: missing ${raw}`);
      continue;
    }

    if (url.hash && pageText.has(actual)) {
      const id = decodeURIComponent(url.hash.slice(1));

      if (!pageText.get(actual).includes(`id="${id}"`))
        errors.push(`${source}: missing anchor ${raw}`);
    }
  }
}

if (errors.length) throw new Error(errors.join("\n"));

for (const [path, html] of pageText) {
  // Astro's redirect stubs carry noindex on purpose.
  if (html.includes('http-equiv="refresh"')) continue;

  if (html.includes("noindex")) throw new Error(`Public page carries noindex: ${path}`);
}

console.log(
  `Checked ${pages.length} static pages, local links and anchors, Pagefind, metadata and 404 output`,
);
