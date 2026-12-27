/**
 * Unified Spatial Placement & Multi-Obstacle Connector Routing Engine.
 *
 * Guarantees consistent relative positioning across sketches, boxes, text,
 * flowcharts, and function plots — honoring explicit `left`/`right`/`above`/`below`/`beside`
 * without silently dumping "beside" elements below the anchor.
 */

export type InkBounds = { x: number; y: number; w: number; h: number };
export type PlacementSide = 'left' | 'right' | 'above' | 'below' | 'beside';

const rd = (n: number) => Number(n.toFixed(2));

export function boxesOverlap(a: InkBounds, b: InkBounds, pad = 20): boolean {
  return (
    a.x < b.x + b.w + pad &&
    a.x + a.w + pad > b.x &&
    a.y < b.y + b.h + pad &&
    a.y + a.h + pad > b.y
  );
}

/**
 * Push a candidate box strictly along its requested directional axis until clear
 * of all occupied obstacles — never dropping a horizontal placement (`left`/`right`/`beside`)
 * down below the anchor.
 */
export function resolveDirectionalCollisions(
  x: number,
  y: number,
  w: number,
  h: number,
  dir: 'left' | 'right' | 'above' | 'below',
  occupied: InkBounds[],
  pad = 22,
  stepGap = 28
): { x: number; y: number } {
  let cx = x;
  let cy = y;
  const maxPasses = Math.min(32, occupied.length + 2);
  for (let pass = 0; pass < maxPasses; pass++) {
    let moved = false;
    for (const other of occupied) {
      if (boxesOverlap({ x: cx, y: cy, w, h }, other, pad)) {
        if (dir === 'left') cx = Math.min(cx, other.x - w - stepGap);
        else if (dir === 'above') cy = Math.min(cy, other.y - h - stepGap);
        else if (dir === 'below') cy = Math.max(cy, other.y + other.h + stepGap);
        else cx = Math.max(cx, other.x + other.w + stepGap);
        moved = true;
      }
    }
    if (!moved) break;
  }
  return { x: cx, y: cy };
}

/**
 * Compute non-overlapping coordinates for a new object relative to an anchor.
 * `beside` tries `right` first, then `left` if right requires a larger displacement,
 * staying horizontally aligned with the anchor's vertical center.
 */
export function placeRelativeToAnchor(input: {
  anchor: InkBounds;
  edge?: InkBounds;
  w: number;
  h: number;
  side: PlacementSide;
  gap?: number;
  occupied: InkBounds[];
  ignoreBounds?: InkBounds;
}): { x: number; y: number; resolvedSide: 'left' | 'right' | 'above' | 'below' } {
  const { anchor, w, h, side, occupied, ignoreBounds } = input;
  const edge = input.edge ?? anchor;
  const gap = input.gap ?? 44;
  const blockers = ignoreBounds ? occupied.filter(b => b !== ignoreBounds) : occupied;

  const tryDir = (dir: 'left' | 'right' | 'above' | 'below') => {
    let x = 0;
    let y = 0;
    if (dir === 'left') {
      x = edge.x - w - gap;
      y = anchor.y + (anchor.h - h) / 2;
    } else if (dir === 'right') {
      x = edge.x + edge.w + gap;
      y = anchor.y + (anchor.h - h) / 2;
    } else if (dir === 'above') {
      x = anchor.x + (anchor.w - w) / 2;
      y = edge.y - h - gap;
    } else {
      x = anchor.x + (anchor.w - w) / 2;
      y = edge.y + edge.h + gap;
    }
    const resolved = resolveDirectionalCollisions(x, y, w, h, dir, blockers);
    const displacement = Math.hypot(resolved.x - x, resolved.y - y);
    return { ...resolved, displacement, resolvedSide: dir };
  };

  if (side === 'beside') {
    const right = tryDir('right');
    if (right.displacement < 1) return right;
    const left = tryDir('left');
    // Prefer right unless left is unobstructed and right had to jump far.
    return left.displacement < right.displacement - 40 ? left : right;
  }

  return tryDir(side);
}

