import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const loadedFiles = new Set<string>();

export function loadDotEnv() {
  const envPath = findDotEnvFile();
  if (!envPath || loadedFiles.has(envPath)) return envPath;
  process.loadEnvFile(envPath);
  loadedFiles.add(envPath);
  return envPath;
}

function findDotEnvFile() {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = uniquePaths([
    join(process.cwd(), ".env"),
    join(moduleDir, "..", "..", ".env"),
    join(moduleDir, "..", "..", "..", ".env")
  ]);
  return candidates.find((path) => existsSync(path)) ?? null;
}

function uniquePaths(paths: string[]) {
  return Array.from(new Set(paths.map((path) => resolve(path))));
}
