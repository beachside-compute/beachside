import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { mdxToMarkdown } from "./mdx-to-markdown";

test("inlines code with reordered props and preserves fenced source and tab labels", async () => {
  const body = [
    "import { TabItem, Code, Tabs } from '@astrojs/starlight/components' ",
    "import snippet from './snippet.ts?raw'; // Shared example",
    "<Tabs syncKey = 'provider'>",
    "  <TabItem label = 'Node'>",
    "    <Code title='example.ts' lang = 'ts' code={ snippet } />",
    "  </TabItem>",
    "</Tabs>",
    "~~~mdx",
    "import missing from './example.ts?raw';",
    "<Code code={missing} />",
    "~~~",
  ].join("\n");

  const example = 'const backticks = "```";';

  const markdown = await mdxToMarkdown(body, async (path) => {
    expect(path).toBe("./snippet.ts");

    return example;
  });

  expect(markdown).toContain("**Node**");
  expect(markdown).toContain(['````ts title="example.ts"', example, "````", ""].join("\n"));
  expect(markdown).toEndWith(
    "~~~mdx\nimport missing from './example.ts?raw';\n<Code code={missing} />\n~~~",
  );
  expect(markdown).not.toContain("@astrojs/starlight/components");
  expect(markdown).not.toContain("<TabItem");
});

test.each([
  ["<Code code={missing} lang='ts' />", "Missing raw import"],
  ["<Code code={example} lang='ts' extra />", "Unsupported MDX Code props"],
  ["<TabItem label='Node' />", "Unsupported MDX syntax"],
  ['<TabItem label="Node" extra="value">', "Unsupported MDX syntax"],
  ["<Tabs syncKey={provider}>", "Unsupported MDX syntax"],
  ["import { snippet } from './snippet.ts?raw';", "Unsupported MDX syntax"],
])("rejects unsupported or unresolved MDX source %s", async (body, error) => {
  await rejects(
    mdxToMarkdown(body, async () => ""),
    { message: new RegExp(error) },
  );
});
