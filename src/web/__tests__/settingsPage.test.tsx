// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import type React from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board, EditableInkVoiceConfig, SpeechSettings } from "../../shared/types.js";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...rest }: { to?: string; children?: React.ReactNode; [key: string]: unknown }) =>
    createElement("a", { href: to, ...rest }, children)
}));

const mockBoards: Board[] = [
  {
    id: "board-1",
    name: "产品设计",
    description: "核心白板工作区",
    workingDirectory: "/workspace/inkvoice",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z"
  } as Board,
  {
    id: "board-2",
    name: "架构推演",
    description: "",
    workingDirectory: "",
    createdAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z"
  } as Board
];

const mockModelConfig: EditableInkVoiceConfig = {
  models: {
    defaultModelId: "openai:gpt-5",
    providers: [
      {
        id: "openai",
        label: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test",
        apiStyle: "responses",
        models: [
          {
            id: "openai:gpt-5",
            label: "GPT-5",
            provider: "openai",
            providerLabel: "OpenAI",
            model: "gpt-5",
            baseUrl: null,
            apiKey: null,
            apiStyle: null,
            contextWindow: 128000,
            thinking: { effort: "medium", summary: "auto" },
            fallbackModels: []
          }
        ]
      }
    ]
  },
  mainRuntime: {
    mode: "inkvoice",
    modelId: null,
    thinkingEffort: null,
    skipPermissionPrompts: false
  },
  voiceRuntime: null,
  auxiliaryModels: {
    commitModelId: null,
    fastModelId: null,
    strongModelId: null,
    embeddingModelId: null
  }
} as EditableInkVoiceConfig;

const mockSpeechSettings: SpeechSettings = {
  wakeWords: ["你好 InkVoice"],
  endConversationWords: ["结束对话"],
  longFormTriggerWords: ["让我想一下"],
  longFormFinishWords: ["我说完了"],
  autoSpeak: true,
  transcription: {
    provider: "remote",
    baseUrl: "http://127.0.0.1:8000",
    model: "SenseVoiceSmall",
    timeoutMs: 15000
  },
  synthesis: {
    provider: "edgetts",
    timeoutMs: 15000,
    maxResponseBytes: 10 * 1024 * 1024,
    edgetts: {
      voice: "zh-CN-XiaoxiaoNeural",
      rate: "+0%",
      pitch: "+0Hz",
      volume: "+0%",
      proxy: null
    },
    azure: {
      endpoint: "",
      apiKey: null,
      voice: "zh-CN-XiaoxiaoNeural",
      style: "chat",
      rate: "+0%",
      pitch: "+0Hz",
      volume: "+0%"
    },
    sherpaonnx: {
      baseUrl: null,
      model: "kokoro",
      speakerId: 50,
      speed: 1,
      sampleRate: 24000
    },
    cosyvoice: {
      baseUrl: null,
      mode: "sft",
      speaker: "中文女",
      sampleRate: 22050,
      promptWavPath: null,
      promptText: ""
    },
    kittentts: {
      baseUrl: null,
      speaker: "Bella",
      sampleRate: 24000,
      backend: "pytorch"
    },
    minimax: {
      endpoint: "https://api.minimax.chat/v1/t2a_v2",
      apiKey: null,
      groupId: null,
      model: "speech-02-hd",
      voiceId: "male-qn-qingse",
      languageBoost: "Chinese",
      speed: 1,
      pitch: 0,
      volume: 1,
      sampleRate: 32000
    }
  }
} as SpeechSettings;

