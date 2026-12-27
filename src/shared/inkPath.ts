/**
 * Safe, self-contained SVG path parser, normalizer, streaming prefix parser,
 * adaptive curve sampler, and exact affine transformer for InkVoice.
 *
 * Security boundary: accepts pure geometric path data only (M/m L/l H/h V/v
 * Q/q T/t C/c S/s A/a Z/z) within bounded coordinates and complexity limits.
 * Never accepts SVG markup, attributes, styles, scripts, or URLs.
 */

export type InkPathCommand = { command: 'M' | 'L' | 'Q' | 'C' | 'Z'; values: number[] };

const RAW_ARITY: Record<string, number> = {
  M: 2, m: 2,
  L: 2, l: 2,
  H: 1, h: 1,
  V: 1, v: 1,
  Q: 4, q: 4,
  T: 2, t: 2,
  C: 6, c: 6,
  S: 4, s: 4,
  A: 7, a: 7,
  Z: 0, z: 0
};

const MAX_PATH_CHARS = 4096;
const MAX_PATH_TOKENS = 640;
const MAX_NORMALIZED_COMMANDS = 160;
const rd = (n: number) => Number(n.toFixed(2));

/**
 * Convert an SVG elliptical arc (W3C SVG 1.1 Appendix F.6.5 / F.6.6)
 * into 1..4 exact cubic Bézier segments so arcs remain smooth and
 * affine-invariant under arbitrary rotations and scales.
 */
function arcToCubicSegments(
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  phiDeg: number,
  largeArcFlag: number,
  sweepFlag: number,
  x2: number,
  y2: number
): InkPathCommand[] {
  if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) return [];
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-6 || ry < 1e-6) {
    return [{ command: 'L', values: [rd(x2), rd(y2)] }];
  }

  const phi = (phiDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);

  // Step 1: Compute (x1', y1')
  const dx2 = (x1 - x2) / 2;
  const dy2 = (y1 - y2) / 2;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;

  // Step 2: Correct out-of-range radii
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
  }

  // Step 3: Compute (cx', cy')
  const rxSq = rx * rx;
  const rySq = ry * ry;
  const x1pSq = x1p * x1p;
  const y1pSq = y1p * y1p;
  const num = Math.max(0, rxSq * rySq - rxSq * y1pSq - rySq * x1pSq);
  const den = rxSq * y1pSq + rySq * x1pSq;
  const coef = (largeArcFlag === sweepFlag ? -1 : 1) * (den > 1e-12 ? Math.sqrt(num / den) : 0);
  const cxp = coef * ((rx * y1p) / ry);
  const cyp = coef * (-(ry * x1p) / rx);

  // Step 4: Compute (cx, cy)
  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

  const vecAngle = (ux: number, uy: number, vx: number, vy: number) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy) || 1;
    const ang = Math.acos(Math.max(-1, Math.min(1, dot / len)));
    return ux * vy - uy * vx < 0 ? -ang : ang;
  };

  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;

  const theta1 = vecAngle(1, 0, ux, uy);
  let dTheta = vecAngle(ux, uy, vx, vy);
  if (!sweepFlag && dTheta > 0) dTheta -= Math.PI * 2;
  if (sweepFlag && dTheta < 0) dTheta += Math.PI * 2;

  const segments = Math.max(1, Math.ceil(Math.abs(dTheta) / (Math.PI / 2)));
  const delta = dTheta / segments;
  const alpha = (4 / 3) * Math.tan(delta / 4);

  const mapUnit = (px: number, py: number): [number, number] => [
    cx + cosPhi * (rx * px) - sinPhi * (ry * py),
    cy + sinPhi * (rx * px) + cosPhi * (ry * py)
  ];

  const out: InkPathCommand[] = [];
  for (let i = 0; i < segments; i++) {
    const t1 = theta1 + i * delta;
    const t2 = t1 + delta;
    const cos1 = Math.cos(t1), sin1 = Math.sin(t1);
    const cos2 = Math.cos(t2), sin2 = Math.sin(t2);
    const [c1x, c1y] = mapUnit(cos1 - alpha * sin1, sin1 + alpha * cos1);
    const [c2x, c2y] = mapUnit(cos2 + alpha * sin2, sin2 - alpha * cos2);
    const [ex, ey] = i === segments - 1 ? [x2, y2] : mapUnit(cos2, sin2);
    out.push({
      command: 'C',
      values: [rd(c1x), rd(c1y), rd(c2x), rd(c2y), rd(ex), rd(ey)]
    });
  }
  return out;
}