// Grow a column up/down before jumping past an entire branch or UI frame.
// Only previous objects participate, so streaming a sibling cannot move its peers.
export function placeBranch(anchor: InkBounds, w: number, h: number, occupied: InkBounds[]) {
  const center = anchor.y + (anchor.h - h) / 2;
  const x = anchor.x + anchor.w + 104;
  const right = occupied.filter(b => b.x < x + w + 24 && b.x + b.w + 24 > x);
  if (!right.some(b => boxesOverlap({x, y: center, w, h}, b, 24))) return {x, y: center};
  const above = resolveDirectionalCollisions(x, center, w, h, 'above', right, 24, 42);
  const below = resolveDirectionalCollisions(x, center, w, h, 'below', right, 24, 42);
  const nearest = below.y - center <= center - above.y ? below : above;
  if (Math.abs(nearest.y - center) < 340) return nearest;
  // A large sketch may block the whole column. Check the other sides locally.
  const alternatives = (['below', 'above', 'left', 'right'] as const).map(side =>
    placeRelativeToAnchor({anchor, w, h, occupied, side, gap: 96}));
  const distance = (p: {x: number; y: number}) => Math.hypot(p.x + (w - anchor.w) / 2 - anchor.x, p.y - center);
  return [nearest, ...alternatives].sort((a,b) => distance(a) - distance(b))[0];
}

type Point = [number, number];
type Segment = [Point, Point];

export type MapLink = {a: InkBounds; b: InkBounds; explicit: boolean; draw: (route: RoutedArrow) => void};

function boxContains(outer: InkBounds, inner: InkBounds): boolean {
  return (
    inner.x >= outer.x - 1 &&
    inner.y >= outer.y - 1 &&
    inner.x + inner.w <= outer.x + outer.w + 1 &&
    inner.y + inner.h <= outer.y + outer.h + 1
  );
}

function isDirectCorridorBlocked(a: InkBounds, b: InkBounds, horizontal: boolean, objects: InkBounds[]): boolean {
  const ax = a.x + a.w / 2, ay = a.y + a.h / 2;
  const bx = b.x + b.w / 2, by = b.y + b.h / 2;
  const minX = Math.min(ax, bx), maxX = Math.max(ax, bx);
  const minY = Math.min(ay, by), maxY = Math.max(ay, by);
  return objects.some(o => {
    if (o === a || o === b || boxContains(o, a) || boxContains(o, b)) return false;
    if (horizontal) {
      return o.x < maxX - 8 && o.x + o.w > minX + 8 && o.y < maxY + 9 && o.y + o.h > minY - 9;
    }
    return o.y < maxY - 8 && o.y + o.h > minY + 8 && o.x < maxX + 9 && o.x + o.w > minX - 9;
  });
}

// Allocate both incoming and outgoing attachments by the opposite node's
// final position. Arrival order is unrelated to their order after a drag.
export function drawMapLinks(links: MapLink[], objects: InkBounds[]) {
  const ports = new Map<InkBounds, {side: string; position: number; set: (offset: number) => void}[]>();
  function attach(a: InkBounds, b: InkBounds, set: (offset: number) => void) {
    const dx = b.x - a.x + (b.w - a.w) / 2, dy = b.y - a.y + (b.h - a.h) / 2;
    const horizontal = Math.abs(dx) > (a.w + b.w) / 2 + 24;
    const blocked = isDirectCorridorBlocked(a, b, horizontal, objects);
    const side = blocked
      ? (horizontal ? 'perimeter-v' : 'perimeter-h')
      : horizontal ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'top' : 'bottom');
    const position = blocked ? (horizontal ? dx : dy) : (horizontal ? dy : dx);
    const list = ports.get(a) ?? [];
    list.push({side, position, set});
    ports.set(a,list);
  }
  const edges = links.map(link => {
    const edge = {...link, start: 0, end: 0};
    attach(link.a, link.b, offset => { edge.start = offset; });
    attach(link.b, link.a, offset => { edge.end = offset; });
    return edge;
  });
  for (const list of ports.values()) {
    for (const side of new Set(list.map(p => p.side))) {
      const face = list.filter(p => p.side === side).sort((a,b) => a.position - b.position);
      if (face.length > 1) face.forEach((p,i) => p.set((i / (face.length - 1) - 0.5) * 0.64));
    }
  }
  const route = mapConnectorRouter(objects);
  edges.sort((a,b) => Number(a.explicit) - Number(b.explicit));
  for (const edge of edges) edge.draw(route(edge.a,edge.b,edge.start,edge.end));
}

