import type {
  BoardColumn,
  BoardMessageReference,
  Card,
  CardMessageReference,
  ExplorerTreeEntry,
  FileMessageReference,
  Priority
} from "./types.js";

export interface AtMentionTrigger {
  start: number;
  end: number;
  query: string;
}

export interface FuzzyMatchResult {
  score: number;
  matchedIndices: number[];
}

export interface MentionFileCandidate {
  kind: "file";
  key: string;
  path: string;
  name: string;
  directory: string;
  gitStatus?: string | null;
  score: number;
}

export interface MentionCardCandidate {
  kind: "card";
  key: string;
  card: Card;
  cardId: string;
  shortId: string;
  title: string;
  columnName: string | null;
  priority: Priority;
  targetState: string;
  score: number;
}

export type MentionCandidate = MentionFileCandidate | MentionCardCandidate;

export interface MentionSearchGroup {
  kind: "file" | "card";
  items: MentionCandidate[];
}

export interface MentionSearchResult {
  files: MentionFileCandidate[];
  cards: MentionCardCandidate[];
  groups: MentionSearchGroup[];
  flatItems: MentionCandidate[];
}

const CONTROL_CHARS_RE = /[\u0000-\u001f]/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:\//;
const AT_TRIGGER_RE = /(?:^|[\s(\[{（【])@([^\s@]*)$/;
const WORD_BOUNDARY_CHARS = new Set(["/", "\\", "-", "_", ".", " ", ":"]);

export function isFileMessageReference(ref: BoardMessageReference): ref is FileMessageReference {
  return ref.kind === "file";
}

export function isCardMessageReference(ref: BoardMessageReference): ref is CardMessageReference {
  return ref.kind !== "file";
}

export function normalizeWorkspaceRelativePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  if (CONTROL_CHARS_RE.test(trimmed)) return null;
  const normalized = trimmed.replace(/\\/g, "/");
  if (normalized.startsWith("/") || WINDOWS_DRIVE_RE.test(normalized)) return null;
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || CONTROL_CHARS_RE.test(segment)) {
      return null;
    }
  }
  return segments.join("/");
}

export function isSafeWorkspaceRelativePath(raw: string): boolean {
  return normalizeWorkspaceRelativePath(raw) !== null;
}

export function messageReferenceKey(ref: BoardMessageReference): string {
  if (isFileMessageReference(ref)) {
    const normalized = normalizeWorkspaceRelativePath(ref.path) ?? ref.path.trim();
    return `file:${normalized}`;
  }
  return `card:${ref.cardId}`;
}

export function cardToMessageReference(card: Card, columnName?: string | null): CardMessageReference {
  return {
    kind: "card",
    cardId: card.id,
    title: card.title,
    description: card.description,
    priority: card.priority,
    targetState: card.targetState,
    acceptanceCriteria: card.acceptanceCriteria,
    ...(columnName?.trim() ? { columnName: columnName.trim() } : {})
  };
}

export function fileToMessageReference(
  entry: Pick<ExplorerTreeEntry, "path" | "name" | "gitStatus">
): FileMessageReference | null {
  const normalized = normalizeWorkspaceRelativePath(entry.path);
  if (!normalized) return null;
  const fallbackName = normalized.split("/").at(-1) ?? normalized;
  const name = entry.name?.trim() || fallbackName;
  return {
    kind: "file",
    path: normalized,
    name,
    gitStatus: entry.gitStatus ?? null
  };
}

export function detectAtTrigger(text: string, cursorOffset?: number): AtMentionTrigger | null {
  const pos = Math.max(0, Math.min(cursorOffset ?? text.length, text.length));
  const beforeCursor = text.slice(0, pos);
  const match = AT_TRIGGER_RE.exec(beforeCursor);
  if (!match) return null;
  const query = match[1] ?? "";
  const atStart = pos - query.length - 1;
  if (atStart < 0 || text[atStart] !== "@") return null;
  return {
    start: atStart,
    end: pos,
    query
  };
}

