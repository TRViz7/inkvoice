/**
 * Unified Smooth Curve, Analytic Math Function Plotter, and Continuous Hachure Engine.
 *
 * All curves — freehand splines, geometric ellipses/arcs, and mathematical plots like sin(x) —
 * pass through continuous cubic Bézier generation rather than fixed-count polylines.
 */

const rd = (n: number) => Number(n.toFixed(2));
const KAPPA = (4 * (Math.SQRT2 - 1)) / 3; // 0.5522847498

export type Point2D = { x: number; y: number };

/**
 * Centripetal Catmull-Rom (alpha = 0.5) converted into exact C1-continuous cubic Bézier SVG path.
 * Passes directly through every input waypoint with zero cusps and zero overshoot loops.
 */
export function catmullRomToCubicPath(
  points: Point2D[],
  options: { closed?: boolean; tension?: number } = {}
): string {
  if (!points.length) return '';
  if (points.length === 1) return `M${rd(points[0].x)} ${rd(points[0].y)}`;
  if (points.length === 2) {
    return `M${rd(points[0].x)} ${rd(points[0].y)} L${rd(points[1].x)} ${rd(points[1].y)}`;
  }

  const closed = Boolean(options.closed);
  const tension = Math.max(0, Math.min(1, options.tension ?? 0));
  const scale = 1 - tension;

  // Deduplicate adjacent coincident points to prevent zero-length chord divisions.
  const pts: Point2D[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const prev = pts[pts.length - 1];
    if (Math.hypot(points[i].x - prev.x, points[i].y - prev.y) > 1e-4) {
      pts.push(points[i]);
    }
  }
  if (closed && pts.length > 2 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 1e-4) {
    pts.pop();
  }
  if (pts.length < 2) return `M${rd(pts[0].x)} ${rd(pts[0].y)}`;
  if (pts.length === 2) return `M${rd(pts[0].x)} ${rd(pts[0].y)} L${rd(pts[1].x)} ${rd(pts[1].y)}`;

  const n = pts.length;
  const get = (idx: number): Point2D => {
    if (closed) return pts[((idx % n) + n) % n];
    if (idx < 0) {
      // Natural reflected phantom endpoint for smooth entry tangent
      return { x: 2 * pts[0].x - pts[1].x, y: 2 * pts[0].y - pts[1].y };
    }
    if (idx >= n) {
      return { x: 2 * pts[n - 1].x - pts[n - 2].x, y: 2 * pts[n - 1].y - pts[n - 2].y };
    }
    return pts[idx];
  };

  const chordPow = (a: Point2D, b: Point2D) => Math.max(1e-4, Math.pow(Math.hypot(b.x - a.x, b.y - a.y), 0.5));

  const segCount = closed ? n : n - 1;
  const parts: string[] = [`M${rd(pts[0].x)} ${rd(pts[0].y)}`];
  for (let i = 0; i < segCount; i++) {
    const p0 = get(i - 1);
    const p1 = get(i);
    const p2 = get(i + 1);
    const p3 = get(i + 2);

    const t01 = chordPow(p0, p1);
    const t12 = chordPow(p1, p2);
    const t23 = chordPow(p2, p3);

    // Centripetal Catmull-Rom tangents m1 (at p1) and m2 (at p2)
    const m1x = scale * (p2.x - p1.x + t12 * ((p1.x - p0.x) / t01 - (p2.x - p0.x) / (t01 + t12)));
    const m1y = scale * (p2.y - p1.y + t12 * ((p1.y - p0.y) / t01 - (p2.y - p0.y) / (t01 + t12)));
    const m2x = scale * (p2.x - p1.x + t12 * ((p3.x - p2.x) / t23 - (p3.x - p1.x) / (t12 + t23)));
    const m2y = scale * (p2.y - p1.y + t12 * ((p3.y - p2.y) / t23 - (p3.y - p1.y) / (t12 + t23)));

    const c1x = p1.x + m1x / 3;
    const c1y = p1.y + m1y / 3;
    const c2x = p2.x - m2x / 3;
    const c2y = p2.y - m2y / 3;

    parts.push(`C${rd(c1x)} ${rd(c1y)} ${rd(c2x)} ${rd(c2y)} ${rd(p2.x)} ${rd(p2.y)}`);
  }
  if (closed) parts.push('Z');
  return parts.join(' ');
}

