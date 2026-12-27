import { geometrySeed, roughWorldPath } from './inkSketch.js';
import { starterText } from './inkStarterText.js';
import type { VoiceFolioDesk } from './types.js';

function Lettering({ text }: { text: string }) {
  return <span className="ink-lettering">{text}</span>;
}

const rawDoodles = {
  pencil: [
    'M13 41 L17 28 L44 5 L53 15 L26 37 Z M17 28 L26 37 M39 10 L48 19',
    'M10 44 Q24 39 57 40'
  ],
  flow: [
    'M21 5 L43 5 L43 17 L21 17 Z M5 33 L24 33 L24 45 L5 45 Z M40 33 L59 33 L59 45 L40 45 Z',
    'M32 18 L32 24 L15 24 L15 32 M32 24 L50 24 L50 32'
  ]
} as const;

const doodles = Object.fromEntries(
  (Object.entries(rawDoodles) as [keyof typeof rawDoodles, readonly [string, string]][]).map(([k, [a, b]]) => [
    k,
    [
      roughWorldPath(a, geometrySeed(k, [1]), 0.85),
      roughWorldPath(b, geometrySeed(k, [2]), 0.85)
    ]
  ])
) as Record<keyof typeof rawDoodles, [string, string]>;

export function InkWelcome({ zh, desk, start }: { zh: boolean; desk: VoiceFolioDesk; start: (prompt: string) => void }) {
  const { textInput: { busy } } = desk;
  const copy = zh ? starterText.zh : starterText.en;
  const items = [
    ['pencil', copy[2], desk.onInkDemo ? () => desk.onInkDemo?.() : undefined],
    ['flow', copy[3], () => start(zh ? '在手写白板上逐笔画出流程，展示' : 'Sketch a flow for ')]
  ] as const;
  return <div className="ink-empty">
    <div className="ink-starters">
      {items.map(([icon, label, pick]) => pick && <button type="button" data-starter={icon} key={icon} disabled={busy} onClick={pick} title={label} aria-label={label}>
        <svg className="ink-doodle" viewBox="0 0 64 50" aria-hidden="true"><path d={doodles[icon][0]} /><path d={doodles[icon][1]} /></svg>
        <Lettering text={label} />
      </button>)}
    </div>
  </div>;
}
