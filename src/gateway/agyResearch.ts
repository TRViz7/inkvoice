import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

const DEFAULT_TIMEOUT_MS = 65_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface AgyWebSearchSource {
  id: string;
  title: string;
  url?: string;
  site?: string;
  note?: string;
}

export interface AgyWebSearchFinding {
  id: string;
  title: string;
  body: string;
  badge?: string;
  meta?: string;
}

export interface AgyWebSearchInput {
  query: string;
  focus?: string;
  language?: string;
  maxSources?: number;
}

export interface AgyWebSearchResult {
  query: string;
  summary: string;
  findings: AgyWebSearchFinding[];
  sources: AgyWebSearchSource[];
  durationSeconds: number | null;
}

export interface AgyCommandOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type AgyCommandRunner = (
  binary: string,
  args: string[],
  options: { cwd: string; timeoutMs: number }
) => Promise<AgyCommandOutput>;

export async function runAgyWebSearch(
  input: AgyWebSearchInput,
  runner: AgyCommandRunner = defaultAgyRunner
): Promise<AgyWebSearchResult> {
  const query = input.query.trim();
  if (!query) throw new Error("Search query is required.");

  const binary = process.env.INKVOICE_AGY_BIN?.trim() || "agy";
  const effort = process.env.INKVOICE_RESEARCH_EFFORT?.trim() || "low";
  const model = process.env.INKVOICE_RESEARCH_MODEL?.trim() || "";
  const timeoutMs = resolveTimeoutMs(process.env.INKVOICE_RESEARCH_TIMEOUT_MS);
  const timeoutSeconds = Math.max(15, Math.ceil(timeoutMs / 1_000) - 5);
  const maxSources = clampInteger(input.maxSources, 5, 1, 8);
  const language = input.language?.trim() || (hasCjk(query) ? "Simplified Chinese" : "the user's language");

  const prompt = buildSearchPrompt({
    query,
    focus: input.focus?.trim() || "",
    language,
    maxSources
  });

  const args = [
    "--output-format",
    "json",
    "--effort",
    effort,
    "--disable-slash-commands",
    "--print-timeout",
    `${timeoutSeconds}s`,
    ...(model ? ["--model", model] : []),
    "-p",
    prompt
  ];

  const output = await runner(binary, args, { cwd: tmpdir(), timeoutMs });
  if (output.exitCode !== 0 && !output.stdout.trim()) {
    const detail = output.stderr.trim().slice(0, 400);
    throw new Error(`AGY web search failed (${output.exitCode ?? "terminated"})${detail ? `: ${detail}` : "."}`);
  }

  return parseAgyWebSearchOutput(query, output.stdout, output.stderr, maxSources);
}

export function parseAgyWebSearchOutput(
  query: string,
  stdout: string,
  stderr = "",
  maxSources = 5
): AgyWebSearchResult {
  const envelope = extractAgyEnvelope(stdout);
  if (envelope?.status && envelope.status !== "SUCCESS") {
    const detail = asString(envelope.error) || asString(envelope.response) || stderr.trim().slice(0, 300);
    throw new Error(`AGY web search returned ${envelope.status}${detail ? `: ${detail}` : "."}`);
  }

  const responseText = envelope ? asString(envelope.response) : stdout.trim();
  const durationSeconds = envelope && typeof envelope.duration_seconds === "number" && Number.isFinite(envelope.duration_seconds)
    ? Number(envelope.duration_seconds.toFixed(2))
    : null;

  if (!responseText) {
    throw new Error(`AGY web search returned an empty response.${stderr.trim() ? ` ${stderr.trim().slice(0, 240)}` : ""}`);
  }

  const parsed = extractStructuredPayload(responseText);
  if (!parsed) {
    const cleaned = responseText.replace(/```[\s\S]*?```/g, "").trim();
    return {
      query,
      summary: cleaned.slice(0, 400) || "已完成资料检索。",
      findings: cleaned ? [{ id: "f1", title: "检索摘录", body: cleaned.slice(0, 1200) }] : [],
      sources: extractInlineUrls(responseText, maxSources),
      durationSeconds
    };
  }

  const findings = normalizeFindings(parsed.findings ?? parsed.items ?? parsed.keyPoints);
  const sources = normalizeSources(parsed.sources ?? parsed.references ?? parsed.citations, maxSources);
  const summary =
    asString(parsed.summary) ||
    asString(parsed.lead) ||
    findings[0]?.body ||
    "已完成相关资料检索。";

  return {
    query,
    summary,
    findings: findings.length ? findings : [{ id: "f1", title: "核心发现", body: summary }],
    sources,
    durationSeconds
  };
}