/** Exact affine-invariant 4-cubic Bézier representation of an axis-aligned ellipse. */
export function ellipseToCubicPath(cx: number, cy: number, rx: number, ry: number): string {
  const kx = rx * KAPPA;
  const ky = ry * KAPPA;
  return [
    `M${rd(cx)} ${rd(cy - ry)}`,
    `C${rd(cx + kx)} ${rd(cy - ry)} ${rd(cx + rx)} ${rd(cy - ky)} ${rd(cx + rx)} ${rd(cy)}`,
    `C${rd(cx + rx)} ${rd(cy + ky)} ${rd(cx + kx)} ${rd(cy + ry)} ${rd(cx)} ${rd(cy + ry)}`,
    `C${rd(cx - kx)} ${rd(cy + ry)} ${rd(cx - rx)} ${rd(cy + ky)} ${rd(cx - rx)} ${rd(cy)}`,
    `C${rd(cx - rx)} ${rd(cy - ky)} ${rd(cx - kx)} ${rd(cy - ry)} ${rd(cx)} ${rd(cy - ry)}`,
    'Z'
  ].join(' ');
}

/** Smooth rounded rectangle path (affine-invariant under rotation/scale). */
export function roundedRectToPath(x: number, y: number, w: number, h: number, radius = 0): string {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  if (r < 0.5) {
    return `M${rd(x)} ${rd(y)} L${rd(x + w)} ${rd(y)} L${rd(x + w)} ${rd(y + h)} L${rd(x)} ${rd(y + h)} Z`;
  }
  return [
    `M${rd(x + r)} ${rd(y)}`,
    `L${rd(x + w - r)} ${rd(y)}`,
    `Q${rd(x + w)} ${rd(y)} ${rd(x + w)} ${rd(y + r)}`,
    `L${rd(x + w)} ${rd(y + h - r)}`,
    `Q${rd(x + w)} ${rd(y + h)} ${rd(x + w - r)} ${rd(y + h)}`,
    `L${rd(x + r)} ${rd(y + h)}`,
    `Q${rd(x)} ${rd(y + h)} ${rd(x)} ${rd(y + h - r)}`,
    `L${rd(x)} ${rd(y + r)}`,
    `Q${rd(x)} ${rd(y)} ${rd(x + r)} ${rd(y)}`,
    'Z'
  ].join(' ');
}

/**
 * Generate a single continuous zig-zag hachure sweep clipped inside a convex/arbitrary polygon.
 * Eliminates disconnected stroke teleportation so the pen sweeps back and forth naturally.
 */
export function continuousPolygonHatchPath(
  polygon: Point2D[],
  angleDeg = -41,
  gap = 8,
  jitterSeed = 1
): string {
  if (polygon.length < 3 || gap <= 0.2) return '';
  const rad = (angleDeg * Math.PI) / 180;
  const ux = Math.cos(rad), uy = Math.sin(rad); // along hatch line
  const nx = -uy, ny = ux; // perpendicular to hatch line

  let minN = Infinity, maxN = -Infinity;
  for (const p of polygon) {
    const proj = p.x * nx + p.y * ny;
    if (proj < minN) minN = proj;
    if (proj > maxN) maxN = proj;
  }

  let s = (jitterSeed >>> 0) || 1;
  const rand = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s / 4294967296) - 0.5;
  };

  const segments: Array<[Point2D, Point2D]> = [];
  const count = Math.min(80, Math.floor((maxN - minN) / gap));
  for (let i = 1; i <= count; i++) {
    const offset = minN + i * gap + rand() * gap * 0.08;
    const hits: Array<{ t: number; pt: Point2D }> = [];
    for (let e = 0; e < polygon.length; e++) {
      const a = polygon[e];
      const b = polygon[(e + 1) % polygon.length];
      const na = a.x * nx + a.y * ny - offset;
      const nb = b.x * nx + b.y * ny - offset;
      if ((na <= 0 && nb > 0) || (nb <= 0 && na > 0)) {
        const ratio = na / (na - nb);
        const ix = a.x + (b.x - a.x) * ratio;
        const iy = a.y + (b.y - a.y) * ratio;
        hits.push({ t: ix * ux + iy * uy, pt: { x: ix, y: iy } });
      }
    }
    hits.sort((a, b) => a.t - b.t);
    for (let k = 0; k + 1 < hits.length; k += 2) {
      const p0 = hits[k].pt;
      const p1 = hits[k + 1].pt;
      if (Math.hypot(p1.x - p0.x, p1.y - p0.y) >= 1) {
        segments.push([p0, p1]);
      }
    }
  }

  if (!segments.length) return '';
  // Chain into continuous alternating zig-zag sweep
  const parts: string[] = [];
  let prevEnd: Point2D | null = null;
  for (let i = 0; i < segments.length; i++) {
    const [a, b] = i % 2 === 0 ? segments[i] : [segments[i][1], segments[i][0]];
    if (!prevEnd || Math.hypot(a.x - prevEnd.x, a.y - prevEnd.y) > gap * 3.2) {
      parts.push(`M${rd(a.x)} ${rd(a.y)}`);
    } else {
      parts.push(`L${rd(a.x)} ${rd(a.y)}`);
    }
    const mx = (a.x + b.x) / 2 + nx * rand() * Math.min(1.1, gap * 0.14);
    const my = (a.y + b.y) / 2 + ny * rand() * Math.min(1.1, gap * 0.14);
    parts.push(`Q${rd(mx)} ${rd(my)} ${rd(b.x)} ${rd(b.y)}`);
    prevEnd = b;
  }
  return parts.join(' ');
}

