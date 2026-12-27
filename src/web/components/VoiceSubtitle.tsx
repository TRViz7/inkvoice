import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type VoiceSubtitleSource = "user" | "assistant" | null;

function useStaggerEnabled() {
  const [enabled, setEnabled] = useState(true);
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setEnabled(!query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  return enabled;
}

/**
 * Splits captions into natural ink-drop tokens for both CJK and Latin scripts without injecting
 * extraneous spaces between Chinese characters.
 */
export function segmentCaptionTokens(text: string): string[] {
  if (!text) return [];
  const IntlWithSegmenter = Intl as typeof Intl & {
    Segmenter?: new (
      locales?: string | string[],
      options?: { granularity?: "grapheme" | "word" | "sentence" }
    ) => { segment(input: string): Iterable<{ segment: string }> };
  };

  if (typeof IntlWithSegmenter.Segmenter === "function") {
    const segmenter = new IntlWithSegmenter.Segmenter("zh", { granularity: "word" });
    const tokens: string[] = [];
    for (const part of segmenter.segment(text)) {
      const segment = part.segment;
      if (!segment) continue;
      if (/^\s+$/.test(segment)) {
        if (tokens.length) tokens[tokens.length - 1] += segment;
      } else if (/^[\p{P}\p{S}]+$/u.test(segment) && tokens.length) {
        tokens[tokens.length - 1] += segment;
      } else {
        tokens.push(segment);
      }
    }
    return tokens;
  }

  return text.match(/[\p{Script=Han}]{1,2}[\p{P}\p{S}]*|\S+\s*/gu) ?? [text];
}

/**
 * Renders the live caption for the current turn. User utterances appear immediately without stagger,
 * assistant replies fade in word by word, and edge fade masks activate only when the caption actually
 * overflows its scroll viewport.
 */
export function VoiceSubtitle({
  text,
  source,
  prompt = null,
  receding = false
}: {
  text: string;
  source: VoiceSubtitleSource;
  prompt?: string | null;
  receding?: boolean;
}) {
  const tokens = useMemo(() => segmentCaptionTokens(text), [text]);
  const staggered = useStaggerEnabled();
  const [revealState, setRevealState] = useState<{
    text: string;
    source: VoiceSubtitleSource;
    count: number;
  }>({ text: "", source: null, count: 0 });
  const [fadeEdges, setFadeEdges] = useState({ top: false, bottom: false });
  const [promptExpanded, setPromptExpanded] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    setPromptExpanded(false);
  }, [prompt]);

  const extendsPrevious =
    source === revealState.source && Boolean(revealState.text) && text.startsWith(revealState.text);
  const immediateReveal = !text || source === "user" || !staggered;
  const visibleCount = immediateReveal
    ? tokens.length
    : extendsPrevious
      ? Math.min(revealState.count, tokens.length)
      : 0;

  useEffect(() => {
    if (!extendsPrevious) {
      stickToBottomRef.current = true;
    }
  }, [extendsPrevious, source, text]);

  useEffect(() => {
    if (immediateReveal) {
      setRevealState((current) =>
        current.text === text && current.source === source && current.count === tokens.length
          ? current
          : { text, source, count: tokens.length }
      );
      return;
    }
    if (visibleCount >= tokens.length) {
      setRevealState((current) =>
        current.text === text && current.source === source && current.count === tokens.length
          ? current
          : { text, source, count: tokens.length }
      );
      return;
    }
    const stepMs = /[\p{Script=Han}]/u.test(tokens[visibleCount] ?? "") ? 30 : 38;
    const timer = window.setTimeout(() => {
      setRevealState({
        text,
        source,
        count: Math.min(visibleCount + 1, tokens.length)
      });
    }, stepMs);
    return () => window.clearTimeout(timer);
  }, [immediateReveal, source, text, tokens, visibleCount]);

  const syncOverflow = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    const overflows = node.scrollHeight > node.clientHeight + 2;
    const top = overflows && node.scrollTop > 2;
    const bottom = overflows && node.scrollTop + node.clientHeight < node.scrollHeight - 2;
    setFadeEdges((current) => (current.top === top && current.bottom === bottom ? current : { top, bottom }));
  }, []);

  const handleScroll = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    stickToBottomRef.current = node.scrollTop + node.clientHeight >= node.scrollHeight - 14;
    syncOverflow();
  }, [syncOverflow]);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    if (stickToBottomRef.current) {
      node.scrollTop = node.scrollHeight;
    }
    syncOverflow();
  }, [syncOverflow, text, visibleCount]);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) {
        node.scrollTop = node.scrollHeight;
      }
      syncOverflow();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [syncOverflow]);

  return (
    <div className={`voice-caption-stack ${receding ? "is-receding" : ""}`.trim()}>
      {prompt && source === "assistant" ? (
        <button
          type="button"
          className={`voice-caption-prompt ${promptExpanded ? "is-expanded" : ""}`.trim()}
          title={prompt}
          aria-expanded={promptExpanded}
          onClick={() => setPromptExpanded((expanded) => !expanded)}
        >
          <span>{prompt}</span>
        </button>
      ) : null}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className={[
          "voice-caption",
          text ? "is-visible" : "",
          source ? `from-${source}` : "",
          fadeEdges.top ? "is-fade-top" : "",
          fadeEdges.bottom ? "is-fade-bottom" : ""
        ]
          .filter(Boolean)
          .join(" ")}
        aria-live="polite"
      >
        <p>
          {tokens.map((token, index) => (
            <span key={`${index}-${token}`} className={index < visibleCount ? "is-shown" : ""}>
              {token}
            </span>
          ))}
        </p>
      </div>
    </div>
  );
}