function buildSearchPrompt(input: { query: string; focus: string; language: string; maxSources: number }) {
  return [
    "You are a fast, rigorous web research helper for a live voice assistant.",
    "Use search_web (1 to 2 focused queries max) to gather accurate, up-to-date facts.",
    "Do NOT inspect local files, do NOT run shell commands, and do NOT invoke subagents.",
    `Write all prose in ${input.language}.`,
    `Topic / query: ${input.query}`,
    input.focus ? `Specific angle / focus: ${input.focus}` : "",
    `Keep at most 4 concise findings and at most ${input.maxSources} verified sources from search_web results.`,
    "Return ONLY one valid JSON object with this exact shape (no markdown commentary outside JSON):",
    JSON.stringify({
      summary: "1-2 concise sentences summarizing the core takeaway",
      findings: [
        {
          title: "Short editorial heading (6-16 chars)",
          body: "2-3 crisp, informative sentences with concrete facts or data",
          badge: "Optional 2-6 char tag",
          meta: "Optional date, metric, or key figure"
        }
      ],
      sources: [
        {
          title: "Readable source title or site name",
          url: "https://...",
          site: "domain.com",
          note: "Short note on what this source supports"
        }
      ]
    })
  ]
    .filter(Boolean)
    .join("\n");
}

function defaultAgyRunner(
  binary: string,
  args: string[],
  options: { cwd: string; timeoutMs: number }
): Promise<AgyCommandOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk;
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 16_384) stderr += chunk;
    });

    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        new Error(
          error.code === "ENOENT"
            ? `Could not start AGY (${binary}) for web search. Check PATH or INKVOICE_AGY_BIN.`
            : error.message
        )
      );
    });

    child.once("close", (exitCode) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`AGY web search timed out after ${Math.round(options.timeoutMs / 1_000)}s.`));
        return;
      }
      resolve({ stdout, stderr, exitCode });
    });
  });
}

function extractAgyEnvelope(stdout: string): Record<string, unknown> | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isRecord(parsed) && ("response" in parsed || "status" in parsed)) return parsed;
    } catch {
      // Ignore non-JSON diagnostic lines.
    }
  }
  return null;
}

function extractStructuredPayload(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const candidates: string[] = [];

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());
  candidates.push(trimmed);

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function normalizeFindings(raw: unknown): AgyWebSearchFinding[] {
  if (!Array.isArray(raw)) return [];
  const findings: AgyWebSearchFinding[] = [];
  raw.forEach((entry, index) => {
    if (typeof entry === "string" && entry.trim()) {
      findings.push({ id: `f${index + 1}`, title: `要点 ${String(index + 1).padStart(2, "0")}`, body: entry.trim() });
      return;
    }
    if (!isRecord(entry)) return;
    const title = asString(entry.title ?? entry.heading ?? entry.name);
    const body = asString(entry.body ?? entry.detail ?? entry.summary ?? entry.text);
    if (!title && !body) return;
    findings.push({
      id: `f${index + 1}`,
      title: title || `要点 ${String(index + 1).padStart(2, "0")}`,
      body: body || title,
      badge: asString(entry.badge ?? entry.tag) || undefined,
      meta: asString(entry.meta ?? entry.metric) || undefined
    });
  });
  return findings.slice(0, 6);
}

function normalizeSources(raw: unknown, maxSources: number): AgyWebSearchSource[] {
  if (!Array.isArray(raw)) return [];
  const sources: AgyWebSearchSource[] = [];
  const seenUrls = new Set<string>();
  raw.forEach((entry, index) => {
    if (!isRecord(entry)) return;
    const url = sanitizeUrl(entry.url ?? entry.href ?? entry.link);
    if (url && seenUrls.has(url)) return;
    if (url) seenUrls.add(url);
    const site = asString(entry.site ?? entry.domain) || (url ? hostnameOf(url) : undefined);
    const title = asString(entry.title ?? entry.name) || site || url;
    if (!title) return;
    sources.push({
      id: `s${index + 1}`,
      title,
      url,
      site,
      note: asString(entry.note ?? entry.snippet) || undefined
    });
  });
  return sources.slice(0, maxSources);
}

function extractInlineUrls(text: string, maxSources: number): AgyWebSearchSource[] {
  const matches = text.match(/https?:\/\/[^\s)\]>"]+/g) ?? [];
  const unique = [...new Set(matches)].slice(0, maxSources);
  return unique.map((url, index) => ({
    id: `s${index + 1}`,
    title: hostnameOf(url) || url,
    url,
    site: hostnameOf(url)
  }));
}

function sanitizeUrl(value: unknown): string | undefined {
  const raw = asString(value);
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function hostnameOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

function resolveTimeoutMs(raw: string | undefined) {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 10_000 && parsed <= 180_000 ? parsed : DEFAULT_TIMEOUT_MS;
}

function clampInteger(value: unknown, fallback: number, min: number, max: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function hasCjk(value: string) {
  return /[\p{Script=Han}]/u.test(value);
}

function asString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