function tokenizeSvgPath(value: string, allowIncompleteTail: boolean, tokenLimit: number): string[] | undefined {
  // Reject any forbidden markup or non-path characters immediately.
  if (/[<>'"();{}[\]:=@#$%&*!?\\/`~]/.test(value)) return undefined;
  const re = /[MmLlHhVvQqTtCcSsAaZz]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/g;
  const tokens: string[] = [];
  let lastIndex = 0;
  for (const match of value.matchAll(re)) {
    const idx = match.index ?? 0;
    const gap = value.slice(lastIndex, idx);
    if (!/^[\s,]*$/.test(gap)) {
      if (allowIncompleteTail && tokens.length > 0 && /^[\s,]*[-+]?(?:\d+\.?|\.\d*)?(?:[eE][-+]?)?$/.test(value.slice(lastIndex))) {
        break;
      }
      return undefined;
    }
    tokens.push(match[0]);
    lastIndex = idx + match[0].length;
    if (tokens.length > tokenLimit) {
      if (allowIncompleteTail) break;
      return undefined;
    }
  }
  const tail = value.slice(lastIndex);
  if (!/^[\s,]*$/.test(tail)) {
    if (!allowIncompleteTail) return undefined;
    // Allow trailing incomplete sign/decimal/exponent while streaming (e.g. "M10 20 L30 -", "M10 20 L30 1.")
    if (!/^[\s,]*[-+]?(?:\d+\.?|\.\d*)?(?:[eE][-+]?)?$/.test(tail)) return undefined;
  }
  return tokens.length ? tokens : undefined;
}

function parseCore(value: unknown, min: number, max: number, allowIncompleteTail: boolean, budget = 1): InkPathCommand[] | undefined {
  if (typeof value !== 'string' || value.length > MAX_PATH_CHARS * budget || !value.trim()) return undefined;
  const tokens = tokenizeSvgPath(value, allowIncompleteTail, MAX_PATH_TOKENS * budget);
  if (!tokens || !tokens.length) return undefined;
  if (tokens[0] !== 'M' && tokens[0] !== 'm') return undefined;

  const commands: InkPathCommand[] = [];
  let i = 0;
  let active: string | undefined;
  let cx = 0, cy = 0;
  let sx = 0, sy = 0;
  let lastCtrlX = 0, lastCtrlY = 0;
  let lastCmd = '';

  const inRange = (v: number) => Number.isFinite(v) && v >= min && v <= max;

  while (i < tokens.length) {
    if (commands.length >= MAX_NORMALIZED_COMMANDS * budget) {
      if (allowIncompleteTail) break;
      return undefined;
    }
    const tok = tokens[i];
    if (/^[A-Za-z]$/.test(tok)) {
      if (!(tok in RAW_ARITY)) return undefined;
      if (!allowIncompleteTail && tok.toUpperCase() !== 'Z' && (i + 1 === tokens.length || /^[A-Za-z]$/.test(tokens[i + 1]))) return undefined;
      active = tok;
      i++;
      if (active === 'Z' || active === 'z') {
        commands.push({ command: 'Z', values: [] });
        cx = sx;
        cy = sy;
        lastCmd = 'Z';
        active = undefined;
        continue;
      }
      continue;
    }

    if (!active) return undefined;
    const arity = RAW_ARITY[active];
    if (i + arity > tokens.length) {
      if (allowIncompleteTail) break;
      return undefined;
    }

    const slice = tokens.slice(i, i + arity);
    if (slice.some(t => /^[A-Za-z]$/.test(t))) {
      if (allowIncompleteTail) break;
      return undefined;
    }
    const nums = slice.map(Number);
    if (!nums.every(Number.isFinite)) {
      if (allowIncompleteTail) break;
      return undefined;
    }
    i += arity;

    const isRel = active === active.toLowerCase();
    const upper = active.toUpperCase();

    if (upper === 'M') {
      const x = isRel ? cx + nums[0] : nums[0];
      const y = isRel ? cy + nums[1] : nums[1];
      if (!inRange(x) || !inRange(y)) return undefined;
      cx = sx = x;
      cy = sy = y;
      commands.push({ command: 'M', values: [rd(x), rd(y)] });
      active = isRel ? 'l' : 'L';
      lastCmd = 'M';
    } else if (upper === 'L') {
      const x = isRel ? cx + nums[0] : nums[0];
      const y = isRel ? cy + nums[1] : nums[1];
      if (!inRange(x) || !inRange(y)) return undefined;
      cx = x;
      cy = y;
      commands.push({ command: 'L', values: [rd(x), rd(y)] });
      lastCmd = 'L';
    } else if (upper === 'H') {
      const x = isRel ? cx + nums[0] : nums[0];
      if (!inRange(x)) return undefined;
      cx = x;
      commands.push({ command: 'L', values: [rd(cx), rd(cy)] });
      lastCmd = 'L';
    } else if (upper === 'V') {
      const y = isRel ? cy + nums[0] : nums[0];
      if (!inRange(y)) return undefined;
      cy = y;
      commands.push({ command: 'L', values: [rd(cx), rd(cy)] });
      lastCmd = 'L';
    } else if (upper === 'Q') {
      const x1 = isRel ? cx + nums[0] : nums[0];
      const y1 = isRel ? cy + nums[1] : nums[1];
      const x = isRel ? cx + nums[2] : nums[2];
      const y = isRel ? cy + nums[3] : nums[3];
      if (![x1, y1, x, y].every(inRange)) return undefined;
      lastCtrlX = x1;
      lastCtrlY = y1;
      cx = x;
      cy = y;
      commands.push({ command: 'Q', values: [rd(x1), rd(y1), rd(x), rd(y)] });
      lastCmd = 'Q';
    } else if (upper === 'T') {
      const x1 = lastCmd === 'Q' || lastCmd === 'T' ? 2 * cx - lastCtrlX : cx;
      const y1 = lastCmd === 'Q' || lastCmd === 'T' ? 2 * cy - lastCtrlY : cy;
      const x = isRel ? cx + nums[0] : nums[0];
      const y = isRel ? cy + nums[1] : nums[1];
      if (![x1, y1, x, y].every(inRange)) return undefined;
      lastCtrlX = x1;
      lastCtrlY = y1;
      cx = x;
      cy = y;
      commands.push({ command: 'Q', values: [rd(x1), rd(y1), rd(x), rd(y)] });
      lastCmd = 'T';
    } else if (upper === 'C') {
      const x1 = isRel ? cx + nums[0] : nums[0];
      const y1 = isRel ? cy + nums[1] : nums[1];
      const x2 = isRel ? cx + nums[2] : nums[2];
      const y2 = isRel ? cy + nums[3] : nums[3];
      const x = isRel ? cx + nums[4] : nums[4];
      const y = isRel ? cy + nums[5] : nums[5];
      if (![x1, y1, x2, y2, x, y].every(inRange)) return undefined;
      lastCtrlX = x2;
      lastCtrlY = y2;
      cx = x;
      cy = y;
      commands.push({ command: 'C', values: [rd(x1), rd(y1), rd(x2), rd(y2), rd(x), rd(y)] });
      lastCmd = 'C';
    } else if (upper === 'S') {
      const x1 = lastCmd === 'C' || lastCmd === 'S' ? 2 * cx - lastCtrlX : cx;
      const y1 = lastCmd === 'C' || lastCmd === 'S' ? 2 * cy - lastCtrlY : cy;
      const x2 = isRel ? cx + nums[0] : nums[0];
      const y2 = isRel ? cy + nums[1] : nums[1];
      const x = isRel ? cx + nums[2] : nums[2];
      const y = isRel ? cy + nums[3] : nums[3];
      if (![x1, y1, x2, y2, x, y].every(inRange)) return undefined;
      lastCtrlX = x2;
      lastCtrlY = y2;
      cx = x;
      cy = y;
      commands.push({ command: 'C', values: [rd(x1), rd(y1), rd(x2), rd(y2), rd(x), rd(y)] });
      lastCmd = 'S';
    } else if (upper === 'A') {
      const [rx, ry, rot, largeArc, sweep] = nums;
      const x = isRel ? cx + nums[5] : nums[5];
      const y = isRel ? cy + nums[6] : nums[6];
      if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rot)) return undefined;
      if (!inRange(x) || !inRange(y)) return undefined;
      const arcSegs = arcToCubicSegments(cx, cy, rx, ry, rot, largeArc ? 1 : 0, sweep ? 1 : 0, x, y);
      if (!allowIncompleteTail && commands.length + arcSegs.length > MAX_NORMALIZED_COMMANDS * budget) return undefined;
      for (const seg of arcSegs) {
        if (commands.length >= MAX_NORMALIZED_COMMANDS * budget) break;
        if (!seg.values.every(inRange)) return undefined;
        commands.push(seg);
      }
      cx = x;
      cy = y;
      lastCmd = 'A';
    }
  }

  // Absolute expansion (e.g. repeated H or A) must also fit on reload and replay.
  if (!allowIncompleteTail && (commands.reduce((n, c) => n + 1 + c.values.length, 0) > MAX_PATH_TOKENS * budget ||
      serializeInkPath(commands).length > MAX_PATH_CHARS * budget)) return undefined;
  return commands.some(c => c.command !== 'M' && c.command !== 'Z') ? commands : undefined;
}

