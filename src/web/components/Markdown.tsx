import { Check, Copy, FileCode2, FileImage, FileJson, FileText, Globe, ShieldAlert } from "lucide-react";
import { Children, createContext, Fragment, isValidElement, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { getPreferredLocale, type Locale } from "../i18n.js";
import {
  classifyMarkdownLinkHref,
  extractInlineCodeWorkspaceFile,
  splitTextWithWorkspaceFileArtifacts,
  type WorkspaceFileReference
} from "../workspaceFileArtifacts.js";

const remarkPlugins = [remarkGfm];
const InsidePreContext = createContext(false);
const InsideLinkContext = createContext(false);

function resolveMarkdownLocale(locale?: Locale): Locale {
  if (locale) return locale;
  if (typeof window === "undefined") return "en";
  try {
    return getPreferredLocale();
  } catch {
    return "en";
  }
}

export type MarkdownBlock =
  | { type: "code"; code: string; language: string }
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "paragraph"; text: string };

export type WorkspaceFileOpenHandler = (
  file: WorkspaceFileReference,
  meta?: { raw?: string; label?: string }
) => void;

export type WorkspaceFileBlockedHandler = (
  raw: string,
  reason: "path_traversal" | "outside_workspace"
) => void;

function extractTextFromNode(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractTextFromNode).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractTextFromNode(node.props.children);
  }
  return "";
}

function isPreviewableHtmlCode(language: string, code: string): boolean {
  const lang = language.toLowerCase();
  if (lang === "html" || lang === "htm" || lang === "svg") return code.trim().length > 0;
  if (!lang) {
    const trimmed = code.trim();
    return /^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed) || /^<svg[\s>]/i.test(trimmed);
  }
  return false;
}

function fileChipIcon(file: WorkspaceFileReference) {
  if (file.isHtml) return Globe;
  const ext = file.ext;
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "ico", "bmp"].includes(ext)) return FileImage;
  if (["json", "jsonc", "jsonl", "yml", "yaml", "toml"].includes(ext)) return FileJson;
  if (
    [
      "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
      "css", "scss", "sass", "less", "py", "go", "rs", "java",
      "kt", "c", "cc", "cpp", "h", "hpp", "cs", "php", "rb", "sh", "bash", "zsh", "sql", "vue", "svelte"
    ].includes(ext)
  ) {
    return FileCode2;
  }
  return FileText;
}

function fileChipTone(file: WorkspaceFileReference): string {
  if (file.isHtml) return "is-html";
  const ext = file.ext;
  if (["ts", "tsx", "mts", "cts"].includes(ext)) return "is-ts";
  if (["js", "jsx", "mjs", "cjs"].includes(ext)) return "is-js";
  if (["json", "jsonc", "jsonl"].includes(ext)) return "is-json";
  if (["css", "scss", "sass", "less"].includes(ext)) return "is-css";
  if (["md", "mdx", "markdown"].includes(ext)) return "is-md";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "ico", "bmp"].includes(ext)) return "is-img";
  return "";
}

function dispatchWorkspaceFileOpen(
  file: WorkspaceFileReference,
  onOpenWorkspaceFile?: WorkspaceFileOpenHandler,
  meta?: { raw?: string; label?: string }
) {
  if (onOpenWorkspaceFile) {
    onOpenWorkspaceFile(file, meta);
    return;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("inkvoice-open-workspace-file", {
        detail: { file, raw: meta?.raw ?? file.path, label: meta?.label }
      })
    );
  }
}

function dispatchWorkspaceFileBlocked(
  raw: string,
  reason: "path_traversal" | "outside_workspace",
  onBlockedWorkspaceFile?: WorkspaceFileBlockedHandler
) {
  if (onBlockedWorkspaceFile) {
    onBlockedWorkspaceFile(raw, reason);
    return;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("inkvoice-workspace-file-blocked", {
        detail: { raw, reason }
      })
    );
  }
}

