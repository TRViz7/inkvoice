import { describe, expect, it } from "vitest";
import {
  ancestorDirectories,
  classifyMarkdownLinkHref,
  decideWorkspaceArtifactTarget,
  extractInlineCodeWorkspaceFile,
  isHtmlWorkspaceFile,
  requiresHiddenDirsVisible,
  resolveWorkspaceFileReference,
  splitTextWithWorkspaceFileArtifacts
} from "../workspaceFileArtifacts.js";

describe("workspaceFileArtifacts", () => {
  const WORK_DIR = "/workspace/demo-app";

  it("normalizes relative paths, line ranges, and workspace-scoped absolute/file:// paths", () => {
    const rel = resolveWorkspaceFileReference("./src/web/App.tsx:42-58");
    expect(rel).toEqual({
      ok: true,
      file: {
        path: "src/web/App.tsx",
        name: "App.tsx",
        directory: "src/web",
        ext: "tsx",
        line: 42,
        endLine: 58,
        isHtml: false,
        target: "explorer"
      }
    });

    const hash = resolveWorkspaceFileReference("design/workspace-v3.html#L10-L25");
    expect(hash.ok).toBe(true);
    if (hash.ok) {
      expect(hash.file.path).toBe("design/workspace-v3.html");
      expect(hash.file.line).toBe(10);
      expect(hash.file.endLine).toBe(25);
      expect(hash.file.isHtml).toBe(true);
      expect(hash.file.target).toBe("preview");
    }

    const abs = resolveWorkspaceFileReference("/workspace/demo-app/docs/plan.md", {
      workingDirectory: WORK_DIR
    });
    expect(abs.ok).toBe(true);
    if (abs.ok) {
      expect(abs.file.path).toBe("docs/plan.md");
      expect(abs.file.target).toBe("explorer");
    }

    const fileUri = resolveWorkspaceFileReference("file:///workspace/demo-app/design/workspace-v3.html", {
      workingDirectory: WORK_DIR
    });
    expect(fileUri.ok).toBe(true);
    if (fileUri.ok) {
      expect(fileUri.file.path).toBe("design/workspace-v3.html");
      expect(fileUri.file.target).toBe("preview");
    }

    const backslash = resolveWorkspaceFileReference("src\\web\\components\\Markdown.tsx");
    expect(backslash.ok).toBe(true);
    if (backslash.ok) {
      expect(backslash.file.path).toBe("src/web/components/Markdown.tsx");
    }
  });

  it("blocks external URLs, path traversal, encoded traversal, and paths outside working directory", () => {
    expect(resolveWorkspaceFileReference("https://example.com/index.html")).toEqual({
      ok: false,
      reason: "external_url"
    });
    expect(resolveWorkspaceFileReference("http://localhost:3000/demo.html")).toEqual({
      ok: false,
      reason: "external_url"
    });
    expect(resolveWorkspaceFileReference("mailto:user@example.com")).toEqual({
      ok: false,
      reason: "external_url"
    });
    expect(resolveWorkspaceFileReference("javascript:alert(1)")).toEqual({
      ok: false,
      reason: "external_url"
    });
    expect(resolveWorkspaceFileReference("github.com/org/repo/index.html")).toEqual({
      ok: false,
      reason: "external_url"
    });
    expect(resolveWorkspaceFileReference("../secret.env")).toEqual({
      ok: false,
      reason: "path_traversal"
    });
    expect(resolveWorkspaceFileReference("src/../../etc/passwd")).toEqual({
      ok: false,
      reason: "path_traversal"
    });
    expect(resolveWorkspaceFileReference("src/%2e%2e/%2e%2e/etc/passwd", { decodeUri: true })).toEqual({
      ok: false,
      reason: "path_traversal"
    });
    expect(resolveWorkspaceFileReference("/etc/passwd", { workingDirectory: WORK_DIR })).toEqual({
      ok: false,
      reason: "outside_workspace"
    });
    expect(resolveWorkspaceFileReference("/workspace/demo-app-other/index.html", { workingDirectory: WORK_DIR })).toEqual({
      ok: false,
      reason: "outside_workspace"
    });
    expect(resolveWorkspaceFileReference("file:///etc/hosts", { workingDirectory: WORK_DIR })).toEqual({
      ok: false,
      reason: "outside_workspace"
    });
    expect(resolveWorkspaceFileReference("C:\\Windows\\System32\\drivers\\etc\\hosts", { workingDirectory: WORK_DIR })).toEqual({
      ok: false,
      reason: "outside_workspace"
    });
    expect(resolveWorkspaceFileReference("src/web/App.tsx\u0000.html")).toEqual({
      ok: false,
      reason: "invalid_path"
    });
  });

  it("distinguishes HTML preview targets from Explorer targets and computes ancestor directories", () => {
    expect(isHtmlWorkspaceFile("design/workspace-v3.html")).toBe(true);
    expect(isHtmlWorkspaceFile("demo/PAGE.HTM")).toBe(true);
    expect(isHtmlWorkspaceFile("src/web/App.tsx")).toBe(false);
    expect(isHtmlWorkspaceFile("docs/html-guide.md")).toBe(false);

    expect(decideWorkspaceArtifactTarget("design/workspace-v3.html")).toBe("preview");
    expect(decideWorkspaceArtifactTarget("index.htm")).toBe("preview");
    expect(decideWorkspaceArtifactTarget("src/web/components/Markdown.tsx")).toBe("explorer");

    expect(ancestorDirectories("src/web/components/Markdown.tsx")).toEqual([
      "src",
      "src/web",
      "src/web/components"
    ]);
    expect(ancestorDirectories("package.json")).toEqual([]);
    expect(requiresHiddenDirsVisible("dist/index.html")).toBe(true);
    expect(requiresHiddenDirsVisible("src/web/App.tsx")).toBe(false);
  });

  it("classifies Markdown links without misclassifying external links or allowing traversal", () => {
    expect(classifyMarkdownLinkHref("https://example.com/docs")).toEqual({
      kind: "external",
      href: "https://example.com/docs"
    });

    const htmlLink = classifyMarkdownLinkHref("design/workspace-v3.html");
    expect(htmlLink.kind).toBe("file");
    if (htmlLink.kind === "file") {
      expect(htmlLink.file.path).toBe("design/workspace-v3.html");
      expect(htmlLink.file.target).toBe("preview");
    }

    const blocked = classifyMarkdownLinkHref("../../etc/passwd");
    expect(blocked).toEqual({
      kind: "blocked",
      reason: "path_traversal",
      raw: "../../etc/passwd"
    });

    const outside = classifyMarkdownLinkHref("/etc/passwd", { workingDirectory: WORK_DIR });
    expect(outside).toEqual({
      kind: "blocked",
      reason: "outside_workspace",
      raw: "/etc/passwd"
    });
  });

  it("recognizes inline-code workspace files while avoiding false positives on code expressions", () => {
    expect(extractInlineCodeWorkspaceFile("src/web/components/Markdown.tsx")?.path).toBe("src/web/components/Markdown.tsx");
    expect(extractInlineCodeWorkspaceFile("design/workspace-v3.html")?.target).toBe("preview");
    expect(extractInlineCodeWorkspaceFile("package.json")?.path).toBe("package.json");
    expect(extractInlineCodeWorkspaceFile("src/web/App.tsx:42")?.line).toBe(42);

    // Must NOT misclassify ordinary code expressions, CLI commands, versions, or URLs
    expect(extractInlineCodeWorkspaceFile("console.log")).toBeNull();
    expect(extractInlineCodeWorkspaceFile("items.map")).toBeNull();
    expect(extractInlineCodeWorkspaceFile("npm run build")).toBeNull();
    expect(extractInlineCodeWorkspaceFile("v1.2.3")).toBeNull();
    expect(extractInlineCodeWorkspaceFile("https://example.com/a.html")).toBeNull();
    expect(extractInlineCodeWorkspaceFile("user@example.com")).toBeNull();
    expect(extractInlineCodeWorkspaceFile("true/false")).toBeNull();
    expect(extractInlineCodeWorkspaceFile("../outside.ts")).toBeNull();
  });

  it("extracts multiple workspace files from plain prose while preserving URLs and ordinary text", () => {
    const text = "已更新 src/web/components/Markdown.tsx 和 design/workspace-v3.html，请参考 https://example.com/demo.html 或联系 dev@example.com，不要误判 v2.0.1 与 桌面/移动端。";
    const segments = splitTextWithWorkspaceFileArtifacts(text, { workingDirectory: WORK_DIR });
    const files = segments.filter((seg) => seg.kind === "file");

    expect(files).toHaveLength(2);
    expect(files[0]?.kind === "file" && files[0].file.path).toBe("src/web/components/Markdown.tsx");
    expect(files[0]?.kind === "file" && files[0].file.target).toBe("explorer");
    expect(files[1]?.kind === "file" && files[1].file.path).toBe("design/workspace-v3.html");
    expect(files[1]?.kind === "file" && files[1].file.target).toBe("preview");

    // Reconstructed text matches original exactly
    const rebuilt = segments.map((seg) => (seg.kind === "text" ? seg.text : seg.raw)).join("");
    expect(rebuilt).toBe(text);
  });
});
