/**
 * Spoken-to-written cue normalization for voice-to-ink synchronization.
 * Bridges written notation (`45°`, `x²`, `sin(x)`, `3.14`, `50%`) with spoken Chinese/English TTS text.
 */

const DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

function intToChinese(n: number): string {
  if (!Number.isFinite(n) || n < 0 || n > 9999) return String(n);
  if (n < 10) return DIGITS[n];
  if (n < 20) return `十${n % 10 ? DIGITS[n % 10] : ''}`;
  if (n < 100) return `${DIGITS[Math.floor(n / 10)]}十${n % 10 ? DIGITS[n % 10] : ''}`;
  const hundreds = Math.floor(n / 100);
  const rem = n % 100;
  if (rem === 0) return `${DIGITS[hundreds]}百`;
  if (rem < 10) return `${DIGITS[hundreds]}百零${DIGITS[rem]}`;
  return `${DIGITS[hundreds]}百${DIGITS[Math.floor(rem / 10)]}十${rem % 10 ? DIGITS[rem % 10] : ''}`;
}

export function normalizeSpokenText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/(\d+(?:\.\d+)?)%/g, (_, num: string) => `百分之${num}`)
    .replace(/(\d+(?:\.\d+)?)°/g, (_, num: string) => `${num}度`)
    .replace(/x²|x\^2/g, 'x平方')
    .replace(/x³|x\^3/g, 'x立方')
    .replace(/sin\s*\(\s*x\s*\)|sinx/g, '正弦')
    .replace(/cos\s*\(\s*x\s*\)|cosx/g, '余弦')
    .replace(/tan\s*\(\s*x\s*\)|tanx/g, '正切')
    .replace(/π/g, '派')
    .replace(/(\d+)\.(\d+)/g, (_, a: string, b: string) => `${intToChinese(Number(a))}点${b.split('').map(d => DIGITS[Number(d)] ?? d).join('')}`)
    .replace(/\b(\d{1,3})\b/g, (_, num: string) => intToChinese(Number(num)))
    .replace(/两/g, '二')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function cueMatchesSpeech(spokenRaw: string, cueRaw: string): boolean {
  const spoken = spokenRaw.trim().toLowerCase();
  const cue = cueRaw.trim().toLowerCase();
  if (!spoken || !cue) return false;
  if (spoken.includes(cue)) return true;

  const normSpoken = normalizeSpokenText(spoken);
  const normCue = normalizeSpokenText(cue);
  if (!normSpoken || !normCue) return false;
  if (normSpoken.includes(normCue)) return true;

  // Bigram overlap for CJK phrasing variations
  const cjk = normCue.match(/[\p{Script=Han}]{2,}/gu) ?? [];
  const bigrams: string[] = [];
  for (const run of cjk) {
    for (let i = 0; i < run.length - 1; i++) bigrams.push(run.slice(i, i + 2));
  }
  if (bigrams.length) {
    const hits = bigrams.filter(bg => normSpoken.includes(bg)).length;
    if (hits >= Math.ceil(bigrams.length * 0.5)) return true;
  }

  const words = cue.match(/[a-z0-9]{3,}/g) ?? [];
  if (words.length && words.some(w => spoken.includes(w))) return true;

  return false;
}

// Index once per board, not once per audio tick. A title like "位置2：输入框上方折叠托盘"
// is often introduced as "位置二" long before the rest of the title is spoken.
export function boardSpeechMatcher(items: {id: string; index: number; label: string; cue?: string; detail?: string}[], firstNew?: number) {
  const phrases = new Map<string, {id: string; index: number; priority: number}[]>();
  for (const item of items) {
    const add = (text: string, priority: number, min = 2) => {
      const key = normalizeSpokenText(text);
      if (key.length < min) return;
      const list = phrases.get(key) ?? [];
      list.push({id: item.id, index: item.index, priority});
      phrases.set(key, list);
    };
    if (item.cue) add(item.cue, 5);
    const label = item.label.replace(/[（(](?:推|推荐)[）)]/g, '');
    const numbered = normalizeSpokenText(label).match(/^(位置|方案|解法|选项|思路|步骤|方式|方法|入口|option)([一二三四五六七八九十]+|[a-d])/u);
    if (numbered) {
      add(numbered[0], 4);
      add(`第${numbered[2]}个${numbered[1]}`, 4);
    }
    if (!/^(?:确认|取消|返回|对话|上传|全部|任务|通知|设置|入口|方案|位置|功能|内容|其他|自动|确定|继续|完成)$/.test(label.trim())) add(label, 3);
    for (const part of label.split(/[，。；、：:()（）·+|/\s]+/)) add(part, 2, 4);
    for (const part of item.detail?.split(/[，。；、：:()（）·+|/\s]+/) ?? []) add(part, 1, 5);
  }
  return (revealed: string, visible: number, previous = '') => {
    // A TTS split can bisect a title. Don't retrigger completed phrases from the last segment.
    const tail = normalizeSpokenText(previous.slice(-40));
    const spoken = tail + normalizeSpokenText(revealed);
    let best: string | undefined, score = -Infinity;
    for (const [key, candidates] of phrases) {
      const at = spoken.lastIndexOf(key);
      if (at < 0) continue;
      const end = at + key.length;
      if (end <= tail.length) continue;
      for (const {id, index, priority} of candidates) {
        if (index >= visible) continue;
        const recent = firstNew != null && index >= firstNew;
        const weight = end * 10 + priority + (recent ? 2 : 0) + Math.min(1,key.length / 12);
        if (weight > score) { score = weight; best = id; }
        else if (weight === score && id !== best) best = undefined;
      }
    }
    return best;
  };
}

/**
 * Acoustic syllable-weighted revealed prefix length for mixed CJK + English clauses.
 * Fixes the bug where a single Han character forced English words to crawl at 6.4 chars/sec.
 */
export function revealedClauseText(clause: string, progress01: number): string {
  const chars = Array.from(clause);
  if (!chars.length) return '';
  if (progress01 >= 0.999) return clause;
  if (progress01 <= 0) return '';

  const weights = chars.map(ch => {
    if (/[\p{Script=Han}]/u.test(ch)) return 1.0;
    if (/[，。！？、；：,.!?;:]/.test(ch)) return 0.65;
    if (/[0-9]/.test(ch)) return 0.55;
    if (/\s/.test(ch)) return 0.12;
    return 0.28;
  });
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
  const targetWeight = Math.max(0.5, totalWeight * Math.max(0, Math.min(1, progress01)));
  let acc = 0;
  let count = 0;
  for (let i = 0; i < chars.length; i++) {
    acc += weights[i];
    count = i + 1;
    if (acc >= targetWeight) break;
  }
  return chars.slice(0, Math.max(2, count)).join('');
}
