import type { InkColor, VoiceInk } from '../../shared/voiceInk.js';

export const INK_PAPERS = {
  humanist: ['人文科技纸', 'Humanistic Stone'],
  plain: ['纯白', 'White'],
  white: ['素描白纸', 'Drawing paper'],
  grid: ['米色方格', 'Ivory grid'],
  ruled: ['横线稿纸', 'Ruled paper'],
  board: ['深色黑板', 'Blackboard']
} as const;

export const INK_PENS = {
  hb: ['HB 铅笔', 'HB pencil'],
  soft: ['2B 铅笔', '2B pencil'],
  fountain: ['钢笔', 'Fountain pen'],
  chalk: ['粉笔', 'Chalk'],
  marker: ['马克笔', 'Marker']
} as const;

export const INK_COLOR_MODES = {
  humanist: ['人文墨彩', 'Humanist Palette'],
  auto: ['自然', 'Natural'],
  blue: ['靛蓝', 'Indigo'],
  green: ['黛青', 'Teal'],
  brown: ['深褐', 'Sepia']
} as const;

export type InkMaterial = {
  custom?: boolean;
  sketch?: boolean;
  wash?: boolean;
  paper: keyof typeof INK_PAPERS;
  pen: keyof typeof INK_PENS;
  color: keyof typeof INK_COLOR_MODES;
  pressure: number;
  grain: number;
};

export const INK_PRESETS: { name: readonly [string, string]; value: InkMaterial }[] = [
  { name: ['人文科技', 'Humanistic Tech'], value: { paper: 'humanist', pen: 'fountain', color: 'humanist', pressure: 1, grain: 14 } },
  { name: ['手绘白板', 'Excalidraw'], value: { paper: 'plain', pen: 'fountain', color: 'auto', pressure: 1, grain: 8 } },
  { name: ['素描手稿', 'Sketchbook'], value: { paper: 'white', pen: 'hb', color: 'auto', pressure: 0.95, grain: 48 } },
  { name: ['工程方格', 'Engineering'], value: { paper: 'grid', pen: 'fountain', color: 'auto', pressure: 1, grain: 18 } },
  { name: ['课堂笔记', 'Lecture'], value: { paper: 'ruled', pen: 'fountain', color: 'blue', pressure: 1, grain: 16 } },
  { name: ['黑板讲解', 'Chalkboard'], value: { paper: 'board', pen: 'chalk', color: 'auto', pressure: 1.15, grain: 58 } }
];

export const DEFAULT_INK_MATERIAL: InkMaterial = INK_PRESETS[0].value;
export const SKETCH_MATERIAL: InkMaterial = { sketch: true, paper: 'plain', pen: 'hb', color: 'auto', pressure: 1, grain: 0 };
const WASH_MATERIAL: InkMaterial = { wash: true, paper: 'white', pen: 'fountain', color: 'auto', pressure: 1, grain: 0 };

export function drawingMaterial(style: VoiceInk['style'], preferred: InkMaterial) {
  if (preferred.custom) return { ...preferred, sketch: style === 'sketch', wash: style === 'wash' };
  return style === 'wash' ? WASH_MATERIAL : style === 'sketch' ? SKETCH_MATERIAL : preferred;
}

export interface ResolvedInkPalette {
  paperBg: string;
  ruleColor: string;
  paperPattern: 'none' | 'grid' | 'ruled';
  ruleStepPx: number;
  grainOpacity: number;
  penWeight: number;
  penOpacity: number;
  penTexture: 'none' | 'graphite' | 'chalk' | 'marker';
  isDark: boolean;
  colors: Record<InkColor, string>;
}

const PEN_WIDTH_MULTIPLIER: Record<InkMaterial['pen'], number> = {
  hb: 1,
  soft: 1.24,
  fountain: 0.83,
  chalk: 1.32,
  marker: 1.53
};

const PEN_OPACITY: Record<InkMaterial['pen'], number> = {
  hb: 0.92,
  soft: 0.96,
  fountain: 1,
  chalk: 0.94,
  marker: 0.88
};