function crosses([a,b]: Segment, [c,d]: Segment) {
  const vertical = a[0] === b[0];
  const axis = vertical ? 1 : 0, other = 1 - axis;
  const between = (v: number, x: number, y: number) => v >= Math.min(x,y) && v <= Math.max(x,y);
  if (vertical !== (c[0] === d[0])) return between(c[axis],a[axis],b[axis]) && between(a[other],c[other],d[other]);
  return Math.abs(a[other] - c[other]) < 5 &&
    Math.min(Math.max(a[axis],b[axis]),Math.max(c[axis],d[axis])) - Math.max(Math.min(a[axis],b[axis]),Math.min(c[axis],d[axis])) > 8;
}

// Orthogonal paths with rounded elbows. A short direct path wins unless it
// would run through a node, cross a prior edge or share a long stretch of it.
export function mapConnectorRouter(objects: InkBounds[]) {
  const traces: Segment[] = [];
  return (a: InkBounds, b: InkBounds, portA: number, portB: number): RoutedArrow => {
    const ax = a.x + a.w / 2, ay = a.y + a.h / 2, bx = b.x + b.w / 2, by = b.y + b.h / 2;
    const sx = Math.sign(bx - ax) || 1, sy = Math.sign(by - ay) || 1;
    const horizontalGap = Math.abs(bx - ax) - (a.w + b.w) / 2;
    const verticalGap = Math.abs(by - ay) - (a.h + b.h) / 2;
    const x1 = ax + sx * (a.w / 2 + 8), x2 = bx - sx * (b.w / 2 + 8);
    const y1 = ay + sy * (a.h / 2 + 8), y2 = by - sy * (b.h / 2 + 8);
    const px = ax + a.w * portA, qx = bx + b.w * portB;
    const py = ay + a.h * portA, qy = by + b.h * portB;
    const area = {
      x: Math.min(a.x,b.x), y: Math.min(a.y,b.y), w: Math.max(a.x+a.w,b.x+b.w)-Math.min(a.x,b.x),
      h: Math.max(a.y+a.h,b.y+b.h)-Math.min(a.y,b.y)
    };
    const blocks = objects.filter(
      o => o !== a && o !== b && !boxContains(o, a) && !boxContains(o, b) && boxesOverlap(o, area, 100)
    );
    let best: Point[] = [], score = Infinity;
    const consider = (path: Point[], penalty = 0) => {
      const points = path.filter(([x,y],i) => !i || x !== path[i-1][0] || y !== path[i-1][1]);
      if (points.length < 2) return;
      let cost = penalty + (points.length - 2) * 14;
      for (let i=1; i<points.length; i++) {
        const p = points[i-1], q = points[i];
        const minX = Math.min(p[0],q[0]), minY = Math.min(p[1],q[1]);
        const maxX = Math.max(p[0],q[0]), maxY = Math.max(p[1],q[1]);
        cost += maxX - minX + maxY - minY;
        if (cost >= score) return;
        for (const o of blocks) {
          if (minX < o.x + o.w + 9 && maxX > o.x - 9 && minY < o.y + o.h + 9 && maxY > o.y - 9) cost += 100000;
        }
        const line: Segment = [p,q];
        for (const other of traces) if (crosses(line,other)) cost += 420;
      }
      if (cost < score) { best = points; score = cost; }
    };
    if (horizontalGap > 24) {
      if (py === qy) consider([[x1,py],[x2,qy]]);
      else for (const t of [0.5, 0.28, 0.72]) {
        const lane = x1 + (x2 - x1) * t;
        consider([[x1,py],[lane,py],[lane,qy],[x2,qy]]);
      }
    }
    if (verticalGap > 24) {
      const lane = (y1+y2)/2;
      consider(px === qx ? [[px,y1],[qx,y2]] : [[px,y1],[px,lane],[qx,lane],[qx,y2]], horizontalGap > 24 ? 110 : 0);
    }
    if (horizontalGap > 24 && verticalGap > 24) {
      consider([[x1,py],[qx,py],[qx,y2]], 72);
      consider([[px,y1],[px,qy],[x2,qy]], 72);
    }
    if (score > Math.abs(ax-bx) + Math.abs(ay-by) + 120 || horizontalGap <= 24 && verticalGap <= 24) {
      for (const sign of [-1,1]) {
        const edge = (v: number, u: number) => sign < 0 ? Math.min(v,u) : Math.max(v,u);
        const top = ay + sign*(a.h/2+8), end = by + sign*(b.h/2+8);
        const left = ax + sign*(a.w/2+8), last = bx + sign*(b.w/2+8);
        let outerY = edge(top,end), outerX = edge(left,last);
        for (const o of blocks) {
          if (o.x < Math.max(px,qx) && o.x+o.w > Math.min(px,qx)) outerY = edge(outerY, o.y + (sign > 0 ? o.h : 0));
          if (o.y < Math.max(py,qy) && o.y+o.h > Math.min(py,qy)) outerX = edge(outerX, o.x + (sign > 0 ? o.w : 0));
        }
        for (const gap of [34,62]) {
          const y = outerY + sign*gap, x = outerX + sign*gap;
          if (horizontalGap > 0) consider([[px,top],[px,y],[qx,y],[qx,end]]);
          if (verticalGap > 0) consider([[left,py],[x,py],[x,qy],[last,qy]]);
        }
      }
    }
    if (!best.length) return routeArrowBetween({a,b,occupied:objects,portOffsetA:portA,portOffsetB:portB});
    const start = best[0], end = best[best.length-1], before = best[best.length-2];
    let svgPath = `M${rd(start[0])} ${rd(start[1])}`;
    let mid: Point = start, longest = 0, across = true;
    for (let i=1; i<best.length; i++) {
      const p = best[i-1], q = best[i], next = best[i+1];
      traces.push([p,q]);
      const length = Math.hypot(q[0]-p[0],q[1]-p[1]);
      if (length > longest) {
        longest = length;
        mid = [(p[0]+q[0])/2,(p[1]+q[1])/2];
        across = p[1] === q[1];
      }
      if (!next) { svgPath += ` L${rd(q[0])} ${rd(q[1])}`; break; }
      const r = Math.min(12, length/2, Math.hypot(next[0]-q[0],next[1]-q[1])/2);
      const near = (v: Point) => `${rd(q[0]+Math.sign(v[0]-q[0])*r)} ${rd(q[1]+Math.sign(v[1]-q[1])*r)}`;
      svgPath += ` L${near(p)} Q${rd(q[0])} ${rd(q[1])} ${near(next)}`;
    }
    // For symmetric 4-point horizontal S-bends (`[x1,py]->[lane,py]->[lane,qy]->[x2,qy]`),
    // anchor the edge label at the center jog so it never hugs/clips box `a`'s border.
    if (
      best.length === 4 &&
      best[0][1] === best[1][1] &&
      best[1][0] === best[2][0] &&
      best[2][1] === best[3][1] &&
      longest < Math.abs(end[0] - start[0]) * 0.6
    ) {
      mid = [best[1][0], (best[1][1] + best[2][1]) / 2];
      across = true;
    }
    const xs = best.map(p=>p[0]), ys = best.map(p=>p[1]);
    return {svgPath, start, end, mid, across, endDir:[end[0]-before[0],end[1]-before[1]], bounds:{
      x:Math.min(...xs)-10,y:Math.min(...ys)-10,w:Math.max(...xs)-Math.min(...xs)+20,h:Math.max(...ys)-Math.min(...ys)+20
    }};
  };
}

