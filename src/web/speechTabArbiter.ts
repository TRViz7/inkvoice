export const SPEECH_ARBITER_CHANNEL = "inkvoice-speech-arbiter";
export const SPEECH_ARBITER_STORAGE_KEY = "inkvoice:speech-arbiter:lease";
export const SPEECH_LEASE_TTL_MS = 12_000;
export const SPEECH_LEASE_HEARTBEAT_MS = 4_000;

export interface SpeechLeaseSnapshot {
  tabId: string;
  /** 2 = active voiceConversation call, 1 = visible foreground tab. */
  priority: 1 | 2;
  voiceConversation: boolean;
  updatedAt: number;
  expiresAt: number;
}

type SpeechArbiterMessage =
  | { type: "claim"; lease: SpeechLeaseSnapshot }
  | { type: "release"; tabId: string; updatedAt: number };

export interface SpeechTabArbiterOptions {
  tabId?: string;
  channelName?: string;
  storageKey?: string;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  isVisible?: () => boolean;
  onPreempted?: () => void;
  now?: () => number;
}

export interface SpeechTabArbiter {
  readonly tabId: string;
  canSpeak(voiceConversation: boolean): boolean;
  tryClaim(voiceConversation: boolean): boolean;
  setVoiceConversation(active: boolean): void;
  release(): void;
  isHoldingLease(): boolean;
  getActiveLease(): SpeechLeaseSnapshot | null;
  destroy(): void;
}

function defaultTabId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isValidLease(value: unknown): value is SpeechLeaseSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SpeechLeaseSnapshot>;
  return (
    typeof candidate.tabId === "string" &&
    candidate.tabId.length > 0 &&
    (candidate.priority === 1 || candidate.priority === 2) &&
    typeof candidate.voiceConversation === "boolean" &&
    typeof candidate.updatedAt === "number" &&
    typeof candidate.expiresAt === "number"
  );
}

function parseArbiterMessage(raw: unknown): SpeechArbiterMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { type?: unknown; lease?: unknown; tabId?: unknown; updatedAt?: unknown };
  if (candidate.type === "claim" && isValidLease(candidate.lease)) {
    return { type: "claim", lease: candidate.lease };
  }
  if (candidate.type === "release" && typeof candidate.tabId === "string" && typeof candidate.updatedAt === "number") {
    return { type: "release", tabId: candidate.tabId, updatedAt: candidate.updatedAt };
  }
  return null;
}

/**
 * Cross-tab speaker lease arbiter (Plan A):
 * - At most one browser tab may play TTS at any time.
 * - Priority 2: a tab with an active live voice conversation (`voiceConversation === true`),
 *   even when backgrounded (e.g. user switched to workspace tab to check cards).
 * - Priority 1: a visible foreground tab without live voice conversation.
 * - Priority 0 (ineligible): a hidden tab without live voice conversation (`!visible && !voiceConversation`)
 *   must stay silent and never speak or claim the lease.
 */
