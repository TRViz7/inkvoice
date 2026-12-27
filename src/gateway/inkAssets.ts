import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface InkAssetRouteApp {
  get: (
    path: string,
    handler: (
      request: { params: unknown },
      reply: {
        header: (name: string, value: string) => any;
        status: (code: number) => any;
        send: (body: unknown) => any;
      }
    ) => Promise<unknown> | unknown
  ) => unknown;
}

const HANZI_BUCKET_NOTICE =
  "Hanzi Writer Data 2.0.1 (Make Me a Hanzi, Copyright (C) 1999 Arphic Technology Co., Ltd.). Modified 2026-12-23 by InkVoice: extracted stroke medians and partitioned into hash buckets; distributed under ARPHICPL.TXT (/ink-data/ARPHICPL.TXT).";

const INK_LICENSES_MANIFEST = JSON.stringify(
  {
    product: "InkVoice",
    license: "MIT",
    copyright: "Copyright (c) 2026 zhaoxiao",
    thirdPartyAssets: [
      {
        id: "excalifont",
        name: "Excalifont",
        package: "excalifont@1.0.0",
        license: "OFL-1.1",
        copyright: "Copyright (c) 2024 by Excalidraw. All rights reserved.",
        licenseUrl: "/ink-fonts/OFL.txt"
      },
      {
        id: "xiaolai",
        name: "Xiaolai SC (Version 3.11)",
        package: "@chinese-fonts/xiaolai@3.0.0",
        license: "OFL-1.1",
        wrapperLicense: "MIT",
        copyright: "Copyright 2020-2024 LXGW; Copyright 2014 Nozomi Seto (SetoFont)",
        licenseUrl: "/ink-fonts/XIAOLAI-OFL.txt",
        wrapperLicenseUrl: "/ink-fonts/XIAOLAI-WRAPPER-LICENSE.txt"
      },
      {
        id: "hanzi-writer-data",
        name: "Hanzi Writer Data",
        package: "hanzi-writer-data@2.0.1",
        license: "ARPHICPL.TXT",
        copyright: "Copyright (C) 1999 Arphic Technology Co., Ltd.",
        modificationNotice: "Modified 2026-12-23 by InkVoice: extracted stroke medians into hash buckets.",
        licenseUrl: "/ink-data/ARPHICPL.TXT"
      }
    ]
  },
  null,
  2
);

function candidatePackageRoots(rootDir: string): string[] {
  const roots = [rootDir];
  for (const rel of ["../..", "../../..", "../../../.."]) {
    try {
      const resolved = fileURLToPath(new URL(rel, import.meta.url));
      if (!roots.includes(resolved)) roots.push(resolved);
    } catch {
      // Ignore invalid relative resolution.
    }
  }
  return roots;
}

