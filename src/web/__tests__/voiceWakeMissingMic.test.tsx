// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureInkVoiceApi, type InkVoiceWhiteboardApi } from "../sdkApi.js";
import { useConversationSpeech } from "../useConversationSpeech.js";
import { useVoiceWake } from "../useVoiceWake.js";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

class FakeMediaRecorder {
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onerror: (() => void) | null = null;
  onstop: (() => void) | null = null;
  static isTypeSupported() {
    return true;
  }
  start() {
    this.state = "recording";
  }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.onstop?.();
  }
}

class FakeAudioContext {
  state: "running" | "suspended" | "closed" = "running";
  async resume() {
    this.state = "running";
  }
  async close() {
    this.state = "closed";
  }
  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }
  createAnalyser() {
    return {
      fftSize: 1024,
      smoothingTimeConstant: 0.2,
      connect: vi.fn(),
      disconnect: vi.fn(),
      getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0)
    };
  }
  createGain() {
    return {
      gain: { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
      disconnect: vi.fn()
    };
  }
  destination = {};
}

function createFakeStream() {
  const track = { stop: vi.fn(), enabled: true };
  return { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
}

function createNotFoundError() {
  return new DOMException("Requested device not found", "NotFoundError");
}

function createNotAllowedError() {
  return new DOMException("Permission denied", "NotAllowedError");
}

describe("missing microphone handling on whiteboard voice", () => {
  let container: HTMLDivElement;
  let root: Root;
  let deviceChangeListeners: Set<EventListener>;
  let getUserMediaMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    window.localStorage.clear();
    deviceChangeListeners = new Set();
    getUserMediaMock = vi.fn();

    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: getUserMediaMock,
        addEventListener: vi.fn((type: string, cb: EventListener) => {
          if (type === "devicechange") deviceChangeListeners.add(cb);
        }),
        removeEventListener: vi.fn((type: string, cb: EventListener) => {
          if (type === "devicechange") deviceChangeListeners.delete(cb);
        })
      }
    });
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    configureInkVoiceApi({
      speechSettings: vi.fn().mockResolvedValue({
        autoSpeak: true,
        wakeWords: ["你好 InkVoice"],
        endConversationWords: ["结束对话"],
        longFormTriggerWords: ["让我想一下"],
        longFormFinishWords: ["我说完了"],
        transcription: { baseUrl: "http://127.0.0.1:8000", model: "sensevoice", timeoutMs: 120000 },
        synthesis: { provider: "edgetts" }
      }),
      speechCapabilities: vi.fn().mockResolvedValue({
        transcription: { enabled: true },
        synthesis: { enabled: true, mode: "buffered", streaming: false }
      }),
      transcribeAudio: vi.fn().mockResolvedValue({ text: "" })
    } as unknown as InkVoiceWhiteboardApi);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("silently stands by in useVoiceWake on NotFoundError and auto-resumes on devicechange", async () => {
    window.localStorage.setItem("inkvoice:wake-word", "1");
    getUserMediaMock.mockRejectedValueOnce(createNotFoundError());

    let latest: ReturnType<typeof useVoiceWake> | null = null;
    function Harness({ suspended }: { suspended: boolean }) {
      latest = useVoiceWake({
        available: true,
        suspended,
        disabled: false,
        onWake: vi.fn(),
        microphoneUnavailable: "无法访问麦克风。",
        microphoneSecureContext: "需要安全上下文。",
        microphoneError: (err) => (err instanceof DOMException && err.name === "NotFoundError" ? "未找到麦克风设备。" : "麦克风权限被拒绝")
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(Harness, { suspended: false }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
    expect(latest!.enabled).toBe(true);
    expect(latest!.listening).toBe(false);
    expect(latest!.error).toBeNull();

    // Re-enabling after suspension must not repeatedly probe while microphone is still missing.
    await act(async () => {
      root.render(createElement(Harness, { suspended: true }));
    });
    await act(async () => {
      root.render(createElement(Harness, { suspended: false }));
      await Promise.resolve();
    });
    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
    expect(latest!.error).toBeNull();

    // Plugging in a microphone fires devicechange and automatically resumes wake listening.
    getUserMediaMock.mockResolvedValueOnce(createFakeStream());
    await act(async () => {
      for (const listener of deviceChangeListeners) listener(new Event("devicechange"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getUserMediaMock).toHaveBeenCalledTimes(2);
    expect(latest!.listening).toBe(true);
    expect(latest!.error).toBeNull();
  });

  it("still surfaces permission denied errors in useVoiceWake", async () => {
    window.localStorage.setItem("inkvoice:wake-word", "1");
    getUserMediaMock.mockRejectedValueOnce(createNotAllowedError());

    let latest: ReturnType<typeof useVoiceWake> | null = null;
    function Harness() {
      latest = useVoiceWake({
        available: true,
        suspended: false,
        disabled: false,
        onWake: vi.fn(),
        microphoneUnavailable: "无法访问麦克风。",
        microphoneSecureContext: "需要安全上下文。",
        microphoneError: () => "麦克风权限被拒绝"
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(Harness));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latest!.error).toBe("麦克风权限被拒绝");
  });

  it("does not request microphone on foreground announcements and auto-clears manual missing-mic error", async () => {
    vi.useFakeTimers();
    getUserMediaMock.mockRejectedValue(createNotFoundError());

    let latest: ReturnType<typeof useConversationSpeech> | null = null;
    function Harness({ autoStartKey }: { autoStartKey: string | null }) {
      latest = useConversationSpeech({
        sessionId: "sess-1",
        messages: [],
        draft: "",
        onDraftChange: vi.fn(),
        onVoiceSubmit: vi.fn(),
        assistantResponding: false,
        conversationDisabled: false,
        autoStartConversationKey: autoStartKey,
        fallbacks: {
          microphoneUnavailable: "无法访问麦克风。",
          microphoneSecureContext: "需要安全上下文。",
          microphonePermissionDenied: "麦克风权限被拒绝",
          microphoneNotFound: "未找到麦克风设备。",
          microphoneBusy: "麦克风被占用。",
          transcriptionFailed: "转写失败",
          synthesisFailed: "合成失败"
        }
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(Harness, { autoStartKey: "turn-announce-1" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Foreground announcement owns its audio without opening the microphone.
    expect(getUserMediaMock).not.toHaveBeenCalled();
    expect(latest!.error).toBeNull();

    // Manual voice click surfaces missing-mic feedback immediately, then auto-clears after 5s.
    await act(async () => {
      await latest!.toggleVoiceConversation();
    });
    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
    expect(latest!.error).toBe("未找到麦克风设备。");

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(latest!.error).toBeNull();

    // Another manual click can also be cleared immediately via clearError() (e.g. switching to text submit)
    // or when a microphone is plugged in (devicechange).
    await act(async () => {
      await latest!.toggleVoiceConversation();
    });
    expect(latest!.error).toBe("未找到麦克风设备。");
    await act(async () => {
      latest!.clearError();
    });
    expect(latest!.error).toBeNull();

    await act(async () => {
      await latest!.toggleVoiceConversation();
    });
    expect(latest!.error).toBe("未找到麦克风设备。");
    await act(async () => {
      for (const listener of deviceChangeListeners) listener(new Event("devicechange"));
    });
    expect(latest!.error).toBeNull();
  });
});
