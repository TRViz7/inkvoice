import { drawingSteps, type VoiceFolio } from '../../shared/voiceFolio.js';
import { boardLabel, type InkColor } from '../../shared/voiceInk.js';
import { getInkVoiceApi } from '../sdkApi.js';
import { INK_FONT_FAMILY, SKETCH_FONT_FAMILY, loadFallbackFonts, loadLetters } from './inkLetters.js';
import { DEFAULT_INK_MATERIAL, drawingMaterial, resolveInkMaterialPalette, type InkMaterial } from './inkMaterialPalette.js';
import { inkScene } from './inkScene.js';
import { compileSceneV2 } from './canvasSceneV2.js';
import { handAnchors, withMargins } from './inkEditing.js';
import type { UserInkMark } from './InkBoard.js';
import { inspectLayout } from '../../shared/inkDiagnostics.js';
import { resolveInkEdits } from '../../shared/inkGeometry.js';
import type { VoiceInkStep } from '../../shared/voiceInk.js';

function resolveColorHex(color: string, palette: ReturnType<typeof resolveInkMaterialPalette>): string {
  if (/^#[0-9a-f]{6}$/i.test(color)) return color;
  if (color in palette.colors) return palette.colors[color as InkColor];
  return palette.colors.ink;
}

async function preparedScene(page: VoiceFolio, marks: UserInkMark[], material = DEFAULT_INK_MATERIAL) {
  if (page.sceneV2) {
    const v2Text = [
      ...Object.values(page.sceneV2.frames).flatMap((f) =>
        Object.values(f.layers).flatMap((l) => l.labels.map((lbl) => lbl.text))
      ),
      ...Object.values(page.sceneV2.nodes).map((n) => `${n.label} ${n.detail ?? ''}`),
      ...Object.values(page.sceneV2.edges).map((e) => e.label ?? ''),
      ...Object.values(page.sceneV2.groups).map((g) => g.label),
      ...Object.values(page.sceneV2.plots).map((p) => `${p.fn} ${(p.fns ?? []).join(' ')}`)
    ].join('');
    await (material.sketch ? loadFallbackFonts(v2Text) : loadLetters(v2Text));
    const scene = compileSceneV2(page.sceneV2, undefined, handAnchors(marks), resolveInkMaterialPalette(material).penWeight);
    return { ...scene, ...withMargins({ x: scene.minX, y: scene.minY, w: scene.width, h: scene.height }, marks) };
  }
  const steps = drawingSteps(page);
  const allText = steps
    .map(step => [boardLabel(step), step.detail, step.fn, ...(step.fns ?? [])].filter(Boolean).join(''))
    .join('');
  await (material.sketch ? loadFallbackFonts(allText) : loadLetters(allText));
  const scene = inkScene(steps, page.ink?.overrides, handAnchors(marks), resolveInkMaterialPalette(material).penWeight, page.ink?.style);
  return {...scene,...withMargins({x:scene.minX,y:scene.minY,w:scene.width,h:scene.height},marks)};
}

function drawPaperBackgroundCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  palette: ReturnType<typeof resolveInkMaterialPalette>
) {
  ctx.fillStyle = palette.paperBg;
  ctx.fillRect(0, 0, width, height);

  if (palette.paperPattern !== 'none') {
    ctx.save();
    ctx.strokeStyle = palette.ruleColor;
    ctx.lineWidth = 1;
    const step = palette.ruleStepPx;
    ctx.beginPath();
    for (let y = step; y < height; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    if (palette.paperPattern === 'grid') {
      for (let x = step; x < width; x += step) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  if (palette.grainOpacity > 0.02) {
    // Deterministic lightweight paper grain matching screen preset
    ctx.save();
    let seed = 4099;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const specks = Math.min(2800, Math.floor((width * height) / 240));
    for (let i = 0; i < specks; i++) {
      const gx = rand() * width;
      const gy = rand() * height;
      const bright = rand() > 0.5;
      ctx.fillStyle = bright
        ? `rgba(255,255,255,${(palette.grainOpacity * 0.08).toFixed(3)})`
        : `rgba(0,0,0,${(palette.grainOpacity * 0.06).toFixed(3)})`;
      ctx.fillRect(gx, gy, 1.5, 1.5);
    }
    ctx.restore();
  }
}

/**
 * Export the whiteboard as a high-DPI PNG that matches the active screen
 * paper, grid/ruled lines, paper grain, pen weight/texture, and ink color preset.
 */
function drawInkCanvas(
  { groups, width, height, minX, minY }: Awaited<ReturnType<typeof preparedScene>>,
  material: InkMaterial,
  userMarks: UserInkMark[],
  maxSide: number
) {
  if (!width || !height || typeof Path2D === 'undefined') throw new Error('白板没有可导出的内容');
  const palette = resolveInkMaterialPalette(material);
  const scale = Math.min(2, maxSide / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(width * scale));
  canvas.height = Math.max(1, Math.ceil(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法生成白板图片');

  ctx.save();
  ctx.scale(scale, scale);
  drawPaperBackgroundCanvas(ctx, width, height, palette);
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.translate(-minX, -minY);

  for (const group of groups) {
    for (const mark of group.marks) {
      if (mark.pointer) continue;
      ctx.save();
      if (mark.halo && mark.w && mark.h) {
        ctx.fillStyle = palette.paperBg;
        ctx.fillRect(mark.x, mark.y, mark.w, mark.h);
        ctx.restore();
        continue;
      }
      ctx.translate(mark.x, mark.y);
      if (mark.slant) ctx.rotate((mark.slant * Math.PI) / 180);
      const hex = resolveColorHex(mark.color, palette);
      ctx.strokeStyle = ctx.fillStyle = hex;
      ctx.globalAlpha = mark.hachure && mark.opacity == null ? 0.26 : palette.penOpacity * (mark.opacity ?? 1);
      if (mark.path) {
        ctx.scale(mark.scale, mark.scale);
        if (mark.clip) ctx.clip(new Path2D(mark.clip));
        const path = new Path2D(mark.brush?.outline() ?? mark.path);
        const ramp = mark.brush?.pigment;
        if (ramp) {
          const gradient = ctx.createLinearGradient(ramp.x1, ramp.y1, ramp.x2, ramp.y2);
          for (const stop of ramp.stops) gradient.addColorStop(stop.offset, hex + Math.round(stop.opacity * 255).toString(16).padStart(2,'0'));
          ctx.fillStyle = gradient;
        }
        ctx.lineWidth = mark.width * palette.penWeight;
        if (mark.dash) {
          const segs = mark.dash.split(/[\s,]+/).map(Number).filter((n) => Number.isFinite(n) && n > 0);
          ctx.setLineDash(segs);
        } else {
          ctx.setLineDash([]);
        }
        if (mark.brush) ctx.fill(path);
        else if (mark.width) ctx.stroke(path);
        ctx.setLineDash([]);
        if (mark.fill) {
          ctx.globalAlpha *= mark.fillOpacity ?? 0.24;
          ctx.fill(path);
        }
      } else if (mark.text) {
        ctx.font = `${26.5 * mark.scale}px ${material.sketch ? SKETCH_FONT_FAMILY : INK_FONT_FAMILY}`;
        ctx.fillText(mark.text, 0, 23.5 * mark.scale);
      }
      ctx.restore();
    }
  }

  for (const um of userMarks) {
    ctx.save();
    ctx.fillStyle = ctx.strokeStyle = resolveColorHex(um.color ?? 'red', palette);
    ctx.globalAlpha = um.highlighter || (um.sent && !um.points) ? 0.38 : 0.92;
    const p = new Path2D(um.path);
    if (um.ribbon) ctx.fill(p);
    else {
      ctx.lineWidth = um.size ?? 2.6 * palette.penWeight;
      ctx.stroke(p);
    }
    ctx.restore();
  }
  ctx.restore();
  return { canvas, context: ctx };
}

function canvasPng(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(value => (value ? resolve(value) : reject(new Error('白板图片导出失败'))), 'image/png')
  );
}

async function reviewPng(scene: Awaited<ReturnType<typeof preparedScene>>, material: InkMaterial, marks: UserInkMark[]) {
  // Keep the vision payload below the gateway limit while retaining enough
  // resolution for the model to inspect silhouette, face, hands and lighting.
  for (const maxSide of [900, 640, 420, 240]) {
    const { canvas } = drawInkCanvas(scene, { ...material, grain: 0 }, marks, maxSide);
    const blob = await canvasPng(canvas);
    if (blob.size > 280_000) continue;
    const reader = new FileReader();
    return new Promise<string>((resolve, reject) => {
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }
}

// Never send an entire board screenshot. Render only the referenced frame and its local children.
export async function designPreview(page: VoiceFolio, steps: VoiceInkStep[], id: string, preferred = DEFAULT_INK_MATERIAL) {
  const visible = resolveInkEdits(steps).filter(s => !s.hidden);
  const frame = visible.find(s => s.id === id && s.op === 'sketch');
  if (!frame?.viewBox || typeof Path2D === 'undefined') return;
  const local = [{ ...frame, at: undefined, from: undefined, to: undefined, relativeTo: undefined, dx: undefined, dy: undefined },
    ...visible.filter(s => s.to === id && !s.side && (s.op === 'add' || (s.op === 'write' && s.at)))];
  const material = drawingMaterial(page.ink?.style, preferred);
  const scene = await preparedScene({ ...page, diagram: undefined, ink: { operation: 'replace', style: page.ink?.style, steps: local } }, [], material);
  return (await reviewPng(scene, material, []))?.split(',')[1];
}

export async function readReferenceImage(file: File) {
  if (file.size > 16 * 1024 * 1024 || !/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('Invalid image');
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    for (const side of [1440, 960, 640, 400]) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) break;
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL('image/png').split(',')[1];
      if (data && data.length <= 900_000) return data;
    }
    throw new Error('Image too large');
  } finally { bitmap.close(); }
}

export async function exportInkPng(
  page: VoiceFolio,
  material: InkMaterial = DEFAULT_INK_MATERIAL,
  userMarks: UserInkMark[] = [],
  maxSide = 1600
): Promise<File> {
  const effectiveStyle = page.sceneV2 ? (page.sceneV2.style === 'ink' ? 'free' : page.sceneV2.style) : page.ink?.style;
  material = drawingMaterial(effectiveStyle, material);
  const { canvas } = drawInkCanvas(await preparedScene(page, userMarks, material), material, userMarks, maxSide);
  const blob = await canvasPng(canvas);
  const safeName = page.title.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 80) || 'whiteboard';
  return new File([blob], `${safeName}.png`, { type: 'image/png' });
}

// Pool contrast against the paper. RMS keeps thin lines visible without making
// every isolated dark pixel read as an entire filled region.
function inkThumbnail(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
  const { width, height } = canvas;
  const columns = Math.min(width, 64, Math.max(12, Math.round(48 * width / height)));
  const rows = Math.min(height, 24, Math.max(5, Math.round(columns * height / width / 2)));
  const { data } = ctx.getImageData(0, 0, width, height);
  const paper = ctx.getImageData(0, 0, 1, 1).data;
  const ramp = ' .:+#';
  const lines: string[] = [];
  for (let row = 0; row < rows; row++) {
    const top = Math.floor(row * height / rows), bottom = Math.floor((row + 1) * height / rows);
    let line = '';
    for (let col = 0; col < columns; col++) {
      const left = Math.floor(col * width / columns), right = Math.floor((col + 1) * width / columns);
      let sum = 0;
      for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
          const i = 4 * (y * width + x);
          const contrast = (Math.abs(data[i] - paper[0]) + Math.abs(data[i + 1] - paper[1]) + Math.abs(data[i + 2] - paper[2])) / 765;
          sum += contrast * contrast;
        }
      }
      const density = Math.sqrt(sum / ((bottom - top) * (right - left)));
      line += ramp[density < 0.025 ? 0 : density < 0.10 ? 1 : density < 0.22 ? 2 : density < 0.40 ? 3 : 4];
    }
    lines.push(line);
  }
  return lines.join('\n');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Export the whiteboard as a standalone, self-contained vector SVG whose paper background,
 * grid/ruled pattern, pen thickness/opacity, and ink color preset match the live screen 100%.
 */
export async function exportInkSvg(
  page: VoiceFolio,
  material: InkMaterial = DEFAULT_INK_MATERIAL,
  userMarks: UserInkMark[] = []
): Promise<File> {
  const effectiveStyle = page.sceneV2 ? (page.sceneV2.style === 'ink' ? 'free' : page.sceneV2.style) : page.ink?.style;
  material = drawingMaterial(effectiveStyle, material);
  const { groups, width, height, minX, minY } = await preparedScene(page,userMarks,material);
  if (!width || !height) throw new Error('白板没有可导出的内容');
  const palette = resolveInkMaterialPalette(material);
  const defs: string[] = [];
  let bgOverlay = '';

  if (palette.paperPattern === 'grid') {
    const s = palette.ruleStepPx;
    defs.push(
      `<pattern id="ink-grid" width="${s}" height="${s}" patternUnits="userSpaceOnUse"><path d="M ${s} 0 L 0 0 0 ${s}" fill="none" stroke="${escapeXml(palette.ruleColor)}" stroke-width="1"/></pattern>`
    );
    bgOverlay = `<rect x="${minX}" y="${minY}" width="${width}" height="${height}" fill="url(#ink-grid)"/>`;
  } else if (palette.paperPattern === 'ruled') {
    const s = palette.ruleStepPx;
    defs.push(
      `<pattern id="ink-ruled" width="${s}" height="${s}" patternUnits="userSpaceOnUse"><path d="M 0 ${s} L ${s} ${s}" fill="none" stroke="${escapeXml(palette.ruleColor)}" stroke-width="1"/></pattern>`
    );
    bgOverlay = `<rect x="${minX}" y="${minY}" width="${width}" height="${height}" fill="url(#ink-ruled)"/>`;
  }

  const elements: string[] = [];
  for (const group of groups) {
    const inner: string[] = [];
    for (const mark of group.marks) {
      if (mark.pointer) continue;
      if (mark.halo && mark.w && mark.h) {
        inner.push(`<rect x="${mark.x}" y="${mark.y}" width="${mark.w}" height="${mark.h}" rx="4" fill="${palette.paperBg}"/>`);
        continue;
      }
      const hex = resolveColorHex(mark.color, palette);
      const opacity = mark.hachure && mark.opacity == null ? 0.26 : palette.penOpacity * (mark.opacity ?? 1);
      const tf = mark.slant
        ? `translate(${mark.x} ${mark.y}) rotate(${mark.slant}) scale(${mark.scale})`
        : `translate(${mark.x} ${mark.y}) scale(${mark.scale})`;
      if (mark.path) {
        const sw = mark.brush ? 0 : Number((mark.width * palette.penWeight).toFixed(3));
        const clipId = `ink-clip-${defs.length}`;
        if (mark.clip) defs.push(`<clipPath id="${clipId}"><path d="${escapeXml(mark.clip)}"/></clipPath>`);
        const clip = mark.clip ? ` clip-path="url(#${clipId})"` : '';
        let fill = mark.brush || mark.fill ? hex : 'none';
        const ramp = mark.brush?.pigment;
        if (ramp) {
          const id = `pigment-${defs.length}`;
          const stops = ramp.stops.map(({offset, opacity}) => `<stop offset="${offset}" stop-color="${hex}" stop-opacity="${opacity}"/>`).join('');
          defs.push(`<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${ramp.x1}" y1="${ramp.y1}" x2="${ramp.x2}" y2="${ramp.y2}">${stops}</linearGradient>`);
          fill = `url(#${id})`;
        }
        const dashAttr = mark.dash ? ` stroke-dasharray="${escapeXml(mark.dash)}"` : '';
        inner.push(
          `<path d="${escapeXml(mark.brush?.outline() ?? mark.path)}"${clip} fill="${fill}" fill-opacity="${mark.fillOpacity ?? 1}" stroke="${hex}" stroke-width="${sw}"${dashAttr} stroke-linecap="round" stroke-linejoin="round" opacity="${opacity}" transform="${tf}"/>`
        );
      } else if (mark.text) {
        const textTf = mark.slant ? `translate(${mark.x} ${mark.y}) rotate(${mark.slant})` : `translate(${mark.x} ${mark.y})`;
        inner.push(
          `<text x="0" y="${Number((23.5 * mark.scale).toFixed(2))}" font-size="${Number((26.5 * mark.scale).toFixed(2))}" font-family="${escapeXml(material.sketch ? SKETCH_FONT_FAMILY : INK_FONT_FAMILY)}" fill="${hex}" opacity="${opacity}" transform="${textTf}">${escapeXml(mark.text)}</text>`
        );
      }
    }
    if (inner.length) {
      elements.push(`<g data-object-id="${escapeXml(group.objectId)}">${inner.join('')}</g>`);
    }
  }

  if (userMarks.length) {
    const marksXml = userMarks
      .map(um => {
        const op = um.highlighter || (um.sent && !um.points) ? 0.38 : 0.92;
        const color = resolveColorHex(um.color ?? 'red', palette);
        return um.ribbon
          ? `<path d="${escapeXml(um.path)}" fill="${color}" opacity="${op}"/>`
          : `<path d="${escapeXml(um.path)}" fill="none" stroke="${color}" stroke-width="${um.size ?? Number((2.6 * palette.penWeight).toFixed(2))}" stroke-linecap="round" stroke-linejoin="round" opacity="${op}"/>`;
      })
      .join('');
    elements.push(`<g data-layer="user-marks">${marksXml}</g>`);
  }

  const svg = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(width)}" height="${Math.ceil(height)}" viewBox="${minX} ${minY} ${width} ${height}" data-paper="${material.paper}" data-pen="${material.pen}" data-color="${material.color}">`,
    defs.length ? `<defs>${defs.join('')}</defs>` : '',
    `<rect x="${minX}" y="${minY}" width="${width}" height="${height}" fill="${palette.paperBg}"/>`,
    bgOverlay,
    ...elements,
    `</svg>`
  ].filter(Boolean).join('\n');

  const safeName = page.title.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 80) || 'whiteboard';
  return new File([svg], `${safeName}.svg`, { type: 'image/svg+xml;charset=utf-8' });
}