const apiMock = {
  bootstrap: vi.fn(async () => ({
    activeBoard: mockBoards[0],
    boards: mockBoards,
    agents: [],
    config: mockModelConfig
  })),
  modelConfig: vi.fn(async () => structuredClone(mockModelConfig)),
  updateModelConfig: vi.fn(async (next: EditableInkVoiceConfig) => structuredClone(next)),
  speechSettings: vi.fn(async () => structuredClone(mockSpeechSettings)),
  updateSpeechSettings: vi.fn(async (next: SpeechSettings) => structuredClone(next)),
  speechHealth: vi.fn(async () => ({
    transcription: { running: true, baseUrl: "http://127.0.0.1:8000" },
    sherpaonnx: { running: false, baseUrl: null },
    cosyvoice: { running: false, baseUrl: null },
    kittentts: { running: false, baseUrl: null }
  })),
  localAsrStatus: vi.fn(async () => ({
    state: "idle" as const,
    runtimeInstalled: false,
    modelInstalled: false,
    ready: false,
    loaded: false,
    modelDir: "/workspace/inkvoice/.inkvoice/models/sensevoice-int8",
    modelName: "SenseVoiceSmall INT8 (ONNX)",
    totalBytes: 239_549_735,
    downloadedBytes: 0,
    percent: 0,
    currentStep: null,
    source: null,
    error: null
  })),
  installLocalAsr: vi.fn(async () => ({
    state: "downloading_model" as const,
    runtimeInstalled: true,
    modelInstalled: false,
    ready: false,
    loaded: false,
    modelDir: "/workspace/inkvoice/.inkvoice/models/sensevoice-int8",
    modelName: "SenseVoiceSmall INT8 (ONNX)",
    totalBytes: 239_549_735,
    downloadedBytes: 120_000_000,
    percent: 50,
    currentStep: "Downloading model.int8.onnx (ModelScope)",
    source: "ModelScope",
    error: null
  })),
  cancelLocalAsrInstall: vi.fn(async () => ({
    state: "idle" as const,
    runtimeInstalled: true,
    modelInstalled: false,
    ready: false,
    loaded: false,
    modelDir: "/workspace/inkvoice/.inkvoice/models/sensevoice-int8",
    modelName: "SenseVoiceSmall INT8 (ONNX)",
    totalBytes: 239_549_735,
    downloadedBytes: 0,
    percent: 0,
    currentStep: null,
    source: null,
    error: null
  })),
  uninstallLocalAsr: vi.fn(async () => ({
    state: "idle" as const,
    runtimeInstalled: false,
    modelInstalled: false,
    ready: false,
    loaded: false,
    modelDir: "/workspace/inkvoice/.inkvoice/models/sensevoice-int8",
    modelName: "SenseVoiceSmall INT8 (ONNX)",
    totalBytes: 239_549_735,
    downloadedBytes: 0,
    percent: 0,
    currentStep: null,
    source: null,
    error: null
  })),
  getRuntimeCapabilities: vi.fn(async (mode: string) => ({
    runtimeMode: mode,
    available: mode === "agy",
    error: mode === "agy" ? null : "CLI not installed",
    supportsAgentSelection: false,
    defaultModelId: mode === "agy" ? "gemini-default" : null,
    defaultThinkingValue: null,
    models: mode === "agy" ? [{ id: "gemini-default", label: "Gemini Default", supportsThinking: false, thinkingOptions: [], defaultThinkingValue: null }] : [],
    extraOptions: [],
    fetchedAt: "2026-12-23T00:00:00.000Z"
  })),
  createBoard: vi.fn(async (input: { name: string; workingDirectory?: string; description?: string }) => ({
    id: "board-3",
    name: input.name,
    description: input.description ?? "",
    workingDirectory: input.workingDirectory ?? "",
    createdAt: "2026-12-23T01:00:00.000Z",
    updatedAt: "2026-12-23T01:00:00.000Z"
  })),
  updateBoard: vi.fn(async (id: string, input: Partial<Board>) => ({
    ...mockBoards[0],
    ...input,
    id
  }))
};

vi.mock("../api.js", () => ({ api: apiMock }));

const { SettingsPage } = await import("../components/SettingsPage.js");

function mountSettings(initialSection?: React.ComponentProps<typeof SettingsPage>["initialSection"]) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <SettingsPage locale="zh" initialSection={initialSection} />
      </QueryClientProvider>
    );
  });
  return {
    host,
    unmount: () =>
      act(() => {
        root.unmount();
        queryClient.clear();
        host.remove();
      })
  };
}