export function applyAtSelectionToText(
  text: string,
  trigger: AtMentionTrigger
): { nextText: string; nextCursor: number } {
  const start = Math.max(0, Math.min(trigger.start, text.length));
  const end = Math.max(start, Math.min(trigger.end, text.length));
  const prefix = text.slice(0, start);
  const suffix = text.slice(end);
  if (prefix.endsWith(" ") && suffix.startsWith(" ")) {
    const nextText = `${prefix}${suffix.slice(1)}`;
    return { nextText, nextCursor: prefix.length };
  }
  const nextText = `${prefix}${suffix}`;
  return { nextText, nextCursor: prefix.length };
}

function isWordBoundary(target: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = target[index - 1] ?? "";
  const curr = target[index] ?? "";
  if (WORD_BOUNDARY_CHARS.has(prev)) return true;
  // CamelCase boundary: lower -> upper
  if (prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z") return true;
  return false;
}

export function scoreFuzzyMatch(query: string, target: string): FuzzyMatchResult | null {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    return { score: 0, matchedIndices: [] };
  }
  if (!target) return null;
  const lowerTarget = target.toLowerCase();

  if (lowerTarget === normalizedQuery) {
    return {
      score: 1000,
      matchedIndices: Array.from({ length: lowerTarget.length }, (_, idx) => idx)
    };
  }

  if (lowerTarget.startsWith(normalizedQuery)) {
    return {
      score: 860 - Math.min(80, lowerTarget.length - normalizedQuery.length),
      matchedIndices: Array.from({ length: normalizedQuery.length }, (_, idx) => idx)
    };
  }

  // Contiguous substring match: pick the best occurrence (preferring word boundaries & earlier index)
  let bestSubIndex = -1;
  let bestSubScore = -1;
  let searchFrom = 0;
  while (searchFrom < lowerTarget.length) {
    const found = lowerTarget.indexOf(normalizedQuery, searchFrom);
    if (found === -1) break;
    const boundaryBonus = isWordBoundary(target, found) ? 90 : 0;
    const positionPenalty = Math.min(120, found * 2);
    const lengthPenalty = Math.min(60, Math.floor((lowerTarget.length - normalizedQuery.length) / 2));
    const candidateScore = 640 + boundaryBonus - positionPenalty - lengthPenalty;
    if (candidateScore > bestSubScore) {
      bestSubScore = candidateScore;
      bestSubIndex = found;
    }
    searchFrom = found + 1;
  }
  if (bestSubIndex !== -1) {
    return {
      score: Math.max(100, bestSubScore),
      matchedIndices: Array.from({ length: normalizedQuery.length }, (_, idx) => bestSubIndex + idx)
    };
  }

  // Subsequence fuzzy match (supports segmented / acronym / path shorthand queries like "src/cp" or "convpan")
  const qLen = normalizedQuery.length;
  const tLen = lowerTarget.length;
  if (qLen > tLen) return null;

  // Quick existence check before scoring
  let checkQi = 0;
  for (let ti = 0; ti < tLen && checkQi < qLen; ti += 1) {
    if (lowerTarget[ti] === normalizedQuery[checkQi]) checkQi += 1;
  }
  if (checkQi < qLen) return null;

  // Prefer boundary & consecutive character hits with bounded DP when target isn't huge
  if (tLen <= 256 && qLen <= 64) {
    const NEG_INF = -1_000_000;
    const dp = new Int32Array(qLen * tLen).fill(NEG_INF);
    const prevIdx = new Int32Array(qLen * tLen).fill(-1);

    for (let ti = 0; ti < tLen; ti += 1) {
      if (lowerTarget[ti] !== normalizedQuery[0]) continue;
      let s = 20;
      if (ti === 0) s += 35;
      else if (isWordBoundary(target, ti)) s += 28;
      s -= Math.min(40, ti);
      dp[ti] = s;
    }

    for (let qi = 1; qi < qLen; qi += 1) {
      const qChar = normalizedQuery[qi];
      let bestPrevScore = NEG_INF;
      let bestPrevTi = -1;
      for (let ti = qi; ti < tLen; ti += 1) {
        const prevRowScore = dp[(qi - 1) * tLen + (ti - 1)]!;
        if (prevRowScore > bestPrevScore) {
          bestPrevScore = prevRowScore;
          bestPrevTi = ti - 1;
        }
        if (lowerTarget[ti] !== qChar) continue;

        // Compare direct consecutive transition vs best non-consecutive previous transition
        let bestHere = NEG_INF;
        let chosenPrev = -1;

        const consecutivePrev = dp[(qi - 1) * tLen + (ti - 1)]!;
        if (consecutivePrev > NEG_INF) {
          const consecutiveScore = consecutivePrev + 36 + (isWordBoundary(target, ti) ? 14 : 0);
          bestHere = consecutiveScore;
          chosenPrev = ti - 1;
        }

        if (bestPrevScore > NEG_INF && bestPrevTi !== ti - 1) {
          const gap = ti - bestPrevTi - 1;
          const boundaryBonus = isWordBoundary(target, ti) ? 28 : 0;
          const gapPenalty = Math.min(24, gap * 2);
          const jumpScore = bestPrevScore + 12 + boundaryBonus - gapPenalty;
          if (jumpScore > bestHere) {
            bestHere = jumpScore;
            chosenPrev = bestPrevTi;
          }
        }

        dp[qi * tLen + ti] = bestHere;
        prevIdx[qi * tLen + ti] = chosenPrev;
      }
    }

    let bestEndScore = NEG_INF;
    let bestEndTi = -1;
    const lastRowOffset = (qLen - 1) * tLen;
    for (let ti = qLen - 1; ti < tLen; ti += 1) {
      const score = dp[lastRowOffset + ti]!;
      if (score > bestEndScore) {
        bestEndScore = score;
        bestEndTi = ti;
      }
    }

    if (bestEndTi !== -1 && bestEndScore > NEG_INF) {
      const matchedIndices = new Array<number>(qLen);
      let curTi = bestEndTi;
      for (let qi = qLen - 1; qi >= 0; qi -= 1) {
        matchedIndices[qi] = curTi;
        curTi = prevIdx[qi * tLen + curTi]!;
      }
      const span = (matchedIndices[qLen - 1]! - matchedIndices[0]!) + 1;
      const compactnessBonus = Math.max(0, 40 - Math.max(0, span - qLen));
      const finalScore = Math.max(10, 140 + bestEndScore + compactnessBonus - Math.min(50, Math.floor(tLen / 4)));
      return { score: finalScore, matchedIndices };
    }
  }

  // Fallback greedy subsequence for very long strings
  const matchedIndices: number[] = [];
  let qi = 0;
  let score = 100;
  let lastMatched = -2;
  for (let ti = 0; ti < tLen && qi < qLen; ti += 1) {
    if (lowerTarget[ti] !== normalizedQuery[qi]) continue;
    matchedIndices.push(ti);
    if (ti === lastMatched + 1) score += 24;
    if (isWordBoundary(target, ti)) score += 20;
    lastMatched = ti;
    qi += 1;
  }
  return { score: Math.max(10, score - Math.min(60, Math.floor(tLen / 6))), matchedIndices };
}