export function parseInkPath(value: unknown, min = 0, max = 100): InkPathCommand[] | undefined {
  return parseCore(value, min, max, false);
}

// Generated plot splines and bowed segments can exceed the input budget.
// Only for renderer output, never for accepting tool data or archives.
export function parseInkCenterline(value: string) {
  return parseCore(value, -100000, 100000, false, 16);
}

/**
 * Streaming-safe SVG path parser: returns all complete drawable commands at the prefix
 * even while the model is mid-way through writing the next command or coordinate.
 */
export function parseInkPathPrefix(value: unknown, min = 0, max = 100): InkPathCommand[] | undefined {
  return parseCore(value, min, max, true);
}

export function serializeInkPath(commands: InkPathCommand[]): string {
  return commands.map(({ command, values }) => command === 'Z' ? 'Z' : `${command}${values.join(' ')}`).join(' ');
}

function sampleQuad(
  x0: number, y0: number, x1: number, y1: number, x2: number, y2: number,
  out: [number, number][], tolerance = 0.45, depth = 0
) {
  const mx = (x0 + 2 * x1 + x2) / 4;
  const my = (y0 + 2 * y1 + y2) / 4;
  const lx = (x0 + x2) / 2;
  const ly = (y0 + y2) / 2;
  if (depth >= 7 || Math.hypot(mx - lx, my - ly) <= tolerance) {
    out.push([x2, y2]);
    return;
  }
  const ax = (x0 + x1) / 2, ay = (y0 + y1) / 2;
  const bx = (x1 + x2) / 2, by = (y1 + y2) / 2;
  const cx = (ax + bx) / 2, cy = (ay + by) / 2;
  sampleQuad(x0, y0, ax, ay, cx, cy, out, tolerance, depth + 1);
  sampleQuad(cx, cy, bx, by, x2, y2, out, tolerance, depth + 1);
}

