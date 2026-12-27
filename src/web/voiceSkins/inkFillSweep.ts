import { inkPathBounds, parseInkPath, sampleInkPath, serializeInkPath, type InkPathCommand } from '../../shared/inkPath.js';

type Point = [number, number];

export function inkFillSweep(path: string, scale: number) {
  const commands = parseInkPath(path, -100000, 100000);
  if (!commands) return;
  const bounds = inkPathBounds(commands);
  const [left, top, right, bottom] = bounds;
  if (right <= left || bottom <= top) return;

  let contours: InkPathCommand[][] = [];
  for (const command of commands) {
    if (command.command === 'M') contours.push([]);
    contours.at(-1)?.push(command);
  }
  if (contours.length > 24) contours = [commands];

  const passes = contours.flatMap(contour => {
    const samples = sampleInkPath(contour, 0.6 / scale).flat();
    if (samples.length < 3) return [];
    const [startX, startY] = samples[0];
    const [endX, endY] = samples.reduce((far, point) =>
      Math.hypot(point[0] - startX, point[1] - startY) > Math.hypot(far[0] - startX, far[1] - startY) ? point : far);
    const dx = endX - startX, dy = endY - startY;
    const distance = Math.hypot(dx, dy);
    if (!distance) return [];
    const ux = dx / distance, uy = dy / distance;
    const along = (x: number, y: number) => (x - startX) * ux + (y - startY) * uy;
    const across = (x: number, y: number) => (y - startY) * ux - (x - startX) * uy;
    let min = Infinity, max = -Infinity, low = Infinity, high = -Infinity;
    for (const { values } of contour) {
      for (let i = 0; i < values.length; i += 2) {
        const u = along(values[i], values[i+1]), v = across(values[i], values[i+1]);
        min = Math.min(min, u); max = Math.max(max, u);
        low = Math.min(low, v); high = Math.max(high, v);
      }
    }
    const worldLength = (max - min) * scale;
    const duration = Math.min(0.95, 0.13 + 0.0024 * worldLength);
    const bend = Math.min((high - low) * 0.22, (max - min) * 0.12);
    const point = (u: number, v: number): Point => [startX + u * ux - v * uy, startY + u * uy + v * ux];
    const svgPoint = (u: number, v: number) => point(u, v).map(n => n.toFixed(3)).join(' ');
    function at(progress: number) {
      const front = min - bend + (max - min + bend + 0.02) * progress;
      const middle = (low + high) / 2;
      const edge = `M${svgPoint(min-bend-1, low-1)} L${svgPoint(front, low-1)} Q${svgPoint(front+bend, middle)} ${svgPoint(front, high+1)} L${svgPoint(min-bend-1, high+1)} Z`;
      let near = Infinity, far = -Infinity;
      const u = Math.max(min, Math.min(max, front));
      for (let i = 0; i < samples.length; i++) {
        const a = samples[i], b = samples[(i+1) % samples.length];
        const aU = along(...a), bU = along(...b);
        if ((aU <= u && u < bU) || (bU <= u && u < aU)) {
          const v = across(...a) + (across(...b) - across(...a)) * (u-aU) / (bU-aU);
          near = Math.min(near, v); far = Math.max(far, v);
        }
      }
      return { edge, tip: point(u, near <= far ? (near+far)/2 : middle) };
    }
    return [{ path: serializeInkPath(contour), duration, at, complete: at(1).edge }];
  });
  if (!passes.length) return;
  const duration = passes.reduce((total, pass) => total + pass.duration, 0);
  function at(progress: number) {
    let elapsed = progress * duration;
    for (const [index, pass] of passes.entries()) {
      if (elapsed <= pass.duration || index === passes.length - 1) {
        const t = Math.max(0, Math.min(1, elapsed / pass.duration));
        return { index, ...pass.at(t * t * (3 - 2 * t)) };
      }
      elapsed -= pass.duration;
    }
    const last = passes.length - 1;
    return { index: last, ...passes[last].at(1) };
  }
  return { bounds, passes, duration, at };
}

export type InkFillSweep = NonNullable<ReturnType<typeof inkFillSweep>>;