export function createSpeechTabArbiter(options: SpeechTabArbiterOptions = {}): SpeechTabArbiter {
  const tabId = options.tabId ?? defaultTabId();
  const channelName = options.channelName ?? SPEECH_ARBITER_CHANNEL;
  const storageKey = options.storageKey ?? SPEECH_ARBITER_STORAGE_KEY;
  const leaseTtlMs = options.leaseTtlMs ?? SPEECH_LEASE_TTL_MS;
  const heartbeatMs = options.heartbeatMs ?? SPEECH_LEASE_HEARTBEAT_MS;
  const now = options.now ?? (() => Date.now());
  const isVisible = options.isVisible ?? (() => (typeof document === "undefined" ? true : !document.hidden));

  let destroyed = false;
  let voiceConversationActive = false;
  let ownLease: SpeechLeaseSnapshot | null = null;
  let remoteLease: SpeechLeaseSnapshot | null = null;
  let heartbeatTimer: number | null = null;

  const readStoredLease = (): SpeechLeaseSnapshot | null => {
    if (typeof window === "undefined") return null;
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (!raw) return null;
      const parsed = parseArbiterMessage(JSON.parse(raw));
      if (parsed?.type === "claim" && parsed.lease.expiresAt > now()) {
        return parsed.lease;
      }
      return null;
    } catch {
      return null;
    }
  };

  const writeStoredMessage = (message: SpeechArbiterMessage) => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(message));
    } catch {
      // Ignore storage quota or private-mode errors.
    }
  };

  const clearHeartbeat = () => {
    if (heartbeatTimer !== null && typeof window !== "undefined") {
      window.clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(channelName);
    } catch {
      channel = null;
    }
  }

  const broadcast = (message: SpeechArbiterMessage) => {
    if (destroyed) return;
    try {
      channel?.postMessage(message);
    } catch {
      // Ignore closed channel errors.
    }
    writeStoredMessage(message);
  };

  const getValidRemoteLease = (): SpeechLeaseSnapshot | null => {
    const currentTime = now();
    if (remoteLease && remoteLease.expiresAt <= currentTime) {
      remoteLease = null;
    }
    if (!remoteLease) {
      const stored = readStoredLease();
      if (stored && stored.tabId !== tabId && stored.expiresAt > currentTime) {
        remoteLease = stored;
      }
    }
    return remoteLease;
  };

  const getValidOwnLease = (): SpeechLeaseSnapshot | null => {
    if (ownLease && ownLease.expiresAt <= now()) {
      ownLease = null;
      clearHeartbeat();
    }
    return ownLease;
  };

  const priorityFor = (voiceConversation: boolean): 0 | 1 | 2 => {
    if (voiceConversation) return 2;
    return isVisible() ? 1 : 0;
  };

  const startHeartbeat = () => {
    if (heartbeatTimer !== null || typeof window === "undefined" || heartbeatMs <= 0) return;
    heartbeatTimer = window.setInterval(() => {
      if (destroyed || !ownLease) {
        clearHeartbeat();
        return;
      }
      const priority = priorityFor(voiceConversationActive);
      if (priority === 0) {
        release();
        options.onPreempted?.();
        return;
      }
      const ts = now();
      ownLease = {
        tabId,
        priority,
        voiceConversation: voiceConversationActive,
        updatedAt: ts,
        expiresAt: ts + leaseTtlMs
      };
      broadcast({ type: "claim", lease: ownLease });
    }, heartbeatMs);
  };

  const handleIncomingMessage = (message: SpeechArbiterMessage | null) => {
    if (destroyed || !message) return;
    if (message.type === "release") {
      if (remoteLease?.tabId === message.tabId) {
        remoteLease = null;
      }
      return;
    }
    const incoming = message.lease;
    if (incoming.tabId === tabId) return;
    if (incoming.expiresAt <= now()) {
      if (remoteLease?.tabId === incoming.tabId) remoteLease = null;
      return;
    }

    const mine = getValidOwnLease();
    if (mine && mine.priority > incoming.priority) {
      // Re-assert our higher-priority lease so the lower-priority tab backs off.
      const ts = now();
      ownLease = { ...mine, updatedAt: ts, expiresAt: ts + leaseTtlMs };
      broadcast({ type: "claim", lease: ownLease });
      return;
    }

    remoteLease = incoming;
    if (mine && incoming.priority >= mine.priority) {
      ownLease = null;
      clearHeartbeat();
      options.onPreempted?.();
    }
  };

  const onChannelMessage = (event: MessageEvent) => {
    handleIncomingMessage(parseArbiterMessage(event.data));
  };

  const onStorage = (event: StorageEvent) => {
    if (event.key !== storageKey || !event.newValue) return;
    try {
      handleIncomingMessage(parseArbiterMessage(JSON.parse(event.newValue)));
    } catch {
      // Ignore malformed storage entries.
    }
  };

  const onVisibilityChange = () => {
    if (destroyed) return;
    if (!isVisible() && !voiceConversationActive && getValidOwnLease()) {
      release();
      options.onPreempted?.();
    }
  };

  const onPageExit = () => {
    release();
  };

  channel?.addEventListener("message", onChannelMessage);
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
    window.addEventListener("beforeunload", onPageExit);
    window.addEventListener("pagehide", onPageExit);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const canSpeak = (voiceConversation: boolean): boolean => {
    if (destroyed) return false;
    const priority = priorityFor(voiceConversation);
    if (priority === 0) return false;
    const remote = getValidRemoteLease();
    if (remote && remote.priority > priority) return false;
    return true;
  };

  const tryClaim = (voiceConversation: boolean): boolean => {
    if (destroyed) return false;
    voiceConversationActive = voiceConversation;
    const priority = priorityFor(voiceConversation);
    if (priority === 0) {
      if (ownLease) release();
      return false;
    }
    const remote = getValidRemoteLease();
    if (remote && remote.priority > priority) {
      if (ownLease) {
        ownLease = null;
        clearHeartbeat();
      }
      return false;
    }
    const ts = now();
    ownLease = {
      tabId,
      priority,
      voiceConversation,
      updatedAt: ts,
      expiresAt: ts + leaseTtlMs
    };
    remoteLease = null;
    broadcast({ type: "claim", lease: ownLease });
    startHeartbeat();
    return true;
  };

  const release = () => {
    const hadLease = Boolean(ownLease);
    ownLease = null;
    clearHeartbeat();
    if (hadLease && !destroyed) {
      broadcast({ type: "release", tabId, updatedAt: now() });
    }
  };

  const setVoiceConversation = (active: boolean) => {
    voiceConversationActive = active;
    if (destroyed) return;
    if (active) {
      tryClaim(true);
      return;
    }
    if (!isVisible()) {
      release();
      return;
    }
    if (getValidOwnLease()) {
      const ts = now();
      ownLease = {
        tabId,
        priority: 1,
        voiceConversation: false,
        updatedAt: ts,
        expiresAt: ts + leaseTtlMs
      };
      broadcast({ type: "claim", lease: ownLease });
    }
  };

  const isHoldingLease = () => Boolean(getValidOwnLease());

  const getActiveLease = (): SpeechLeaseSnapshot | null => {
    const mine = getValidOwnLease();
    const remote = getValidRemoteLease();
    if (mine && remote) {
      return mine.priority >= remote.priority ? mine : remote;
    }
    return mine ?? remote ?? null;
  };

  const destroy = () => {
    if (destroyed) return;
    release();
    destroyed = true;
    channel?.removeEventListener("message", onChannelMessage);
    try {
      channel?.close();
    } catch {
      // Ignore already closed channel.
    }
    channel = null;
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("beforeunload", onPageExit);
      window.removeEventListener("pagehide", onPageExit);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };

  return {
    tabId,
    canSpeak,
    tryClaim,
    setVoiceConversation,
    release,
    isHoldingLease,
    getActiveLease,
    destroy
  };
}