/**
 * Shared elementary mathematical function compiler and adaptive cubic Bézier curve generator.
 */
export type CompiledPlotFn = {
  label: string;
  isDefaultParabola: boolean;
  unsupported?: boolean;
  suggestedDomain: [number, number];
  evalAt: (x: number) => number;
  derivativeAt: (x: number) => number;
};

type Token =
  | { type: 'num'; value: number }
  | { type: 'var' }
  | { type: 'fn'; name: string }
  | { type: 'op'; op: '+' | '-' | '*' | '/' | '^' }
  | { type: 'lparen' }
  | { type: 'rparen' };

const FUNCS: Record<string, (v: number) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  cot: (v) => 1 / Math.tan(v),
  sec: (v) => 1 / Math.cos(v),
  csc: (v) => 1 / Math.sin(v),
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  abs: Math.abs,
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  exp: Math.exp,
  ln: Math.log,
  log: Math.log,
  log10: Math.log10,
  log2: Math.log2,
  atan: Math.atan,
  asin: Math.asin,
  acos: Math.acos,
  floor: Math.floor,
  ceil: Math.ceil,
  round: Math.round,
  sign: Math.sign
};

function tokenizeExpr(expr: string): Token[] | null {
  const s = expr
    .replace(/^(?:y|f\s*\(\s*x\s*\))\s*=\s*/i, '')
    .replace(/\*\*/g, '^')
    .replace(/²/g, '^2')
    .replace(/³/g, '^3')
    .replace(/[×·]/g, '*')
    .replace(/÷/g, '/')
    .replace(/[−–—]/g, '-')
    .trim();
  if (!s) return null;

  let normalized = '';
  let inBar = false;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '|') {
      normalized += inBar ? ')' : 'abs(';
      inBar = !inBar;
    } else {
      normalized += s[i];
    }
  }
  if (inBar) normalized += ')';

  const raw: Token[] = [];
  let i = 0;
  while (i < normalized.length) {
    const c = normalized[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9.]/.test(c)) {
      let numStr = '';
      while (i < normalized.length && /[0-9.]/.test(normalized[i])) numStr += normalized[i++];
      const value = Number(numStr);
      if (!Number.isFinite(value)) return null;
      raw.push({ type: 'num', value });
      continue;
    }
    if (c === 'π') { raw.push({ type: 'num', value: Math.PI }); i++; continue; }
    if (/[a-zA-Z]/.test(c)) {
      let ident = '';
      while (i < normalized.length && /[a-zA-Z0-9]/.test(normalized[i])) ident += normalized[i++];
      const low = ident.toLowerCase();
      if (low === 'x') raw.push({ type: 'var' });
      else if (low === 'pi') raw.push({ type: 'num', value: Math.PI });
      else if (low === 'e') raw.push({ type: 'num', value: Math.E });
      else if (low in FUNCS) raw.push({ type: 'fn', name: low });
      else return null;
      continue;
    }
    if (c === '(') { raw.push({ type: 'lparen' }); i++; continue; }
    if (c === ')') { raw.push({ type: 'rparen' }); i++; continue; }
    if (c === '+' || c === '-' || c === '*' || c === '/' || c === '^') {
      raw.push({ type: 'op', op: c });
      i++;
      continue;
    }
    return null;
  }

  const out: Token[] = [];
  const endsValue = (t: Token) => t.type === 'num' || t.type === 'var' || t.type === 'rparen';
  const startsValue = (t: Token) => t.type === 'num' || t.type === 'var' || t.type === 'fn' || t.type === 'lparen';
  for (const tok of raw) {
    const prev = out[out.length - 1];
    if (prev && endsValue(prev) && startsValue(tok)) out.push({ type: 'op', op: '*' });
    out.push(tok);
  }
  return out.length ? out : null;
}

