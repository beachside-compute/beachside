export async function mdxToMarkdown(
  body: string,
  readExample: (path: string) => Promise<string>,
): Promise<string> {
  // Handle the docs’ example and tab components outside authored code fences.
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

    const rawImport =
      /^\s*import\s+([\w$]+)\s+from\s+(["'])(\.{1,2}\/[^"']+)\?raw\2\s*;?\s*(?:\/\/.*)?$/.exec(
        line,
      );

    if (rawImport) {
      const [, name, , path] = rawImport;
      examples.set(name, await readExample(path));
      continue;
    }

    const codeTag = /^\s*<Code(\s+.*?)\s*\/>\s*$/.exec(line);

    if (codeTag) {
      const attributes = codeTag[1];

      const props = [
        ...attributes.matchAll(
          /\s+(?:(code)\s*=\s*\{\s*([\w$]+)\s*\}|(lang|title)\s*=\s*(["'])(.*?)\4)/g,
        ),
      ];

      const values = new Map(
        props.map(([, expression, identifier, literal, , value]) => [
          expression ?? literal,
          identifier ?? value,
        ]),
      );

      const name = values.get("code");
      const lang = values.get("lang");

      if (
        !name ||
        !lang ||
        values.size !== props.length ||
        props.map(([prop]) => prop).join("") !== attributes
      )
        throw new Error(`Unsupported MDX Code props: ${line.trim()}`);

      const code = examples.get(name);

      if (code === undefined) throw new Error(`Missing raw import for ${name}`);

      const delimiter = "`".repeat(
        Math.max(3, ...Array.from(code.matchAll(/`+/g), ([run]) => run.length + 1)),
      );

      const title = values.get("title");
      const info = title === undefined ? lang : `${lang} title=${JSON.stringify(title)}`;
      const contents = code.endsWith("\n") ? code : `${code}\n`;
      lines.push("", `${delimiter}${info}\n${contents}${delimiter}`, "");
      continue;
    }

    if (
      /^\s*import\s+.+\s+from\s+(["'])@astrojs\/starlight\/components\1\s*;?\s*(?:\/\/.*)?$/.test(
        line,
      )
    )
      continue;

    if (
      /^\s*(?:<Tabs(?:\s+syncKey\s*=\s*(?:"[^"]*"|'[^']*'))?\s*>|<\/(?:Tabs|TabItem)\s*>)\s*$/.test(
        line,
      )
    )
      continue;

    const tab = /^\s*<TabItem\s+label\s*=\s*(?:"([^"]+)"|'([^']+)')\s*>\s*$/.exec(line);

    if (tab) {
      lines.push(`\n**${tab[1] ?? tab[2]}**\n`);
      continue;
    }

    if (/^\s*(?:import\b\s|<\/?(?:Code|Tabs|TabItem)\b)/.test(line))
      throw new Error(`Unsupported MDX syntax: ${line.trim()}`);

    lines.push(line);
  }

  return lines.join("\n").replace(/^(?:[ \t]*\n)+/, "");
}
