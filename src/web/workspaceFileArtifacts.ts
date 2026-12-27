export type WorkspaceArtifactTarget = "preview" | "explorer";

export type WorkspaceFileReference = {
  path: string;
  name: string;
  directory: string;
  ext: string;
  line?: number;
  endLine?: number;
  isHtml: boolean;
  target: WorkspaceArtifactTarget;
};

export type WorkspaceFileResolveFailureReason =
  | "empty"
  | "external_url"
  | "path_traversal"
  | "outside_workspace"
  | "invalid_path";

export type WorkspaceFileResolveResult =
  | { ok: true; file: WorkspaceFileReference }
  | { ok: false; reason: WorkspaceFileResolveFailureReason };

export type TextArtifactSegment =
  | { kind: "text"; text: string }
  | { kind: "file"; raw: string; file: WorkspaceFileReference };

const DEFAULT_HIDDEN_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".inkvoice",
  ".next",
  ".turbo",
  ".cache",
  "__pycache__"
]);

const EXACT_ROOT_FILENAMES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "tsconfig.json",
  "tsconfig.server.json",
  "tsconfig.base.json",
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mts",
  "vitest.config.ts",
  "vitest.config.js",
  "index.html",
  "readme.md",
  "agents.md",
  "claude.md",
  "changelog.md",
  "license",
  "dockerfile",
  "makefile",
  ".gitignore",
  ".env.example",
  ".npmrc",
  ".prettierrc",
  ".eslintrc",
  "docker-compose.yml",
  "docker-compose.yaml",
  "pyproject.toml",
  "cargo.toml",
  "go.mod",
  "go.sum",
  "requirements.txt"
]);

/**
 * File extensions recognized in multi-segment paths (e.g. `src/web/App.tsx`).
 */
const KNOWN_PATH_EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts",
  "js", "jsx", "mjs", "cjs",
  "html", "htm",
  "css", "scss", "sass", "less",
  "json", "jsonc", "jsonl",
  "md", "mdx", "markdown",
  "txt", "log", "csv", "tsv",
  "yml", "yaml", "toml", "ini", "env", "conf", "cfg",
  "xml", "svg",
  "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "bmp",
  "pdf",
  "py", "pyi", "go", "rs", "java", "kt", "kts", "scala",
  "c", "cc", "cpp", "cxx", "h", "hpp", "cs", "php", "rb", "swift",
  "sh", "bash", "zsh", "fish", "ps1", "bat",
  "sql", "graphql", "gql", "prisma", "proto",
  "vue", "svelte", "astro",
  "lock", "map", "tf", "tfvars", "dockerfile", "wasm"
]);

/**
 * Unambiguous extensions allowed for single-segment inline-code filenames (e.g. `demo.html`, `App.tsx`).
 * Deliberately excludes extensions like `.log` (`console.log`), `.map` (`items.map`), `.c`, `.h`, `.go`, `.rs`
 * that can collide with code identifiers/method calls.
 */
const STANDALONE_INLINE_EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts",
  "js", "jsx", "mjs", "cjs",
  "html", "htm",
  "css", "scss", "sass", "less",
  "json", "jsonc", "jsonl",
  "md", "mdx", "markdown",
  "yml", "yaml", "toml", "ini",
  "xml", "svg",
  "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "bmp",
  "pdf",
  "py", "java", "kt", "cpp", "hpp", "php", "rb", "swift",
  "sh", "bash", "zsh",
  "sql", "graphql", "gql", "prisma", "proto",
  "vue", "svelte", "astro", "txt", "csv"
]);

/**
 * Extensions safe enough to match single-segment filenames in plain prose
 * (even stricter than inline code to prevent false positives).
 */
const STANDALONE_PROSE_EXTENSIONS = new Set([
  "html", "htm",
  "tsx", "jsx",
  "css", "scss",
  "json", "md", "mdx", "markdown",
  "yml", "yaml", "toml",
  "svg", "png", "jpg", "jpeg", "webp", "pdf",
  "sql", "py", "sh"
]);