type Ast = (x: number) => number;

function parseExprTokens(tokens: Token[]): Ast | null {
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseExpr(): Ast | null {
    let left: Ast | null = parseTerm();
    if (!left) return null;
    while (peek()?.type === 'op' && ((peek() as { op: string }).op === '+' || (peek() as { op: string }).op === '-')) {
      const op = (consume() as { op: '+' | '-' }).op;
      const right = parseTerm();
      if (!right) return null;
      const prev: Ast = left;
      left = op === '+' ? (x: number): number => prev(x) + right(x) : (x: number): number => prev(x) - right(x);
    }
    return left;
  }

  function parseTerm(): Ast | null {
    let left: Ast | null = parseUnary();
    if (!left) return null;
    while (peek()?.type === 'op' && ((peek() as { op: string }).op === '*' || (peek() as { op: string }).op === '/')) {
      const op = (consume() as { op: '*' | '/' }).op;
      const right = parseUnary();
      if (!right) return null;
      const prev: Ast = left;
      left = op === '*' ? (x: number): number => prev(x) * right(x) : (x: number): number => prev(x) / right(x);
    }
    return left;
  }

  function parseUnary(): Ast | null {
    const t = peek();
    if (t?.type === 'op' && (t.op === '+' || t.op === '-')) {
      consume();
      const inner = parseUnary();
      if (!inner) return null;
      return t.op === '-' ? (x) => -inner(x) : inner;
    }
    return parsePower();
  }

  function parsePower(): Ast | null {
    const base = parsePrimary();
    if (!base) return null;
    const t = peek();
    if (t?.type === 'op' && t.op === '^') {
      consume();
      const exp = parseUnary();
      if (!exp) return null;
      return (x) => Math.pow(base(x), exp(x));
    }
    return base;
  }

  function parsePrimary(): Ast | null {
    const t = peek();
    if (!t) return null;
    if (t.type === 'num') { consume(); const v = t.value; return () => v; }
    if (t.type === 'var') { consume(); return (x) => x; }
    if (t.type === 'fn') {
      consume();
      const fn = FUNCS[t.name];
      const arg = parsePrimary();
      if (!arg) return null;
      return (x) => fn(arg(x));
    }
    if (t.type === 'lparen') {
      consume();
      const inner = parseExpr();
      if (!inner || peek()?.type !== 'rparen') return null;
      consume();
      return inner;
    }
    return null;
  }

  const ast = parseExpr();
  return ast && pos === tokens.length ? ast : null;
}

function suggestDomain(expr: string, ast: Ast): [number, number] {
  if (/\b(?:sin|cos|tan|cot|sec|csc)\b/i.test(expr)) {
    return [-Math.PI * 1.5, Math.PI * 1.5];
  }
  if (/\b(?:asin|acos)\b/i.test(expr)) {
    return [-1, 1];
  }
  const leftValid = Number.isFinite(ast(-1.5)) && Number.isFinite(ast(-0.5));
  const rightValid = Number.isFinite(ast(0.5)) && Number.isFinite(ast(2));
  if (!leftValid && rightValid) return [-0.4, 6];
  return [-3.2, 3.2];
}

