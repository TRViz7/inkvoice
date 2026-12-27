let fontStylesheetInjected = false;

function inkAssetUrl(relPath: string): string {
  const clean = relPath.replace(/^\//, '');
  const base = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL;
  if (typeof document !== 'undefined' && base === './') {
    return new URL(clean, document.baseURI).toString();
  }
  const prefix = base && base.endsWith('/') ? base : '/';
  return `${prefix}${clean}`;
}

export async function loadFallbackFonts(text: string) {
  if (typeof document === 'undefined') return;
  if (!fontStylesheetInjected && !document.querySelector('link[data-ink-fonts="1"]')) {
    fontStylesheetInjected = true;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = inkAssetUrl('ink-fonts/fonts.css');
    link.dataset.inkFonts = '1';
    document.head.appendChild(link);
  }
  const fontSet = (document as Document & { fonts?: { load?: (font: string, sample?: string) => Promise<unknown> } }).fonts;
  if (!fontSet?.load) return;
  const uniqueSample = [...new Set(Array.from(text))].join('');
  try {
    await Promise.race([
      Promise.all([
        fontSet.load('26px "Excalifont"'),
        uniqueSample ? fontSet.load('26px "Xiaolai SC"', uniqueSample) : Promise.resolve()
      ]),
      new Promise<void>(resolve => setTimeout(resolve, 450))
    ]);
  } catch { /* Missing local fallback fonts never block stroke rendering. */ }
}

export const INK_FONT_FAMILY = '"Excalifont", "Xiaolai SC", "Virgil", "Kaiti SC", cursive';
export const SKETCH_FONT_FAMILY = '"Xiaolai SC", "Kaiti SC", cursive';

/**
 * Single-line multi-stroke handwritten glyph paths in a 16 x 24 em box.
 * Each `M` begins a separate natural pen stroke so the nib traces every letter,
 * digit, math operator, Greek symbol, superscript, subscript, and punctuation mark stroke-by-stroke.
 */
const letters: Record<string, string> = {
  // Uppercase Latin
  A: 'M0 23L8 1L16 23 M3 15L13 14',
  B: 'M2 1L1 23 M2 1C18 -2 20 11 3 11C21 9 20 25 1 23',
  C: 'M16 5C11 -6 -3 4 2 19Q7 28 16 19',
  D: 'M2 1L2 23 M2 1C20 -1 21 24 2 23',
  E: 'M16 1L2 2L1 23L15 22 M2 12L13 11',
  F: 'M16 1L2 2L1 23 M2 12L13 11',
  G: 'M16 5C6 -8 -5 14 4 22Q16 27 15 13L9 13',
  H: 'M2 1L1 23 M15 1L14 23 M2 12L15 11',
  I: 'M3 2L14 1 M9 2L8 22 M2 23L14 22',
  J: 'M4 2L16 1 M13 2L12 18Q8 29 1 18',
  K: 'M2 1L1 23 M16 1L2 13L15 23',
  L: 'M2 1L1 23L15 22',
  M: 'M1 23L2 1L8 17L15 1L16 23',
  N: 'M1 23L2 1L15 23L16 1',
  O: 'M10 1C-2 -1 -2 23 7 23C18 24 19 0 9 1',
  P: 'M2 1L1 23 M2 1C21 -1 19 15 2 13',
  Q: 'M10 1C-2 -1 -2 23 7 23C18 24 19 0 9 1 M10 16L17 25',
  R: 'M2 1L1 23 M2 1C21 -1 19 15 2 13L16 23',
  S: 'M15 4C5 -5 -5 7 9 12C23 17 11 29 1 20',
  T: 'M1 2L16 1 M9 2L8 23',
  U: 'M2 1L1 16C1 26 15 26 15 16L16 1',
  V: 'M1 1L8 23L16 1',
  W: 'M0 1L3 23L9 9L14 23L17 1',
  X: 'M1 1L16 23 M16 1L1 23',
  Y: 'M1 1L8 13L16 1 M8 13L7 23',
  Z: 'M1 2L16 1L1 23L16 22',

  // Lowercase Latin
  a: 'M14 12C9 2 -2 18 3 22Q8 26 14 12L14 23',
  b: 'M3 0L1 23Q6 5 13 10C21 18 9 26 2 22',
  c: 'M15 12C6 0 -8 30 15 21',
  d: 'M14 12C5 1 -6 27 7 23L14 16 M16 0L14 23',
  e: 'M2 16Q19 16 13 10C4 3 -7 29 15 21',
  f: 'M5 24Q4 -3 15 2 M0 10L14 9',
  g: 'M15 12C6 0 -6 26 7 22L15 14 M15 9Q16 38 2 28',
  h: 'M3 0L1 23Q13 -3 15 23',
  i: 'M8 10L7 23 M9 3L9 4',
  j: 'M10 10Q11 34 2 28 M11 3L11 4',
  k: 'M3 0L1 23 M15 8L3 17L15 23',
  l: 'M9 0L7 23',
  m: 'M1 9L1 23Q6 -3 8 22Q15 -3 16 23',
  n: 'M2 9L1 23Q14 -5 15 23',
  o: 'M10 9C0 7 -3 23 7 23C16 24 19 8 9 9',
  p: 'M2 9L1 30 M2 16C11 -2 25 23 3 22',
  q: 'M15 12C4 0 -4 26 7 23L14 16 M15 9L14 30',
  r: 'M3 9L2 23Q4 7 15 10',
  s: 'M14 10C6 4 -3 14 9 16C22 19 9 27 2 21',
  t: 'M8 3Q3 29 15 21 M1 10L14 9',
  u: 'M2 9Q-1 37 14 14 M15 9L14 23',
  v: 'M1 9L7 23L16 9',
  w: 'M0 9L4 23L8 13L13 23L17 9',
  x: 'M2 8Q10 15 15 23 M16 7Q10 14 1 23',
  y: 'M1 8Q6 29 15 8 M15 8C13 26 7 34 0 28',
  z: 'M2 9L15 9L1 23L15 22',

  // Digits
  '0': 'M10 1C-2 -1 -2 23 7 23C18 24 19 0 9 1',
  '1': 'M2 8L10 1L8 23 M2 23L15 22',
  '2': 'M1 7C4 -5 25 0 10 14L1 23L16 22',
  '3': 'M2 5Q17 -5 14 6L7 12C20 7 17 30 1 21',
  '4': 'M11 1L1 16L17 15 M14 6L13 24',
  '5': 'M16 1L3 2L2 12C18 3 20 29 1 22',
  '6': 'M13 1C4 3 -6 24 9 23C20 23 15 5 3 14',
  '7': 'M1 2L16 1L6 23',
  '8': 'M9 11C-12 -3 27 -3 9 11C-14 28 29 27 9 11',
  '9': 'M15 10C9 20 -5 8 6 2Q21 -2 9 24',

  // Full superscripts & subscripts
  '⁰': 'M8 0C3 0 3 10 8 10C13 10 13 0 8 0',
  '¹': 'M3 3L7 0L6 9 M3 9L9 9',
  '²': 'M5 2C10 -5 18 -1 6 8L15 7',
  '³': 'M4 1Q12 -2 10 4L6 5Q13 5 10 10Q5 11 3 9',
  '⁴': 'M9 0L3 6L11 6 M9 2L8 10',
  '⁵': 'M11 0L4 0L3 5Q11 2 11 8Q8 11 3 9',
  '⁶': 'M10 0Q3 2 3 8Q7 11 10 8Q10 4 4 6',
  '⁷': 'M3 0L11 0L5 10',
  '⁸': 'M7 5C2 0 12 0 7 5C2 10 12 10 7 5',
  '⁹': 'M10 4Q5 7 4 3Q6 -1 10 2L7 10',
  '⁺': 'M3 5L11 5 M7 1L7 9',
  '⁻': 'M3 5L11 5',
  '⁼': 'M3 3L11 3 M3 7L11 7',
  '⁽': 'M9 0Q4 5 9 10',
  '⁾': 'M5 0Q10 5 5 10',
  'ⁿ': 'M3 3L3 10Q9 1 11 10',
  'ⁱ': 'M7 4L7 10 M7 1L7 2',
  '₀': 'M7 15C2 14 2 25 7 25C12 25 12 14 7 15',
  '₁': 'M4 18L8 15L7 25 M4 25L10 25',
  '₂': 'M3 17Q9 12 11 17L3 25L12 25',
  '₃': 'M3 16Q11 13 9 19L6 20Q12 20 9 25Q5 26 3 24',
  '₄': 'M9 15L3 21L11 21 M9 17L8 25',
  '₅': 'M11 15L4 15L3 20Q11 17 11 23Q8 26 3 24',
  '₆': 'M10 15Q3 17 3 23Q7 26 10 23Q10 19 4 21',
  '₇': 'M3 15L11 15L5 25',
  '₈': 'M7 20C2 15 12 15 7 20C2 25 12 25 7 20',
  '₉': 'M10 19Q5 22 4 18Q6 14 10 17L7 25',
  '₊': 'M3 20L11 20 M7 16L7 24',
  '₋': 'M3 20L11 20',
  'ₙ': 'M3 18L2 25Q9 14 11 25',
  'ᵢ': 'M7 19L7 25 M7 16L7 17',
  'ₓ': 'M3 18L11 25 M11 18L3 25',
  'ₖ': 'M4 15L4 25 M10 18L4 22L11 25',

  // Operators & punctuation
  '=': 'M1 10L16 9 M1 17L16 16',
  '+': 'M1 13L16 12 M9 5L8 21',
  '-': 'M2 13L15 12',
  '/': 'M15 0L1 25',
  '\\': 'M2 0L15 25',
  '(': 'M13 0Q0 11 11 25',
  ')': 'M3 0Q16 11 5 25',
  '{': 'M12 0Q6 1 7 7Q7 12 3 13Q7 14 7 19Q6 25 12 25',
  '}': 'M4 0Q10 1 9 7Q9 12 13 13Q9 14 9 19Q10 25 4 25',
  "'": 'M7 1Q6 5 4 8',
  '"': 'M5 1Q4 5 3 8 M11 1Q10 5 9 8',
  '“': 'M7 2Q3 5 4 9 M13 2Q9 5 10 9',
  '”': 'M5 2Q8 5 4 9 M11 2Q14 5 10 9',
  '‘': 'M9 2Q5 5 6 9',
  '’': 'M7 2Q10 5 6 9',
  '`': 'M5 1L9 6',
  '.': 'M6 22L7 23',
  ',': 'M8 20Q7 24 5 26',
  ':': 'M7 10L7 11 M6 21L6 22',
  ';': 'M7 10L7 11 M8 20Q7 24 5 26',
  '、': 'M6 18Q9 21 11 24',
  '…': 'M2 17L3 17 M8 17L9 17 M14 17L15 17',
  '—': 'M0 13Q9 12 18 13',
  '_': 'M0 24L16 24',
  '|': 'M8 0L8 25',
  '^': 'M2 10L8 2L14 10',
  '*': 'M8 4L8 16 M3 7L13 13 M13 7L3 13',
  '#': 'M5 3L3 22 M12 3L10 22 M1 9L15 8 M0 16L14 15',
  '@': 'M13 15C13 9 5 9 5 16C5 20 11 20 13 14L13 18Q15 20 16 14C17 3 1 2 1 15C1 25 13 26 16 22',
  '&': 'M15 22L4 7C2 2 11 1 10 7C9 12 1 15 2 20C3 25 12 23 16 15',
  '$': 'M14 5C7 -1 -1 7 8 12C17 16 10 25 2 20 M8 0L7 25',
  '¥': 'M2 2L8 11L15 2 M8 11L8 23 M3 13L13 13 M3 17L13 17',
  '→': 'M0 14L17 13 M11 8L17 13L12 19',
  '⇒': 'M0 11L14 11 M0 16L14 16 M10 7L17 13.5L10 20',
  '⇔': 'M3 11L14 11 M3 16L14 16 M11 7L17 13.5L11 20 M6 7L0 13.5L6 20',
  '↦': 'M1 9L1 18 M1 13.5L17 13.5 M11 8L17 13.5L11 19',
  '°': 'M9 1C1 0 2 10 8 9C14 9 15 0 8 1',
  '%': 'M4 2C-2 2 0 11 4 10C9 10 10 2 4 2 M16 2L1 23 M13 14C8 13 7 23 13 23C19 24 19 14 13 14',
  '≈': 'M0 10C6 3 10 16 17 8 M0 17C7 10 11 23 17 15',
  '±': 'M0 10L16 10 M8 2L8 16 M1 22L16 22',
  '<': 'M15 5L1 13L15 20',
  '>': 'M2 5L16 13L2 20',
  '≤': 'M15 2L1 10L15 17 M1 23L16 22',
  '≥': 'M2 2L16 10L2 17 M1 23L16 22',
  '≪': 'M10 5L1 13L10 20 M17 5L8 13L17 20',
  '≫': 'M0 5L9 13L0 20 M7 5L16 13L7 20',
  '《': 'M11 2L3 13L11 23 M17 2L9 13L17 23',
  '》': 'M1 2L9 13L1 23 M7 2L15 13L7 23',
  '〈': 'M13 2L4 13L13 23',
  '〉': 'M4 2L13 13L4 23',
  '【': 'M13 1L5 1L5 24L13 24 M7 1L7 24',
  '】': 'M4 1L12 1L12 24L4 24 M10 1L10 24',
  '「': 'M5 14L5 2L15 2',
  '」': 'M12 10L12 23L2 23',
  '↑': 'M8 24L9 1 M2 9L9 1L15 9',
  '↓': 'M9 1L8 24 M1 16L8 24L15 16',
  '←': 'M17 12L0 13 M6 7L0 13L7 19',
  '↔': 'M0 14L17 13 M11 8L17 13L12 19 M5 8L0 14L6 20',
  '∠': 'M14 3L0 21L17 21 M6 14Q10 16 10 21',
  '✓': 'M0 13L6 21L17 3',
  '√': 'M0 15L5 23L11 1L18 1',
  '∞': 'M9 12C-4 -5 -4 30 9 12C20 -6 21 30 8 12',
  '[': 'M12 1L4 1L4 24L12 24',
  ']': 'M4 1L12 1L12 24L4 24',
  '。': 'M7 17C0 16 0 25 6 24C11 24 12 17 6 17',
  '~': 'M0 13C7 4 11 20 17 11',
  '∼': 'M0 13C7 4 11 20 17 11',
  '≃': 'M0 10C6 3 10 16 17 8 M1 18L16 18',
  '≅': 'M0 8C6 2 10 13 17 6 M1 14L16 14 M1 19L16 19',
  '≡': 'M1 7L16 7 M1 13L16 13 M1 19L16 19',
  '÷': 'M1 13L16 12 M8 5L8 6 M8 20L8 21',
  '≠': 'M1 10L16 9 M1 17L16 16 M13 3L4 23',
  '×': 'M2 7L15 20 M15 7L2 20',
  '·': 'M7 12L8 13',
  '?': 'M2 6C8 -5 22 2 10 11L8 16 M8 22L8 23',
  '!': 'M9 0L8 16 M8 22L8 23',

  // Calculus, logic, algebra & set theory
  '∫': 'M13 1Q8 0 8 8L7 19Q7 26 2 25',
  '∑': 'M16 2L2 2L10 12L2 23L16 23',
  '∏': 'M2 2L16 2 M5 2L5 23 M13 2L13 23',
  '∂': 'M4 6Q11 0 14 7Q16 17 9 23Q2 24 2 17Q3 10 14 13',
  '∇': 'M1 3L16 3L8.5 22L1 3',
  '∀': 'M1 2L8.5 23L16 2 M4 10L13 10',
  '∃': 'M3 2L14 2L14 23L3 23 M4 12.5L14 12.5',
  '¬': 'M1 10L15 10L15 18',
  '∧': 'M2 21L8.5 6L15 21',
  '∨': 'M2 6L8.5 21L15 6',
  '∈': 'M14 5C1 5 1 21 14 21 M3 13L13 13',
  '∉': 'M14 5C1 5 1 21 14 21 M3 13L13 13 M12 2L4 24',
  '⊂': 'M15 5C1 5 1 21 15 21',
  '⊆': 'M15 4C1 4 1 18 15 18 M2 22L15 22',
  '⊃': 'M2 5C16 5 16 21 2 21',
  '⊇': 'M2 4C16 4 16 18 2 18 M2 22L15 22',
  '∪': 'M2 5L2 15C2 24 15 24 15 15L15 5',
  '∩': 'M2 22L2 12C2 3 15 3 15 12L15 22',
  '∅': 'M9 4C2 4 2 21 9 21C16 21 16 4 9 4 M15 2L3 23',
  '⊕': 'M9 4C1 4 1 22 9 22C17 22 17 4 9 4 M9 5L9 21 M2 13L16 13',
  '⊗': 'M9 4C1 4 1 22 9 22C17 22 17 4 9 4 M4 8L14 18 M14 8L4 18',
  '∘': 'M8 10C4 10 4 17 8 17C12 17 12 10 8 10',
  '∴': 'M8 7L9 8 M4 18L5 19 M12 18L13 19',
  '∵': 'M4 8L5 9 M12 8L13 9 M8 18L9 19',
  '∝': 'M16 10C10 18 2 22 2 15C2 8 10 12 16 20',
  '⊥': 'M8 3L8 22 M1 22L16 22',
  '∥': 'M5 2L5 23 M11 2L11 23',
  'ℕ': 'M1 23L1 2L13 23L13 2 M4 7L4 23',
  'ℤ': 'M2 2L15 2L2 23L15 23 M5 2L12 23',
  'ℚ': 'M9 2C1 2 1 23 9 23C17 23 17 2 9 2 M11 17L17 24 M6 4L6 21',
  'ℝ': 'M2 2L2 23 M5 2L5 23 M2 2C17 1 17 13 5 13L15 23',
  'ℂ': 'M15 5C8 -3 -2 6 2 20Q8 26 15 19 M6 4L6 21',

  // Greek letters (lowercase & uppercase)
  'π': 'M1 8Q9 7 17 8 M6 8Q5 17 3 23 M12 8Q12 19 14 23',
  'α': 'M15 9C11 19 2 24 2 16C2 8 11 9 15 22',
  'β': 'M3 27L4 5C4 -1 14 0 12 7C10 11 5 11 11 12C17 13 15 24 4 21',
  'γ': 'M2 9Q8 18 9 26 M15 9Q9 18 7 26',
  'δ': 'M12 4Q6 1 5 6Q5 11 11 13Q15 18 9 23Q2 24 2 17Q3 11 11 13',
  'ε': 'M14 9Q4 7 4 13Q4 16 12 16 M12 16Q3 16 3 21Q5 25 14 21',
  'ζ': 'M4 3Q11 1 14 5L4 17Q3 23 11 22Q14 23 11 27',
  'η': 'M3 9L2 23 M3 13Q11 6 13 13L12 27',
  'θ': 'M9 2C1 2 0 23 8 23C16 23 17 2 9 2 M2 12L15 12',
  'κ': 'M3 9L2 23 M14 9L3 16L14 23',
  'λ': 'M3 3Q9 9 15 23 M9 11L2 23',
  'μ': 'M3 9L1 27 M3 18Q8 24 13 16 M13 9L13 23',
  'ν': 'M2 9L7 23Q13 16 15 9',
  'ξ': 'M4 3Q11 1 13 5Q6 9 12 13Q4 17 4 22Q9 25 12 22Q13 26 9 28',
  'ρ': 'M3 27L4 13C5 7 15 7 14 16C13 23 6 23 4 19',
  'σ': 'M16 9L8 9C0 9 0 23 8 23C15 23 15 11 8 9',
  'τ': 'M2 9L16 9 M9 9L8 23',
  'φ': 'M9 6C2 8 1 20 8 20C15 20 16 8 9 6 M10 2L7 27',
  'χ': 'M2 9L15 26 M15 9L2 26',
  'ψ': 'M2 9Q2 21 9 21Q16 21 16 9 M9 4L9 27',
  'ω': 'M2 10C0 23 7 23 8 15C9 23 16 23 15 10',
  'Γ': 'M3 23L3 2L15 2',
  'Δ': 'M8 2L1 22L16 22L8 2',
  'Θ': 'M9 2C0 2 0 23 9 23C18 23 18 2 9 2 M4 12.5L14 12.5',
  'Λ': 'M1 23L8.5 2L16 23',
  'Ξ': 'M2 3L15 3 M4 12.5L13 12.5 M2 22L15 22',
  'Π': 'M2 2L16 2 M4 2L4 23 M14 2L14 23',
  'Σ': 'M15 2L2 2L10 12L2 22L16 22',
  'Φ': 'M9 6C2 6 2 19 9 19C16 19 16 6 9 6 M9 1L9 24',
  'Ψ': 'M2 5Q2 16 9 16Q16 16 16 5 M9 2L9 23',
  'Ω': 'M2 22L6 22C0 16 1 3 9 3C17 3 18 16 12 22L16 22'
};

type Bucket = Record<string, [number, number][][]>;
type HanGlyph = { strokes: string[] };
type BucketKey = number | 'welcome' | 'common';

const requests = new Map<BucketKey, Promise<Bucket>>();
const han = new Map<string, HanGlyph>();
const hanListeners = new Set<() => void>();
let commonPreloadStarted = false;

export function subscribeHanGlyphs(listener: () => void): () => void {
  hanListeners.add(listener);
  return () => hanListeners.delete(listener);
}

function notifyHanLoaded() {
  for (const listener of hanListeners) {
    try { listener(); } catch { /* ignore listener errors */ }
  }
}

export function smoothHanStroke(pts: [number, number][]): string {
  if (!pts.length) return '';
  // Map Make-Me-a-Hanzi 1024x1024 coords (y-up, baseline ~ -124..900) into the 28x24 em box aligned with Latin.
  const mapPt = ([x, y]: [number, number]): [number, number] => [x / 35, (865 - y) / 35];
  const p = pts.map(mapPt);
  if (p.length === 1) return `M${p[0][0].toFixed(1)} ${p[0][1].toFixed(1)}L${(p[0][0] + 0.6).toFixed(1)} ${(p[0][1] + 0.6).toFixed(1)}`;
  if (p.length === 2) return `M${p[0][0].toFixed(1)} ${p[0][1].toFixed(1)}L${p[1][0].toFixed(1)} ${p[1][1].toFixed(1)}`;
  let d = `M${p[0][0].toFixed(1)} ${p[0][1].toFixed(1)}`;
  for (let i = 1; i < p.length - 1; i++) {
    const prev = p[i - 1], curr = p[i], next = p[i + 1];
    // Preserve crisp sharp turns (>65 deg) as real brush folds; gently soften mild polygonal segments.
    const v1x = curr[0] - prev[0], v1y = curr[1] - prev[1];
    const v2x = next[0] - curr[0], v2y = next[1] - curr[1];
    const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
    const cos = l1 > 0.1 && l2 > 0.1 ? (v1x * v2x + v1y * v2y) / (l1 * l2) : 1;
    if (cos < 0.42) {
      d += `L${curr[0].toFixed(1)} ${curr[1].toFixed(1)}`;
    } else {
      const mx = (curr[0] + next[0]) / 2, my = (curr[1] + next[1]) / 2;
      d += `Q${curr[0].toFixed(1)} ${curr[1].toFixed(1)} ${mx.toFixed(1)} ${my.toFixed(1)}`;
    }
  }
  const last = p[p.length - 1];
  d += `L${last[0].toFixed(1)} ${last[1].toFixed(1)}`;
  return d;
}

function ingestBucketData(data: Bucket, filterChars?: Iterable<string>): number {
  let added = 0;
  const keys = filterChars ?? Object.keys(data);
  for (const c of keys) {
    if (c === 'notice' || han.has(c) || !Array.isArray(data?.[c])) continue;
    const strokes = data[c].map(smoothHanStroke).filter(Boolean);
    if (strokes.length) {
      han.set(c, { strokes });
      added++;
    }
  }
  return added;
}

function fetchBucket(key: BucketKey): Promise<Bucket> {
  if (typeof fetch !== 'function') return Promise.resolve({});
  const existing = requests.get(key);
  if (existing) return existing;
  const promise = fetch(inkAssetUrl(`ink-data/${key}.json`), { signal: AbortSignal.timeout?.(3500) })
    .then(res => {
      if (!res.ok) throw new Error(`Missing glyph bucket ${key}`);
      return res.json() as Promise<Bucket>;
    })
    .then(data => {
      if (key === 'common' || key === 'welcome') {
        const added = ingestBucketData(data);
        if (added > 0) notifyHanLoaded();
      }
      return data;
    })
    .catch(() => {
      requests.delete(key);
      return {};
    });
  requests.set(key, promise);
  return promise;
}

/**
 * Eagerly preload the ~700 most common whiteboard/math/tech Hanzi in one request
 * so first-turn Chinese handwriting starts stroke-by-stroke immediately with zero bucket stall.
 */
export function preloadCommonHanzi(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if (!commonPreloadStarted) {
    commonPreloadStarted = true;
    return fetchBucket('common').then(() => undefined);
  }
  return (requests.get('common') ?? Promise.resolve({})).then(() => undefined);
}

/** Inject custom Hanzi stroke medians (used in tests or offline seeding). */
export function registerHanGlyphs(
  entries: Record<string, [number, number][][] | { medians: [number, number][][] }>
) {
  const normalized: Bucket = {};
  for (const [char, val] of Object.entries(entries)) {
    normalized[char] = Array.isArray(val) ? val : val?.medians;
  }
  const added = ingestBucketData(normalized);
  if (added > 0) notifyHanLoaded();
}

export async function loadLetters(text: string, bundle?: 'welcome' | 'common') {
  if (typeof window !== 'undefined' && !commonPreloadStarted && bundle !== 'welcome') {
    await preloadCommonHanzi();
  }
  const chars = new Set(Array.from(text));
  const buckets = new Map<BucketKey, string[]>();
  for (const c of chars) {
    if (!/\p{Script=Han}/u.test(c) || han.has(c)) continue;
    const key: BucketKey = bundle ?? (c.codePointAt(0)! % 128);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(c);
  }
  let addedAny = 0;
  await Promise.all(
    Array.from(buckets, async ([key, list]) => {
      const data = await fetchBucket(key);
      addedAny += ingestBucketData(data, list);
    })
  );
  if (addedAny > 0) notifyHanLoaded();
  const missing = [...chars].filter(c => c.trim() && !letter(c).strokes);
  if (missing.length) await loadFallbackFonts(missing.join(''));
}

const aliases: Record<string, string> = {
  '−': '-',
  '–': '-',
  '—': '—',
  '―': '—',
  '′': "'",
  '：': ':',
  '，': ',',
  '；': ';',
  '！': '!',
  '？': '?',
  '（': '(',
  '）': ')',
  '～': '~',
  '✗': '×',
  '✔': '✓',
  '✕': '×',
  '『': '「',
  '』': '」',
  '〖': '【',
  '〗': '】',
  '∙': '·',
  '•': '·',
  '⟶': '→',
  '⟹': '⇒',
  '⟺': '⇔'
};

let measureCtx: CanvasRenderingContext2D | null | undefined;
const fallbackAdvanceCache = new Map<string, number>();

function measureFallbackAdvance(c: string): number {
  if (c === ' ') return 11;
  const cached = fallbackAdvanceCache.get(c);
  if (cached !== undefined) return cached;
  let adv = /\p{Script=Han}/u.test(c) || (c.codePointAt(0) ?? 0) > 0x2000 ? 28.5 : 18.5;
  if (typeof document !== 'undefined') {
    try {
      if (measureCtx === undefined) {
        const canvas = document.createElement('canvas');
        measureCtx = canvas.getContext('2d');
      }
      if (measureCtx) {
        measureCtx.font = `26.5px ${INK_FONT_FAMILY}`;
        const measured = measureCtx.measureText(c).width;
        if (Number.isFinite(measured) && measured > 2) adv = Math.max(10, Math.min(36, measured + 1.5));
      }
    } catch { /* JSDOM fallback */ }
  }
  fallbackAdvanceCache.set(c, adv);
  return adv;
}

export function hasStrokeData(c: string): boolean {
  const mapped = aliases[c] ?? c;
  return Boolean(letters[mapped] || han.has(c));
}

export function letter(c: string): { strokes?: string[]; advance: number } {
  const mapped = aliases[c] ?? c;
  const builtIn = letters[mapped];
  if (builtIn) {
    const narrow = "',.:;`!|l1i‘’·°¹ⁱᵢ".includes(mapped);
    const wide = "MWmw∞≈⇒⇔∑∏∫ΩΦΨ《》【】".includes(mapped);
    return { strokes: builtIn.split(/ (?=M)/), advance: narrow ? 13 : wide ? 23.5 : 20 };
  }
  const glyph = han.get(c);
  if (glyph) return { strokes: glyph.strokes, advance: 30 };
  return { strokes: undefined, advance: measureFallbackAdvance(c) };
}
