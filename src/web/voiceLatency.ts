/**
 * End-to-end Voice-to-Ink Latency Telemetry Tracker.
 *
 * Measures and breaks down every real stage from user speech end -> ASR recognition ->
 * model first response -> first drawable action -> first pen stroke painted on screen.
 */

export interface VoiceTurnLatency {
  turnId: string | null;
  source: "live" | "ptt" | "text";
  speechEndAt?: number;
  sttStartAt?: number;
  sttDoneAt?: number;
  submitSentAt?: number;
  modelFirstResponseAt?: number;
  firstDrawActionAt?: number;
  firstStrokePaintedAt?: number;
  /** Recognition duration in ms */
  sttMs?: number;
  /** Turn-end decision wait in ms */
  turnCheckMs?: number;
  /** Submit -> first model response (text delta or tool start) in ms */
  modelResponseMs?: number;
  /** Submit -> first drawable action arriving at client in ms */
  firstDrawActionMs?: number;
  /** Submit -> first stroke actually rendered on SVG canvas in ms */
  firstStrokeMs?: number;
  /** Total user speech end -> first drawable action arriving in ms (tracks the 14.9s target!) */
  speechToDrawMs?: number;
  /** Total user speech end -> first stroke visibly painted on canvas in ms */
  speechToFirstStrokeMs?: number;
  /** Server-reported timings from gateway preview metadata */
  serverFirstDeltaMs?: number;
  serverFirstDrawMs?: number;
}

export function formatDurationCompact(ms?: number): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export class VoiceLatencyTracker {
  private current: VoiceTurnLatency | null = null;
  private readonly history: VoiceTurnLatency[] = [];
  private readonly listeners = new Set<(snapshot: VoiceTurnLatency | null) => void>();

  subscribe(listener: (snapshot: VoiceTurnLatency | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getLatest(): VoiceTurnLatency | null {
    return this.current ? { ...this.current } : null;
  }

  getHistory(): VoiceTurnLatency[] {
    return this.history.map(item => ({ ...item }));
  }

  private emit() {
    const snap = this.getLatest();
    for (const listener of this.listeners) {
      try { listener(snap); } catch { /* ignore */ }
    }
  }

  beginCapture(source: "live" | "ptt", speechEndAt = performance.now()) {
    this.current = {
      turnId: null,
      source,
      speechEndAt,
      sttStartAt: speechEndAt
    };
    this.emit();
  }

  markSttDone(now = performance.now()) {
    if (!this.current) return;
    this.current.sttDoneAt = now;
    if (this.current.sttStartAt != null) {
      this.current.sttMs = Math.max(0, Math.round(now - this.current.sttStartAt));
    }
    this.emit();
  }

  markSubmit(source: "live" | "ptt" | "text", now = performance.now(), speechEndAt?: number) {
    if (!this.current || this.current.turnId !== null || this.current.source !== source) {
      this.current = {
        turnId: null,
        source,
        speechEndAt: speechEndAt ?? (source === "text" ? now : undefined)
      };
    }
    if (speechEndAt != null && this.current.speechEndAt == null) {
      this.current.speechEndAt = speechEndAt;
    }
    this.current.submitSentAt = now;
    if (this.current.sttDoneAt != null) {
      this.current.turnCheckMs = Math.max(0, Math.round(now - this.current.sttDoneAt));
    }
    this.emit();
  }

  bindTurn(turnId: string) {
    if (!this.current) return;
    if (this.current.turnId && this.current.turnId !== turnId) {
      this.archiveCurrent();
    }
    this.current.turnId = turnId;
    this.emit();
  }

  markModelFirstResponse(turnId: string, now = performance.now()) {
    if (!this.current || (this.current.turnId && this.current.turnId !== turnId)) return;
    if (this.current.modelFirstResponseAt != null) return;
    this.current.modelFirstResponseAt = now;
    if (this.current.submitSentAt != null) {
      this.current.modelResponseMs = Math.max(0, Math.round(now - this.current.submitSentAt));
    }
    this.emit();
  }

  markFirstDrawAction(
    turnId: string,
    serverTiming?: { modelFirstDeltaMs?: number; firstDrawActionMs?: number },
    now = performance.now()
  ) {
    if (!this.current || (this.current.turnId && this.current.turnId !== turnId)) return;
    if (this.current.modelFirstResponseAt == null) {
      this.markModelFirstResponse(turnId, now);
    }
    if (serverTiming?.modelFirstDeltaMs != null && this.current.serverFirstDeltaMs == null) {
      this.current.serverFirstDeltaMs = serverTiming.modelFirstDeltaMs;
    }
    if (serverTiming?.firstDrawActionMs != null && this.current.serverFirstDrawMs == null) {
      this.current.serverFirstDrawMs = serverTiming.firstDrawActionMs;
    }
    if (this.current.firstDrawActionAt != null) {
      this.emit();
      return;
    }
    this.current.firstDrawActionAt = now;
    if (this.current.submitSentAt != null) {
      this.current.firstDrawActionMs = Math.max(0, Math.round(now - this.current.submitSentAt));
    }
    const origin = this.current.speechEndAt ?? this.current.submitSentAt;
    if (origin != null) {
      this.current.speechToDrawMs = Math.max(0, Math.round(now - origin));
    }
    this.emit();
  }

  markFirstStrokePainted(now = performance.now()) {
    if (!this.current || this.current.firstStrokePaintedAt != null) return;
    this.current.firstStrokePaintedAt = now;
    if (this.current.submitSentAt != null) {
      this.current.firstStrokeMs = Math.max(0, Math.round(now - this.current.submitSentAt));
    }
    const origin = this.current.speechEndAt ?? this.current.submitSentAt;
    if (origin != null) {
      this.current.speechToFirstStrokeMs = Math.max(0, Math.round(now - origin));
    }
    console.info("[voice-latency] first-stroke", {
      turnId: this.current.turnId,
      source: this.current.source,
      sttMs: this.current.sttMs,
      turnCheckMs: this.current.turnCheckMs,
      modelResponseMs: this.current.modelResponseMs,
      firstDrawActionMs: this.current.firstDrawActionMs,
      firstStrokeMs: this.current.firstStrokeMs,
      speechToDrawMs: this.current.speechToDrawMs,
      speechToFirstStrokeMs: this.current.speechToFirstStrokeMs,
      serverFirstDeltaMs: this.current.serverFirstDeltaMs,
      serverFirstDrawMs: this.current.serverFirstDrawMs
    });
    this.archiveCurrent();
    this.emit();
  }

  private archiveCurrent() {
    if (!this.current) return;
    const exists = this.current.turnId && this.history.some(item => item.turnId === this.current!.turnId);
    if (!exists) {
      this.history.push({ ...this.current });
      if (this.history.length > 20) this.history.shift();
    }
  }
}