export function compilePlotFn(raw?: string): CompiledPlotFn {
  const clean = raw?.trim().replace(/^(?:y|f\s*\(\s*x\s*\))\s*=\s*/i, '').trim() ?? '';
  if (!clean || /^x\s*(?:\^2|\*\*2|²)$/i.test(clean)) {
    return {
      label: 'y=x²',
      isDefaultParabola: true,
      suggestedDomain: [-3.2, 3.2],
      evalAt: (x) => x * x,
      derivativeAt: (x) => 2 * x
    };
  }
  const tokens = tokenizeExpr(clean);
  const ast = tokens ? parseExprTokens(tokens) : null;
  if (!ast) {
    return {
      label: `y=${clean}`,
      unsupported: true,
      isDefaultParabola: false,
      suggestedDomain: [-3.2, 3.2],
      evalAt: () => NaN,
      derivativeAt: () => NaN
    };
  }
  const pretty = clean
    .replace(/\*\*2|\^2\b/g, '²')
    .replace(/\*\*3|\^3\b/g, '³')
    .replace(/\bpi\b/gi, 'π')
    .replace(/\*/g, '·');
  return {
    label: `y=${pretty}`,
    isDefaultParabola: false,
    suggestedDomain: suggestDomain(clean, ast),
    evalAt: ast,
    derivativeAt: (x) => {
      const h = 1e-4;
      const left = ast(x - h);
      const right = ast(x + h);
      if (Number.isFinite(left) && Number.isFinite(right)) return (right - left) / (2 * h);
      const center = ast(x);
      if (Number.isFinite(right) && Number.isFinite(center)) return (right - center) / h;
      if (Number.isFinite(left) && Number.isFinite(center)) return (center - left) / h;
      return NaN;
    }
  };
}

/**
 * Estimate a clean vertical framing range [minY, maxY] that resists vertical asymptote blowup
 * (e.g., 1/x or tan(x)) while preserving exact extrema for bounded curves like sin(x).
 */
export function estimatePlotYRange(fn: CompiledPlotFn, xMin: number, xMax: number): { minVal: number; maxVal: number; clipAbsY: number } {
  const probeCount = 192;
  const vals: number[] = [];
  for (let i = 0; i <= probeCount; i++) {
    const xv = xMin + ((xMax - xMin) * i) / probeCount;
    const yv = fn.evalAt(xv);
    if (Number.isFinite(yv) && Math.abs(yv) <= 1000) vals.push(yv);
  }
  if (!vals.length) return { minVal: -2, maxVal: 2, clipAbsY: 8 };
  vals.sort((a, b) => a - b);
  const absSorted = vals.map(Math.abs).sort((a, b) => a - b);
  const p92 = absSorted[Math.min(absSorted.length - 1, Math.floor(absSorted.length * 0.92))] || 1;
  const extremeMax = absSorted[absSorted.length - 1];
  const hasAsymptote = extremeMax > Math.max(8, p92 * 4.5);

  let minVal = hasAsymptote ? vals[Math.floor(vals.length * 0.05)] : vals[0];
  let maxVal = hasAsymptote ? vals[Math.min(vals.length - 1, Math.ceil(vals.length * 0.95))] : vals[vals.length - 1];
  minVal = Math.min(minVal, 0);
  maxVal = Math.max(maxVal, 0);
  if (maxVal - minVal < 1e-3) { minVal -= 1; maxVal += 1; }
  // Add gentle vertical headroom so extrema don't touch the plot border.
  const pad = (maxVal - minVal) * 0.08;
  minVal -= pad;
  maxVal += pad;
  const span = maxVal - minVal;
  return {
    minVal,
    maxVal,
    clipAbsY: Math.max(Math.abs(minVal), Math.abs(maxVal)) + span * 0.35
  };
}

/**
 * Adaptive Hermite cubic Bézier curve fitter for arbitrary elementary functions.
 * Visual smoothness is governed by screen-space geometric tolerance (<= 0.45px),
 * NOT by a fixed sample point count. Automatically splits cleanly at discontinuities and asymptotes.
 */
