// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSpeechTabArbiter } from "../speechTabArbiter.js";
import { shouldSuppressDuplicateAskUserSpeech } from "../voiceNotifications.js";

class FakeBroadcastChannel {
  static instances = new Set<FakeBroadcastChannel>();
  readonly name: string;
  private listeners = new Set<(event: MessageEvent) => void>();

  constructor(name: string) {
    this.name = name;
    FakeBroadcastChannel.instances.add(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    if (type === "message") this.listeners.add(listener);
  }

  removeEventListener(type: string, listener: (event: MessageEvent) => void) {
    if (type === "message") this.listeners.delete(listener);
  }

  postMessage(data: unknown) {
    for (const peer of FakeBroadcastChannel.instances) {
      if (peer === this || peer.name !== this.name) continue;
      for (const listener of peer.listeners) {
        listener({ data } as MessageEvent);
      }
    }
  }

  close() {
    this.listeners.clear();
    FakeBroadcastChannel.instances.delete(this);
  }
}

describe("speechTabArbiter (Plan A cross-tab speaker lease)", () => {
  const originalBroadcastChannel = globalThis.BroadcastChannel;

  beforeEach(() => {
    FakeBroadcastChannel.instances.clear();
    localStorage.clear();
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
  });

  afterEach(() => {
    FakeBroadcastChannel.instances.clear();
    localStorage.clear();
    if (originalBroadcastChannel) {
      vi.stubGlobal("BroadcastChannel", originalBroadcastChannel);
    } else {
      vi.unstubAllGlobals();
    }
  });

  it("preempts another visible /voice tab when a second visible tab claims speech", () => {
    const preemptedA = vi.fn();
    const preemptedB = vi.fn();
    const tabA = createSpeechTabArbiter({ tabId: "tab-a", isVisible: () => true, onPreempted: preemptedA, heartbeatMs: 0 });
    const tabB = createSpeechTabArbiter({ tabId: "tab-b", isVisible: () => true, onPreempted: preemptedB, heartbeatMs: 0 });
    try {
      expect(tabA.tryClaim(false)).toBe(true);
      expect(tabA.isHoldingLease()).toBe(true);

      expect(tabB.tryClaim(false)).toBe(true);
      expect(tabB.isHoldingLease()).toBe(true);
      expect(preemptedA).toHaveBeenCalledTimes(1);
      expect(tabA.isHoldingLease()).toBe(false);
      expect(preemptedB).not.toHaveBeenCalled();
    } finally {
      tabA.destroy();
      tabB.destroy();
    }
  });

  it("keeps priority-2 lease for a backgrounded active voiceConversation tab and blocks passive visible tabs", () => {
    let tabAVisible = true;
    const preemptedA = vi.fn();
    const tabA = createSpeechTabArbiter({ tabId: "voice-live", isVisible: () => tabAVisible, onPreempted: preemptedA, heartbeatMs: 0 });
    const tabB = createSpeechTabArbiter({ tabId: "voice-passive", isVisible: () => true, heartbeatMs: 0 });
    try {
      tabA.setVoiceConversation(true);
      expect(tabA.isHoldingLease()).toBe(true);

      // User switches away from /voice to the workspace tab while live voice call continues
      tabAVisible = false;
      expect(tabA.canSpeak(true)).toBe(true);
      expect(tabA.tryClaim(true)).toBe(true);

      // Passive visible tab cannot steal lease or speak
      expect(tabB.canSpeak(false)).toBe(false);
      expect(tabB.tryClaim(false)).toBe(false);
      expect(preemptedA).not.toHaveBeenCalled();
      expect(tabA.isHoldingLease()).toBe(true);
    } finally {
      tabA.destroy();
      tabB.destroy();
    }
  });

  it("keeps idle background tabs silent and prevents them from claiming the lease", () => {
    const tabIdle = createSpeechTabArbiter({ tabId: "voice-idle-bg", isVisible: () => false, heartbeatMs: 0 });
    try {
      expect(tabIdle.canSpeak(false)).toBe(false);
      expect(tabIdle.tryClaim(false)).toBe(false);
      expect(tabIdle.isHoldingLease()).toBe(false);
    } finally {
      tabIdle.destroy();
    }
  });

  it("falls back to localStorage storage events when BroadcastChannel is unavailable", () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const preemptedA = vi.fn();
    const tabA = createSpeechTabArbiter({ tabId: "storage-a", isVisible: () => true, onPreempted: preemptedA, heartbeatMs: 0 });
    const tabB = createSpeechTabArbiter({ tabId: "storage-b", isVisible: () => true, heartbeatMs: 0 });
    try {
      expect(tabA.tryClaim(false)).toBe(true);
      expect(tabB.tryClaim(false)).toBe(true);
      const raw = localStorage.getItem("inkvoice:speech-arbiter:lease");
      expect(raw).toBeTruthy();
      window.dispatchEvent(new StorageEvent("storage", { key: "inkvoice:speech-arbiter:lease", newValue: raw }));
      expect(preemptedA).toHaveBeenCalledTimes(1);
      expect(tabA.isHoldingLease()).toBe(false);
    } finally {
      tabA.destroy();
      tabB.destroy();
    }
  });
});

describe("shouldSuppressDuplicateAskUserSpeech", () => {
  it("suppresses proactive user_input TTS when the same session and turn were already spoken", () => {
    const spoken = new Set(["turn-1"]);
    expect(
      shouldSuppressDuplicateAskUserSpeech(
        { kind: "user_input", sessionId: "sess-voice", turnId: "turn-1" },
        { sessionId: "sess-voice", spokenTurnIds: spoken }
      )
    ).toBe(true);

    // Different turn in same session is NOT suppressed
    expect(
      shouldSuppressDuplicateAskUserSpeech(
        { kind: "user_input", sessionId: "sess-voice", turnId: "turn-2" },
        { sessionId: "sess-voice", spokenTurnIds: spoken }
      )
    ).toBe(false);

    // Different session (e.g. background card session) is NOT suppressed
    expect(
      shouldSuppressDuplicateAskUserSpeech(
        { kind: "user_input", sessionId: "sess-card", turnId: "turn-1" },
        { sessionId: "sess-voice", spokenTurnIds: spoken }
      )
    ).toBe(false);

    // Approvals are never suppressed by ask_user dedup
    expect(
      shouldSuppressDuplicateAskUserSpeech(
        { kind: "approval", sessionId: "sess-voice", turnId: "turn-1" },
        { sessionId: "sess-voice", spokenTurnIds: spoken }
      )
    ).toBe(false);
  });
});
