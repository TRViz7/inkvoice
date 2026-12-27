import type { PlacementSide } from "../inkLayout.js";

export const CANVAS_STYLES = ["ink", "sketch", "wash", "precision"] as const;
export type CanvasStyle = (typeof CANVAS_STYLES)[number];

export const CANVAS_SEMANTIC_COLORS = ["ink", "blue", "red", "green", "amber", "muted"] as const;
export type CanvasSemanticColor = (typeof CANVAS_SEMANTIC_COLORS)[number];
export type CanvasColor = CanvasSemanticColor | `#${string}`;

export const CANVAS_BRUSHES = ["flat", "pen", "fountain", "marker", "pencil", "wash", "chalk"] as const;
export type CanvasBrush = (typeof CANVAS_BRUSHES)[number];

export const CANVAS_VIEWBOX_MIN = 24;
export const CANVAS_VIEWBOX_MAX = 4096;
export const MAX_STROKES_PER_CALL = 256;
export const MAX_LABELS_PER_CALL = 64;
export const MAX_LAYERS_PER_FRAME = 64;
export const MAX_FRAMES_PER_SCENE = 64;
export const MAX_DIAGRAM_ITEMS_PER_CALL = 64;

export interface CanvasStroke {
  /** Optional stable part ID for fine-grained selection, locking, or in-place append dedup. */
  id?: string;
  /** Standard SVG path data (M/L/H/V/C/S/Q/T/A/Z) in the owning frame's viewBox coordinates. */
  d: string;
  /** Explicit stroke color or 'none'. Never overloaded onto width:0. */
  stroke?: CanvasColor | "none";
  /** Explicit stroke width in frame viewBox units. */
  strokeWidth?: number;
  /** Explicit fill color or 'none'. */
  fill?: CanvasColor | "none";
  /** Fill opacity 0..1 (defaults to 1 when fill is present). */
  fillOpacity?: number;
  /** Overall opacity 0..1. */
  opacity?: number;
  /** Optional brush medium override for this stroke. */
  brush?: CanvasBrush;
  /** Optional normalized pressure profile (2..12 values in 0..1). */
  pressure?: number[];
  /** Optional closed SVG clipPath in frame viewBox coordinates. */
  clip?: string;
  /** Optional animation duration hint in seconds (0.08..8). */
  duration?: number;
  /** Optional pause after stroke in seconds (0..2). */
  pauseAfter?: number;
}

export interface CanvasFrameLabel {
  id: string;
  text: string;
  x: number;
  y: number;
  size?: number;
  color?: CanvasColor;
  align?: "left" | "center" | "right";
}

export interface CanvasLayer {
  id: string;
  /** Monotonic per-layer revision bumped whenever the layer is replaced or appended. */
  revision: number;
  strokes: CanvasStroke[];
  labels: CanvasFrameLabel[];
  /** Optional voice narration cue triggered once when this layer begins animating. */
  say?: string;
}

export interface CanvasFrameWorld {
  x: number;
  y: number;
  /** World width. World height is strictly derived as world.width * (viewBox[3] / viewBox[2]). */
  width: number;
  rotation?: number;
}

export interface CanvasFrame {
  id: string;
  title?: string;
  /** Standard 4-element SVG viewBox [minX, minY, width, height]. */
  viewBox: [number, number, number, number];
  world: CanvasFrameWorld;
  placement?: {
    relativeTo?: string;
    side?: PlacementSide;
    anchorNodeId?: string;
  };
  /** Rendering z-order of layers inside this frame. */
  layerOrder: string[];
  layers: Record<string, CanvasLayer>;
}

export interface DiagramNode {
  id: string;
  kind: "box" | "text" | "callout";
  label: string;
  detail?: string;
  parentId?: string;
  /** Callout target ID when kind === 'callout'. */
  targetId?: string;
  color?: CanvasColor;
  world?: { x: number; y: number; width?: number; height?: number };
  placeBeside?: string;
  side?: PlacementSide;
}

export interface DiagramEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  color?: CanvasColor;
  dashed?: boolean;
}

export interface DiagramGroup {
  id: string;
  label: string;
  members: string[];
  color?: CanvasColor;
}

export interface MathPlot {
  id: string;
  fn: string;
  fns?: string[];
  domain?: [number, number];
  tangentAt?: number;
  label?: string;
  color?: CanvasColor;
  world?: { x: number; y: number; width?: number; height?: number };
  placeBeside?: string;
  side?: PlacementSide;
}

export interface DiagramEmphasis {
  id: string;
  kind: "circle" | "underline" | "strike";
  targetId: string;
  color?: CanvasColor;
}

export interface CanvasUserMarkPoint {
  x: number;
  y: number;
  pressure?: number;
}

export interface CanvasUserMark {
  id: string;
  gesture: "point" | "circle" | "arrow" | "stroke" | "delete";
  at: [number, number];
  fromAt?: [number, number];
  fromId?: string;
  toId?: string;
  targetIds: string[];
  path: string;
  points?: CanvasUserMarkPoint[];
  size?: number;
  color?: CanvasColor;
  highlighter?: boolean;
  ribbon?: boolean;
  reference?: boolean;
  sent?: boolean;
  trace?: [number, number][];
}

