import { createContext, useContext, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { InkChoice } from './InkChoice.js';
import {
  DEFAULT_INK_MATERIAL,
  INK_COLOR_MODES,
  INK_PAPERS,
  INK_PENS,
  INK_PRESETS,
  resolveInkMaterialPalette,
  type InkMaterial
} from './inkMaterialPalette.js';

export type { InkMaterial };
export { DEFAULT_INK_MATERIAL, resolveInkMaterialPalette };

const storageKey = 'inkvoice:ink-material:v2';
export const InkMaterialContext = createContext({ material: DEFAULT_INK_MATERIAL, dark: false });

export function readStoredInkMaterial(): InkMaterial {
  try {
    const v = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (
      v &&
      Object.hasOwn(INK_PAPERS, v.paper) &&
      Object.hasOwn(INK_PENS, v.pen) &&
      Object.hasOwn(INK_COLOR_MODES, v.color) &&
      Number.isFinite(v.pressure) && v.pressure >= 0.6 && v.pressure <= 1.8 &&
      Number.isFinite(v.grain) && v.grain >= 0 && v.grain <= 100
    ) {
      return v;
    }
  } catch { /* Use the default paper. */ }
  return DEFAULT_INK_MATERIAL;
}

export function useInkMaterial() {
  const [material, set] = useState<InkMaterial>(readStoredInkMaterial);
  useEffect(() => {
    const sync = () => set(readStoredInkMaterial());
    window.addEventListener('inkvoice-preferences-changed', sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('inkvoice-preferences-changed', sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return {
    material,
    change(value: InkMaterial) {
      set(value);
      try { localStorage.setItem(storageKey, JSON.stringify(value)); } catch { /* Session only. */ }
    }
  };
}

// Small stable procedural tiles: pan with the sheet and mask the ink, never regenerate per frame.
let tiles: string[] | undefined;
export function inkGrainTiles(): string[] {
  if (tiles) return tiles;
  if (typeof document === 'undefined' || typeof CanvasRenderingContext2D === 'undefined') return [];
  const tile = document.createElement('canvas');
  tile.width = tile.height = 192;
  const ctx = tile.getContext('2d');
  if (!ctx) return [];
  let seed = 4099;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  tiles = [0, 1, 2].map(layer => {
    const pixels = ctx.createImageData(192, 192);
    for (let i = 0; i < pixels.data.length; i += 4) {
      const n = random();
      pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = n > 0.5 ? 255 : 0;
      pixels.data[i + 3] = !layer ? Math.abs(n - 0.5) * 37 : layer === 1 ? 255 - 150 * n ** 3 : 255 - 240 * n ** 2;
    }
    ctx.putImageData(pixels, 0, 0);
    return `url(${tile.toDataURL()})`;
  });
  return tiles;
}

export function useSurface(v: InkMaterial) {
  const { dark } = useContext(InkMaterialContext);
  return useMemo(() => {
    const [paper, graphite, chalk] = inkGrainTiles();
    const palette = resolveInkMaterialPalette(v, dark);
    const mask = palette.penTexture === 'chalk' ? chalk : palette.penTexture === 'graphite' ? graphite : undefined;
    const surface = {
      'data-paper': v.paper,
      'data-dark-paper': palette.isDark || undefined,
      'data-pen': v.pen,
      'data-color': v.color,
      style: {
        '--paper': palette.paperBg,
        '--rule': palette.ruleColor,
        '--paper-grain': paper ?? 'none',
        '--grain': palette.grainOpacity,
        '--ink-mask': mask ?? 'none',
        '--weight': palette.penWeight,
        '--pen-opacity': palette.penOpacity,
        '--ink-color-resolved': palette.colors.ink,
        '--pen-blue-resolved': palette.colors.blue,
        '--pen-red-resolved': palette.colors.red,
        '--pen-green-resolved': palette.colors.green,
        '--pen-amber-resolved': palette.colors.amber,
        '--pen-muted-resolved': palette.colors.muted
      } as CSSProperties
    };
    return { palette, surface };
  }, [v, dark]);
}

export function InkMaterials({ zh, material, change }: ReturnType<typeof useInkMaterial> & { zh: boolean }) {
  const i = zh ? 0 : 1;
  const preset = INK_PRESETS.findIndex(p => Object.entries(p.value).every(([k, v]) => material[k as keyof InkMaterial] === v));
  const labels = { paper: ['纸张', 'Paper'], pen: ['笔触', 'Pen'], color: ['笔色', 'Ink'] };
  return (
    <div className="ink-pref-body ink-materials">
      <div {...useSurface(material).surface} className="ink-sample ink-stock" aria-hidden="true">
        <svg viewBox="0 0 260 90" width="260" height="90">
          <path className="pen-blue is-hachure" d="M22 26 L36 16 L52 16 L22 40 L22 54 L68 16 L84 16 L26 65 L42 65 L100 16 L116 16 L58 65 L74 65 L126 20 L126 34 L90 65 L106 65 L126 48" />
          <path className="pen-ink" d="M21 17 Q74 15 127 17 L126 65 Q73 67 21 65 Z" />
          <text x="40" y="49" fontSize="24" className="pen-ink ink-hand-text" stroke="none" fill="currentColor">{zh ? '手绘板书' : 'Excalidraw'}</text>
          <path className="pen-red" d="M134 41 Q164 35 191 41 M183 35 L192 41 L183 47 M221 15 C195 14 191 67 220 68 C248 69 250 15 217 17" />
        </svg>
      </div>
      <InkChoice label={zh ? '预设' : 'Preset'} value={String(preset)} fallback={zh ? '自定义' : 'Custom'}
        options={INK_PRESETS.map((p, n) => ({ value: String(n), label: p.name[i] }))}
        change={value => change(INK_PRESETS[Number(value)].value)} />
      {(['paper', 'pen', 'color'] as const).map(key => (
        <InkChoice key={key} label={labels[key][i]} value={material[key]}
          options={Object.entries(({ paper: INK_PAPERS, pen: INK_PENS, color: INK_COLOR_MODES })[key]).map(([value, names]) => ({ value, label: names[i] }))}
          change={value => change({ ...material, [key]: value })} />
      ))}
      <label>{zh ? '笔压' : 'Pressure'} · {material.pressure.toFixed(1)}
        <input type="range" min="0.6" max="1.8" step="0.1" value={material.pressure} onChange={e => change({ ...material, pressure: +e.target.value })} />
      </label>
      <label>{zh ? '纸纹' : 'Grain'} · {material.grain}%
        <input type="range" min="0" max="100" value={material.grain} onChange={e => change({ ...material, grain: +e.target.value })} />
      </label>
    </div>
  );
}
