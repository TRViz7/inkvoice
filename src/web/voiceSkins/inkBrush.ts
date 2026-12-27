import { parseInkCenterline, parseInkPath, sampleInkPath } from '../../shared/inkPath.js';

type Point = { x: number; y: number };
const round = (n: number) => Number(n.toFixed(3));

// Monotone cubic Hermite interpolation keeps the tip inside the authored pressure range.
function pressureAt(profile: number[], fraction: number) {
  const x = fraction * (profile.length - 1);
  const i = Math.min(Math.floor(x), profile.length - 2);
  const t = x - i;
  const a = profile[i], b = profile[i + 1];
  const slope = (l: number, r: number) => l * r <= 0 ? 0 : 2 * l * r / (l + r);
  const left = i ? slope(a - profile[i - 1], b - a) : b - a;
  const right = i + 2 < profile.length ? slope(b - a, profile[i + 2] - b) : b - a;
  return a + (b - a) * t * t * (3 - 2 * t) + t * (1 - t) * ((1 - t) * left - t * right);
}

// Resample once per mark. The nib and the two edges always advance along the
// centerline, even when an outline doubles back across an earlier section.
export function pressureBrush(path: string, width: number, profile?: number[], unitsPerWorld = 0.25, pencil = false, wash = false) {
  const commands = pencil ? parseInkCenterline(path) : parseInkPath(path, -100000, 100000);
  if (!commands || commands.slice(1).some(c => c.command === 'M')) return;
  if (wash && !profile && !commands.some(c => c.command === 'Z')) {
    profile = width > 5 * unitsPerWorld ? [0.09, 0.88, 1, 0.67, 0.24, 0.015] : [0.29, 0.95, 0.77, 0.58, 0.04];
  }
  if (!pencil && !profile && (commands.some(c => c.command === 'Z') || !commands.some(c => c.command === 'Q' || c.command === 'C'))) return;
  if (profile && profile.length < 2) return;
  const [points] = sampleInkPath(commands, 0.14 * unitsPerWorld);
  if (!points || points.length < 2) return;
  const distances = [0];
  for (let i = 1; i < points.length; i++) {
    distances.push(distances[i - 1] + Math.hypot(points[i][0] - points[i-1][0], points[i][1] - points[i-1][1]));
  }
  const length = distances[distances.length - 1];
  if (!length || (!pencil && !profile && (length < 18 * unitsPerWorld || Math.hypot(
    points.at(-1)![0] - points[0][0], points.at(-1)![1] - points[0][1]
  ) < 1.5 * unitsPerWorld))) return;
  const count = Math.min(384, Math.max(32, Math.ceil(length / (1.5 * unitsPerWorld))));
  const closed = (pencil || wash || commands.at(-1)?.command === 'Z') && Math.hypot(points.at(-1)![0]-points[0][0], points.at(-1)![1]-points[0][1]) < 0.01 * unitsPerWorld;
  const phase = (length / unitsPerWorld * 0.037) % (2 * Math.PI);
  const centers: Point[] = [];
  for (let i = 0, j = 1; i <= count; i++) {
    const s = length * i / count;
    while (j < points.length - 1 && distances[j] < s) j++;
    const t = (s - distances[j-1]) / (distances[j] - distances[j-1] || 1);
    const [x,y] = points[j-1];
    centers.push({ x: x + (points[j][0]-x)*t, y: y + (points[j][1]-y)*t });
  }
  function getPointAtLength(s: number) {
    const u = Math.min(1, Math.max(0, s / length)) * count;
    const i = Math.min(count - 1, Math.floor(u));
    const p = centers[i], q = centers[i+1];
    return { x: p.x + (q.x - p.x) * (u-i), y: p.y + (q.y - p.y) * (u-i) };
  }
  function naturalPressure(t: number) {
    const s = length * t;
    const window = Math.min(length * 0.1, 8 * unitsPerWorld);
    const a = getPointAtLength(s - window), p = getPointAtLength(s), b = getPointAtLength(s + window);
    const ux = p.x - a.x, uy = p.y - a.y, vx = b.x - p.x, vy = b.y - p.y;
    const turn = Math.hypot(ux, uy) && Math.hypot(vx, vy) ? Math.abs(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)) : 0;
    if (pencil) {
      const cycle = 2 * Math.PI * t;
      const load = 0.86 + 0.18 * Math.sin(cycle + phase) + 0.09 * Math.sin(2 * cycle - phase);
      const contact = closed ? 1 : pressureAt([0.28, 1.04, 1.12, 0.94, 1, 0.15], t);
      const authored = profile ? pressureAt(profile, t) : 1;
      const seam = closed ? Math.min(1, 12 * (1 - t)) : 1;
      return (load * contact + Math.min(0.19, turn * 0.16)) * (0.32 + 0.68 * (authored * seam + (profile?.[0] ?? 1) * (1 - seam)));
    }
    const ramp = (x: number) => { const u = Math.min(1, x); return u * u * (3 - 2 * u); };
    const tip = Math.min(length * 0.24, 18 * unitsPerWorld);
    return (0.78 + Math.min(0.22, turn * 0.32)) * (0.4 + 0.6 * ramp(s / tip)) * (0.24 + 0.76 * ramp((length - s) / tip));
  }
  // Ink follows a change of load over a short distance, independent of playback speed.
  const loads = wash && profile ? new Float32Array(count + 1) : undefined;
  if (loads && profile) {
    const response = 1 - Math.exp(-length / count / Math.min(2.5 * unitsPerWorld, length * 0.035));
    loads[0] = profile[0];
    for (let i = 1; i <= count; i++) {
      const t = i / count;
      const target = pressureAt(profile, t);
      const blend = Math.max(0, (t - 0.9) * 10);
      const load = loads[i-1] + response * (target - loads[i-1]);
      loads[i] = load + blend * ((closed ? loads[0] : target) - load);
    }
  }
  function loadAt(t: number) {
    const f = t * count, i = Math.min(count - 1, Math.floor(f));
    return loads ? loads[i] + (loads[i+1] - loads[i]) * (f - i) : 0;
  }
  function edge(i: number, p: Point, t: number) {
    const a = centers[closed && !i ? count-1 : Math.max(0, i-1)], b = centers[closed && i === count ? 1 : Math.min(count, i+1)];
    const dx = b.x-a.x, dy = b.y-a.y;
    const r = width * (loads ? loadAt(t) : profile && !pencil ? pressureAt(profile, t) : naturalPressure(t)) / 2;
    const k = r / (Math.hypot(dx,dy) || 1);
    return {
      left: `${round(p.x - dy*k)} ${round(p.y + dx*k)}`,
      right: `${round(p.x + dy*k)} ${round(p.y - dx*k)}`,
      cap: r > 0.001 ? `A${round(r)} ${round(r)} 0 0 0` : 'L'
    };
  }
  const edges = centers.map((p, i) => edge(i, p, i/count));
  const left = edges.map(e => e.left), right = edges.map(e => e.right).reverse();
  function outline(fraction = 1) {
    if (fraction <= 0) return '';
    const t = Math.min(1, fraction);
    const end = Math.ceil(count * t);
    const tip = t === 1 ? edges[count] : edge(end, getPointAtLength(length*t), t);
    return `M${left.slice(0,end).join(' L')} L${tip.left} ${tip.cap} ${tip.right} L${right.slice(count+1-end).join(' L')} ${edges[0].cap} ${left[0]} Z`;
  }
  const complete = outline();
  // A single pigment ramp is safe only when the stroke does not double back.
  const start = centers[0], end = centers[count];
  const dx = end.x - start.x, dy = end.y - start.y;
  const directional = loads && length > 8 * unitsPerWorld && Math.hypot(dx, dy) > 0.7 * length &&
    centers.every((p, i) => !i || (p.x - centers[i-1].x) * dx + (p.y - centers[i-1].y) * dy >= 0);
  const pigment = directional ? {
    x1: start.x, y1: start.y, x2: end.x, y2: end.y,
    stops: Array.from({length: 7}, (_, i) => {
      const t = i / 6, p = getPointAtLength(t * length);
      const offset = round(Math.min(1, Math.max(0, ((p.x-start.x)*dx + (p.y-start.y)*dy)/(dx*dx+dy*dy))));
      const density = (2.15 + 1.35 * loadAt(t)) * (1 - 0.58 * t ** 1.6);
      return {offset, opacity: round(1 - Math.exp(-density))};
    })
  } : undefined;
  return { pigment, load: loads ? loadAt : undefined, getTotalLength: () => length, getPointAtLength, outline: (progress = 1) => progress >= 1 ? complete : outline(progress) };
}

export type InkBrush = NonNullable<ReturnType<typeof pressureBrush>>;
