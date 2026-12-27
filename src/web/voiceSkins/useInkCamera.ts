import { useLayoutEffect, useRef } from 'react';
import type { Bounds } from './inkScene.js';

type Point = { x: number; y: number };
type Camera = Point & { zoom: number; mode: 'follow' | 'manual' | 'fit' | 'detail' | 'selection'; detail?: Bounds };
export type InkView = { camera?: Camera };

function gesture(points: Map<number, Point>) {
  const [a, b] = points.values();
  if (!b) return { ...a, distance: 1 };
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
}

// Store the world point at the centre, independent of the size of the portal.
export function useInkCamera(
  view: InkView,
  drawing: boolean,
  hasPaper: boolean,
  streaming: boolean,
  annotate = false,
  composed = false,
  narrating = false,
  pan = false
) {
  const speechOverride = useRef(false);
  useLayoutEffect(() => { if (!narrating) speechOverride.current = false; }, [narrating]);
  const speaking = useRef(narrating);
  speaking.current = narrating;
  const live = useRef(streaming);
  live.current = streaming;
  const annotating = useRef(annotate);
  annotating.current = annotate;
  const panning = useRef(pan);
  panning.current = pan;
  const viewport = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const background = useRef<HTMLDivElement>(null);
  const brushCursor = useRef<HTMLDivElement>(null);
  const textInput = useRef<HTMLTextAreaElement>(null);
  const percent = useRef<HTMLElement>(null);
  const controls = useRef<{
    zoom: (factor: number) => void;
    fit: (smooth?: boolean) => void;
    focusFrame: (bounds: Bounds) => void;
    focusSelection: (bounds: Bounds) => void;
    follow: () => void;
    pullBack: () => void;
    reveal: (target?: Bounds) => void;
    spotlight: (target?: Bounds) => void;
    freeze: () => void;
    screenToWorld: (clientX: number, clientY: number) => Point | null;
  } | null>(null);

  useLayoutEffect(() => {
    const el = viewport.current!, plane = world.current!, sheet = background.current!;
    const paper = plane.querySelector<HTMLElement>('.ink-paper');
    const dock = el.closest('.ink-layout')?.querySelector<HTMLElement>('.ink-air');
    const tools = el.parentElement?.querySelector<HTMLElement>('.ink-drawing-tools');
    const zoomDock = el.parentElement?.querySelector<HTMLElement>('.ink-hud-right');
    const points = new Map<number, Point>();
    let w = 0, h = 0;
    let available = 0, centerOffset = 0;
    let initialized = !!view.camera && (!drawing || plane.offsetWidth > 0 || view.camera.mode === 'manual');
    let target: Bounds | undefined;
    let beforeSpeech: Camera | undefined;
    let inputRaf: number | undefined;
    let lastZoom: number | undefined;

    // Critically-damped spring state for smooth camera motion without per-pixel jitter.
    let springRaf = 0;
    let springLast = 0;
    let goal: Camera | null = null;
    let vx = 0, vy = 0, vz = 0;

    function cancelSpring() {
      if (springRaf) {
        cancelAnimationFrame(springRaf);
        springRaf = 0;
      }
      goal = null;
      vx = vy = vz = 0;
    }

    function render(camera: Camera) {
      if (inputRaf !== undefined) {
        cancelAnimationFrame(inputRaf);
        inputRaf = undefined;
      }
      view.camera = camera;
      const { x, y, zoom } = camera;
      const dx = w / 2 - x * zoom, dy = h / 2 - y * zoom;
      plane.style.transform = `translate(${dx}px,${dy}px) scale(${zoom})`;
      // Keep changing CSS variables off the ancestor of every SVG stroke.
      sheet.style.setProperty('--sheet-origin', `${dx}px ${dy}px`);
      if (zoom === lastZoom) return;
      lastZoom = zoom;
      brushCursor.current?.style.setProperty('--ink-zoom', String(zoom));
      textInput.current?.style.setProperty('--ink-zoom', String(zoom));
      const grid = 22 * zoom / 2 ** Math.floor(Math.log2(zoom));
      sheet.style.setProperty('--sheet-unit', `${grid}px`);
      sheet.style.setProperty('--sheet-texture', `${Math.min(500, Math.max(50, 146 * zoom))}px`);
      const label = `${Math.round(zoom * 100)}%`;
      if (percent.current && percent.current.textContent !== label) percent.current.textContent = label;
    }

    function stepSpring(now: number) {
      springRaf = 0;
      const c = view.camera;
      if (!goal || !c) {
        goal = null;
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - springLast) / 1000));
      springLast = now;
      // Critically-damped spring (omega = 10.5 rad/s -> ~260ms smooth settle, zero overshoot).
      const omega = 10.5;
      const exp = Math.exp(-omega * dt);
      const stepAxis = (pos: number, vel: number, dest: number): [number, number] => {
        const diff = pos - dest;
        const temp = (vel + omega * diff) * dt;
        const nextVel = (vel - omega * temp) * exp;
        const nextPos = dest + (diff + temp) * exp;
        return [nextPos, nextVel];
      };
      const [nx, nvx] = stepAxis(c.x, vx, goal.x);
      const [ny, nvy] = stepAxis(c.y, vy, goal.y);
      const [nz, nvz] = stepAxis(c.zoom, vz, goal.zoom);
      vx = nvx; vy = nvy; vz = nvz;
      const settled =
        Math.abs(nx - goal.x) < 0.25 &&
        Math.abs(ny - goal.y) < 0.25 &&
        Math.abs(nz - goal.zoom) < 0.0015 &&
        Math.hypot(vx, vy) < 1.2;
      if (settled) {
        const finalCam = goal;
        goal = null;
        vx = vy = vz = 0;
        render(finalCam);
        return;
      }
      render({ ...goal, x: nx, y: ny, zoom: nz });
      springRaf = requestAnimationFrame(stepSpring);
    }

    function animateTo(nextCam: Camera, immediate = false) {
      const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (immediate || reduced || !view.camera || !w || !h) {
        cancelSpring();
        render(nextCam);
        return;
      }
      goal = nextCam;
      if (!springRaf) {
        springLast = performance.now();
        springRaf = requestAnimationFrame(stepSpring);
      }
    }

    function computeFrame(mode: 'fit' | 'follow'): Camera {
      const area = mode === 'fit' ? visibleArea(true) : { height: available, offset: centerOffset };
      const origin = Number(plane.dataset.minX ?? 0), top = Number(plane.dataset.minY ?? 0);
      const left = paper?.offsetLeft ?? origin;
      const width = Math.max(1, plane.offsetWidth + origin - left);
      const height = Math.max(1, plane.offsetHeight, (paper?.offsetHeight ?? 0) - top);
      const all = mode === 'fit' || composed;
      const zoom = all
        ? Math.min(1.25, Math.max(w - 36, 1) / width, area.height / height)
        : drawing
          ? Math.min(1.12, Math.max(w - 24, 1) / Math.min(560, Math.max(340, width)))
          : 1;
      const x = !all && drawing && width * zoom > w ? origin + Math.min(275, plane.offsetWidth / 2) : left + width / 2;
      const y = top + (all ? height / 2 : Math.min(height / 2, area.height / (2 * zoom))) - area.offset / zoom;
      return { x, y, zoom, mode };
    }

    function frame(mode: 'fit' | 'follow', smooth = false) {
      beforeSpeech = undefined;
      animateTo(computeFrame(mode), !smooth);
    }

    function focusFrame(b: Bounds) {
      beforeSpeech = undefined;
      const zoom = Math.min(1.25, Math.max(1, w - 48) / Math.max(1, b.w), available / Math.max(1, b.h));
      animateTo({ x: b.x + b.w / 2, y: b.y + b.h / 2 - centerOffset / zoom, zoom, mode: 'detail', detail: b }, true);
    }

    function selectionCamera(b: Bounds): Camera {
      const { height, offset } = visibleArea(true);
      // Include the 6-unit selection outline on each edge, with a screen-space gutter.
      const zoom = Math.min(2.25, Math.max(1, w - 48) / (b.w + 12), height / (b.h + 12));
      return { x: b.x + b.w / 2, y: b.y + b.h / 2 - offset / zoom, zoom, mode: 'selection', detail: b };
    }

    function pullBack() {
      const c = view.camera;
      if (beforeSpeech || !c || c.mode !== 'follow' || !drawing || !w || !h) return;
      const fitCam = computeFrame('fit');
      // Only pull back gently when the finished drawing overflows the active follow viewport.
      if (fitCam.zoom < c.zoom * 0.96 || Math.hypot(fitCam.x - c.x, fitCam.y - c.y) * c.zoom > Math.min(w, h) * 0.22) {
        animateTo({ ...fitCam, mode: 'follow' }, false);
      }
    }

    function reveal(next?: Bounds) {
      target = next;
      if (beforeSpeech) return;
      const c = goal ?? view.camera;
      if (!next || !c || c.mode !== 'follow' || !w || !h) return;
      if (composed) {
        frame('follow', true);
        return;
      }
      // Frame the semantic object with generous breathing room so pen strokes inside it never shake the sheet.
      let nextZoom = c.zoom;
      if (next.w > 20 || next.h > 20) {
        const neededZoom = Math.min(
          c.zoom,
          Math.max(0.48, Math.min((w - 84) / Math.max(next.w, 1), available / Math.max(next.h, 1)))
        );
        if (neededZoom < c.zoom * 0.94) nextZoom = neededZoom;
      }
      const marginX = Math.min(w * 0.2, 64) / nextZoom;
      const marginY = Math.min(available * 0.1, 26) / nextZoom;
      const shift = (center: number, size: number, start: number, span: number, margin: number) => {
        const radius = Math.max(0, size / (2 * nextZoom) - margin);
        if (span > 2 * radius) return start + span / 2;
        return Math.max(start + span - radius, Math.min(center, start + radius));
      };
      const x = shift(c.x, w, next.x, next.w, marginX);
      const y = shift(c.y + centerOffset / nextZoom, available, next.y, next.h, marginY) - centerOffset / nextZoom;
      if (Math.abs(x - c.x) > 1.5 || Math.abs(y - c.y) > 1.5 || Math.abs(nextZoom - c.zoom) > 0.005) {
        animateTo({ x, y, zoom: nextZoom, mode: 'follow' }, false);
      }
    }

    function visibleArea(includeSelection = false) {
      const box = el.getBoundingClientRect();
      // The extra rows on phones are temporary; opening them must not reframe the drawing.
      const topRow = tools?.querySelector<HTMLElement>('.ink-tool-more');
      const toolBottom = topRow?.offsetHeight
        ? topRow.getBoundingClientRect().bottom + 4
        : tools?.offsetHeight
          ? tools.getBoundingClientRect().bottom
          : undefined;
      const panelNode = includeSelection ? el.parentElement?.querySelector<HTMLElement>('.ink-editing.has-selection') : null;
      const panelBottom = panelNode?.offsetHeight ? panelNode.getBoundingClientRect().bottom : undefined;
      const hasTopHud = panelBottom != null || toolBottom != null;
      const insetTop = hasTopHud ? (panelBottom ?? toolBottom!) - box.top + 12 : 16;
      const insetBottom = Math.max(
        0,
        ...[dock, zoomDock].map(node => (node && node.offsetHeight > 0 ? box.bottom - node.getBoundingClientRect().top : 0))
      ) + 12;
      const height = Math.max(panelBottom == null ? h * 0.32 : Math.min(48, h), h - insetTop - insetBottom);
      return { height, offset: Math.min(h - height, insetTop) + height / 2 - h / 2 };
    }

    function resize() {
      const resized = w !== el.clientWidth || h !== el.clientHeight;
      w = el.clientWidth;
      h = el.clientHeight;
      if (!w || !h) return;
      const area = visibleArea();
      available = area.height;
      centerOffset = area.offset;
      const c = view.camera;
      const intended = goal ?? c;
      if (intended?.mode === 'selection' && intended.detail) {
        animateTo(selectionCamera(intended.detail), !springRaf);
      } else if (beforeSpeech && c && !resized) {
        if (!springRaf) render(c);
      } else if (resized && c?.mode === 'detail' && c.detail) {
        focusFrame(c.detail);
      } else if (!c || !initialized || c.mode === 'fit' || (resized && c.mode === 'follow' && !drawing)) {
        frame(c?.mode === 'fit' ? 'fit' : 'follow', false);
        initialized = !drawing || plane.offsetWidth > 0;
        reveal(target);
      } else if (live.current && !drawing && c.mode === 'follow') {
        animateTo({ ...c, y: Math.max(plane.offsetHeight / 2, plane.offsetHeight - (h - 32) / 2) }, false);
      } else {
        if (!springRaf) render(c);
        if (resized) reveal(target);
      }
    }

    function move(from: Point, to: Point, factor = 1) {
      const c = view.camera;
      if (!c) return;
      speechOverride.current = speaking.current;
      beforeSpeech = undefined;
      cancelSpring();
      const zoom = Math.max(Math.min(0.02, c.zoom), Math.min(6, c.zoom * factor));
      const x = c.x + (from.x - w / 2) / c.zoom - (to.x - w / 2) / zoom;
      const y = c.y + (from.y - h / 2) / c.zoom - (to.y - h / 2) / zoom;
      initialized = true;
      // Accumulate every pointer delta, including both fingers of a pinch, before painting.
      view.camera = { x, y, zoom, mode: 'manual' };
      inputRaf ??= requestAnimationFrame(() => {
        inputRaf = undefined;
        if (view.camera) render(view.camera);
      });
    }

    function local(event: MouseEvent) {
      const box = el.getBoundingClientRect();
      return { x: event.clientX - box.left, y: event.clientY - box.top };
    }

    function screenToWorld(clientX: number, clientY: number): Point | null {
      const c = view.camera;
      if (!c || !w || !h) return null;
      const box = el.getBoundingClientRect();
      const lx = clientX - box.left;
      const ly = clientY - box.top;
      return {
        x: c.x + (lx - w / 2) / c.zoom,
        y: c.y + (ly - h / 2) / c.zoom
      };
    }

    function wheel(event: WheelEvent) {
      if ((event.target as Element).closest('.ink-ref-drawer, .ink-hud-right, .ink-hud-status')) return;
      event.preventDefault();
      const p = local(event);
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? h : 1;
      const overPaper = (event.target as Element).closest('.ink-paper');
      if (!event.ctrlKey && !event.metaKey && ((!drawing && paper) || overPaper || event.deltaX)) {
        move(p, { x: p.x - event.deltaX * unit, y: p.y - event.deltaY * unit });
      } else move(p, p, Math.exp(-event.deltaY * unit * (event.ctrlKey ? 0.008 : 0.002)));
    }

    function down(event: PointerEvent) {
      if (drawing && !panning.current && event.pointerType === 'mouse' && event.button === 0) return;
      if ((event.target as Element).closest('button,a,input,select,textarea,.ink-board-overlay,.ink-ref-drawer,.ink-hud-right,.ink-hud-status')) return;
      if (!panning.current && event.button === 0 && annotating.current && points.size === 0) return;
      if (event.button !== 0 && event.button !== 1) return;
      if (points.size >= 2) return;
      if (event.pointerType === 'mouse' && event.button === 0 && (event.target as Element).closest('.ink-paper') && !event.altKey) return;
      el.setPointerCapture(event.pointerId);
      points.set(event.pointerId, local(event));
    }

    function drag(event: PointerEvent) {
      if (!points.has(event.pointerId)) return;
      const a = gesture(points);
      points.set(event.pointerId, local(event));
      const b = gesture(points);
      move(a, b, b.distance / a.distance);
    }

    function up(event: PointerEvent) {
      points.delete(event.pointerId);
    }

    function zoom(factor: number) {
      const mid = { x: w / 2, y: h / 2 };
      move(mid, mid, factor);
    }

    function focus(event: FocusEvent) {
      if (!(event.target instanceof HTMLElement) || event.target === el || !view.camera) return;
      const box = el.getBoundingClientRect(), item = event.target.getBoundingClientRect();
      if (item.top < box.top || item.bottom > box.bottom || item.left < box.left || item.right > box.right) {
        move({ x: item.left - box.left + item.width / 2, y: item.top - box.top + item.height / 2 }, { x: w / 2, y: h / 2 });
      }
    }

    function key(event: KeyboardEvent) {
      if (event.target !== el || event.ctrlKey || event.metaKey || event.altKey) return;
      const offsets: Record<string, Point> = { ArrowUp: { x: 0, y: 70 }, ArrowDown: { x: 0, y: -70 }, ArrowLeft: { x: 70, y: 0 }, ArrowRight: { x: -70, y: 0 } };
      if (event.key in offsets) move({ x: 0, y: 0 }, offsets[event.key]);
      else if (event.key === '+' || event.key === '=') zoom(1.25);
      else if (event.key === '-' || event.key === '_') zoom(0.8);
      else if (event.key === '0') frame('fit', true);
      else return;
      event.preventDefault();
    }

    controls.current = {
      reveal,
      focusFrame,
      focusSelection: bounds => {
        if (!w || !h) return;
        speechOverride.current = speaking.current;
        beforeSpeech = undefined;
        cancelSpring();
        animateTo(selectionCamera(bounds));
      },
      freeze: () => {
        speechOverride.current = speaking.current;
        beforeSpeech = undefined;
        cancelSpring();
        if (view.camera) render({ ...view.camera, mode: 'manual' });
      },
      spotlight: b => {
        const c = goal ?? view.camera;
        if (!b) {
          const original = beforeSpeech;
          beforeSpeech = undefined;
          if (original) animateTo(original.mode === 'fit' ? computeFrame('fit') : original);
          return;
        }
        if (!c || speechOverride.current || points.size || !w || !h) return;
        const zoom = Math.min(1.45, w / (b.w + 96), available / (b.h + 32));
        const x = b.x + b.w / 2, y = b.y + b.h / 2 - centerOffset / zoom;
        beforeSpeech ??= c;
        if (Math.hypot(x - c.x, y - c.y) * c.zoom < 4 && Math.abs(zoom - c.zoom) < 0.01) return;
        animateTo({ x, y, zoom, mode: 'detail', detail: b });
      },
      zoom,
      fit: (smooth = true) => frame('fit', smooth),
      follow: () => {
        speechOverride.current = false;
        frame('follow', true);
        reveal(target);
      },
      pullBack,
      screenToWorld
    };

    resize();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    observer?.observe(el);
    observer?.observe(plane);
    if (dock) observer?.observe(dock);
    if (tools) observer?.observe(tools);
    if (paper) observer?.observe(paper);
    el.addEventListener('wheel', wheel, { passive: false });
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', drag);
    el.addEventListener('lostpointercapture', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('pointerup', up);
    el.addEventListener('focusin', focus);
    el.addEventListener('keydown', key);
    return () => {
      cancelSpring();
      if (inputRaf !== undefined) cancelAnimationFrame(inputRaf);
      if (beforeSpeech) view.camera = beforeSpeech;
      observer?.disconnect();
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', drag);
      el.removeEventListener('lostpointercapture', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('focusin', focus);
      el.removeEventListener('keydown', key);
    };
  }, [view, drawing, hasPaper, composed]);

  return { viewport, world, background, brushCursor, textInput, controls, percent };
}