/**
 * Sample a segment and check whether it intersects any obstacle box.
 */
export function segmentHitsBox(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  b: InkBounds,
  pad = 8
): boolean {
  const minX = b.x - pad, maxX = b.x + b.w + pad;
  const minY = b.y - pad, maxY = b.y + b.h + pad;
  // Fast AABB reject
  if (Math.max(x1, x2) < minX || Math.min(x1, x2) > maxX || Math.max(y1, y2) < minY || Math.min(y1, y2) > maxY) {
    return false;
  }
  const steps = Math.max(8, Math.min(24, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 28)));
  for (let k = 1; k < steps; k++) {
    const t = k / steps;
    const px = x1 + (x2 - x1) * t;
    const py = y1 + (y2 - y1) * t;
    if (px >= minX && px <= maxX && py >= minY && py <= maxY) return true;
  }
  return false;
}

function quadHitsAny(
  x1: number, y1: number, cx: number, cy: number, x2: number, y2: number,
  obstacles: InkBounds[], pad = 8
): boolean {
  for (let k = 1; k < 16; k++) {
    const t = k / 16;
    const u = 1 - t;
    const px = u * u * x1 + 2 * u * t * cx + t * t * x2;
    const py = u * u * y1 + 2 * u * t * cy + t * t * y2;
    for (const b of obstacles) {
      if (px >= b.x - pad && px <= b.x + b.w + pad && py >= b.y - pad && py <= b.y + b.h + pad) {
        return true;
      }
    }
  }
  return false;
}