export interface CanvasSceneV2 {
  version: 2;
  id: string;
  title: string;
  /** Monotonic server-authoritative scene revision. */
  revision: number;
  /** Incremented whenever the diagram/board is explicitly reset or cleared so reused IDs redraw cleanly. */
  resetEpoch?: number;
  style: CanvasStyle;
  /** Deterministic top-level order of frame IDs and diagram object IDs. */
  order: string[];
  frames: Record<string, CanvasFrame>;
  nodes: Record<string, DiagramNode>;
  edges: Record<string, DiagramEdge>;
  groups: Record<string, DiagramGroup>;
  plots: Record<string, MathPlot>;
  emphases: Record<string, DiagramEmphasis>;
  /** Locked IDs (frame ID, layer ID, node ID, plot ID, or user mark ID). */
  locks: Record<string, true>;
  userMarks: CanvasUserMark[];
  updatedAt: string;
}

export interface CanvasDeskV2 {
  version: 2;
  activePageId: string | null;
  pageOrder: string[];
  pages: Record<string, CanvasSceneV2>;
}

// ---------------------------------------------------------------------------
// Validated Operations (shared between streaming preview, AI tools & user patches)
// ---------------------------------------------------------------------------

export interface CanvasDrawOp {
  op: "draw";
  frameId: string;
  layerId: string;
  mode: "replace" | "append";
  viewBox?: [number, number, number, number];
  title?: string;
  style?: CanvasStyle;
  placeBeside?: string;
  side?: PlacementSide;
  anchorNodeId?: string;
  /** Optional explicit world origin for placing directly on/inside a user hand trace. */
  at?: [number, number];
  worldWidth?: number;
  strokes: CanvasStroke[];
  labels: CanvasFrameLabel[];
  zIndex?: number;
  say?: string;
  more?: boolean;
}

export interface CanvasDiagramOp {
  op: "diagram";
  title?: string;
  style?: CanvasStyle;
  reset?: boolean;
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  groups: DiagramGroup[];
  plots: MathPlot[];
  emphases: DiagramEmphasis[];
  say?: string;
}

export interface CanvasStrokeReplacement {
  index?: number;
  id?: string;
  stroke: CanvasStroke;
}

export interface CanvasStrokeIndexEntry {
  index: number;
  id?: string;
  stroke?: CanvasColor | "none";
  fill?: CanvasColor | "none";
  bounds?: [number, number, number, number];
}

export interface CanvasEditOp {
  op: "edit";
  action: "transform" | "delete" | "patch_strokes";
  targetFrameId?: string;
  targetLayerId?: string;
  targetNodeId?: string;
  dx?: number;
  dy?: number;
  scale?: number;
  rotation?: number;
  placeBeside?: string;
  side?: PlacementSide;
  label?: string;
  detail?: string;
  color?: CanvasColor;
  removeStrokeIndices?: number[];
  removeStrokeIds?: string[];
  replaceStrokes?: CanvasStrokeReplacement[];
  say?: string;
}

export interface CanvasBoardOp {
  op: "board";
  action: "clear" | "new_page" | "inspect";
  frameId?: string;
  title?: string;
  style?: CanvasStyle;
}

export type CanvasUserPatch =
  | { kind: "move"; ids: string[]; dx: number; dy: number }
  | { kind: "transform"; ids: string[]; dx?: number; dy?: number; scale?: number; rotation?: number }
  | { kind: "lock"; ids: string[]; locked?: boolean }
  | { kind: "delete"; ids: string[] }
  | { kind: "clone"; ids: string[]; dx?: number; dy?: number }
  | { kind: "set_marks"; userMarks: CanvasUserMark[] }
  | { kind: "set_title"; title: string }
  | { kind: "set_style"; style: CanvasStyle }
  | { kind: "replace_scene"; scene: CanvasSceneV2 };

export interface CanvasUserPatchOp {
  op: "user_patch";
  patch: CanvasUserPatch;
}

export type CanvasOp =
  | CanvasDrawOp
  | CanvasDiagramOp
  | CanvasEditOp
  | CanvasBoardOp
  | CanvasUserPatchOp;

export type CanvasValidationErrorCode =
  | "INVALID_INPUT"
  | "FRAME_NOT_FOUND"
  | "TARGET_NOT_FOUND"
  | "TARGET_LOCKED"
  | "EMPTY_DRAW"
  | "LIMIT_EXCEEDED";

export type CanvasValidationResult<T> =
  | { ok: true; value: T; warnings: string[] }
  | { ok: false; code: CanvasValidationErrorCode; error: string; warnings: string[] };

export interface CanvasSceneManifest {
  version: 2;
  pageId: string;
  title: string;
  revision: number;
  style: CanvasStyle;
  frames: Array<{
    id: string;
    title?: string;
    viewBox: [number, number, number, number];
    worldBox: [number, number, number, number];
    locked?: boolean;
    layers: Array<{ id: string; strokes: number; labels: number; revision: number }>;
  }>;
  nodes: Array<{ id: string; kind: DiagramNode["kind"]; label: string; detail?: string; parentId?: string; locked?: boolean }>;
  edges: Array<{ id: string; from: string; to: string; label?: string }>;
  groups: Array<{ id: string; label: string; members: string[] }>;
  plots: Array<{ id: string; fn: string; fns?: string[]; domain?: [number, number]; locked?: boolean }>;
  lockedIds: string[];
  selectedIds?: string[];
  userMarks?: Array<{ id: string; gesture: CanvasUserMark["gesture"]; at: [number, number]; targetIds: string[]; color?: CanvasColor }>;
}
