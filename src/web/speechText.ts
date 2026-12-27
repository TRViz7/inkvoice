import type { ConversationMessage } from "../shared/types.js";
import { parseMarkdownBlocks } from "./components/Markdown.js";

export function speakableTextFromMessage(message: ConversationMessage, brief = false) {
  const markdown = message.parts
    .filter((part): part is Extract<(typeof message.parts)[number], { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n\n");
  if (!markdown.trim()) return "";

  const blocks = parseMarkdownBlocks(markdown);
  if (brief) {
    // Once a prose lead exists, keep report headings and itemized details on screen only.
    const lead = blocks.findIndex(block => block.type === 'paragraph');
    const report = blocks.findIndex((block, i) => i > lead && (block.type === 'heading' || block.type === 'list'));
    if (lead >= 0 && report > lead) blocks.splice(report);
  }
  const text = blocks
    .filter((block) => block.type !== "code")
    .filter(block => !brief || block.type !== 'heading')
    .flatMap((block) => {
      if (block.type === "list") return block.items.map(cleanInlineMarkdown);
      return [cleanInlineMarkdown(block.text)];
    })
    .filter(Boolean)
    .join("。")
    .replace(/。{2,}/g, "。")
    .trim();
  if (!brief) return text;
  return spokenBrief(text.replace(/(?:，[^，。！？]{0,16}如下)?[：:]\s*$/, '。'));
}

const FIRST_CLAUSE_MIN_CHARS = 4;
const COALESCE_MIN_CHARS = 34;

// Select a stable spoken prefix as deltas arrive. Leave the transcript and manual reading intact.
export function spokenBrief(text: string) {
  const limit = /\p{Script=Han}/u.test(text) ? 110 : 300;
  const sample = text.slice(0, limit);
  const sentences = [...sample.matchAll(/[。！？!?]+|\.(?=\s)/g)];
  const end = sentences[1] ?? (text.length > limit ? sentences[0] : undefined);
  if (end) return sample.slice(0, end.index! + end[0].length);
  if (text.length <= limit) return text;
  // Finish the thought rather than turning a conditional clause into an assertion.
  const first = text.match(/[。！？!?；;]|\.(?=\s|$)/);
  if (first && first.index! < limit * 1.5) return text.slice(0, first.index! + 1);
  if (text.length < limit * 1.5) return text;
  const boundary = Math.max(...['，', ',', '：', ' '].map(mark => sample.lastIndexOf(mark)));
  return sample.slice(0, boundary > 12 ? boundary : limit).trimEnd() + '…';
}

export function wantsFullSpeech(text: string) {
  return /(?:详细|展开|仔细|逐条|完整)(?:地)?(?:讲|说|读|介绍|解释|朗读)|(?:全文|逐字|全部|从头到尾)(?:朗)?读|读出来|念一遍|read (?:it |this )?(?:aloud|in full)|in detail|walk me through/i.test(text.replace(/(?:不要|不用|别|无需)(?:再)?(?:详细|展开|逐条|全文|完整|全部)(?:朗)?(?:读|说|讲)/g, ''));
}

export function splitSpeechText(text: string, maxLength = 160) {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  // Keep the first clause short enough to start synthesis rapidly, while
  // coalescing tiny comma-separated fragments in later segments so we avoid
  // unnecessary per-clause synthesis round-trips and robotic mid-sentence pauses.
  const rawClauses = normalized.match(/[^。！？!?；;，,]+[。！？!?；;，,]?/g) ?? [normalized];
  const chunks: string[] = [];
  const coalesceTarget = Math.min(maxLength, Math.max(COALESCE_MIN_CHARS, Math.floor(maxLength * 0.55)));

  for (const rawClause of rawClauses) {
    let clause = rawClause.trim();
    if (!clause) continue;
    while (clause.length > maxLength) {
      const splitAt = preferredSplitIndex(clause, maxLength);
      chunks.push(clause.slice(0, splitAt).trim());
      clause = clause.slice(splitAt).trim();
    }
    if (!clause) continue;

    if (chunks.length > 0) {
      const previous = chunks[chunks.length - 1];
      const previousEndedSentence = /[。！？!?；;]$/.test(previous);
      const isFirstClause = chunks.length === 1;
      // Leave the very first chunk short when it already meets FIRST_CLAUSE_MIN_CHARS
      // so initial playback starts immediately; coalesce subsequent short comma clauses.
      const shouldKeepFirstShort = isFirstClause && previous.length >= FIRST_CLAUSE_MIN_CHARS;
      if (!previousEndedSentence && !shouldKeepFirstShort && previous.length + clause.length <= coalesceTarget) {
        chunks[chunks.length - 1] = `${previous}${clause}`;
        continue;
      }
      if (!isFirstClause && previous.length < 14 && previous.length + clause.length <= coalesceTarget) {
        chunks[chunks.length - 1] = `${previous}${clause}`;
        continue;
      }
    }
    chunks.push(clause);
  }
  return chunks;
}

export function takeCompletedSpeechText(text: string, consumedLength: number, complete: boolean, maxLength = 160, batch = false) {
  const safeConsumedLength = text.length >= consumedLength ? consumedLength : 0;
  const available = text.slice(safeConsumedLength);
  if (!available) return { segments: [], consumedLength: safeConsumedLength };

  if (batch) {
    const segments: string[] = [];
    let cursor = safeConsumedLength;
    while (cursor < text.length) {
      const first = cursor === 0;
      const limit = Math.min(first ? 28 : 64, maxLength);
      const rest = text.slice(cursor);
      const sample = rest.slice(0, limit);
      let cut = completedBoundaryLength(sample, first);
      const minimum = Math.min(first ? 12 : 32, limit);
      if (complete && rest.length <= limit) cut = rest.length;
      else if (cut < minimum) {
        if (rest.length < limit) break;
        cut = preferredSplitIndex(rest, limit - 1);
      }
      if (cut < rest.length && /[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
      if (cut <= 0) break;
      const phrase = rest.slice(0, cut).trim();
      if (phrase) segments.push(phrase);
      cursor += cut;
    }
    return { segments, consumedLength: cursor };
  }

  const readyLength = complete
    ? available.length
    : completedBoundaryLength(available, safeConsumedLength === 0);
  if (!readyLength) return { segments: [], consumedLength: safeConsumedLength };

  return {
    segments: splitSpeechText(available.slice(0, readyLength), maxLength),
    consumedLength: safeConsumedLength + readyLength
  };
}

function cleanInlineMarkdown(text: string) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/`([^`]+)`/g, "$1")
    // Markers become a space so Latin words on either side stay separated.
    .replace(/[*_~#>|]/g, " ")
    .replace(/\s+/g, " ")
    // ...but a marker sitting right before punctuation would leave a gap that reads as a pause.
    .replace(/ +([，。、！？；：,.!?;:)\]}）】」』])/g, "$1")
    .replace(/([(\[{（【「『]) +/g, "$1")
    .trim();
}

function preferredSplitIndex(text: string, maxLength: number) {
  const window = text.slice(0, maxLength + 1);
  const punctuation = Math.max(window.lastIndexOf("，"), window.lastIndexOf(","), window.lastIndexOf("、"), window.lastIndexOf(" "));
  return punctuation >= Math.floor(maxLength * 0.55) ? punctuation + 1 : maxLength;
}

function completedBoundaryLength(text: string, allowFastFirstClause: boolean) {
  for (let index = text.length - 1; index >= 0; index -= 1) {
    if (/[。！？!?；;]/.test(text[index])) return index + 1;
  }
  const minClauseLen = allowFastFirstClause ? FIRST_CLAUSE_MIN_CHARS : 28;
  if (text.length >= minClauseLen) {
    for (let index = text.length - 1; index >= minClauseLen - 1; index -= 1) {
      if (/[，,：:]/.test(text[index])) return index + 1;
    }
  }
  return 0;
}