export interface RoutedArrow {
  svgPath: string;
  start: [number, number];
  end: [number, number];
  mid: [number, number];
  endDir: [number, number];
  across: boolean;
  bounds: InkBounds;
}

/**
 * Route an arrow smoothly between two anchor boxes while avoiding ALL intervening
 * obstacle boxes and distributing multiple connections on the same face.
 */
export function routeArrowBetween(input: {
  a: InkBounds;
  b: InkBounds;
  occupied: InkBounds[];
  portOffsetA?: number; // normalized [-0.32, +0.32] along edge
  portOffsetB?: number;
}): RoutedArrow {
  const { a, b, occupied, portOffsetA = 0, portOffsetB = 0 } = input;
  const ax = a.x + a.w / 2, ay = a.y + a.h / 2;
  const bx = b.x + b.w / 2, by = b.y + b.h / 2;
  const down = Math.sign(by - ay) || 1;
  const right = Math.sign(bx - ax) || 1;
  const across = Math.abs(bx - ax) > Math.max(24, (a.w + b.w) * 0.42);

  const x = across
    ? ax + right * (a.w / 2 + 8)
    : ax + Math.max(-a.w * 0.34, Math.min(a.w * 0.34, portOffsetA * a.w));
  const y = across
    ? ay + Math.max(-a.h * 0.34, Math.min(a.h * 0.34, portOffsetA * a.h))
    : ay + down * (a.h / 2 + 9);
  const tx = across
    ? bx - right * (b.w / 2 + 8)
    : bx + Math.max(-b.w * 0.34, Math.min(b.w * 0.34, portOffsetB * b.w));
  const ty = across
    ? by + Math.max(-b.h * 0.34, Math.min(b.h * 0.34, portOffsetB * b.h))
    : by - down * (b.h / 2 + 9);

  const mx = (x + tx) / 2;
  const my = (y + ty) / 2;
  const obstacles = occupied.filter(obs => obs !== a && obs !== b);
  const blockers = obstacles.filter(obs => segmentHitsBox(x, y, tx, ty, obs, 8));

  let minAx = Math.min(x, tx) - 10;
  let maxAx = Math.max(x, tx) + 10;
  let minAy = Math.min(y, ty) - 10;
  let maxAy = Math.max(y, ty) + 10;
  let svgPath = '';
  let endDirX = tx - x;
  let endDirY = ty - y;
  let labelMidX = mx;
  let labelMidY = my;

  if (blockers.length > 0) {
    // Compute combined envelope of ALL blocking boxes so curve clears every obstacle.
    let blockMinX = Infinity, blockMinY = Infinity, blockMaxX = -Infinity, blockMaxY = -Infinity;
    for (const blk of blockers) {
      blockMinX = Math.min(blockMinX, blk.x);
      blockMinY = Math.min(blockMinY, blk.y);
      blockMaxX = Math.max(blockMaxX, blk.x + blk.w);
      blockMaxY = Math.max(blockMaxY, blk.y + blk.h);
    }

    if (across) {
      const candidates = [
        blockMinY - 40,
        blockMaxY + 40,
        blockMinY - 76,
        blockMaxY + 76
      ].sort((u, v) => Math.abs(u - my) - Math.abs(v - my));

      // Account for quadratic Bézier midpoint peaking at (y + ty)/4 + ctrlY/2 -> ctrlY = 2*peak - my
      let chosenCtrlY = 2 * candidates[0] - my;
      for (const peakY of candidates) {
        const ctrlY = 2 * peakY - my;
        if (!quadHitsAny(x, y, mx, ctrlY, tx, ty, obstacles, 6)) {
          chosenCtrlY = ctrlY;
          break;
        }
      }
      const actualMidY = 0.25 * y + 0.5 * chosenCtrlY + 0.25 * ty;
      minAy = Math.min(minAy, actualMidY - 12);
      maxAy = Math.max(maxAy, actualMidY + 12);
      svgPath = `M${rd(x)} ${rd(y)} Q${rd(mx)} ${rd(chosenCtrlY)} ${rd(tx)} ${rd(ty)}`;
      endDirX = tx - mx;
      endDirY = ty - chosenCtrlY;
      labelMidX = mx;
      labelMidY = actualMidY;
    } else {
      const candidates = [
        blockMaxX + 40,
        blockMinX - 40,
        blockMaxX + 76,
        blockMinX - 76
      ].sort((u, v) => Math.abs(u - mx) - Math.abs(v - mx));

      let chosenCtrlX = 2 * candidates[0] - mx;
      for (const peakX of candidates) {
        const ctrlX = 2 * peakX - mx;
        if (!quadHitsAny(x, y, ctrlX, my, tx, ty, obstacles, 6)) {
          chosenCtrlX = ctrlX;
          break;
        }
      }
      const actualMidX = 0.25 * x + 0.5 * chosenCtrlX + 0.25 * tx;
      minAx = Math.min(minAx, actualMidX - 12);
      maxAx = Math.max(maxAx, actualMidX + 12);
      svgPath = `M${rd(x)} ${rd(y)} Q${rd(chosenCtrlX)} ${rd(my)} ${rd(tx)} ${rd(ty)}`;
      endDirX = tx - chosenCtrlX;
      endDirY = ty - my;
      labelMidX = actualMidX;
      labelMidY = my;
    }
  } else if (across) {
    const gentleArch = Math.abs(ty - y) < 12 ? -5 : 0;
    svgPath = `M${rd(x)} ${rd(y)} C${rd(mx)} ${rd(y + gentleArch)} ${rd(mx)} ${rd(ty + gentleArch * 0.4)} ${rd(tx)} ${rd(ty)}`;
    endDirX = tx - mx;
    endDirY = ty - (ty + gentleArch * 0.4);
    labelMidX = mx;
    labelMidY = my + gentleArch * 0.6;
  } else {
    svgPath = `M${rd(x)} ${rd(y)} C${rd(x - 2)} ${rd(my)} ${rd(tx + 2)} ${rd(my)} ${rd(tx)} ${rd(ty)}`;
    endDirX = -2;
    endDirY = ty - my;
  }

  return {
    svgPath,
    start: [x, y],
    end: [tx, ty],
    mid: [labelMidX, labelMidY],
    endDir: [endDirX, endDirY],
    across,
    bounds: {
      x: minAx,
      y: minAy,
      w: Math.max(12, maxAx - minAx),
      h: Math.max(12, maxAy - minAy)
    }
  };
}