const DOMAIN_LIKE_TLDS = new Set([
  "com", "org", "net", "io", "dev", "app", "ai", "cn", "co", "edu", "gov",
  "me", "tv", "cc", "xyz", "info", "biz", "uk", "de", "jp", "fr", "us", "local"
]);

const EXTERNAL_SCHEME_RE = /^(https?:|mailto:|tel:|data:|blob:|javascript:|vbscript:|ftp:|ftps:|ws:|wss:|about:|chrome:|edge:)/i;
const WINDOWS_ABS_RE = /^[a-zA-Z]:[\\/]/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function isHtmlWorkspaceFile(relPath: string): boolean {
  const clean = relPath.trim().split(/[?#]/)[0] ?? "";
  return /\.html?$/i.test(clean);
}

export function decideWorkspaceArtifactTarget(relPath: string): WorkspaceArtifactTarget {
  return isHtmlWorkspaceFile(relPath) ? "preview" : "explorer";
}

export function ancestorDirectories(relPath: string): string[] {
  const clean = relPath.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!clean || !clean.includes("/")) return [];
  const parts = clean.split("/").filter(Boolean);
  const dirs: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    dirs.push(parts.slice(0, i).join("/"));
  }
  return dirs;
}

export function requiresHiddenDirsVisible(relPath: string): boolean {
  const dirs = ancestorDirectories(relPath);
  for (const dir of dirs) {
    const seg = dir.split("/").at(-1) ?? "";
    if (DEFAULT_HIDDEN_DIRS.has(seg)) return true;
  }
  return false;
}

function normalizeRootDir(workingDirectory?: string | null): string | null {
  const raw = workingDirectory?.trim();
  if (!raw) return null;
  const normalized = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized || null;
}

function decodeUriSafe(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function extractLineMetadata(input: string): { pathPart: string; line?: number; endLine?: number } {
  // Handle #L10 or #L10-L20 or #L10-20
  const hashIdx = input.indexOf("#");
  if (hashIdx >= 0) {
    const base = input.slice(0, hashIdx);
    const frag = input.slice(hashIdx + 1);
    const fragMatch = /^L?(\d+)(?:-L?(\d+))?$/i.exec(frag);
    if (fragMatch) {
      const line = Number.parseInt(fragMatch[1]!, 10);
      const endLine = fragMatch[2] ? Number.parseInt(fragMatch[2], 10) : undefined;
      return {
        pathPart: base,
        line: Number.isFinite(line) && line > 0 ? line : undefined,
        endLine: endLine && Number.isFinite(endLine) && endLine >= line ? endLine : undefined
      };
    }
    return { pathPart: base };
  }

  // Handle :L10, :L10-L20, :10, :10:5, :10-20
  const colonMatch = /:L?(\d+)(?:(?:-L?(\d+))|(?::(\d+)))?$/i.exec(input);
  if (colonMatch) {
    const base = input.slice(0, colonMatch.index);
    // Avoid stripping Windows drive letter like C:
    if (base.length > 1) {
      const line = Number.parseInt(colonMatch[1]!, 10);
      const endLine = colonMatch[2] ? Number.parseInt(colonMatch[2], 10) : undefined;
      return {
        pathPart: base,
        line: Number.isFinite(line) && line > 0 ? line : undefined,
        endLine: endLine && Number.isFinite(endLine) && endLine >= line ? endLine : undefined
      };
    }
  }

  return { pathPart: input };
}

function hasPathTraversalToken(raw: string): boolean {
  const unified = raw.replace(/\\/g, "/");
  const segments = unified.split("/");
  if (segments.some((seg) => seg === "..")) return true;
  const decoded = decodeUriSafe(unified);
  if (decoded && decoded !== unified) {
    if (decoded.replace(/\\/g, "/").split("/").some((seg) => seg === "..")) {
      return true;
    }
  }
  return false;
}

function looksLikeHostWithPath(relPath: string): boolean {
  const slashIdx = relPath.indexOf("/");
  if (slashIdx <= 0) return false;
  const first = relPath.slice(0, slashIdx).toLowerCase();
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/.test(first)) return true;
  if (/:\d+$/.test(first)) return true;
  if (first.startsWith("www.")) return true;
  const dotIdx = first.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < first.length - 1) {
    const tld = first.slice(dotIdx + 1);
    if (DOMAIN_LIKE_TLDS.has(tld)) return true;
  }
  return false;
}