function findPackageFilePath(rootDir: string, relativePath: string): string | null {
  for (const root of candidatePackageRoots(rootDir)) {
    const candidate = join(root, relativePath);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findNodeModulePath(rootDir: string, relativePath: string): string | null {
  return findPackageFilePath(rootDir, join("node_modules", relativePath));
}

export function registerInkAssetRoutes(
  app: InkAssetRouteApp,
  options: { rootDir?: string; webDist?: string } = {}
) {
  const rootDir = options.rootDir ?? process.cwd();
  const webDist = options.webDist ?? join(rootDir, "dist", "web");

  app.get("/ink-licenses.json", async (_request, reply) => {
    const builtPath = join(webDist, "ink-licenses.json");
    const body = existsSync(builtPath) ? readFileSync(builtPath, "utf8") : INK_LICENSES_MANIFEST;
    return reply
      .header("Content-Type", "application/json; charset=utf-8")
      .header("Cache-Control", "public, max-age=86400")
      .send(body);
  });

  let cachedInkFontsCss: string | null = null;
  app.get("/ink-fonts/:file", async (request, reply) => {
    const { file } = request.params as { file: string };
    if (file === "fonts.css") {
      if (!cachedInkFontsCss) {
        const excaliFace = `@font-face{font-family:"Excalifont";src:url("/ink-fonts/Excalifont-Regular.woff2")format("woff2");font-style:normal;font-weight:400;font-display:swap;}`;
        const xiaolaiCssPath = findNodeModulePath(rootDir, "@chinese-fonts/xiaolai/dist/Xiaolai/result.css");
        const xiaolaiCss = xiaolaiCssPath
          ? readFileSync(xiaolaiCssPath, "utf8").replace(/url\("\.\//g, 'url("/ink-fonts/')
          : "";
        cachedInkFontsCss = `${excaliFace}\n${xiaolaiCss}`;
      }
      return reply
        .header("Content-Type", "text/css; charset=utf-8")
        .header("Cache-Control", "public, max-age=86400")
        .send(cachedInkFontsCss);
    }
    if (file === "OFL.txt") {
      const builtPath = join(webDist, "ink-fonts", "OFL.txt");
      const p = existsSync(builtPath) ? builtPath : findNodeModulePath(rootDir, "excalifont/OFL.txt");
      if (p) {
        return reply
          .header("Content-Type", "text/plain; charset=utf-8")
          .header("Cache-Control", "public, max-age=86400")
          .send(readFileSync(p, "utf8"));
      }
    }
    if (file === "XIAOLAI-OFL.txt") {
      const builtPath = join(webDist, "ink-fonts", "XIAOLAI-OFL.txt");
      const p = existsSync(builtPath) ? builtPath : findPackageFilePath(rootDir, "licenses/XIAOLAI-OFL.txt");
      if (p) {
        return reply
          .header("Content-Type", "text/plain; charset=utf-8")
          .header("Cache-Control", "public, max-age=86400")
          .send(readFileSync(p, "utf8"));
      }
    }
    if (file === "XIAOLAI-WRAPPER-LICENSE.txt") {
      const builtPath = join(webDist, "ink-fonts", "XIAOLAI-WRAPPER-LICENSE.txt");
      const p = existsSync(builtPath) ? builtPath : findNodeModulePath(rootDir, "@chinese-fonts/xiaolai/LICENSE");
      if (p) {
        return reply
          .header("Content-Type", "text/plain; charset=utf-8")
          .header("Cache-Control", "public, max-age=86400")
          .send(readFileSync(p, "utf8"));
      }
    }
    if (file === "Excalifont-Regular.woff2") {
      const p = findNodeModulePath(rootDir, "excalifont/fonts/Excalifont-Regular.woff2");
      if (p) {
        return reply
          .header("Content-Type", "font/woff2")
          .header("Cache-Control", "public, max-age=31536000, immutable")
          .send(readFileSync(p));
      }
    }
    if (/^[a-f0-9]{32}\.woff2$/.test(file)) {
      const p = findNodeModulePath(rootDir, `@chinese-fonts/xiaolai/dist/Xiaolai/${file}`);
      if (p) {
        return reply
          .header("Content-Type", "font/woff2")
          .header("Cache-Control", "public, max-age=31536000, immutable")
          .send(readFileSync(p));
      }
    }
    return reply.status(404).send({ error: "Font asset not found" });
  });

  const inkDataCache = new Map<string, string>();
  let inkDataBucketFiles: Map<string, string[]> | null = null;
  function getServerInkDataBucket(key: string): string | null {
    const cached = inkDataCache.get(key);
    if (cached) return cached;
    const builtPath = join(webDist, "ink-data", `${key}.json`);
    if (existsSync(builtPath)) {
      const body = readFileSync(builtPath, "utf8");
      inkDataCache.set(key, body);
      return body;
    }
    const dataDir = findNodeModulePath(rootDir, "hanzi-writer-data");
    if (!dataDir) return null;
    if (!inkDataBucketFiles) {
      inkDataBucketFiles = new Map();
      for (const name of readdirSync(dataDir)) {
        if (!/^.{1}\.json$/u.test(name)) continue;
        const bucket = String(name.codePointAt(0)! % 128);
        if (!inkDataBucketFiles.has(bucket)) inkDataBucketFiles.set(bucket, []);
        inkDataBucketFiles.get(bucket)!.push(name);
      }
    }
    const names = inkDataBucketFiles.get(key);
    if (!names) return null;
    const data: Record<string, unknown> = {
      notice: HANZI_BUCKET_NOTICE
    };
    for (const name of names) {
      try {
        const parsed = JSON.parse(readFileSync(join(dataDir, name), "utf8")) as { medians?: unknown };
        if (Array.isArray(parsed.medians)) data[name.slice(0, -5)] = parsed.medians;
      } catch {
        // Ignore malformed glyph entry.
      }
    }
    const body = JSON.stringify(data);
    inkDataCache.set(key, body);
    return body;
  }

  app.get("/ink-data/:file", async (request, reply) => {
    const { file } = request.params as { file: string };
    if (file === "ARPHICPL.TXT") {
      const builtPath = join(webDist, "ink-data", "ARPHICPL.TXT");
      const p = existsSync(builtPath) ? builtPath : findNodeModulePath(rootDir, "hanzi-writer-data/ARPHICPL.TXT");
      if (p) {
        return reply
          .header("Content-Type", "text/plain; charset=utf-8")
          .header("Cache-Control", "public, max-age=86400")
          .send(readFileSync(p, "utf8"));
      }
      return reply.status(404).send({ error: "License asset not found" });
    }
    const match = /^(\d+|welcome|common)\.json$/.exec(file);
    if (!match) return reply.status(404).send({ error: "Ink data bucket not found" });
    const body = getServerInkDataBucket(match[1]);
    if (!body) return reply.status(404).send({ error: "Ink data bucket not found" });
    return reply
      .header("Content-Type", "application/json; charset=utf-8")
      .header("Cache-Control", "public, max-age=86400")
      .send(body);
  });
}
