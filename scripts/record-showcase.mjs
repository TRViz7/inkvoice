#!/usr/bin/env node
/**
 * Automated InkVoice Showcase Recorder
 *
 * Drives the built static Live Showcase (`dist/showcase`) in headless Chromium via CDP,
 * captures real stroke-by-stroke pen-nib playback frames, and encodes:
 *   - docs/showcase/<slug>.webp  (auto-looping Animated WebP for GitHub README)
 *   - docs/showcase/<slug>.png   (crisp finished artwork thumbnail)
 *   - docs/showcase/hero-ui.png  (full interactive whiteboard UI screenshot)
 *
 * Usage:
 *   npm run build:showcase && node scripts/record-showcase.mjs
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import WebSocket from "ws";

const ROOT = process.cwd();
const SHOWCASE_DIR = resolve(ROOT, "dist/showcase");
const OUT_DIR = resolve(ROOT, "docs/showcase");

const DEMOS = [
  { slug: "ink-wash-landscape", speed: 3.0, paper: "white", maxDurationSec: 6.5 },
  { slug: "bamboo-shadow", speed: 1.4, paper: "humanist", maxDurationSec: 5.5 },
  { slug: "calligraphy-wordmark", speed: 2.6, paper: "white", maxDurationSec: 6.0 },
  { slug: "pelican-bicycle-iphone", speed: 3.0, paper: "white", maxDurationSec: 7.0 },
  { slug: "isometric-gear", speed: 2.8, paper: "humanist", maxDurationSec: 6.0 },
  { slug: "sketch-retro-pc-cottage", speed: 2.8, paper: "white", maxDurationSec: 6.0 },
  { slug: "inkvoice-mascot", speed: 2.8, paper: "white", maxDurationSec: 6.0 },
  { slug: "isometric-smartphone", speed: 3.0, paper: "grid", maxDurationSec: 6.0 },
  { slug: "mcp-architecture", speed: 1.6, paper: "humanist", maxDurationSec: 6.0 }
];

const LEAD_HOLD_SEC = 1.5;
const TAIL_HOLD_SEC = 1.0;

const WIDTH = 960;
const HEIGHT = 640;
const SCALE_WIDTH = 800;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8"
};

function findChromium() {
  const candidates = [
    process.env.CHROME_PATH,
    "/root/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome",
    "/root/.cache/ms-playwright/chromium-1187/chrome-linux/chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error("Chromium binary not found. Set CHROME_PATH or install Playwright Chromium.");
}

function startStaticServer(dir) {
  return new Promise((resolvePromise) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      const filePath = resolve(dir, rel);
      if (!filePath.startsWith(dir) || !existsSync(filePath)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      res.end(readFileSync(filePath));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({ server, port: addr.port });
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function launchBrowser(chromePath) {
  const userDataDir = mkdtempSync(join(tmpdir(), "inkvoice-cdp-"));
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      `--window-size=${WIDTH},${HEIGHT}`,
      "--force-device-scale-factor=1",
      "--no-proxy-server",
      "--hide-scrollbars",
      "about:blank"
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  const wsUrl = await new Promise((resolveUrl, rejectUrl) => {
    let stderr = "";
    const timer = setTimeout(() => rejectUrl(new Error("Timed out waiting for Chromium DevTools:\n" + stderr)), 15000);
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolveUrl(m[1]);
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Chromium exited early (${code}):\n${stderr}`));
    });
  });

  const port = Number(new URL(wsUrl).port);
  const targets = await new Promise((res, rej) => {
    http.get({ host: "127.0.0.1", port, path: "/json/list" }, (resp) => {
      let body = "";
      resp.on("data", (chunk) => { body += chunk; });
      resp.on("end", () => {
        try { res(JSON.parse(body)); } catch (e) { rej(e); }
      });
    }).on("error", rej);
  });
  const pageTarget = targets.find((t) => t.type === "page") ?? targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) throw new Error("No CDP page target found.");

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((r, rej) => {
    ws.once("open", r);
    ws.once("error", rej);
  });

  let nextId = 1;
  const pending = new Map();
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.id && pending.has(msg.id)) {
      const { resolve: res, reject: rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message));
      else res(msg.result);
    }
  });

  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: false
  });

  const evalJs = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    return r?.result?.value;
  };

  const close = async () => {
    ws.close();
    proc.kill("SIGTERM");
    await sleep(300);
    rmSync(userDataDir, { recursive: true, force: true });
  };

  return { send, evalJs, close };
}

async function recordDemo(cdp, baseUrl, demo, scratchDir, lang) {
  const frameDir = join(scratchDir, demo.slug);
  mkdirSync(frameDir, { recursive: true });

  // 1. Navigate to warm fonts & hanzi buckets cleanly
  const url = `${baseUrl}/?demo=${demo.slug}&clean=1&speed=${demo.speed}&tempo=brisk&paper=${demo.paper}&badge=1&lang=${lang}`;
  await cdp.send("Page.navigate", { url });
  await sleep(600);
  await cdp.evalJs("document.fonts ? document.fonts.ready : Promise.resolve()");
  await sleep(250);

  // 2. Trigger fresh replay from stroke 0 so we capture the entire stroke-by-stroke sequence cleanly
  await cdp.evalJs("window.__INKVOICE_SHOWCASE__?.replay()");
  await sleep(30);

  const frames = [];
  const startMs = Date.now();
  const maxMs = 45_000;
  let doneAt = null;

  while (Date.now() - startMs < maxMs) {
    const t0 = Date.now();
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    const idx = String(frames.length).padStart(4, "0");
    const file = join(frameDir, `f-${idx}.png`);
    writeFileSync(file, Buffer.from(data, "base64"));

    const state = await cdp.evalJs("window.__INKVOICE_SHOWCASE__");
    frames.push({
      file,
      timeMs: t0,
      fraction: Number(state?.fraction ?? 0),
      firstStroke: Boolean(state?.firstStroke)
    });
    if (state?.done) {
      if (!doneAt) {
        doneAt = Date.now();
      } else if (Date.now() - doneAt > 200) {
        break;
      }
    }
    const spent = Date.now() - t0;
    const targetStep = 85;
    if (spent < targetStep) await sleep(targetStep - spent);
  }

  // Save crisp final PNG thumbnail
  const finalFrame = frames[frames.length - 1];
  const pngOut = join(OUT_DIR, `${demo.slug}.png`);
  writeFileSync(pngOut, readFileSync(finalFrame.file));

  // Trim redundant dead-air frames before the first visible stroke so playback starts briskly
  let firstActiveIdx = frames.findIndex((f) => f.firstStroke || f.fraction > 0.005);
  if (firstActiveIdx < 0) firstActiveIdx = 0;
  const activeFrames = frames.slice(firstActiveIdx);

  // Normalize playback duration cleanly to <= maxDurationSec
  const rawDurations = [];
  for (let i = 0; i < activeFrames.length - 1; i++) {
    rawDurations.push(Math.max(45, Math.min(200, activeFrames[i + 1].timeMs - activeFrames[i].timeMs)));
  }
  const totalRawSec = rawDurations.reduce((a, b) => a + b, 0) / 1000;
  const speedScale = totalRawSec > demo.maxDurationSec ? demo.maxDurationSec / totalRawSec : 1;

  const esc = (p) => p.replace(/'/g, "'\\''");
  const lines = [];

  // Lead-in: show the completed finished artwork on frame 0 for 1.5s so scrolling viewers
  // never see an empty canvas before the live stroke-by-stroke replay begins.
  lines.push(`file '${esc(finalFrame.file)}'`);
  lines.push(`duration ${LEAD_HOLD_SEC.toFixed(4)}`);

  // Brief clean beat if a blank frame was captured right before stroke 1
  if (firstActiveIdx > 0) {
    lines.push(`file '${esc(frames[0].file)}'`);
    lines.push("duration 0.1400");
  }

  for (let i = 0; i < activeFrames.length; i++) {
    lines.push(`file '${esc(activeFrames[i].file)}'`);
    const durSec = i < activeFrames.length - 1
      ? Math.max(0.035, (rawDurations[i] / 1000) * speedScale).toFixed(4)
      : TAIL_HOLD_SEC.toFixed(4);
    lines.push(`duration ${durSec}`);
  }
  // ffmpeg concat demuxer requires repeating the final file without duration
  lines.push(`file '${esc(finalFrame.file)}'`);

  const listPath = join(frameDir, "frames.txt");
  writeFileSync(listPath, lines.join("\n") + "\n");

  const webpOut = join(OUT_DIR, `${demo.slug}.webp`);
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f", "concat",
      "-safe", "0",
      "-i", listPath,
      "-vf", `fps=14,scale=${SCALE_WIDTH}:-2:flags=lanczos`,
      "-vcodec", "libwebp_anim",
      "-lossless", "0",
      "-compression_level", "5",
      "-q:v", "78",
      "-loop", "0",
      webpOut
    ],
    { stdio: "pipe" }
  );

  const webpKb = Math.round(statSync(webpOut).size / 1024);
  const pngKb = Math.round(statSync(pngOut).size / 1024);
  console.log(
    `[showcase:${lang}] ${demo.slug}: ${activeFrames.length}/${frames.length} frames (${LEAD_HOLD_SEC.toFixed(1)}s intro + ${(totalRawSec * speedScale).toFixed(1)}s draw + ${TAIL_HOLD_SEC.toFixed(1)}s hold) -> ${webpOut} (${webpKb} KB), ${pngOut} (${pngKb} KB)`
  );
}

async function captureHeroUi(cdp, baseUrl, lang) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 760,
    deviceScaleFactor: 1,
    mobile: false
  });
  await cdp.send("Page.navigate", { url: `${baseUrl}/?demo=isometric-gear&paper=humanist&instant=1&badge=0&lang=${lang}` });
  await sleep(800);
  await cdp.evalJs("document.fonts ? document.fonts.ready : Promise.resolve()");
  await sleep(300);
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
  const out = join(OUT_DIR, "showcase-ui.png");
  writeFileSync(out, Buffer.from(data, "base64"));
  console.log(`[showcase:${lang}] hero UI -> ${out} (${Math.round(statSync(out).size / 1024)} KB)`);
}

async function main() {
  if (!existsSync(join(SHOWCASE_DIR, "index.html"))) {
    throw new Error("dist/showcase/index.html missing. Run `npm run build:showcase` first.");
  }
  mkdirSync(OUT_DIR, { recursive: true });
  const scratchDir = mkdtempSync(join(tmpdir(), "inkvoice-rec-"));
  const chromePath = findChromium();
  const { server, port } = await startStaticServer(SHOWCASE_DIR);
  const baseUrl = `http://127.0.0.1:${port}`;
  const cdp = await launchBrowser(chromePath);

  const onlyArgIdx = process.argv.indexOf("--only");
  const onlySlug = onlyArgIdx >= 0 ? process.argv[onlyArgIdx + 1] : null;
  const uiOnly = process.argv.includes("--ui-only");
  const langArgIdx = process.argv.indexOf("--lang");
  const lang = langArgIdx >= 0 && process.argv[langArgIdx + 1] === "zh" ? "zh" : "en";
  const targets = uiOnly ? [] : (onlySlug ? DEMOS.filter((d) => d.slug === onlySlug) : DEMOS);

  try {
    for (const demo of targets) {
      await recordDemo(cdp, baseUrl, demo, scratchDir, lang);
    }
    if (!onlySlug || uiOnly) await captureHeroUi(cdp, baseUrl, lang);
  } finally {
    await cdp.close();
    server.close();
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