/**
 * Strictly validates and normalizes a workspace file reference into a safe workspace-relative path.
 * Blocks external URLs, `..` traversal, symlink-style tricks, control chars, and paths outside workingDirectory.
 */
export function resolveWorkspaceFileReference(
  rawInput: string,
  options: { workingDirectory?: string | null; decodeUri?: boolean } = {}
): WorkspaceFileResolveResult {
  const trimmed = rawInput.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (CONTROL_CHAR_RE.test(trimmed)) return { ok: false, reason: "invalid_path" };

  // External URLs and protocol-relative URLs
  if (EXTERNAL_SCHEME_RE.test(trimmed) || trimmed.startsWith("//")) {
    return { ok: false, reason: "external_url" };
  }

  // Anchor-only or query-only references
  if (trimmed.startsWith("#") || trimmed.startsWith("?")) {
    return { ok: false, reason: "invalid_path" };
  }

  // Strip query string only when present after a path (for markdown links)
  let working = trimmed;
  let isFileUri = false;
  if (/^file:\/\//i.test(working)) {
    isFileUri = true;
    working = working.replace(/^file:\/\//i, "");
    // Handle file:///C:/... on Windows
    if (/^\/[a-zA-Z]:\//.test(working)) {
      working = working.slice(1);
    }
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(working) && !WINDOWS_ABS_RE.test(working)) {
    // Reject unknown URI schemes (e.g. vscode://, ssh://, custom:) unless it's filename:line
    const schemeCheck = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(working);
    const afterColon = schemeCheck ? working.slice(schemeCheck[0].length) : "";
    if (!/^L?\d+(?:(?:-L?\d+)|(?::\d+))?$/i.test(afterColon)) {
      return { ok: false, reason: "external_url" };
    }
  }

  // Extract #L... / :line metadata before decoding/normalizing path
  const { pathPart: beforeQuery, line, endLine } = extractLineMetadata(working);
  const queryIdx = beforeQuery.indexOf("?");
  let candidate = queryIdx >= 0 ? beforeQuery.slice(0, queryIdx) : beforeQuery;

  if (isFileUri || options.decodeUri) {
    const decoded = decodeUriSafe(candidate);
    if (decoded === null) return { ok: false, reason: "invalid_path" };
    candidate = decoded;
  }

  if (CONTROL_CHAR_RE.test(candidate)) {
    return { ok: false, reason: "invalid_path" };
  }

  // Check raw traversal BEFORE normalizing
  if (hasPathTraversalToken(candidate)) {
    return { ok: false, reason: "path_traversal" };
  }

  candidate = candidate.replace(/\\/g, "/");

  // Handle absolute paths & file:// URIs strictly against workingDirectory
  const isAbsUnix = candidate.startsWith("/");
  const isAbsWin = WINDOWS_ABS_RE.test(candidate);
  if (isFileUri || isAbsUnix || isAbsWin) {
    const root = normalizeRootDir(options.workingDirectory);
    if (!root) {
      return { ok: false, reason: "outside_workspace" };
    }
    const compareCandidate = isAbsWin ? candidate.toLowerCase() : candidate;
    const compareRoot = isAbsWin ? root.toLowerCase() : root;
    const prefix = `${compareRoot}/`;
    if (!compareCandidate.startsWith(prefix)) {
      return { ok: false, reason: "outside_workspace" };
    }
    candidate = candidate.slice(root.length + 1);
  }

  // Strip leading ./ sequences
  while (candidate.startsWith("./")) {
    candidate = candidate.slice(2);
  }

  // Reject trailing slash (directory, not a file)
  if (!candidate || candidate.endsWith("/")) {
    return { ok: false, reason: "invalid_path" };
  }

  const rawSegments = candidate.split("/");
  const cleanSegments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "" || segment === ".") {
      return { ok: false, reason: "invalid_path" };
    }
    if (segment === "..") {
      return { ok: false, reason: "path_traversal" };
    }
    if (CONTROL_CHAR_RE.test(segment)) {
      return { ok: false, reason: "invalid_path" };
    }
    cleanSegments.push(segment);
  }

  const normalized = cleanSegments.join("/");
  if (!normalized || looksLikeHostWithPath(normalized)) {
    return { ok: false, reason: "external_url" };
  }

  const name = cleanSegments[cleanSegments.length - 1]!;
  const directory = cleanSegments.length > 1 ? cleanSegments.slice(0, -1).join("/") : "";
  const dotIdx = name.lastIndexOf(".");
  const ext = dotIdx > 0 && dotIdx < name.length - 1 ? name.slice(dotIdx + 1).toLowerCase() : "";
  const isHtml = isHtmlWorkspaceFile(normalized);

  return {
    ok: true,
    file: {
      path: normalized,
      name,
      directory,
      ext,
      line,
      endLine,
      isHtml,
      target: decideWorkspaceArtifactTarget(normalized)
    }
  };
}