function WorkspaceFileArtifactChip({
  file,
  raw,
  customLabel,
  onOpenWorkspaceFile
}: {
  file: WorkspaceFileReference;
  raw?: string;
  customLabel?: string;
  onOpenWorkspaceFile?: WorkspaceFileOpenHandler;
}) {
  const Icon = fileChipIcon(file);
  const tone = fileChipTone(file);
  const trimmedLabel = customLabel?.trim();
  const showCustomLabel = Boolean(
    trimmedLabel &&
    trimmedLabel !== file.path &&
    trimmedLabel !== file.name &&
    trimmedLabel !== raw
  );
  const lineSuffix = file.line ? (file.endLine && file.endLine !== file.line ? `:L${file.line}-${file.endLine}` : `:L${file.line}`) : "";
  const fullPathLabel = `${file.path}${lineSuffix}`;
  const hintText = showCustomLabel ? file.path : file.directory;
  const actionTitle = file.isHtml
    ? `${fullPathLabel} · 点击实时预览 HTML`
    : `${fullPathLabel} · 点击在文件浏览器中定位`;

  return (
    <button
      type="button"
      className={`chat-file-chip ${tone}`.trim()}
      data-workspace-file={file.path}
      data-artifact-target={file.target}
      title={actionTitle}
      aria-label={actionTitle}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        dispatchWorkspaceFileOpen(file, onOpenWorkspaceFile, { raw, label: trimmedLabel });
      }}
    >
      <Icon size={12} className="chat-file-chip-icon" aria-hidden="true" />
      <span className="chat-file-chip-name">{showCustomLabel ? trimmedLabel : file.name}</span>
      {lineSuffix && !showCustomLabel ? <span className="chat-file-chip-line">{lineSuffix}</span> : null}
      {hintText ? <span className="chat-file-chip-dir">{hintText}</span> : null}
      {file.isHtml ? <span className="chat-file-chip-badge">预览</span> : null}
    </button>
  );
}

function renderNodesWithFileArtifacts(
  children: ReactNode,
  workingDirectory: string | undefined,
  onOpenWorkspaceFile: WorkspaceFileOpenHandler | undefined
): ReactNode {
  return Children.map(children, (child, idx) => {
    if (typeof child !== "string") return child;
    const segments = splitTextWithWorkspaceFileArtifacts(child, { workingDirectory });
    if (segments.length === 1 && segments[0]?.kind === "text") {
      return child;
    }
    return (
      <Fragment key={idx}>
        {segments.map((seg, segIdx) =>
          seg.kind === "text" ? (
            <Fragment key={segIdx}>{seg.text}</Fragment>
          ) : (
            <WorkspaceFileArtifactChip
              key={`${segIdx}-${seg.file.path}`}
              file={seg.file}
              raw={seg.raw}
              onOpenWorkspaceFile={onOpenWorkspaceFile}
            />
          )
        )}
      </Fragment>
    );
  });
}

