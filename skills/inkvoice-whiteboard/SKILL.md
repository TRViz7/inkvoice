---
name: inkvoice-whiteboard
description: Draw architecture diagrams, flowcharts, wireframes, and visual explanations on the live InkVoice hand-drawn whiteboard via MCP, invite the user to annotate/edit directly on the board, and retrieve the updated PNG + structured JSON scene back into your workflow. Use whenever a visual diagram, system map, UI sketch, or human-in-the-loop whiteboard review is clearer than text.
---

# InkVoice Whiteboard Skill

Use the `inkvoice` MCP server (`canvas_diagram`, `canvas_draw`, `canvas_edit`, `canvas_board`, `canvas_snapshot`, `canvas_wait_for_user`, `board_list`) to collaborate visually with the user on a live hand-drawn whiteboard.

## 1. Ensure the InkVoice Whiteboard Server Is Running

Before drawing, if an MCP call fails with connection refused (`ECONNREFUSED` on `http://127.0.0.1:4318`):

1. Check health: `curl -sf http://127.0.0.1:4318/api/health`
2. If not running, start InkVoice in the background from the InkVoice repo directory:
   ```bash
   nohup node ./bin/inkvoice.mjs start --port 4318 --host 127.0.0.1 > /tmp/inkvoice.log 2>&1 &
   ```
3. Wait until `GET http://127.0.0.1:4318/api/health` returns `{"ok":true,...}` and tell the user to open `http://127.0.0.1:4318` in their browser so they can watch you draw live.

## 2. Choosing the Right Whiteboard Tool

- **`canvas_diagram`** (preferred for architectures, pipelines, state machines, ER/service graphs):
  - Pass clean `nodes` (`id`, `label`, optional `detail`, `color`) and `edges` (`from`, `to`, optional `label`, `dashed`).
  - InkVoice lays them out cleanly in hand-drawn style and streams them live to the browser.
- **`canvas_draw`** (preferred for custom UI wireframes, timelines, spatial sketches, freeform boxes/arrows/annotations):
  - Group related strokes inside a named `frameId` and semantic `layerId` (e.g., `frameId: "checkout-ui"`, `layerId: "layout"` and `layerId: "annotations"`).
  - Always provide a roomy `viewBox` (e.g. `[0, 0, 800, 500]`), concise `labels`, and clean SVG path `d` commands.
- **`canvas_edit`** (preferred for iterative revisions):
  - Replace a single layer (`replaceLayer: true`), append strokes, or use `patch_strokes` for surgical edits without erasing the user's own drawings or locked layers.
- **`canvas_board`**:
  - Use `action: "inspect"` to read the current scene manifest before making edits.
  - Use `action: "new_page"` when starting an unrelated diagram so earlier diagrams remain preserved.
  - Use `action: "list_pages"` / `action: "select_page"` to switch pages.

## 3. Handing the Drawing to the User & Getting Their Feedback Back

- **Interactive review (`canvas_wait_for_user`)**:
  - After drawing a draft that needs user feedback or visual markup (e.g. "circle which module should change" or "rearrange the boxes"), call `canvas_wait_for_user` with a short `prompt` and `saveFiles: true`.
  - A review banner appears at the top of the user's browser whiteboard. When the user finishes circling/editing/adding a note and clicks **"完成并交给 Agent"**, the tool resolves and returns:
    - Live rendered **PNG image** (multimodal image content)
    - User's text note (`userNote`) and drawn marks (`userMarks`)
    - Structured scene manifest JSON
    - Saved file paths under `.inkvoice/exports/` (`pngPath`, `svgPath`)
- **Passive inspection (`canvas_snapshot`)**:
  - Call `canvas_snapshot` anytime to capture the current whiteboard state (live browser PNG if open, headless SVG fallback if closed) plus the JSON manifest.
- **Read-only MCP resources**:
  - `inkvoice://whiteboard/active` — current scene JSON
  - `inkvoice://whiteboard/active.svg` — rendered SVG

## 4. Drawing Quality Guidelines

- Keep labels short (2–6 words) so hand-drawn typography stays crisp and uncluttered.
- Choose brushes intentionally: use `brush: "flat"` for crisp opaque fills and clean vector color blocks (illustrations, characters, UI, diagrams), `pen` / `fountain` / `pencil` for linework, and reserve `brush: "wash"` strictly for translucent watercolor/ink-wash bleeds (`fillOpacity <= 0.65`) or `style: "wash"` ink-wash art — never tag crisp opaque fills as `"wash"`.
- Use color purposefully (`ink` for structure, `blue` for primary flow/services, `green` for data/success, `amber` for cautions/queues, `red` for bottlenecks/issues).
- Never clear a board with existing user work unless the user explicitly asks; open a `new_page` via `canvas_board` instead.
- After drawing, briefly summarize what you put on the board and remind the user of `http://127.0.0.1:4318` if they have not opened it yet.
