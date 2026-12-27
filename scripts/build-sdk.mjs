#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(here, "..");
const sdkDir = join(rootDir, "dist", "sdk");
const rootPkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
const version = rootPkg.version;

if (!existsSync(join(sdkDir, "sdk", "index.js"))) {
  console.error("SDK compiled outputs not found in dist/sdk. Run `tsc -p tsconfig.sdk.json` first.");
  process.exit(1);
}

// Copy CSS to the public styles export (@inkvoice/sdk/styles/ink.css)
const inkCssSrc = join(rootDir, "src", "web", "voiceSkins", "ink.css");
const inkCssDest = join(sdkDir, "styles", "ink.css");
mkdirSync(dirname(inkCssDest), { recursive: true });
copyFileSync(inkCssSrc, inkCssDest);

// Copy legal notices and third-party font licenses
for (const docName of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
  const src = join(rootDir, docName);
  if (existsSync(src)) {
    copyFileSync(src, join(sdkDir, docName));
  }
}
const sdkLicensesDir = join(sdkDir, "licenses");
mkdirSync(sdkLicensesDir, { recursive: true });
const xiaolaiOfl = join(rootDir, "licenses", "XIAOLAI-OFL.txt");
if (existsSync(xiaolaiOfl)) {
  copyFileSync(xiaolaiOfl, join(sdkLicensesDir, "XIAOLAI-OFL.txt"));
}

const sdkPkg = {
  name: "@inkvoice/sdk",
  version,
  description: "InkVoice standalone whiteboard, voice, and speech runtime SDK",
  author: rootPkg.author ?? "zhaoxiao",
  license: rootPkg.license ?? "MIT",
  type: "module",
  sideEffects: ["**/*.css"],
  exports: {
    ".": {
      types: "./sdk/index.d.ts",
      import: "./sdk/index.js"
    },
    "./shared": {
      types: "./sdk/shared.d.ts",
      import: "./sdk/shared.js"
    },
    "./server": {
      types: "./sdk/server.d.ts",
      import: "./sdk/server.js"
    },
    "./voice": {
      types: "./sdk/voice.d.ts",
      import: "./sdk/voice.js"
    },
    "./whiteboard": {
      types: "./sdk/whiteboard.d.ts",
      import: "./sdk/whiteboard.js"
    },
    "./settings": {
      types: "./sdk/settings.d.ts",
      import: "./sdk/settings.js"
    },
    "./styles/ink.css": "./styles/ink.css"
  },
  files: [
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "licenses",
    "sdk",
    "shared",
    "gateway",
    "web",
    "styles"
  ],
  peerDependencies: {
    "@tanstack/react-query": "^5.0.0",
    "https-proxy-agent": ">=7.0.0",
    "lucide-react": ">=0.400.0",
    "openai": ">=4.0.0",
    "perfect-freehand": "^1.2.0",
    "react": "^18.0.0 || ^19.0.0",
    "react-dom": "^18.0.0 || ^19.0.0",
    "react-markdown": ">=9.0.0",
    "remark-gfm": ">=4.0.0",
    "roughjs": "^4.6.0",
    "ws": ">=8.0.0",
    "zod": "^4.0.0"
  }
};

writeFileSync(join(sdkDir, "package.json"), `${JSON.stringify(sdkPkg, null, 2)}\n`, "utf8");
console.log(`Built @inkvoice/sdk@${version} in ${sdkDir}`);

if (process.argv.includes("--pack")) {
  const out = execFileSync("npm", ["pack", "--silent"], { cwd: sdkDir, encoding: "utf8" }).trim();
  const packedFile = out.split(/\r?\n/).pop()?.trim();
  if (!packedFile) {
    console.error("npm pack did not report an output filename");
    process.exit(1);
  }
  const srcTarball = join(sdkDir, packedFile);
  const destTarball = join(rootDir, "dist", `inkvoice-sdk-${version}.tgz`);
  renameSync(srcTarball, destTarball);
  console.log(`Packed SDK tarball: ${destTarball}`);
}