export function plotCurvePaths(
  fn: CompiledPlotFn,
  xMin: number,
  xMax: number,
  mapX: (x: number) => number,
  mapY: (y: number) => number,
  maxAbsY: number,
  tolerance = 0.45
): string[] {
  type Cubic = { start: Point2D; c1: Point2D; c2: Point2D; end: Point2D };
  const curves: Cubic[] = [];
  const scaleX = mapX(1) - mapX(0);
  const scaleY = mapY(1) - mapY(0);
  const slopeScale = scaleX ? scaleY / scaleX : 1;
  const maxScreenJump = Math.max(120, Math.abs(mapY(maxAbsY) - mapY(-maxAbsY)) * 0.6);

  const project = (x: number): { x: number; y: number; rawY: number } | null => {
    const rawY = fn.evalAt(x);
    if (!Number.isFinite(rawY) || Math.abs(rawY) > maxAbsY) return null;
    const sx = mapX(x);
    const sy = mapY(rawY);
    return Number.isFinite(sx) && Number.isFinite(sy) ? { x: sx, y: sy, rawY } : null;
  };

  const recurse = (a: number, b: number, depth: number) => {
    const p0 = project(a);
    const p3 = project(b);
    const midX = (a + b) / 2;
    const mid = project(midX);

    if (!p0 || !p3 || !mid) {
      if (depth < 10) {
        recurse(a, midX, depth + 1);
        recurse(midX, b, depth + 1);
      }
      return;
    }

    // Detect jump discontinuities / vertical asymptotes spanning opposite signs.
    const jumpY = Math.abs(p3.y - p0.y);
    if (jumpY > maxScreenJump) {
      if (depth < 10) {
        recurse(a, midX, depth + 1);
        recurse(midX, b, depth + 1);
      }
      return;
    }

    const q1 = project(a + (b - a) * 0.25);
    const q3 = project(a + (b - a) * 0.75);
    if (!q1 || !q3) {
      if (depth < 10) {
        recurse(a, midX, depth + 1);
        recurse(midX, b, depth + 1);
      }
      return;
    }

    const d0 = fn.derivativeAt(a);
    const d1 = fn.derivativeAt(b);
    const slope0 = d0 * slopeScale;
    const slope1 = d1 * slopeScale;
    if (!Number.isFinite(slope0) || !Number.isFinite(slope1) || Math.abs(slope0) > 400 || Math.abs(slope1) > 400) {
      if (depth < 10) {
        recurse(a, midX, depth + 1);
        recurse(midX, b, depth + 1);
      }
      return;
    }

    const dx = p3.x - p0.x;
    const c1 = { x: p0.x + dx / 3, y: p0.y + (slope0 * dx) / 3 };
    const c2 = { x: p3.x - dx / 3, y: p3.y - (slope1 * dx) / 3 };

    const evalCubicAt = (t: number): Point2D => {
      const u = 1 - t;
      return {
        x: u ** 3 * p0.x + 3 * u ** 2 * t * c1.x + 3 * u * t ** 2 * c2.x + t ** 3 * p3.x,
        y: u ** 3 * p0.y + 3 * u ** 2 * t * c1.y + 3 * u * t ** 2 * c2.y + t ** 3 * p3.y
      };
    };

    const err25 = Math.hypot(evalCubicAt(0.25).x - q1.x, evalCubicAt(0.25).y - q1.y);
    const err50 = Math.hypot(evalCubicAt(0.5).x - mid.x, evalCubicAt(0.5).y - mid.y);
    const err75 = Math.hypot(evalCubicAt(0.75).x - q3.x, evalCubicAt(0.75).y - q3.y);
    const maxErr = Math.max(err25, err50, err75);

    if (maxErr > tolerance && depth < 10) {
      recurse(a, midX, depth + 1);
      recurse(midX, b, depth + 1);
      return;
    }

    // Reject spurious segments that connect across an asymptote even at max depth.
    if (depth >= 10 && maxErr > tolerance * 8) return;

    curves.push({ start: { x: p0.x, y: p0.y }, c1, c2, end: { x: p3.x, y: p3.y } });
  };

  const baseSegments = 20;
  for (let i = 0; i < baseSegments; i++) {
    const a = xMin + ((xMax - xMin) * i) / baseSegments;
    const b = xMin + ((xMax - xMin) * (i + 1)) / baseSegments;
    recurse(a, b, 0);
  }

  if (!curves.length) return [];
  const fmt = (p: Point2D) => `${rd(p.x)} ${rd(p.y)}`;
  const paths: string[] = [];
  let current = '';
  let previous: Point2D | undefined;
  for (const curve of curves) {
    if (!previous || Math.hypot(previous.x - curve.start.x, previous.y - curve.start.y) > 1.5) {
      if (current) paths.push(current);
      current = `M${fmt(curve.start)}`;
    }
    current += ` C${fmt(curve.c1)} ${fmt(curve.c2)} ${fmt(curve.end)}`;
    previous = curve.end;
  }
  if (current) paths.push(current);
  return paths;
}