export function scoreFilePathMatch(query: string, relPath: string, fileName?: string): number | null {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) return 0;

  const base = fileName?.trim() || relPath.split("/").at(-1) || relPath;
  const pathMatch = scoreFuzzyMatch(normalizedQuery, relPath);
  const nameMatch = !normalizedQuery.includes("/") ? scoreFuzzyMatch(normalizedQuery, base) : null;

  if (!pathMatch && !nameMatch) return null;
  const pathScore = pathMatch ? pathMatch.score : -1;
  const nameScore = nameMatch ? nameMatch.score + 180 : -1;
  return Math.max(pathScore, nameScore);
}

export function scoreCardMatch(
  query: string,
  card: Pick<Card, "id" | "title">,
  columnName?: string | null
): number | null {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) return 0;

  const titleMatch = scoreFuzzyMatch(normalizedQuery, card.title);
  const idMatch = scoreFuzzyMatch(normalizedQuery, card.id);
  const columnMatch = columnName ? scoreFuzzyMatch(normalizedQuery, columnName) : null;

  if (!titleMatch && !idMatch && !columnMatch) return null;
  const titleScore = titleMatch ? titleMatch.score + 140 : -1;
  const idScore = idMatch ? idMatch.score + 80 : -1;
  const columnScore = columnMatch ? Math.floor(columnMatch.score * 0.6) : -1;
  return Math.max(titleScore, idScore, columnScore);
}

