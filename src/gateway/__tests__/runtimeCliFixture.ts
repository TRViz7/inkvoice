import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function runtimeCliFixture(handle: string) {
  const cwd = mkdtempSync(join(tmpdir(), "inkvoice-runtime-"));
  const binary = join(cwd, "cli.cjs");
  const log = join(cwd, "requests.ndjson");
  writeFileSync(binary, [
    "#!/usr/bin/env node",
    "const { createInterface } = require('node:readline');",
    "const { appendFileSync } = require('node:fs');",
    "const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
    "const rpc = (id, result) => send({ jsonrpc: '2.0', id, result });",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    `  appendFileSync(${JSON.stringify(log)}, line + '\\n');`,
    "  const request = JSON.parse(line);",
    handle,
    "});"
  ].join("\n"), { mode: 0o755 });
  return {
    cwd,
    binary,
    requests: (): Array<{ method?: string; type?: string; params?: Record<string, unknown>; [key: string]: unknown }> =>
      readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)),
    cleanup: () => rmSync(cwd, { recursive: true, force: true })
  };
}