function MarkdownCodePre({
  children,
  locale,
  onPreviewHtml
}: {
  children?: ReactNode;
  locale: Locale;
  onPreviewHtml?: (html: string, language: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const zh = locale === "zh";

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  let language = "";
  let codeText = "";
  if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    const match = /language-([a-zA-Z0-9_-]+)/.exec(children.props.className ?? "");
    language = match?.[1] ?? "";
    codeText = extractTextFromNode(children.props.children).replace(/\n$/, "");
  } else {
    codeText = extractTextFromNode(children).replace(/\n$/, "");
  }

  const canPreview = isPreviewableHtmlCode(language, codeText);
  const previewLabel = zh ? "实时预览" : "Live preview";
  const previewTitle = zh ? "在实时预览视口中运行" : "Run in Live Preview viewport";
  const copyLabel = copied ? (zh ? "已复制" : "Copied") : (zh ? "复制" : "Copy");
  const copyTitle = copied ? (zh ? "已复制代码" : "Code copied") : (zh ? "复制代码" : "Copy code");

  function handlePreview() {
    const effectiveLang = language || (/^<svg[\s>]/i.test(codeText.trim()) ? "svg" : "html");
    if (onPreviewHtml) {
      onPreviewHtml(codeText, effectiveLang);
    } else if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("inkvoice-preview-html-snippet", {
        detail: { html: codeText, language: effectiveLang }
      }));
    }
  }

  function handleCopy() {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(codeText).then(() => {
      setCopied(true);
      if (typeof window !== "undefined") {
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 1600);
      }
    });
  }

  if (!canPreview && !language) {
    return (
      <InsidePreContext.Provider value={true}>
        <pre className="markdown-code">{children}</pre>
      </InsidePreContext.Provider>
    );
  }

  return (
    <InsidePreContext.Provider value={true}>
      <div className={`markdown-code-wrap${canPreview ? " is-previewable" : ""}`}>
        <div className="markdown-code-bar">
          <span className="markdown-code-lang mono">{(language || "html").toUpperCase()}</span>
          <div className="markdown-code-actions">
            {canPreview ? (
              <button
                type="button"
                className="markdown-code-btn is-preview"
                onClick={handlePreview}
                title={previewTitle}
                aria-label={previewTitle}
              >
                <Globe size={12} aria-hidden="true" />
                <span>{previewLabel}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="markdown-code-btn"
              onClick={handleCopy}
              title={copyTitle}
              aria-label={copyTitle}
            >
              {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
              <span>{copyLabel}</span>
            </button>
          </div>
        </div>
        <pre className="markdown-code">{children}</pre>
      </div>
    </InsidePreContext.Provider>
  );
}

function MarkdownCodeSpan({
  className,
  children,
  workingDirectory,
  enableWorkspaceFileLinks,
  onOpenWorkspaceFile
}: {
  className?: string;
  children?: ReactNode;
  workingDirectory?: string;
  enableWorkspaceFileLinks: boolean;
  onOpenWorkspaceFile?: WorkspaceFileOpenHandler;
}) {
  const insidePre = useContext(InsidePreContext);
  const insideLink = useContext(InsideLinkContext);

  if (!insidePre && !insideLink && enableWorkspaceFileLinks) {
    const rawText = extractTextFromNode(children);
    const matched = extractInlineCodeWorkspaceFile(rawText, { workingDirectory });
    if (matched) {
      return (
        <WorkspaceFileArtifactChip
          file={matched}
          raw={rawText}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        />
      );
    }
  }
  return <code className={className}>{children}</code>;
}

function MarkdownTextContainer({
  tag,
  children,
  workingDirectory,
  enableWorkspaceFileLinks,
  onOpenWorkspaceFile
}: {
  tag: "p" | "li" | "td" | "th" | "blockquote" | "strong" | "em";
  children?: ReactNode;
  workingDirectory?: string;
  enableWorkspaceFileLinks: boolean;
  onOpenWorkspaceFile?: WorkspaceFileOpenHandler;
}) {
  const insideLink = useContext(InsideLinkContext);
  const content =
    enableWorkspaceFileLinks && !insideLink
      ? renderNodesWithFileArtifacts(children, workingDirectory, onOpenWorkspaceFile)
      : children;

  if (tag === "li") return <li>{content}</li>;
  if (tag === "td") return <td>{content}</td>;
  if (tag === "th") return <th>{content}</th>;
  if (tag === "blockquote") return <blockquote>{content}</blockquote>;
  if (tag === "strong") return <strong>{content}</strong>;
  if (tag === "em") return <em>{content}</em>;
  return <p>{content}</p>;
}

export const Markdown = memo(function Markdown({
  text,
  locale,
  workingDirectory,
  enableWorkspaceFileLinks = true,
  onPreviewHtml,
  onOpenWorkspaceFile,
  onBlockedWorkspaceFile
}: {
  text: string;
  locale?: Locale;
  workingDirectory?: string;
  enableWorkspaceFileLinks?: boolean;
  onPreviewHtml?: (html: string, language: string) => void;
  onOpenWorkspaceFile?: WorkspaceFileOpenHandler;
  onBlockedWorkspaceFile?: WorkspaceFileBlockedHandler;
}) {
  const effectiveLocale = resolveMarkdownLocale(locale);
  const components = useMemo<Components>(
    () => ({
      pre: ({ children }) => <MarkdownCodePre locale={effectiveLocale} onPreviewHtml={onPreviewHtml}>{children}</MarkdownCodePre>,
      code: ({ className, children }) => (
        <MarkdownCodeSpan
          className={className}
          workingDirectory={workingDirectory}
          enableWorkspaceFileLinks={enableWorkspaceFileLinks}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        >
          {children}
        </MarkdownCodeSpan>
      ),
      img: ({ src, alt }) => <img src={src} alt={alt ?? ""} loading="lazy" />,
      p: ({ children }) => (
        <MarkdownTextContainer
          tag="p"
          workingDirectory={workingDirectory}
          enableWorkspaceFileLinks={enableWorkspaceFileLinks}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        >
          {children}
        </MarkdownTextContainer>
      ),
      li: ({ children }) => (
        <MarkdownTextContainer
          tag="li"
          workingDirectory={workingDirectory}
          enableWorkspaceFileLinks={enableWorkspaceFileLinks}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        >
          {children}
        </MarkdownTextContainer>
      ),
      td: ({ children }) => (
        <MarkdownTextContainer
          tag="td"
          workingDirectory={workingDirectory}
          enableWorkspaceFileLinks={enableWorkspaceFileLinks}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        >
          {children}
        </MarkdownTextContainer>
      ),
      th: ({ children }) => (
        <MarkdownTextContainer
          tag="th"
          workingDirectory={workingDirectory}
          enableWorkspaceFileLinks={enableWorkspaceFileLinks}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        >
          {children}
        </MarkdownTextContainer>
      ),
      blockquote: ({ children }) => (
        <MarkdownTextContainer
          tag="blockquote"
          workingDirectory={workingDirectory}
          enableWorkspaceFileLinks={enableWorkspaceFileLinks}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        >
          {children}
        </MarkdownTextContainer>
      ),
      strong: ({ children }) => (
        <MarkdownTextContainer
          tag="strong"
          workingDirectory={workingDirectory}
          enableWorkspaceFileLinks={enableWorkspaceFileLinks}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        >
          {children}
        </MarkdownTextContainer>
      ),
      em: ({ children }) => (
        <MarkdownTextContainer
          tag="em"
          workingDirectory={workingDirectory}
          enableWorkspaceFileLinks={enableWorkspaceFileLinks}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        >
          {children}
        </MarkdownTextContainer>
      ),
      a: ({ children, href }) => {
        const rawHref = href ?? "";
        if (enableWorkspaceFileLinks) {
          const classified = classifyMarkdownLinkHref(rawHref, { workingDirectory });
          if (classified.kind === "file") {
            const labelText = extractTextFromNode(children);
            return (
              <WorkspaceFileArtifactChip
                file={classified.file}
                raw={rawHref}
                customLabel={labelText}
                onOpenWorkspaceFile={onOpenWorkspaceFile}
              />
            );
          }
          if (classified.kind === "blocked") {
            const labelText = extractTextFromNode(children) || rawHref;
            return (
              <button
                type="button"
                className="chat-file-chip is-blocked"
                title="路径超出当前工作区范围，已禁止打开"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  dispatchWorkspaceFileBlocked(classified.raw, classified.reason, onBlockedWorkspaceFile);
                }}
              >
                <ShieldAlert size={12} className="chat-file-chip-icon" aria-hidden="true" />
                <span className="chat-file-chip-name">{labelText}</span>
              </button>
            );
          }
        }
        return (
          <InsideLinkContext.Provider value={true}>
            <a href={safeHref(rawHref)} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          </InsideLinkContext.Provider>
        );
      },
      table: ({ children }) => (
        <div className="card-markdown-table">
          <table>{children}</table>
        </div>
      ),
      input: ({ checked }) => <input type="checkbox" checked={Boolean(checked)} disabled />
    }),
    [
      effectiveLocale,
      enableWorkspaceFileLinks,
      onBlockedWorkspaceFile,
      onOpenWorkspaceFile,
      onPreviewHtml,
      workingDirectory
    ]
  );

  return (
    <div className="markdown md">
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        skipHtml
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) {
      index += 1;
      continue;
    }

    const fence = trimmed.match(/^```(\w+)?\s*$/);
    if (fence) {
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith("```")) {
        codeLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ type: "code", code: codeLines.join("\n"), language: fence[1] ?? "" });
      continue;
    }

    const heading = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length as 1 | 2 | 3, text: heading[2] });
      index += 1;
      continue;
    }

    const list = trimmed.match(/^(\d+\.\s+|[-*]\s+)(.+)$/);
    if (list) {
      const ordered = /^\d+\./.test(list[1]);
      const items: string[] = [];
      while (index < lines.length) {
        const item = lines[index].trim().match(/^(\d+\.\s+|[-*]\s+)(.+)$/);
        if (!item || /^\d+\./.test(item[1]) !== ordered) break;
        items.push(item[2]);
        index += 1;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index];
      const currentTrimmed = current.trim();
      if (!currentTrimmed) break;
      if (/^```/.test(currentTrimmed) || /^(#{1,3})\s+/.test(currentTrimmed) || /^(\d+\.\s+|[-*]\s+)/.test(currentTrimmed)) break;
      paragraph.push(currentTrimmed);
      index += 1;
    }
    blocks.push({ type: "paragraph", text: paragraph.join(" ") });
  }

  return blocks;
}

function safeHref(href: string) {
  const trimmed = href.trim();
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  return "#";
}
