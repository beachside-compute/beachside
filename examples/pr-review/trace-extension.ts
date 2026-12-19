import { readFileSync } from "node:fs";

/** Older review images already have the OTLP dependencies. Send them the same Pi extension. */
export function traceExtensionSource(): string {
  return readFileSync(new URL("../../packages/pi-otel/index.js", import.meta.url), "utf8");
}

/** Node script that writes the tracing extension to `path`, creating parent directories. */
export function traceExtensionScript(path: string): string {
  const source = traceExtensionSource();

  return [
    "(() => {",
    '  const fs = require("node:fs");',
    '  const path = require("node:path");',
    `  const target = ${JSON.stringify(path)};`,
    "  fs.mkdirSync(path.dirname(target), { recursive: true });",
    `  fs.writeFileSync(target, ${JSON.stringify(source)}, { mode: 0o600 });`,
    "})();",
  ].join("\n");
}
