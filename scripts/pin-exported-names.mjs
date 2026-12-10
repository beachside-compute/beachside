import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// `bun build --splitting` suffixes a binding that two entry points share
// (`StateClientError2 as StateClientError`). The public name is only the
// export alias, so `constructor.name` becomes the suffixed binding. Pin the
// declared class or function back to that alias. Constants such as schemas are
// left alone.

const directory = process.argv[2] ?? "dist";

const files = (await readdir(directory))
  .filter((name) => name.endsWith(".js"))
  .map((name) => join(directory, name));

const sources = new Map();

for (const file of files) sources.set(file, await readFile(file, "utf8"));

const declaration = /(?:^|\n)(?:export\s+)?(?:async\s+)?(?:class|function)\s+([A-Za-z_$][\w$]*)/g;

const assignment =
  /(?:^|\n)(?:export\s+)?(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:class|function)\b/g;

const declared = new Map();

for (const [file, source] of sources) {
  for (const pattern of [declaration, assignment]) {
    for (const match of source.matchAll(pattern)) {
      const name = match[1];
      const existing = declared.get(name);

      if (existing && existing !== file)
        throw new Error(`${name} is declared in both ${existing} and ${file}`);

      declared.set(name, file);
    }
  }
}

const pins = new Map();

for (const source of sources.values()) {
  for (const block of source.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const alias of block[1].matchAll(/([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)/g)) {
      const local = alias[1];
      const publicName = alias[2];

      if (local === publicName || !declared.has(local)) continue;

      const existing = pins.get(local);

      if (existing && existing.publicName !== publicName)
        throw new Error(`${local} is exported as both ${existing.publicName} and ${publicName}`);

      pins.set(local, { file: declared.get(local), local, publicName });
    }
  }
}

const byFile = new Map();

for (const pin of pins.values()) {
  const list = byFile.get(pin.file) ?? [];

  list.push(pin);
  byFile.set(pin.file, list);
}

for (const [file, list] of byFile) {
  list.sort((left, right) => left.local.localeCompare(right.local));

  const lines = list.map(
    (pin) =>
      `Object.defineProperty(${pin.local}, "name", { value: ${JSON.stringify(pin.publicName)} });`,
  );

  const source = sources.get(file);

  await writeFile(
    file,
    `${source.endsWith("\n") ? source : `${source}\n`}` +
      `// Code splitting suffixes shared bindings. Restore the public export names.\n${lines.join("\n")}\n`,
  );
}