export function splitDirectoryAndName(relPath: string): { directory: string; name: string } {
  const slashIdx = relPath.lastIndexOf("/");
  if (slashIdx === -1) return { directory: "", name: relPath };
  return {
    directory: relPath.slice(0, slashIdx),
    name: relPath.slice(slashIdx + 1)
  };
}

export function filterAndRankMentionCandidates(input: {
  query: string;
  files: Array<Pick<ExplorerTreeEntry, "path" | "name" | "gitStatus" | "kind">>;
  cards: Card[];
  columns?: BoardColumn[];
  selectedReferences?: BoardMessageReference[];
  maxFiles?: number;
  maxCards?: number;
}): MentionSearchResult {
  const maxFiles = Math.max(1, Math.min(input.maxFiles ?? 50, 100));
  const maxCards = Math.max(1, Math.min(input.maxCards ?? 25, 100));
  const selectedKeys = new Set((input.selectedReferences ?? []).map(messageReferenceKey));
  const columnNameById = new Map((input.columns ?? []).map((col) => [col.id, col.name]));

  const seenFilePaths = new Set<string>();
  const fileCandidates: MentionFileCandidate[] = [];
  for (const entry of input.files) {
    if (entry.kind && entry.kind !== "file") continue;
    const normalizedPath = normalizeWorkspaceRelativePath(entry.path);
    if (!normalizedPath || seenFilePaths.has(normalizedPath)) continue;
    seenFilePaths.add(normalizedPath);
    const key = `file:${normalizedPath}`;
    if (selectedKeys.has(key)) continue;

    const { directory, name: fallbackName } = splitDirectoryAndName(normalizedPath);
    const name = entry.name?.trim() || fallbackName;
    const score = scoreFilePathMatch(input.query, normalizedPath, name);
    if (score === null) continue;

    fileCandidates.push({
      kind: "file",
      key,
      path: normalizedPath,
      name,
      directory,
      gitStatus: entry.gitStatus ?? null,
      score
    });
  }

  fileCandidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const depthDiff = a.path.split("/").length - b.path.split("/").length;
    if (depthDiff !== 0) return depthDiff;
    return a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" });
  });
  const files = fileCandidates.slice(0, maxFiles);

  const seenCardIds = new Set<string>();
  const cardCandidates: MentionCardCandidate[] = [];
  for (const card of input.cards) {
    if (!card.id || !card.title?.trim() || seenCardIds.has(card.id)) continue;
    seenCardIds.add(card.id);
    const key = `card:${card.id}`;
    if (selectedKeys.has(key)) continue;

    const columnName = columnNameById.get(card.columnId) ?? null;
    const score = scoreCardMatch(input.query, card, columnName);
    if (score === null) continue;

    cardCandidates.push({
      kind: "card",
      key,
      card,
      cardId: card.id,
      shortId: card.id.slice(0, 8),
      title: card.title,
      columnName,
      priority: card.priority,
      targetState: card.targetState,
      score
    });
  }

  cardCandidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" });
  });
  const cards = cardCandidates.slice(0, maxCards);

  const groups: MentionSearchGroup[] = [];
  if (files.length > 0) groups.push({ kind: "file", items: files });
  if (cards.length > 0) groups.push({ kind: "card", items: cards });

  const flatItems: MentionCandidate[] = [...files, ...cards];
  return { files, cards, groups, flatItems };
}