function sampleCubic(
  x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number,
  out: [number, number][], tolerance = 0.45, depth = 0
) {
  const dx = x3 - x0, dy = y3 - y0;
  const len = Math.hypot(dx, dy);
  const d1 = len > 1e-6 ? Math.abs((x1 - x0) * dy - (y1 - y0) * dx) / len : Math.hypot(x1 - x0, y1 - y0);
  const d2 = len > 1e-6 ? Math.abs((x2 - x0) * dy - (y2 - y0) * dx) / len : Math.hypot(x2 - x0, y2 - y0);
  if (depth >= 7 || (d1 <= tolerance && d2 <= tolerance)) {
    out.push([x3, y3]);
    return;
  }
  const x01 = (x0 + x1) / 2, y01 = (y0 + y1) / 2;
  const x12 = (x1 + x2) / 2, y12 = (y1 + y2) / 2;
  const x23 = (x2 + x3) / 2, y23 = (y2 + y3) / 2;
  const x012 = (x01 + x12) / 2, y012 = (y01 + y12) / 2;
  const x123 = (x12 + x23) / 2, y123 = (y12 + y23) / 2;
  const x0123 = (x012 + x123) / 2, y0123 = (y012 + y123) / 2;
  sampleCubic(x0, y0, x01, y01, x012, y012, x0123, y0123, out, tolerance, depth + 1);
  sampleCubic(x0123, y0123, x123, y123, x23, y23, x3, y3, out, tolerance, depth + 1);
}