// Use hand bounds for placement without sending the user's stroke paths in the review raster.
export async function reviewInk(callId: string, page: VoiceFolio, material = DEFAULT_INK_MATERIAL, marks: UserInkMark[] = []) {
  const effectiveStyle = page.sceneV2 ? (page.sceneV2.style === 'ink' ? 'free' : page.sceneV2.style) : page.ink?.style;
  material = drawingMaterial(effectiveStyle, material);
  let issues:string[]=[];
  let snapshot:string|undefined;
  let thumbnail: string | undefined;
  try {
    const scene = await preparedScene(page, marks.filter(m => m.points), material);
    const { groups, resolved, anchors } = scene;
    const shafts=new Map<string,string>();
    for(const g of groups) {
      const path=g.marks.find(m=>m.key.endsWith(':shaft:0'))?.path;
      if(path) shafts.set(g.objectId,path);
    }
    issues=inspectLayout(resolved,anchors,shafts).slice(0,8);
    const hand = handAnchors(marks);
    for (const step of resolved) {
      if (issues.length >= 8) break;
      if (!step.to || !hand.has(step.to) || step.hidden || step.op !== 'sketch') continue;
      const box = anchors.get(step.id);
      if (box) issues.push(`${step.id} world box [x,y,w,h] = [${[box.x,box.y,box.w,box.h].map(Math.round)}]. Compare with hand reference ${step.to} in context, omitted from image.`);
    }
    if(!issues.length && !resolved.some(s=>s.op==='sketch'||s.op==='plot'||s.op==='add')) return;
    if (resolved.some(step => step.viewBox)) {
      const { canvas: clean, context } = drawInkCanvas(scene, { ...material, paper: 'white', grain: 0 }, [], 480);
      thumbnail = inkThumbnail(clean, context);
    }
    snapshot = await reviewPng(scene, material, []);
  } catch { /* Review is optional, drawing and speech continue. */ }
  finally { void getInkVoiceApi().sendInkReview(callId, snapshot, issues, thumbnail).catch(() => {}); }
}