async function flush() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.localStorage.clear();
  window.history.replaceState(null, "", "/settings");
  document.documentElement.dataset.theme = "light";
  window.matchMedia = vi.fn().mockReturnValue({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }) as unknown as typeof window.matchMedia;
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Unified SettingsPage", () => {
  it("renders the 5 clean navigation tabs (without legacy prompts or workspaces) and updates appearance and language immediately", async () => {
    const view = mountSettings();
    await act(flush);

    const tabs = Array.from(view.host.querySelectorAll<HTMLButtonElement>('.iv-settings-nav button[role="tab"]'));
    expect(tabs.map((tab) => tab.textContent?.replace(/\d+$/, "").trim())).toEqual([
      "通用与外观",
      "白板与笔迹",
      "语音交互",
      "模型与引擎",
      "语音服务"
    ]);
    expect(view.host.textContent).not.toContain("提示词与风格");
    expect(view.host.textContent).not.toContain("工作区管理");

    const darkBtn = Array.from(view.host.querySelectorAll<HTMLButtonElement>('[aria-label="外观主题"] button')).find(
      (btn) => btn.textContent?.includes("深色夜间")
    );
    expect(darkBtn).toBeTruthy();
    act(() => darkBtn!.click());
    expect(window.localStorage.getItem("inkvoice.theme")).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    const englishBtn = Array.from(view.host.querySelectorAll<HTMLButtonElement>('[aria-label="界面语言"] button')).find(
      (btn) => btn.textContent?.includes("English")
    );
    expect(englishBtn).toBeTruthy();
    act(() => englishBtn!.click());
    expect(window.localStorage.getItem("inkvoice.locale")).toBe("en");

    view.unmount();
  });

  it("persists whiteboard tempo without a fixed drawing style mode setting", async () => {
    const view = mountSettings("whiteboard");
    await act(flush);

    expect(view.host.querySelector('[aria-label="新画模式"]')).toBeNull();
    expect(view.host.textContent).not.toContain("新画默认模式");

    const briskBtn = Array.from(view.host.querySelectorAll<HTMLButtonElement>('[aria-label="运笔节奏"] button')).find(
      (btn) => btn.textContent?.includes("明快")
    );
    expect(briskBtn).toBeTruthy();
    act(() => briskBtn!.click());
    expect(window.localStorage.getItem("inkvoice.ink.tempo")).toBe("brisk");

    view.unmount();
  });

  it("persists voice interaction settings and navigates smoothly to Speech Services", async () => {
    const view = mountSettings("voice-interaction");
    await act(flush);

    const holdBtn = Array.from(view.host.querySelectorAll<HTMLButtonElement>('[aria-label="默认说话方式"] button')).find(
      (btn) => btn.textContent?.includes("按住说话")
    );
    act(() => holdBtn!.click());
    expect(window.localStorage.getItem("inkvoice.voice.input-mode")).toBe("voice");
    expect(window.localStorage.getItem("inkvoice.voice.talk-mode")).toBe("hold");

    const confirmBtn = Array.from(view.host.querySelectorAll<HTMLButtonElement>('[aria-label="按住松开后"] button')).find(
      (btn) => btn.textContent?.includes("确认后发送")
    );
    act(() => confirmBtn!.click());
    expect(window.localStorage.getItem("inkvoice.voice.ptt-submit-mode")).toBe("confirm");

    const freeBtn = Array.from(view.host.querySelectorAll<HTMLButtonElement>('[aria-label="语音打断方式"] button')).find(
      (btn) => btn.textContent?.includes("自由")
    );
    expect(freeBtn).toBeTruthy();
    act(() => freeBtn!.click());
    expect(window.localStorage.getItem("inkvoice:voice-interruption")).toBe("free");

    const wakeSwitch = view.host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="启用唤醒词监听"]');
    expect(wakeSwitch?.getAttribute("aria-checked")).toBe("false");
    act(() => wakeSwitch!.click());
    expect(window.localStorage.getItem("inkvoice:wake-word")).toBe("1");

    const jumpBtn = Array.from(view.host.querySelectorAll<HTMLButtonElement>("button")).find((btn) =>
      btn.textContent?.includes("前往语音服务")
    );
    act(() => jumpBtn!.click());
    expect(view.host.querySelector(".iv-settings-section-copy h1")?.textContent).toContain("语音服务");

    view.unmount();
  });

  it("keeps Settings focused on API providers & voice fast model (moving runtime switching to composer) and saves via API", async () => {
    const view = mountSettings("models");
    await act(flush);

    // Runtime switcher now lives in the Home composer rather than Settings
    expect(view.host.textContent).not.toContain("4. 记忆与辅助");
    expect(view.host.textContent).not.toContain("为语音会话启用独立运行时配置");
    expect(view.host.textContent).not.toContain("Commit 辅助模型");
    expect(view.host.textContent).not.toContain("记忆归并");
    expect(view.host.textContent).not.toContain("主对话与白板引擎");
    expect(view.host.textContent).toContain("API 供应商与模型池");
    expect(view.host.textContent).toContain("语音快判模型 (Fast)");

    // Select a fast model to trigger dirty state
    const fastMenuTrigger = Array.from(view.host.querySelectorAll<HTMLButtonElement>(".role-routing-body button")).find(
      (btn) => btn.textContent?.includes("跟随默认 API 模型")
    );
    expect(fastMenuTrigger).toBeTruthy();
    act(() => fastMenuTrigger!.click());
    const popover = document.body.querySelector(".menu-popover");
    expect(popover).not.toBeNull();
    const modelOption = Array.from(popover!.querySelectorAll<HTMLButtonElement>("button")).find((btn) =>
      btn.textContent?.includes("openai/GPT-5")
    );
    expect(modelOption).toBeTruthy();
    act(() => modelOption!.click());

    expect(view.host.querySelector(".iv-savebar")).not.toBeNull();
    expect(view.host.querySelector('.iv-settings-nav-item.active .iv-nav-dot.is-dirty')).not.toBeNull();

    const saveBtn = view.host.querySelector<HTMLButtonElement>(".iv-savebar .btn.primary");
    expect(saveBtn).not.toBeNull();
    await act(async () => {
      saveBtn!.click();
      await flush();
    });

    expect(apiMock.updateModelConfig).toHaveBeenCalledTimes(1);
    expect(apiMock.updateModelConfig).toHaveBeenCalledWith(expect.objectContaining({ voiceRuntime: null }));
    expect(view.host.querySelector(".iv-settings-toast")?.textContent).toContain("已保存");
    view.unmount();
  });

  it("edits and saves speech services settings via API", async () => {
    const view = mountSettings("speech");
    await act(flush);

    const autoSpeakCheckbox = view.host.querySelector<HTMLInputElement>('.voice-settings-panel:last-child input[type="checkbox"]');
    expect(autoSpeakCheckbox).not.toBeNull();
    expect(autoSpeakCheckbox?.checked).toBe(true);
    act(() => autoSpeakCheckbox!.click());

    expect(view.host.querySelector(".iv-savebar")).not.toBeNull();
    const saveBtn = view.host.querySelector<HTMLButtonElement>(".iv-savebar .btn.primary");
    expect(saveBtn).not.toBeNull();
    await act(async () => {
      saveBtn!.click();
      await flush();
    });

    expect(apiMock.updateSpeechSettings).toHaveBeenCalledWith(expect.objectContaining({ autoSpeak: false }));
    expect(view.host.querySelector(".iv-settings-toast")?.textContent).toContain("语音服务配置已保存");
    view.unmount();
  });

  it("supports 1-click Groq ASR preset, OpenAI TTS tab, and keeps local TTS/CLI panels collapsed by default", async () => {
    const view = mountSettings("speech");
    await act(flush);

    // Local self-hosted GPU TTS engines are collapsed by default when Edge TTS is active
    expect(view.host.textContent).not.toContain("CosyVoice");
    const localTtsToggle = view.host.querySelector<HTMLButtonElement>(".iv-local-disclosure-head");
    expect(localTtsToggle?.getAttribute("aria-expanded")).toBe("false");

    // Click Groq ASR preset
    const groqPresetBtn = Array.from(view.host.querySelectorAll<HTMLButtonElement>(".iv-preset-pill")).find((btn) =>
      btn.textContent?.includes("Groq")
    );
    expect(groqPresetBtn).toBeTruthy();
    act(() => groqPresetBtn!.click());

    const asrInputs = Array.from(view.host.querySelectorAll<HTMLInputElement>(".voice-settings-panel:nth-child(2) input"));
    expect(asrInputs[0]?.value).toBe("https://api.groq.com/openai/v1");
    expect(asrInputs[2]?.value).toBe("whisper-large-v3-turbo");
    // Cloud ASR without API key shows "需填写 API Key", never "服务未启动"
    expect(view.host.querySelector(".voice-settings-panel:nth-child(2)")?.textContent).toContain("需填写 API Key");
    expect(view.host.querySelector(".voice-settings-panel:nth-child(2)")?.textContent).not.toContain("服务未启动");

    // Switch to OpenAI TTS tab
    const openaiTtsBtn = Array.from(
      view.host.querySelectorAll<HTMLButtonElement>(".voice-tts-provider-tabs button")
    ).find((btn) => btn.textContent?.includes("OpenAI TTS"));
    expect(openaiTtsBtn).toBeTruthy();
    act(() => openaiTtsBtn!.click());
    expect(view.host.textContent).toContain("接口地址（兼容 OpenAI）");

    // Expand local TTS disclosure and verify local providers appear
    act(() => localTtsToggle!.click());
    expect(localTtsToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(view.host.textContent).toContain("CosyVoice");

    view.unmount();

    // Verify Local CLI Runtimes panel in Models section is collapsed by default and lazy-probes CLIs only when opened
    const modelsView = mountSettings("models");
    await act(flush);
    expect(apiMock.getRuntimeCapabilities).not.toHaveBeenCalledWith("agy", expect.any(Object));
    expect(apiMock.getRuntimeCapabilities).not.toHaveBeenCalledWith("codex", expect.any(Object));
    expect(apiMock.getRuntimeCapabilities).not.toHaveBeenCalledWith("pi", expect.any(Object));

    const cliToggle = modelsView.host.querySelector<HTMLButtonElement>(".iv-cli-collapse-toggle");
    expect(cliToggle?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      cliToggle!.click();
      await flush();
    });
    expect(cliToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(apiMock.getRuntimeCapabilities).toHaveBeenCalledWith("agy", expect.any(Object));
    modelsView.unmount();
  });

  it("supports Off mode (whiteboard-only) and on-demand Built-in Local ASR download in Speech Settings", async () => {
    const view = mountSettings("speech");
    await act(flush);

    // Switch ASR to Off (whiteboard-only)
    const offAsrBtn = Array.from(view.host.querySelectorAll<HTMLButtonElement>(".iv-preset-pill")).find((btn) =>
      btn.textContent?.includes("关闭（仅白板）")
    );
    expect(offAsrBtn).toBeTruthy();
    act(() => offAsrBtn!.click());
    expect(view.host.querySelector(".voice-settings-panel:nth-child(2)")?.textContent).toContain("语音识别当前已关闭");
    expect(view.host.querySelectorAll(".voice-settings-panel:nth-child(2) input")).toHaveLength(0);

    // Switch TTS to Off
    const offTtsBtn = Array.from(
      view.host.querySelectorAll<HTMLButtonElement>(".voice-tts-provider-tabs button")
    ).find((btn) => btn.textContent?.trim() === "关闭");
    expect(offTtsBtn).toBeTruthy();
    act(() => offTtsBtn!.click());
    expect(view.host.textContent).toContain("语音合成当前已关闭");
    expect(view.host.querySelector(".iv-settings-status-card")?.textContent).toContain("已关闭（纯白板）");

    // Switch ASR to Built-in Local (~270 MB) and trigger on-demand download
    const localAsrBtn = Array.from(view.host.querySelectorAll<HTMLButtonElement>(".iv-preset-pill")).find((btn) =>
      btn.textContent?.includes("本地轻量")
    );
    expect(localAsrBtn).toBeTruthy();
    await act(async () => {
      localAsrBtn!.click();
      await flush();
    });
    expect(apiMock.localAsrStatus).toHaveBeenCalled();

    const downloadBtn = Array.from(view.host.querySelectorAll<HTMLButtonElement>(".iv-local-asr-card button")).find(
      (btn) => btn.textContent?.includes("一键下载并启用")
    );
    expect(downloadBtn).toBeTruthy();
    await act(async () => {
      downloadBtn!.click();
      await flush();
    });
    expect(apiMock.installLocalAsr).toHaveBeenCalledWith({ enableAfterInstall: true });
    expect(view.host.querySelector(".iv-local-asr-progress")?.textContent).toContain("50%");

    view.unmount();
  });

  it("lets users configure per-provider outbound proxy mode and custom proxy URL", async () => {
    const view = mountSettings("models");
    await act(flush);

    // Expand the first API provider card
    const providerToggle = view.host.querySelector<HTMLButtonElement>(".iv-provider-toggle");
    expect(providerToggle).toBeTruthy();
    act(() => providerToggle!.click());

    // Default proxy label should indicate Direct by default
    expect(view.host.textContent).toContain("出站代理");
    expect(view.host.textContent).toContain("默认（直连）");

    // Open the outbound proxy MenuButton and pick "自定义代理地址"
    const proxyMenuBtn = Array.from(view.host.querySelectorAll<HTMLButtonElement>(".iv-provider-config button")).find(
      (btn) => btn.textContent?.includes("默认（直连）")
    );
    expect(proxyMenuBtn).toBeTruthy();
    act(() => proxyMenuBtn!.click());

    const customOption = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"], [role="menuitem"], .menu-option, button')).find(
      (btn) => btn.textContent?.includes("自定义代理地址")
    );
    expect(customOption).toBeTruthy();
    act(() => customOption!.click());

    // Custom proxy URL input appears
    const proxyInput = view.host.querySelector<HTMLInputElement>('input[placeholder="http://127.0.0.1:7890"]');
    expect(proxyInput).toBeTruthy();
    expect(view.host.querySelector(".iv-provider-header")?.textContent).toContain("自定义代理");

    view.unmount();
  });
});