// Theme is a display preference. Exports and saved materials keep their original paper.
export function resolveInkMaterialPalette(material: InkMaterial = DEFAULT_INK_MATERIAL, dark = false): ResolvedInkPalette {
  if (material.wash && !material.custom) {
    return { paperBg: dark ? '#141414' : '#faf9f3', ruleColor: 'transparent', paperPattern: 'none', ruleStepPx: 22,
      grainOpacity: 0, penWeight: 1, penOpacity: 1, penTexture: 'none', isDark: dark,
      colors: dark ? { ink: '#ececec', blue: '#425b65', green: '#526c58', amber: '#987749', red: '#ad4133', muted: '#9e9e9e' }
        : { ink: '#182622', blue: '#425b65', green: '#526c58', amber: '#987749', red: '#ad4133', muted: '#788680' } };
  }
  if (material.sketch && !material.custom) {
    const ink = dark ? '#ececec' : '#363636';
    return { paperBg: dark ? '#141414' : '#fafafa', ruleColor: 'transparent', paperPattern: 'none', ruleStepPx: 22,
      grainOpacity: 0, penWeight: 1, penOpacity: 0.94, penTexture: 'none', isDark: dark,
      colors: { ink, blue: ink, green: ink, amber: ink, red: ink, muted: ink } };
  }
  const isDark = dark || material.paper === 'board';
  const paperBg = dark
    ? { humanist: '#171a1e', plain: '#141414', white: '#161616', grid: '#151515', ruled: '#151515', board: '#1a1a1a' }[material.paper]
    : { humanist: '#f4f2ec', plain: '#ffffff', white: '#fbfaf7', grid: '#f8f5ec', ruled: '#fcfaf2', board: '#1a1a1a' }[material.paper];

  const ruleColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(113, 148, 158, 0.19)';
  const paperPattern: ResolvedInkPalette['paperPattern'] =
    material.paper === 'grid'
      ? 'grid'
      : material.paper === 'ruled'
        ? 'ruled'
        : 'none';
  const ruleStepPx = material.paper === 'ruled' ? 36.3 : 22;

  const useHumanistColors = material.color === 'humanist' || (material.paper === 'humanist' && material.color === 'auto');
  const baseInk = isDark
    ? (useHumanistColors ? '#ece7de' : '#f0f0f0')
    : useHumanistColors
      ? '#1d2731'
      : material.pen === 'soft'
        ? '#212529'
        : '#1e1e1e';
  // Keep drawn chromatic colors true in dark mode; only black/ink flips to light for contrast.
  const baseBlue = useHumanistColors ? (isDark ? '#63a4c9' : '#235b7c') : '#1971c2';
  const baseTeal = '#0c8599';
  const baseBrown = '#8a5a36';
  const baseRed = useHumanistColors ? (isDark ? '#e06863' : '#b83b3b') : '#e03131';
  const baseGreen = useHumanistColors ? (isDark ? '#55a890' : '#2a6f5e') : '#2b8a3e';
  const baseAmber = useHumanistColors ? (isDark ? '#e38454' : '#c65d2e') : '#d97706';
  const baseMuted = useHumanistColors ? (isDark ? '#9aa2aa' : '#6d767f') : (isDark ? '#9e9e9e' : '#6c757d');

  const override =
    material.color === 'blue'
      ? '#1971c2'
      : material.color === 'green'
        ? baseTeal
        : material.color === 'brown'
          ? baseBrown
          : null;

  const penTexture: ResolvedInkPalette['penTexture'] =
    material.pen === 'chalk'
      ? 'chalk'
      : material.pen === 'hb' || material.pen === 'soft'
        ? 'graphite'
        : material.pen === 'marker'
          ? 'marker'
          : 'none';

  return {
    paperBg,
    ruleColor,
    paperPattern,
    ruleStepPx,
    grainOpacity: Math.max(0, Math.min(1, material.grain / 100)),
    penWeight: Number((material.pressure * PEN_WIDTH_MULTIPLIER[material.pen]).toFixed(3)),
    penOpacity: PEN_OPACITY[material.pen],
    penTexture,
    isDark,
    colors: {
      ink: override ?? baseInk,
      blue: override ?? baseBlue,
      red: baseRed,
      green: baseGreen,
      amber: baseAmber,
      muted: baseMuted
    }
  };
}

export function hexLuminance(hex: string): number | null {
  if (!/^#[\da-f]{6}$/i.test(hex)) return null;
  const rgb = Number.parseInt(hex.slice(1), 16);
  const r = rgb >> 16, g = (rgb >> 8) & 255, b = rgb & 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// In dark mode, keep all chromatic colors and filled shapes completely true to their authored hex.
// Only invert achromatic dark/black lines (directly on dark paper) to neutral white/light-grey
// so black line drawings stay legible without washing out colors or inverting painted illustrations.
export function screenPigment(
  hex: string,
  isDark: boolean,
  options?: { fill?: boolean; preserveDarkInk?: boolean }
) {
  if (!isDark || options?.fill || options?.preserveDarkInk || !/^#[\da-f]{6}$/i.test(hex)) return hex;
  const rgb = Number.parseInt(hex.slice(1), 16);
  const r = rgb >> 16, g = (rgb >> 8) & 255, b = rgb & 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  // Preserve every chromatic color (red, blue, green, orange, teal, brown, etc.) untouched.
  if (chroma > 24 || luma >= 96) return hex;
  const v = Math.round(Math.min(242, Math.max(190, 244 - luma * 0.55)));
  return `rgb(${v}, ${v}, ${v})`;
}