export function sampleInkPath(commands: InkPathCommand[], tolerance = 0.5): [number, number][][] {
  const subpaths: [number, number][][] = [];
  let current: [number, number][] = [];
  let cx = 0, cy = 0, sx = 0, sy = 0;

  for (const { command, values } of commands) {
    if (command === 'M') {
      if (current.length) subpaths.push(current);
      cx = sx = values[0];
      cy = sy = values[1];
      current = [[cx, cy]];
    } else if (command === 'L') {
      cx = values[0];
      cy = values[1];
      current.push([cx, cy]);
    } else if (command === 'Q') {
      sampleQuad(cx, cy, values[0], values[1], values[2], values[3], current, tolerance);
      cx = values[2];
      cy = values[3];
    } else if (command === 'C') {
      sampleCubic(cx, cy, values[0], values[1], values[2], values[3], values[4], values[5], current, tolerance);
      cx = values[4];
      cy = values[5];
    } else if (command === 'Z') {
      if (current.length && (cx !== sx || cy !== sy)) current.push([sx, sy]);
      cx = sx;
      cy = sy;
    }
  }
  if (current.length) subpaths.push(current);
  return subpaths;
}

/**
 * Compute tight bounding box [minX, minY, maxX, maxY] on the actual curve
 * (using De Casteljau adaptive curve sampling rather than inflated control handles).
 */
export function inkPathBounds(commands: InkPathCommand[]): [number, number, number, number] {
  const subpaths = sampleInkPath(commands, 0.35);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const pts of subpaths) {
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (!Number.isFinite(minX)) {
    const values = commands.flatMap(command => command.values);
    const xs = values.filter((_, i) => i % 2 === 0);
    const ys = values.filter((_, i) => i % 2 === 1);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  return [rd(minX), rd(minY), rd(maxX), rd(maxY)];
}

export function mapInkPath(value: string, map: (x: number, y: number) => [number, number]): string {
  const commands = parseInkPath(value, -100000, 100000);
  if (!commands) return value;
  return commands.map(({ command, values }) => {
    const next = values.slice();
    for (let i = 0; i < next.length; i += 2) [next[i], next[i + 1]] = map(next[i], next[i + 1]);
    return command === 'Z' ? 'Z' : `${command}${next.map(rd).join(' ')}`;
  }).join(' ');
}
