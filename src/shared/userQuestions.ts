import type { BackgroundEvent, PromptLocale, StructuredUserQuestion, UserQuestionOption } from "./types.js";

const MAX_QUESTION_OPTIONS = 6;
const RECOMMENDED_SUFFIX_RE = /\s*(?:[（(](?:推荐|默认推荐|recommended)[）)]|\s*[-–—]\s*(?:推荐|recommended))\s*$/i;
const RECOMMENDED_PREFIX_RE = /^\s*(?:\[(?:推荐|recommended)\]|【(?:推荐|recommended)】)\s*/i;

function trimOrUndefined(value: unknown, maxLen?: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return maxLen && trimmed.length > maxLen ? trimmed.slice(0, maxLen).trim() : trimmed;
}

export function normalizeUserQuestionOptions(raw: unknown): UserQuestionOption[] {
  if (!Array.isArray(raw)) return [];
  const normalized: UserQuestionOption[] = [];
  const seen = new Set<string>();

  for (const entry of raw) {
    if (normalized.length >= MAX_QUESTION_OPTIONS) break;

    let label: string | undefined;
    let description: string | undefined;
    let recommended = false;

    if (typeof entry === "string") {
      let text = entry.trim();
      if (!text) continue;
      if (RECOMMENDED_PREFIX_RE.test(text)) {
        recommended = true;
        text = text.replace(RECOMMENDED_PREFIX_RE, "").trim();
      }
      if (RECOMMENDED_SUFFIX_RE.test(text)) {
        recommended = true;
        text = text.replace(RECOMMENDED_SUFFIX_RE, "").trim();
      }
      label = text.slice(0, 200).trim();
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      label = trimOrUndefined(record.label ?? record.title ?? record.value ?? record.text, 200);
      description = trimOrUndefined(record.description ?? record.detail ?? record.reason ?? record.hint, 300);
      recommended = record.recommended === true;
      if (label) {
        if (RECOMMENDED_PREFIX_RE.test(label)) {
          recommended = true;
          label = label.replace(RECOMMENDED_PREFIX_RE, "").trim();
        }
        if (RECOMMENDED_SUFFIX_RE.test(label)) {
          recommended = true;
          label = label.replace(RECOMMENDED_SUFFIX_RE, "").trim();
        }
      }
    }

    if (!label) continue;
    const dedupeKey = label.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    normalized.push({
      label,
      ...(description ? { description } : {}),
      ...(recommended ? { recommended: true } : {})
    });
  }

  return normalized;
}

export function parseStructuredQuestion(
  event: Pick<BackgroundEvent, "body" | "payload">
): StructuredUserQuestion {
  const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
    ? (event.payload as Record<string, unknown>)
    : {};

  const rawQuestion =
    trimOrUndefined(payload.question) ??
    trimOrUndefined(event.body) ??
    "";
  const context =
    trimOrUndefined(payload.context) ??
    trimOrUndefined(payload.background) ??
    trimOrUndefined(payload.summary);
  const options = normalizeUserQuestionOptions(payload.options ?? payload.choices);

  return {
    question: rawQuestion,
    ...(context && context !== rawQuestion ? { context } : {}),
    options
  };
}

export function formatQuestionAsCardComment(
  structured: StructuredUserQuestion,
  locale: PromptLocale
): string {
  const lines: string[] = [structured.question];
  if (structured.context) {
    lines.push("", structured.context);
  }
  if (structured.options.length > 0) {
    const recTag = locale === "zh" ? "（推荐）" : " (Recommended)";
    lines.push(
      "",
      locale === "zh" ? "可选方案：" : "Options:",
      ...structured.options.map((opt, index) => {
        const suffix = opt.description ? ` — ${opt.description}` : "";
        return `${index + 1}. ${opt.label}${opt.recommended ? recTag : ""}${suffix}`;
      })
    );
  }
  return lines.join("\n");
}