function isPlausibleFileToken(
  file: WorkspaceFileReference,
  mode: "link" | "inline_code" | "prose"
): boolean {
  const { path, name, directory, ext } = file;
  const lowerName = name.toLowerCase();

  // Reject email-like tokens or scoped npm package names without file extension
  if (path.includes("@") && !directory) return false;
  if (path.startsWith("@") && !ext) return false;

  // Reject version numbers like v1.2.3 or 1.2.3
  if (/^v?\d+(?:\.\d+)+$/i.test(name)) return false;

  // Markdown links explicitly marked by the author/model are trusted if they resolve safely
  // and look like a file (have an extension or exact root filename).
  if (mode === "link") {
    if (EXACT_ROOT_FILENAMES.has(lowerName)) return true;
    return ext.length > 0 && /^[a-z0-9]{1,12}$/.test(ext);
  }

  // Exact well-known root filenames (e.g. package.json, README.md, Dockerfile)
  if (EXACT_ROOT_FILENAMES.has(lowerName)) return true;

  // Multi-segment workspace paths (e.g. src/web/App.tsx, design/workspace-v3.html)
  if (directory) {
    if (!ext || !KNOWN_PATH_EXTENSIONS.has(ext)) return false;
    // Reject obvious URL-like or weird punctuation segments in prose/inline
    if (/[<>"|*?]/.test(path)) return false;
    // Require reasonable characters in path segments
    if (!/^[a-zA-Z0-9._\-\u4e00-\u9fff/]+$/.test(path)) return false;
    return true;
  }

  // Single-segment filename (no directory slash)
  if (!ext) return false;
  if (!/^[a-zA-Z0-9._\-\u4e00-\u9fff]+$/.test(name)) return false;
  // Exclude leading-dot-only or numeric-only basenames like `0.5` or `1.html`? Wait: `1.html` can be a real file!
  // Only reject pure decimal numbers like `3.14` (which already fail extension check).
  const stem = name.slice(0, -(ext.length + 1));
  if (!stem || stem === ".") return false;

  if (mode === "inline_code") {
    return STANDALONE_INLINE_EXTENSIONS.has(ext);
  }

  // Prose mode: strictest filter to prevent false positives in natural language
  return STANDALONE_PROSE_EXTENSIONS.has(ext);
}

/**
 * Resolves a Markdown link href (`[label](href)`) as a workspace file reference if applicable.
 * Returns `{ kind: "external" }` for http/https/mailto/anchor links,
 * `{ kind: "blocked", reason }` for dangerous path traversal / outside-workspace links,
 * `{ kind: "file", file }` for valid workspace files,
 * or `{ kind: "other" }` for non-file links.
 */
export function classifyMarkdownLinkHref(
  href: string,
  options: { workingDirectory?: string | null } = {}
):
  | { kind: "external"; href: string }
  | { kind: "file"; file: WorkspaceFileReference }
  | { kind: "blocked"; reason: "path_traversal" | "outside_workspace"; raw: string }
  | { kind: "other" } {
  const trimmed = href.trim();
  if (!trimmed) return { kind: "other" };
  if (/^(https?:|mailto:)/i.test(trimmed)) {
    return { kind: "external", href: trimmed };
  }
  if (trimmed.startsWith("#")) {
    return { kind: "other" };
  }

  const resolved = resolveWorkspaceFileReference(trimmed, {
    workingDirectory: options.workingDirectory,
    decodeUri: true
  });
  if (resolved.ok) {
    if (isPlausibleFileToken(resolved.file, "link")) {
      return { kind: "file", file: resolved.file };
    }
    return { kind: "other" };
  }
  if (resolved.reason === "path_traversal" || resolved.reason === "outside_workspace") {
    return { kind: "blocked", reason: resolved.reason, raw: trimmed };
  }
  return { kind: "other" };
}

/**
 * Extracts a workspace file reference from a single-line inline code span (e.g. `` `src/web/App.tsx:42` ``).
 */
export function extractInlineCodeWorkspaceFile(
  codeText: string,
  options: { workingDirectory?: string | null } = {}
): WorkspaceFileReference | null {
  const trimmed = codeText.trim();
  if (!trimmed || trimmed.includes("\n") || /\s/.test(trimmed)) return null;
  if (trimmed.startsWith("-")) return null;
  const resolved = resolveWorkspaceFileReference(trimmed, {
    workingDirectory: options.workingDirectory,
    decodeUri: false
  });
  if (!resolved.ok) return null;
  return isPlausibleFileToken(resolved.file, "inline_code") ? resolved.file : null;
}

const PROSE_CANDIDATE_RE =
  /(?:https?:\/\/\S+|mailto:\S+|www\.\S+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})|(?:file:\/\/[^\s"'`<>()[\]{}，。、；：！？（）【】《》]+|(?:\.\/|\/)?[a-zA-Z0-9._\-\u4e00-\u9fff]+(?:\/[a-zA-Z0-9._\-\u4e00-\u9fff]+)*\.[a-zA-Z0-9]{1,10}(?::L?\d+(?:(?:-L?\d+)|(?::\d+))?|#L?\d+(?:-L?\d+)?)?)/g;

const TRAILING_PUNCT_RE = /[.,;:!?)]+$/;

/**
 * Splits a plain-text paragraph/span into text and recognized workspace file artifact segments.
 * Preserves URLs, emails, and normal prose untouched.
 */
export function splitTextWithWorkspaceFileArtifacts(
  text: string,
  options: { workingDirectory?: string | null } = {}
): TextArtifactSegment[] {
  if (!text) return [];
  const segments: TextArtifactSegment[] = [];
  let lastIndex = 0;

  PROSE_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PROSE_CANDIDATE_RE.exec(text)) !== null) {
    const rawMatched = match[0];
    const start = match.index;

    // Skip URLs and emails matched by the first alternation branch
    if (
      /^(https?:\/\/|mailto:|www\.)/i.test(rawMatched) ||
      (/^[a-zA-Z0-9._%+-]+@/.test(rawMatched) && !rawMatched.includes("/"))
    ) {
      continue;
    }

    // Check left boundary: avoid matching inside a larger identifier or URL path (e.g., `foo=bar/a.ts` or `a.b/c.ts` preceded by `://`)
    const charBefore = start > 0 ? text[start - 1]! : "";
    if (charBefore && /[a-zA-Z0-9_@:]/.test(charBefore)) {
      continue;
    }

    // Trim trailing sentence punctuation (e.g. "查看 design/demo.html." -> keep "." as text)
    let token = rawMatched;
    const trailing = TRAILING_PUNCT_RE.exec(token);
    if (trailing) {
      token = token.slice(0, -trailing[0].length);
    }
    if (!token) continue;

    const resolved = resolveWorkspaceFileReference(token, {
      workingDirectory: options.workingDirectory,
      decodeUri: token.startsWith("file://")
    });
    if (!resolved.ok || !isPlausibleFileToken(resolved.file, "prose")) {
      continue;
    }

    if (start > lastIndex) {
      segments.push({ kind: "text", text: text.slice(lastIndex, start) });
    }
    segments.push({ kind: "file", raw: token, file: resolved.file });
    lastIndex = start + token.length;
  }

  if (lastIndex === 0) {
    return [{ kind: "text", text }];
  }
  if (lastIndex < text.length) {
    segments.push({ kind: "text", text: text.slice(lastIndex) });
  }
  return segments;
}