export function insertReferenceChip(
  references: BoardMessageReference[],
  incoming: BoardMessageReference
): BoardMessageReference[] {
  const normalizedIncoming: BoardMessageReference | null = isFileMessageReference(incoming)
    ? fileToMessageReference(incoming)
    : incoming;
  if (!normalizedIncoming) return references;
  const key = messageReferenceKey(normalizedIncoming);
  if (references.some((item) => messageReferenceKey(item) === key)) {
    return references;
  }
  return [...references, normalizedIncoming];
}

export function removeReferenceChip(
  references: BoardMessageReference[],
  targetKeyOrCardId: string
): BoardMessageReference[] {
  return references.filter((item) => {
    const key = messageReferenceKey(item);
    if (key === targetKeyOrCardId) return false;
    if (isCardMessageReference(item) && item.cardId === targetKeyOrCardId) return false;
    if (isFileMessageReference(item) && item.path === targetKeyOrCardId) return false;
    return true;
  });
}

export function mergeReferenceChips(
  current: BoardMessageReference[],
  incoming: BoardMessageReference[]
): BoardMessageReference[] {
  let next = current;
  for (const item of incoming) {
    next = insertReferenceChip(next, item);
  }
  return next;
}

export function removeLastReferenceOnBackspace(input: {
  text: string;
  selectionStart: number;
  selectionEnd: number;
  references: BoardMessageReference[];
}): { handled: boolean; nextReferences: BoardMessageReference[]; removed: BoardMessageReference | null } {
  if (input.references.length === 0) {
    return { handled: false, nextReferences: input.references, removed: null };
  }
  if (input.selectionStart !== 0 || input.selectionEnd !== 0) {
    return { handled: false, nextReferences: input.references, removed: null };
  }
  const removed = input.references[input.references.length - 1] ?? null;
  return {
    handled: true,
    nextReferences: input.references.slice(0, -1),
    removed
  };
}

function trimPromptSnippet(value: string, limit: number): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  return normalized.length > limit ? `${normalized.slice(0, limit)}...` : normalized;
}

export function formatReferencesForPrompt(
  references: BoardMessageReference[],
  options: { trimLimit?: number } = {}
): string {
  if (!references.length) return "";
  const trimLimit = options.trimLimit ?? 500;

  const filePaths: string[] = [];
  const seenPaths = new Set<string>();
  const cardLines: string[] = [];
  const seenCardIds = new Set<string>();

  for (const ref of references) {
    if (isFileMessageReference(ref)) {
      const safePath = normalizeWorkspaceRelativePath(ref.path);
      if (!safePath || seenPaths.has(safePath)) continue;
      seenPaths.add(safePath);
      filePaths.push(safePath);
      continue;
    }
    if (!ref.cardId || seenCardIds.has(ref.cardId)) continue;
    seenCardIds.add(ref.cardId);
    const parts = [
      `id=${ref.cardId}`,
      ...(ref.columnName?.trim() ? [`column=${ref.columnName.trim()}`] : []),
      `priority=${ref.priority}`,
      `state=${ref.targetState}`,
      `description=${trimPromptSnippet(ref.description ?? "", trimLimit)}`,
      `acceptance=${trimPromptSnippet(ref.acceptanceCriteria ?? "", trimLimit)}`
    ];
    cardLines.push(`- ${ref.title} (${parts.join("; ")})`);
  }

  const sections: string[] = [];
  if (filePaths.length > 0) {
    sections.push(
      `Referenced workspace files (relative to the board working directory; inspect/read these files directly when needed):\n${filePaths.map((p) => `- ${p}`).join("\n")}`
    );
  }
  if (cardLines.length > 0) {
    sections.push(`Referenced workspace items:\n${cardLines.join("\n")}`);
  }
  return sections.join("\n\n");
}
