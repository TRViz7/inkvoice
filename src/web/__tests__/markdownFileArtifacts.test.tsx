// @vitest-environment jsdom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "../components/Markdown.js";

function sync(fn: () => void) {
  flushSync(fn);
}

describe("Markdown workspace file artifacts UI", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    sync(() => {
      root.unmount();
    });
    container.remove();
  });

  it("renders multiple clickable workspace file chips, excludes external URLs & fenced code, and blocks traversal links", () => {
    const onOpen = vi.fn();
    const onBlocked = vi.fn();
    const text = [
      "已修改 `src/web/components/Markdown.tsx` 并生成 [预览原型](design/workspace-v3.html)。",
      "也可查看 docs/plan.md 与外链 [官网](https://example.com/index.html) 以及非法路径 [越界](../secret.env)。",
      "",
      "```ts",
      "const ignored = 'src/web/NotAChip.tsx';",
      "console.log(ignored);",
      "```"
    ].join("\n");

    sync(() => {
      root.render(
        createElement(Markdown, {
          text,
          workingDirectory: "/workspace/demo-app",
          onOpenWorkspaceFile: onOpen,
          onBlockedWorkspaceFile: onBlocked
        })
      );
    });

    const fileButtons = Array.from(container.querySelectorAll<HTMLButtonElement>("button[data-workspace-file]"));
    expect(fileButtons.map((btn) => btn.dataset.workspaceFile)).toEqual([
      "src/web/components/Markdown.tsx",
      "design/workspace-v3.html",
      "docs/plan.md"
    ]);
    expect(fileButtons[0]?.dataset.artifactTarget).toBe("explorer");
    expect(fileButtons[1]?.dataset.artifactTarget).toBe("preview");
    expect(fileButtons[2]?.dataset.artifactTarget).toBe("explorer");

    // External URL remains a normal anchor
    const externalAnchor = container.querySelector<HTMLAnchorElement>("a[href='https://example.com/index.html']");
    expect(externalAnchor).not.toBeNull();

    // Fenced code block stays untouched (not converted into chips)
    expect(container.querySelector("button[data-workspace-file='src/web/NotAChip.tsx']")).toBeNull();

    // Clicking non-HTML and HTML chips invokes callback independently
    sync(() => {
      fileButtons[0]?.click();
      fileButtons[1]?.click();
    });
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(onOpen.mock.calls[0]?.[0]?.path).toBe("src/web/components/Markdown.tsx");
    expect(onOpen.mock.calls[0]?.[0]?.target).toBe("explorer");
    expect(onOpen.mock.calls[1]?.[0]?.path).toBe("design/workspace-v3.html");
    expect(onOpen.mock.calls[1]?.[0]?.target).toBe("preview");

    // Clicking blocked traversal link calls blocked handler instead of opening a file
    const blockedButton = container.querySelector<HTMLButtonElement>("button.chat-file-chip.is-blocked");
    expect(blockedButton).not.toBeNull();
    sync(() => {
      blockedButton?.click();
    });
    expect(onBlocked).toHaveBeenCalledWith("../secret.env", "path_traversal");
  });
});
