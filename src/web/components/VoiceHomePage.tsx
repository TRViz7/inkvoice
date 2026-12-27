import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { History, Loader2, MessageSquarePlus, X } from "lucide-react";
import type {
  ApprovalRequest,
  BackgroundEvent,
  BootstrapPayload,
  ConversationMessage,
  ConversationRuntimeMode,
  GatewayEvent,
  ModelThinkingEffort,
  InkVoiceToolName,
  UpdateConversationSessionInput,
  VoiceFolio,
  WorkerWatch
} from "../../shared/types.js";
import { INKVOICE_THINKING_EFFORTS, resolveRuntimeSelection } from "../../shared/runtimeModels.js";
import {
  drawingSteps,
  existingInkIds,
  isReopenInkCommand,
  sketchNavigation,
  mergeUpdatedFolio,
  normalizeVoiceFolioPayload,
  resolveFolioEdit
} from "../../shared/voiceFolio.js";
import { boardLabel, MAX_INK_PAGE_STEPS } from "../../shared/voiceInk.js";
import { AGY_VOICE_WINDOW, inkContextBudget, needsDesign, referenceFrame } from '../../shared/inkDesign.js';
import { resolveInkEdits } from '../../shared/inkGeometry.js';
import { getInkVoiceApi, type InkVoiceWhiteboardApi, type VoiceHomeHostExtension } from "../sdkApi.js";
import { createConversationDraftStore } from "../conversationDraftStore.js";
import { type Locale, t } from "../i18n.js";
import { useRegisterOpenSession } from "../openSessions.js";
import { speakableTextFromMessage } from "../speechText.js";
import { readTurnPolicy } from "../voiceTurn.js";
import { createVoiceTask, editVoiceTask, type VoiceFrontlineResult, type VoiceTask } from '../../shared/voiceTasks.js';
import { useConversationSpeech, type VoiceSpeechLatencyEvent } from "../useConversationSpeech.js";
import { readInterruptionMode, storeInterruptionMode } from "../voiceInterruption.js";
import { VoiceLatencyTracker, type VoiceTurnLatency } from "../voiceLatency.js";
import { buildVoiceProactiveNotifications, type VoiceProactiveNotification } from "../voiceNotifications.js";
import { ModelMenu, RuntimeModeMenu, RuntimeModelMenu } from "./ModelMenus.js";
import { configuredModelsFromConfig, defaultConfiguredModel, isProductMainAgent } from "./uiShared.js";
import { InkLayout } from "../voiceSkins/InkLayout.js";
import type { InkPlaybackProgress, VoiceView } from "../voiceSkins/types.js";

import { designPreview, exportInkPng, exportInkSvg, readReferenceImage, reviewInk } from "../voiceSkins/inkReview.js";
import { isComposedInk, isHiddenDraft, type InkMode } from '../../shared/voiceInk.js';
import { readStoredInkMaterial } from "../voiceSkins/InkMaterials.js";
import { archivePage, readPage, sourceFile, type InkPage, type DeskPage } from '../voiceSkins/inkArchive.js';
import { continueCursor, inkContext, pendingMarks, newCursor, reopenPage, visibleSteps, type InkCursor, type UserInkMark } from "../voiceSkins/InkBoard.js";
import { compileSceneV2 } from "../voiceSkins/canvasSceneV2.js";
import { CanvasV2PlaybackState } from "../voiceSkins/canvasDiffPlayback.js";
import { applyPenEdits, editObjects, lockedTargets, objectId, type Edit } from '../voiceSkins/inkEditing.js';
import {
  applyCanvasOp,
  createEmptySceneV2,
  isCanvasDeskV2,
  isCanvasSceneEmpty,
  isCanvasSceneV2,
  isCanvasToolName,
  type CanvasSceneV2,
  type CanvasUserPatch
} from "../../shared/canvasV2/index.js";

const noMarks: UserInkMark[] = [];

function sceneV2ToDeskPage(scene: CanvasSceneV2, existing?: DeskPage, folioNumber = 1): DeskPage {
  return {
    id: scene.id,
    folioNumber: existing?.folioNumber ?? folioNumber,
    kind: "whiteboard",
    kicker: existing?.kicker ?? "WHITEBOARD",
    title: scene.title || "白板",
    version: Math.max(1, scene.revision),
    updatedAt: scene.updatedAt,
    sceneV2: scene,
    marks: (scene.userMarks as UserInkMark[]) ?? existing?.marks ?? [],
    material: existing?.material ?? readStoredInkMaterial(),
    pen: existing?.pen,
    past: existing?.past,
    future: existing?.future,
    inkCallId: existing?.inkCallId
  };
}

function readDesk(raw: string) {
  if (raw.length > 4000000) throw new Error('Oversized whiteboard');
  const saved = JSON.parse(raw);
  if (isCanvasDeskV2(saved)) {
    const pages: DeskPage[] = [];
    saved.pageOrder.forEach((id, idx) => {
      const scene = saved.pages[id];
      if (isCanvasSceneV2(scene)) {
        pages.push(reopenPage(sceneV2ToDeskPage(scene, undefined, idx + 1)));
      }
    });
    const active = saved.activePageId && pages.some((p) => p.id === saved.activePageId)
      ? saved.activePageId
      : pages.at(-1)?.id ?? null;
    return { pages, active };
  }
  const pages: DeskPage[] = saved.pages.map((p: DeskPage) => reopenPage(readPage({ ...p, marks: p.marks ?? saved.marks?.[p.id] }, true)));
  const active = saved.active === null ? null : pages.find(p => p.id === saved.active)?.id ?? pages.at(-1)?.id ?? null;
  return { pages, active };
}

function deskSnapshot(pages: DeskPage[], selected: string | null) {
  const active = pages.some(p => p.id === selected) ? selected : null;
  return JSON.stringify({ pages: pages.map(archivePage), active });
}

type DeskRun = {
  id: string;
  previous: string | null;
  result: string | null;
  pen: InkCursor;
  committedCalls: Set<string>;
  committedSteps: Set<string>;
  appendSeeded?: boolean;
  draft?: InkPage;
  legacy?: { page: InkPage; mode: "push" | "update" };
  drawing?: string;
  selection?: "tab" | "live";
};

function hasSelectedPrototype(page: DeskPage, selection?: string[]) {
  if (!selection?.length) return false;
  const steps = resolveInkEdits(visibleSteps(page));
  return new Set(selection.map(id => referenceFrame(steps, id)).filter(Boolean)).size === 1;
}

function resolveDeskEdit(base: DeskPage | undefined, incoming: VoiceFolio, mode: 'push' | 'update' | 'clear') {
  if (!base?.ink || !incoming.ink) return incoming;
  const targets = existingInkIds(base);
  for (const mark of base.marks ?? []) if (mark.points) targets.add(mark.id);
  const page = resolveFolioEdit(incoming, mode, targets);
  const locked = lockedTargets(base.ink);
  if (!locked.size || !page.ink || (page.ink.operation !== 'append' && mode !== 'update')) return page;
  const steps = page.ink.steps.filter(s => !(s.to && locked.has(s.to) && (s.op === 'erase' || s.op === 'transform')));
  return { ...page, ink: { ...page.ink, operation: 'append' as const, steps, overrides: undefined } };
}

function revisePage({ past = [], future = [], ...current }: DeskPage, next: InkPage, message = "", livePen?: InkCursor): DeskPage {
  const append = next.ink?.operation === "append" && current.kind === "whiteboard";
  const pen = append ? (livePen ?? continueCursor(current)) : (livePen ?? newCursor());
  const base: VoiceFolio = append && current.pen?.interrupted
    ? { ...current, diagram: undefined, ink: { ...current.ink, operation: "replace", steps: visibleSteps(current) } }
    : current;
  const marks=applyPenEdits(current.marks ?? noMarks,next.ink?.steps ?? [],current.ink?.overrides);
  if (append && next.ink?.steps.some(s => s.op === 'transform' || s.op === 'erase')) {
    pen.editFrom = base.ink?.steps.length;
  }
  return { ...mergeUpdatedFolio(base, next, message), marks, material:current.material, inkCallId: next.inkCallId, pen, past: [...past.slice(-9), current] };
}

export function VoiceHomePage({
  data,
  locale,
  onWorkspaceChange,
  pendingApprovals = [],
  backgroundEvents = [],
  apiClient,
  hostExtension
}: {
  data: BootstrapPayload;
  locale: Locale;
  onWorkspaceChange?: (id: string) => Promise<void>;
  pendingApprovals?: ApprovalRequest[];
  backgroundEvents?: BackgroundEvent[];
  apiClient?: InkVoiceWhiteboardApi;
  hostExtension?: VoiceHomeHostExtension;
}) {
  const api = apiClient ?? getInkVoiceApi();
  const resolveAssetPath = hostExtension?.withAssetBasePath ?? ((path: string) => path);
  const assistantName = hostExtension?.assistantName ?? "InkVoice";
  const cardsExt = hostExtension?.cards;
  const workerFollowExt = hostExtension?.workerFollow;
  const savingCard = Boolean(cardsExt?.savingCard);
  const savedCardFolioId = cardsExt?.savedCardFolioId ?? null;
  const clearSavedCard = useCallback((folioId?: string) => {
    cardsExt?.clearSavedCard(folioId);
  }, [cardsExt]);
  const board = data.activeBoard ?? data.boards[0] ?? null;
  const agents = board ? data.agents.filter((agent) => !agent.boardId || agent.boardId === board.id) : [];
  const agent = agents.find((item) => !item.boardId && isProductMainAgent(item)) ?? agents.find((item) => !item.boardId) ?? agents[0] ?? null;
  const queryClient = useQueryClient();
  const isVoiceRuntimeIndependent = data.config.voiceRuntime != null;
  const effectiveVoiceRuntime = useMemo(
    () =>
      data.config.voiceRuntime ??
      data.config.mainRuntime ?? {
        mode: "inkvoice" as const,
        modelId: null,
        thinkingEffort: null,
        skipPermissionPrompts: false
      },
    [data.config.mainRuntime, data.config.voiceRuntime]
  );
  const defaultVoiceRuntimeMode: ConversationRuntimeMode = effectiveVoiceRuntime.mode;
  const voiceRuntimeConfigKey = useMemo(
    () =>
      JSON.stringify([
        isVoiceRuntimeIndependent,
        effectiveVoiceRuntime.mode,
        effectiveVoiceRuntime.modelId ?? null,
        effectiveVoiceRuntime.thinkingEffort ?? null,
        effectiveVoiceRuntime.skipPermissionPrompts ?? null
      ]),
    [effectiveVoiceRuntime, isVoiceRuntimeIndependent]
  );
  const models = useMemo(() => configuredModelsFromConfig(data.config), [data.config]);
  const [turnPolicy, setTurnPolicy] = useState(readTurnPolicy);
  const autoDetector = models.find(item => item.id === data.config.auxiliaryModels?.fastModelId) ?? models.find(item => /deepseek.*flash/i.test(item.model));
  const detector = turnPolicy.modelId === "auto"
    ? autoDetector
    : turnPolicy.modelId === "local" || turnPolicy.modelId === ""
      ? undefined
      : models.find(item => item.id === turnPolicy.modelId);
  const resolvedTurnModelId = detector?.id ?? (turnPolicy.modelId === "" ? "" : "local");
  const defaultModel = defaultConfiguredModel(data.config) ?? models[0] ?? null;
  const [selectedModelId, setSelectedModelId] = useState<string | null>(() => {
    if (effectiveVoiceRuntime.mode === "inkvoice" && effectiveVoiceRuntime.modelId && models.some((item) => item.id === effectiveVoiceRuntime.modelId)) {
      return effectiveVoiceRuntime.modelId;
    }
    return defaultModel?.id ?? null;
  });
  const model = useMemo(() => models.find((item) => item.id === selectedModelId) ?? defaultModel, [defaultModel, models, selectedModelId]);
  const [thinkingEffort, setThinkingEffort] = useState<ModelThinkingEffort>(() => {
    if (effectiveVoiceRuntime.mode === "inkvoice" && effectiveVoiceRuntime.thinkingEffort) {
      return effectiveVoiceRuntime.thinkingEffort as ModelThinkingEffort;
    }
    const initialModel =
      effectiveVoiceRuntime.mode === "inkvoice" && effectiveVoiceRuntime.modelId
        ? models.find((item) => item.id === effectiveVoiceRuntime.modelId) ?? defaultModel
        : defaultModel;
    return initialModel?.thinking?.effort ?? "medium";
  });
  const [runtimeMode, setRuntimeMode] = useState<ConversationRuntimeMode>(() => defaultVoiceRuntimeMode);
  const [skipPermissionPrompts, setSkipPermissionPrompts] = useState<boolean>(() =>
    effectiveVoiceRuntime.skipPermissionPrompts ?? (defaultVoiceRuntimeMode !== "inkvoice")
  );
  const [cliSelections, setCliSelections] = useState<Partial<Record<ConversationRuntimeMode, { modelId?: string | null; thinkingEffort?: string | null }>>>(() =>
    effectiveVoiceRuntime.mode !== "inkvoice"
      ? { [effectiveVoiceRuntime.mode]: { modelId: effectiveVoiceRuntime.modelId ?? null, thinkingEffort: effectiveVoiceRuntime.thinkingEffort ?? null } }
      : {}
  );
  const selectionEditedRef = useRef(false);
  const preferenceWriteRef = useRef(Promise.resolve());
  const appliedVoiceConfigKeyRef = useRef<string>(voiceRuntimeConfigKey);
  const [runtimeRefreshing, setRuntimeRefreshing] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const activeTurnIdRef = useRef<string | null>(null);
  activeTurnIdRef.current = activeTurnId;
  // Ephemeral Voice Frontline state (strictly in-memory, NEVER persisted to main session history)
  const [frontline, setFrontline] = useState<{
    userText: string;
    reply: string | null;
    thinking: boolean;
    fromVoice: boolean;
    turnId: string | null;
  } | null>(null);
  const frontlineHistoryRef = useRef<Array<{ role: "user" | "assistant"; text: string }>>([]);
  const discussionRef = useRef<VoiceTask['discussion']>(undefined);
  const [referenceRequest, setReferenceRequest] = useState<{ text: string; fromVoice: boolean; discussion?: VoiceTask['discussion'] }>();
  const [sendingReference, setSendingReference] = useState(false);
  const frontlineAbortRef = useRef<AbortController | null>(null);
  const [queuedPrompts, renderQueue] = useState<VoiceTask[]>([]);
  const queuedPromptsRef = useRef(queuedPrompts);
  const setQueuedPrompts = useCallback((items: VoiceTask[]) => {
    queuedPromptsRef.current = items;
    renderQueue(items);
  }, []);
  const [draining, setDraining] = useState(false);
  const [failedTask, setFailedTask] = useState<VoiceTask | null>(null);
  const routeTail = useRef(Promise.resolve());
  const routeGeneration = useRef(0);
  const [routing, setRouting] = useState(0);
  const speakTextRef = useRef<(text: string) => void>(() => undefined);
  const claimVoiceTurnRef = useRef<(turnId?: string | null) => void>(() => undefined);
  const clearVoiceOwnershipRef = useRef<() => void>(() => undefined);
  const voiceConversationRef = useRef(false);
  const inkProgressRef = useRef<InkPlaybackProgress | null>(null);
  const stepNarrationHistoryRef = useRef<{ turnId: string | null; spoken: Set<string> }>({ turnId: null, spoken: new Set() });
  const busyFrontlineRef = useRef<((rawMessage: string, options?: { speak?: boolean }) => Promise<"frontline" | "interrupted" | "local">) | null>(null);
  const [interruptionMode, setInterruptionMode] = useState(readInterruptionMode);
  const [folioPreview, setFolioPreview] = useState<VoiceFolio | null>(null);
  const reviewedTurn = useRef<string | null>(null);
  const previewRef = useRef<VoiceFolio | null>(null);
  previewRef.current = folioPreview;
  const deskTurnRef = useRef<string | null>(null);
  const heldDeskUpdatesRef = useRef<Array<() => void> | null>(null);
  const finishedTurnsRef = useRef(new Set<string>());
  const cancellingRef = useRef(new Map<string, Promise<void>>());
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [holdMode, setHoldMode] = useState(() => {
    try { return localStorage.getItem("inkvoice.voice.talk-mode") === "hold"; } catch { return false; }
  });
  const [recordOnly, setRecordOnly] = useState(() => {
    try { return localStorage.getItem('inkvoice.voice.input-mode') === 'record'; } catch { return false; }
  });
  useEffect(() => {
    const syncPreferences = () => {
      try {
        setHoldMode(localStorage.getItem("inkvoice.voice.talk-mode") === "hold");
        setRecordOnly(localStorage.getItem("inkvoice.voice.input-mode") === "record");
      } catch { /* Session only. */ }
      setInterruptionMode(readInterruptionMode());
      setTurnPolicy(readTurnPolicy());
    };
    window.addEventListener("inkvoice-preferences-changed", syncPreferences);
    window.addEventListener("storage", syncPreferences);
    return () => {
      window.removeEventListener("inkvoice-preferences-changed", syncPreferences);
      window.removeEventListener("storage", syncPreferences);
    };
  }, []);
  const pushToTalk = !recordOnly && holdMode;
  const manualInput = recordOnly || pushToTalk;
  const [proactiveNotificationsOn, setProactiveNotificationsOn] = useState(() => workerFollowExt?.enabled ?? true);
  const lastHostWorkerFollowRef = useRef<boolean | undefined>(workerFollowExt?.enabled);
  useEffect(() => {
    if (workerFollowExt && workerFollowExt.enabled !== lastHostWorkerFollowRef.current) {
      lastHostWorkerFollowRef.current = workerFollowExt.enabled;
      setProactiveNotificationsOn(workerFollowExt.enabled);
    }
  }, [workerFollowExt?.enabled]);
  const [sessionStreamOpen, setSessionStreamOpen] = useState(false);
  const [hasHistory, setHasHistory] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyLoadingEarlier, setHistoryLoadingEarlier] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyMessages, setHistoryMessages] = useState<ConversationMessage[]>([]);
  const [historyOldestSeq, setHistoryOldestSeq] = useState(0);
  const [historyHasMoreBefore, setHistoryHasMoreBefore] = useState(false);
  const [resettingContext, setResettingContext] = useState(false);
  const [topicSeq, setTopicSeq] = useState(0);
  const [contextNotice, setContextNotice] = useState<string | null>(null);

  // Ink Folio desk state
  const [folios, setFolios] = useState<DeskPage[]>([]);
  const [loadedInkCacheKey, setLoadedInkCacheKey] = useState<string | null>(null);
  const [deskConflict,setDeskConflict] = useState(false);
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const flushDesk = useRef<(() => Promise<boolean>) | null>(null);
  const inkCacheKey = board?.id ? `${board.id}:${topicSeq}` : null;
  const syncDesk=useRef<{key:string;topic:number;revision:number;last:string;tail:Promise<void>;blocked:boolean;hasArchive:boolean} | null>(null);
  /** Persistent Canvas V2 cursor per page ID (never remounts InkBoard across preview -> commit -> multi-layer updates). */
  const v2PageCursorsRef = useRef<Map<string, InkCursor>>(new Map());
  /** Highest committed V2 revision per page ID to drop late stale preview packets after commit. */
  const committedV2RevRef = useRef<Map<string, number>>(new Map());
  /** Standalone live Canvas V2 streaming overlay (merged in-place into selectedFolio; never touches V1 folioPreview). */
  const [canvasPreview, setCanvasPreview] = useState<{ pageId: string; scene: CanvasSceneV2 } | null>(null);
  const canvasPreviewRef = useRef(canvasPreview);
  canvasPreviewRef.current = canvasPreview;
  const foliosRef = useRef(folios);
  foliosRef.current = folios;

  const [previewMarks,setPreviewMarks] = useState<UserInkMark[]>([]);
  const previewMarksRef = useRef(previewMarks);
  previewMarksRef.current=previewMarks;
  const [selectedObjectIdsByFolio, setSelectedObjectIdsByFolio] = useState<Record<string, string[]>>({});
  const selectedObjectIdsRef = useRef(selectedObjectIdsByFolio);
  selectedObjectIdsRef.current = selectedObjectIdsByFolio;
  const latencyTrackerRef = useRef(new VoiceLatencyTracker());
  const [latency, setLatency] = useState<VoiceTurnLatency | null>(null);
  useEffect(() => latencyTrackerRef.current.subscribe(setLatency), []);
  const [deskVisible, setDeskVisible] = useState(true);
  const visibleSheet = useRef(false);
  visibleSheet.current = deskVisible;
  const [activeFolioId, setActiveFolioId] = useState<string | null>(null);
  const [pendingHandoff, setPendingHandoff] = useState<{
    requestId: string;
    boardId: string;
    prompt: string;
  } | null>(null);
  const [handoffNote, setHandoffNote] = useState("");
  const [submittingHandoff, setSubmittingHandoff] = useState(false);
  const [deskWhisper, setDeskWhisper] = useState<string | null>(null);
  const deskWhisperRef = useRef<string | null>(null);
  deskWhisperRef.current = deskWhisper;
  const [pendingUserEcho, setPendingUserEcho] = useState<PendingUserEcho | null>(null);
  const [textComposerOpen, setTextComposerOpen] = useState(false);
  const [textComposerDraftStore] = useState(() => createConversationDraftStore());

  useEffect(() => {
    if (!inkCacheKey || !board?.id) return;
    const boardId=board.id;
    let cancelled = false;
    setDeskConflict(false);
    setSelectedObjectIdsByFolio({});
    const load=async()=>{
      let remote;
      try {remote=await api.getInkDesk(boardId);} catch { /* Local draft remains usable offline. */ }
      if(cancelled) return;
      const prefix=`inkvoice:voice-ink:v1:${boardId}`;
      let topic=remote?.topic ?? topicSeq;
      try {
        if (remote) localStorage.setItem(prefix+':topic',String(topic));
        else if (!topic) topic=Number(localStorage.getItem(prefix+':topic')) || 0;
      } catch { /* Storage disabled. */ }
      const key=`${prefix}:${topic}`;
      let raw=remote?.payload;
      let revision=remote?.revision ?? 0;
      let conflict=false;
      let cleanOfflineCopy=false;
      try {
        const cached=localStorage.getItem(key);
        const pending=localStorage.getItem(key+':pending')==='1';
        const base=Number(localStorage.getItem(key+':revision')) || 0;
        if (!remote) revision=base;
        if(cached && (!raw || pending)) {
          conflict=!!remote && pending && raw!==cached && revision!==base;
          cleanOfflineCopy=!remote && !pending && base>0;
          raw=cached;
        }
        if (remote?.payload && raw===remote.payload) {
          localStorage.setItem(key,raw);
          localStorage.setItem(key+':revision',String(revision));
          localStorage.removeItem(key+':pending');
        }
      } catch { /* Storage disabled. */ }
      const sync={key,topic,revision,last:'',tail:Promise.resolve(),blocked:conflict,hasArchive:!!raw};
      syncDesk.current=sync;
      try {
        if(raw){
          const { pages, active } = readDesk(raw);
          const hasEmptyV2 = pages.some((p) => Boolean(p.sceneV2 && isCanvasSceneEmpty(p.sceneV2)));
          const visiblePages = pages.filter((p) => !p.sceneV2 || !isCanvasSceneEmpty(p.sceneV2));
          for (const p of visiblePages) {
            if (p.sceneV2) {
              if (p.pen) v2PageCursorsRef.current.set(p.id, p.pen);
              committedV2RevRef.current.set(p.id, Math.max(committedV2RevRef.current.get(p.id) ?? 0, p.sceneV2.revision));
            }
          }
          const current=foliosRef.current;
          const currentIds = new Set(current.map(p => p.id));
          const restored=visiblePages.filter(p=>!currentIds.has(p.id));
          setFolios([...restored,...current]);
          // Start fresh on a clean blank whiteboard on page load / refresh while keeping all
          // saved boards in history (unless an active turn already attached a live board).
          const startBlank = !current.length && !activeTurnIdRef.current;
          if (startBlank) {
            setActiveFolioId(null);
            // Quietly detach server activePageId (and prune stale empty V2 pages) without creating any blank page.
            if (api.patchCanvasV2 && pages.some((p) => Boolean(p.sceneV2)) && (active !== null || hasEmptyV2)) {
              void api.patchCanvasV2({ boardId, setActivePageId: null }).then((res) => {
                if (syncDesk.current === sync) sync.revision = Math.max(sync.revision, res.deskRevision);
              }).catch(() => undefined);
            }
          } else if (!current.length) {
            setActiveFolioId(active && visiblePages.some((p) => p.id === active) ? active : null);
          }
          folioCounterRef.current=Math.max(folioCounterRef.current,...visiblePages.map(p=>p.folioNumber));
          if((raw===remote?.payload || cleanOfflineCopy) && !current.length) {
            sync.last=deskSnapshot(visiblePages, startBlank ? null : active);
          }
          if(conflict) {
            setDeskConflict(true);
            setSubmitError('白板在其他设备上有更新。当前显示本地副本，可在对话设置中备份并加载云端版本。');
          }
        }
      } catch {
        sync.blocked=true;
        syncDesk.current=null;
        setSubmitError('白板存档无法读取，已保留原文件。');
      }
      setLoadedInkCacheKey(inkCacheKey);
    };
    void load();
    return () => { cancelled = true; syncDesk.current=null; };
  }, [inkCacheKey,board?.id,topicSeq]);

  useEffect(() => {
    const sync=syncDesk.current,boardId=board?.id;
    if (!sync || !boardId || loadedInkCacheKey !== inkCacheKey) return;
    // Canvas V2 pages are server-authoritative (persisted directly by tools & /api/whiteboard/v2/patch).
    if (folios.some((p) => p.kind === "whiteboard" && p.sceneV2)) return;
    const pages=folios.filter(p=>p.kind==='whiteboard' && p.ink);
    // Persist a deliberate empty archive, but never replace a missing desk during startup.
    if(!pages.length && !sync.hasArchive) return;
    sync.hasArchive = true;
    let payload:string|undefined;
    const cache=()=>{
      payload=deskSnapshot(pages, activeFolioId);
      if(sync.last===payload) return;
      if(payload.length>4000000 || pages.some(p=>(p.ink?.steps.length??0)>MAX_INK_PAGE_STEPS || (p.marks?.length??0)>4096)) {
        payload=undefined;
        setSubmitError('白板存档过大，请导出备份。');
        return;
      }
      try {
        localStorage.setItem(sync.key,payload);
        if(!sync.blocked) localStorage.setItem(sync.key+':revision',String(sync.revision));
        localStorage.setItem(sync.key+':pending','1');
      } catch { /* Server can still save. */ }
    };
    const flush=()=>{
      if(!payload) cache();
      const snapshot=payload;
      if(!snapshot || sync.last===snapshot || sync.blocked) return;
      sync.last=snapshot;
      sync.tail=sync.tail.then(async()=>{
        if(sync.blocked) return;
        const saved=await api.saveInkDesk(boardId,sync.topic,sync.revision,snapshot);
        sync.revision=saved.revision;
        if(syncDesk.current===sync) setSubmitError(error=>error==='白板暂未同步，联网后重试。'?null:error);
        try {
          localStorage.setItem(sync.key+':revision',String(saved.revision));
          if(localStorage.getItem(sync.key)===snapshot) localStorage.removeItem(sync.key+':pending');
        }catch { /* No local copy. */ }
      }).catch((error)=>{
        sync.last='';
        sync.blocked=error instanceof Error && error.message==='Whiteboard changed on another device.';
        if(syncDesk.current===sync) {
          setDeskConflict(sync.blocked);
          setSubmitError(sync.blocked ? '其他设备已修改白板。可在对话设置中备份并加载云端版本。' : '白板暂未同步，联网后重试。');
        }
      });
    };
    flushDesk.current = async () => {
      flush();
      await sync.tail;
      return !sync.blocked && !!payload && sync.last === payload;
    };
    if (!pages.length) flush();
    const localTimer=setTimeout(cache,80);
    const timer=setTimeout(flush,420);
    window.addEventListener('pagehide',flush);
    window.addEventListener('online',flush);
    return ()=>{
      flushDesk.current = null;
      clearTimeout(timer);
      clearTimeout(localTimer);
      window.removeEventListener('pagehide',flush);
      window.removeEventListener('online',flush);
      if(syncDesk.current!==sync && !sync.blocked) flush();
    };
  }, [folios, inkCacheKey, loadedInkCacheKey,board?.id,activeFolioId]);

  const sessionIdRef = useRef<string | null>(null);
  const messagesRef = useRef<ConversationMessage[]>([]);
  const pendingUserEchoIdRef = useRef(0);
  const syncedBoardIdRef = useRef<string | null>(null);
  const sessionCreationRef = useRef<Promise<string> | null>(null);
  const locallySubmittedTurnIdsRef = useRef(new Set<string>());
  const latestSeqRef = useRef(0);
  const toolCallNameByIdRef = useRef(new Map<string, InkVoiceToolName>());
  const deskRunRef = useRef<DeskRun | null>(null);
  const [previewSelected, setPreviewSelected] = useState(false);
  const folioCounterRef = useRef(0);
  const activeFolioIdRef = useRef<string | null>(null);
  const restoreRequest = useRef(0);
  const contextNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [foregroundTurnId, setForegroundTurnId] = useState<string | null>(null);
  useRegisterOpenSession(sessionId);

  const showContextNotice = useCallback((text: string) => {
    setContextNotice(text);
    if (contextNoticeTimerRef.current) clearTimeout(contextNoticeTimerRef.current);
    contextNoticeTimerRef.current = setTimeout(() => {
      setContextNotice(null);
      contextNoticeTimerRef.current = null;
    }, 4_000);
  }, []);

  useEffect(() => {
    return () => {
      if (contextNoticeTimerRef.current) clearTimeout(contextNoticeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    activeFolioIdRef.current = activeFolioId;
  }, [activeFolioId]);

  const refreshingDesk = useRef<typeof syncDesk.current>(null);
  const deskBusy = useRef(false);
  deskBusy.current = resettingContext || switchingWorkspace || savingCard;
  const refreshDesk = useCallback(async () => {
    const sync = syncDesk.current;
    const boardId = board?.id;
    if (!sync || !boardId || loadedInkCacheKey !== inkCacheKey || refreshingDesk.current === sync) return;
    const current = foliosRef.current;
    const selected = activeFolioIdRef.current;
    const tail = sync.tail;
    const idle = () => syncDesk.current === sync && !sync.blocked && sync.tail === tail && !deskBusy.current &&
      !activeTurnIdRef.current && current === foliosRef.current && selected === activeFolioIdRef.current &&
      !document.querySelector('.ink-viewport[data-editing],.ink-node-dialog,.ink-history-row form');
    if (!idle()) return;
    refreshingDesk.current = sync;
    try {
      await tail;
      if (!idle()) return;
      const remote = await api.getInkDesk(boardId, { topic: sync.topic, revision: sync.revision });
      if (!idle() || remote.revision < sync.revision ||
          (remote.revision === sync.revision && remote.topic === sync.topic)) return;
      // A local change may still be inside the autosave debounce window (legacy V1 only; V2 is server-authoritative).
      const hasV2 = current.some(p => p.kind === 'whiteboard' && p.sceneV2);
      const boards = current.filter(p => p.kind === 'whiteboard' && (p.ink || p.sceneV2));
      if (!hasV2 && (boards.length || sync.hasArchive) && deskSnapshot(boards, selected) !== sync.last) return;
      const prefix = `inkvoice:voice-ink:v1:${boardId}`;
      const key = `${prefix}:${remote.topic}`;
      try {
        if (!hasV2 && localStorage.getItem(key + ':pending') === '1') return;
      } catch { /* Storage may be disabled. */ }
      if (!remote.payload) {
        if (!sync.hasArchive && !boards.length) Object.assign(sync, { key, topic: remote.topic });
        return;
      }
      const saved = readDesk(remote.payload);
      const previous = new Map(boards.map(page => [page.id, page]));
      const pages = saved.pages
        .filter((page) => !page.sceneV2 || !isCanvasSceneEmpty(page.sceneV2) || page.id === selected)
        .map(page => {
        const old = previous.get(page.id);
        if (page.sceneV2) {
          if (old?.sceneV2 && old.sceneV2.revision === page.sceneV2.revision) return old;
          const cursor = v2PageCursorsRef.current.get(page.id) ?? old?.pen ?? page.pen ?? newCursor(0);
          const playback = cursor.v2Playback ?? (cursor.v2Playback = new CanvasV2PlaybackState());
          playback.markAllComplete(compileSceneV2(page.sceneV2).groups);
          v2PageCursorsRef.current.set(page.id, cursor);
          committedV2RevRef.current.set(page.id, Math.max(committedV2RevRef.current.get(page.id) ?? 0, page.sceneV2.revision));
          return { ...page, pen: cursor };
        }
        // Keep undo history and camera only for unchanged pages.
        return old && JSON.stringify(archivePage(old)) === JSON.stringify(archivePage(page)) ? old : page;
      });
      const temporary = current.filter(p => p.kind !== 'whiteboard');
      // Stay on the fresh blank whiteboard when user hasn't opened a historical page in this topic.
      const active =
        sync.topic === remote.topic && selected === null
          ? null
          : selected && sync.topic === remote.topic && (!previous.has(selected) || pages.some(p => p.id === selected))
            ? selected
            : saved.active && pages.some(p => p.id === saved.active)
              ? saved.active
              : null;
      Object.assign(sync, { key, topic: remote.topic, revision: remote.revision, hasArchive: true, last: deskSnapshot(pages, active) });
      try {
        localStorage.setItem(key, remote.payload);
        localStorage.setItem(key + ':revision', String(remote.revision));
        localStorage.setItem(prefix + ':topic', String(remote.topic));
      } catch { /* The in-memory copy is still current. */ }
      folioCounterRef.current = Math.max(folioCounterRef.current, ...pages.map(p => p.folioNumber));
      setFolios([...pages, ...temporary]);
      setActiveFolioId(active);
      setSelectedObjectIdsByFolio(ids => Object.fromEntries(Object.entries(ids).filter(([id]) => pages.some(p => p.id === id && p === previous.get(id)))));
    } catch { /* A failed background read must not replace the local desk. */ }
    finally { if (refreshingDesk.current === sync) refreshingDesk.current = null; }
  }, [board?.id, loadedInkCacheKey, inkCacheKey]);

  useEffect(() => {
    const resume = () => { if (!document.hidden) void refreshDesk(); };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', restore);
    window.addEventListener('online', resume);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', restore);
      window.removeEventListener('online', resume);
    };
  }, [refreshDesk]);

  const canResumeTranscript = loadedInkCacheKey === inkCacheKey && syncDesk.current?.hasArchive === false;
  const recentInk = useQuery({
    queryKey: ["recent-voice-ink", board?.id, sessionId, topicSeq],
    queryFn: () => api.getLatestVoiceWhiteboard(board!.id),
    enabled: Boolean(canResumeTranscript && board && sessionId && hasHistory && !resettingContext && !activeTurnId && !folios.length),
    gcTime: 0, retry: false
  });

  const runtimeCapabilitiesQuery = useQuery({
    queryKey: ["voice-runtime-capabilities", runtimeMode, board?.id ?? null],
    queryFn: () => api.getRuntimeCapabilities(runtimeMode, { boardId: board?.id }),
    enabled: Boolean(board),
    staleTime: 60_000
  });
  const inkVoiceRuntimeModels = useMemo(
    () => (runtimeCapabilitiesQuery.data?.runtimeMode === "inkvoice" ? runtimeCapabilitiesQuery.data.models : undefined),
    [runtimeCapabilitiesQuery.data]
  );
  const cliRuntimeSelection = useMemo(
    () => resolveRuntimeSelection(runtimeCapabilitiesQuery.data, cliSelections[runtimeMode]),
    [cliSelections, runtimeMode, runtimeCapabilitiesQuery.data]
  );

  const workerWatches = workerFollowExt?.watches ?? [];

  const notifications = useMemo(
    () => buildVoiceProactiveNotifications({
      locale,
      boardId: board?.id ?? null,
      pendingApprovals,
      backgroundEvents,
      workerWatches
    }),
    [backgroundEvents, board?.id, locale, pendingApprovals, workerWatches]
  );
  const proactiveNotifications = useMemo(() => proactiveNotificationsOn ? notifications : [], [notifications, proactiveNotificationsOn]);

  useEffect(() => {
    workerFollowExt?.onSessionIdChange?.(sessionId);
  }, [sessionId, workerFollowExt]);

  const showSavedPage = useCallback((id: string) => {
    if (deskRunRef.current) deskRunRef.current.selection = "tab";
    setPreviewSelected(false);
    setFolios(pages => pages.map(page => {
      if (page.id !== id) return page;
      if (page.sceneV2 && id === activeFolioIdRef.current) return page;
      const reopened = reopenPage(page);
      if (reopened.sceneV2 && reopened.pen) v2PageCursorsRef.current.set(reopened.id, reopened.pen);
      return reopened;
    }));
    setActiveFolioId(id);
    setDeskVisible(true);
    if (board?.id && api.patchCanvasV2 && foliosRef.current.some((p) => p.id === id && p.sceneV2)) {
      void api.patchCanvasV2({ boardId: board.id, setActivePageId: id }).catch(() => undefined);
    }
  }, [api, board?.id]);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  messagesRef.current = messages;

  useEffect(() => {
    // Switching boards reuses the same global fixed voice session; only clear board-local desk folios
    // and mark board sync dirty so backend target board context stays aligned.
    syncedBoardIdRef.current = null;
    restoreRequest.current++;
    deskTurnRef.current = null;
    setFolioPreview(null);
    setCanvasPreview(null);
    heldDeskUpdatesRef.current = null;
    toolCallNameByIdRef.current.clear();
    deskRunRef.current = null;
    v2PageCursorsRef.current.clear();
    committedV2RevRef.current.clear();
    folioCounterRef.current = 0;
    setFolios([]);
    setActiveFolioId(null);
    cardsExt?.clearSavedCard();
    routeGeneration.current++;
    frontlineAbortRef.current?.abort();
    frontlineAbortRef.current = null;
    frontlineHistoryRef.current = [];
    discussionRef.current = undefined;
    setReferenceRequest(undefined);
    setFrontline(null);
    setQueuedPrompts([]);
  }, [board?.id]);

  useEffect(() => {
    if (model) return;
    setSelectedModelId(defaultModel?.id ?? null);
    setThinkingEffort(defaultModel?.thinking?.effort ?? "medium");
  }, [defaultModel, model]);

  const presentPage = useCallback((turnId: string, incoming: InkPage, mode: "push" | "update", message = "") => {
    const run = deskRunRef.current;
    if (run && run.id !== turnId) return;
    if (incoming.kind === 'whiteboard' && incoming.diagram && !incoming.ink) {
      incoming = { ...incoming, diagram: undefined, ink: { operation: 'replace', steps: drawingSteps(incoming) } };
    }
    const previous = run?.result === "cleared" ? null : run?.result;
    const append = incoming.ink?.operation === "append";
    const drawing = incoming.ink && !append ? JSON.stringify(incoming.ink.steps) : undefined;
    if (drawing && drawing === run?.drawing && mode === "push") return;
    const replace = previous && (mode === "update" || append);
    const reviseSheet = incoming.kind === "whiteboard" && (append || mode === "update");
    const baseSheet = reviseSheet && !previous && run?.previous && foliosRef.current.find(p => p.id === run.previous && p.kind === "whiteboard");
    const number = replace || baseSheet ? folioCounterRef.current : ++folioCounterRef.current;
    const id = replace ? previous : baseSheet ? baseSheet.id : `desk-${turnId}-${number}`;
    const pen = run?.pen ?? newCursor();
    // An in-place replacement can also have a live preview. Only an append
    // without a seeded cursor needs to inherit the previous sheet's progress.
    const livePen = append === Boolean(run?.appendSeeded) ? pen : undefined;
    const baseId = run?.previous;
    if (run) {
      run.result = id;
      run.drawing = drawing;
      if (incoming.ink) run.legacy = undefined;
      run.pen = newCursor();
      run.appendSeeded = false;
    }
    setFolioPreview(null);
    setDeskVisible(true);
    setFolios(current => {
      if (baseSheet) return current.map(item => item.id === id ? revisePage(item, incoming, message, livePen) : item);
      if (replace) {
        return current.map(item => item.id !== id ? item : mode === "update" || append ? revisePage(item, incoming, message, livePen)
          : { ...mergeUpdatedFolio(item, incoming), pen, version: 1 });
      }
      // Keep document revisions available for comparison. Sketch edits use undo on the same sheet.
      const base = mode === "update" && !previous ? current.find(item => item.id === baseId) : null;
      const page = base ? mergeUpdatedFolio(base, incoming) : incoming;
      const created = { ...page, id, pen, folioNumber: number, marks:incoming.marks, material:incoming.material??readStoredInkMaterial() };
      return [...current, created];
    });
    const selection = run?.selection;
    if (selection !== "tab") setActiveFolioId(current => !run || !current || selection === "live" || current === (previous ?? baseId) ? id : current);
    cardsExt?.clearSavedCard();
  }, []);

  const publishDraft = useCallback((turnId: string) => {
    const run = deskRunRef.current;
    if (run?.id !== turnId || !run.draft || cancellingRef.current.has(turnId)) return;
    const draft = run.draft;
    run.draft = undefined;
    presentPage(turnId, draft, 'push');
  }, [presentPage]);

  const applyFolioFromTool = useCallback((turnId: string, callId: string, rawOutput: Record<string, unknown> | null) => {
    const run = deskRunRef.current;
    if (run && (run.id !== turnId || run.committedCalls.has(callId))) return;
    run?.committedCalls.add(callId);
    setFolioPreview(null);
    if (!rawOutput) return;
    const rawFolio = rawOutput.folio && typeof rawOutput.folio === "object"
      ? { ...(rawOutput.folio as Record<string, unknown>), mode: rawOutput.mode }
      : rawOutput;
    const payload = normalizeVoiceFolioPayload(rawFolio, {
      fallbackId: `folio-${Date.now()}`
    });

    if (payload.mode === "clear") {
      if (deskRunRef.current) {
        deskRunRef.current.result = "cleared";
        deskRunRef.current.previous = null;
        deskRunRef.current.legacy = undefined;
        deskRunRef.current.draft = undefined;
        deskRunRef.current.drawing = undefined;
      }
      setDeskVisible(false);
      setActiveFolioId(null);
      return;
    }
    // Both wire payloads are normalized by the gateway. Compare before merging
    // into the sheet, which can rename IDs and attach relative coordinates.
    const steps = (rawOutput.folio as VoiceFolio | undefined)?.ink?.steps ?? payload.folio?.ink?.steps;
    if (steps) run?.committedSteps.add(JSON.stringify(steps));
    // Older agents may still send a separate graph before the handwritten call.
    // Defer that fallback until the turn ends so it never flashes under the pen.
    if (payload.folio?.kind === "whiteboard" && payload.folio.diagram && run?.id === turnId) {
      if (!run.drawing) run.legacy = { page: { ...payload.folio, inkCallId: callId }, mode: payload.mode };
      return;
    }
    if (payload.folio) {
      const base = run?.draft ?? foliosRef.current.find(page => page.id === (run?.result ?? run?.previous));
      const incoming = {
        marks: previewMarksRef.current,
        ...resolveDeskEdit(base, payload.folio, payload.mode),
        inkCallId: callId
      };
      const user = messagesRef.current.find(m => m.turnId === turnId && m.role === "user");
      const message = user ? speakableTextFromMessage(user) : "";
      if (run?.draft && run.id === turnId) {
        if (payload.mode === 'update' && isComposedInk(incoming.ink)) {
          run.draft = incoming;
          publishDraft(turnId);
          return;
        }
        if (incoming.ink?.operation === 'append') {
          run.draft = { ...mergeUpdatedFolio(run.draft, incoming, message), inkCallId: callId };
          publishDraft(turnId);
          return;
        }
        publishDraft(turnId);
      }
      if (rawOutput?.reviewDrawing && incoming.ink && reviewedTurn.current!==turnId) {
        reviewedTurn.current=turnId;
        const amending = base && incoming.ink.operation === 'append';
        void reviewInk(callId, amending ? mergeUpdatedFolio(base,incoming,message) : incoming,
          (amending && base.material) || readStoredInkMaterial(), amending ? base.marks : undefined);
        if (run?.id === turnId && payload.mode === 'push' && isHiddenDraft(incoming.ink)) {
          run.draft = incoming;
          run.legacy = undefined;
          run.appendSeeded = false;
          run.pen = newCursor();
          return;
        }
      }
      presentPage(turnId, incoming, payload.mode, message);
    }
  }, [presentPage, publishDraft]);

  const applyCanvasV2Commit = useCallback(
    (
      scene: CanvasSceneV2,
      opts: {
        turnId?: string;
        callId?: string;
        deskRevision?: number;
        action?: "draw" | "diagram" | "edit" | "clear" | "new_page" | "select_page" | "user_patch";
        reviewDrawing?: boolean;
      } = {}
    ) => {
      if (opts.deskRevision !== undefined && syncDesk.current) {
        syncDesk.current.revision = Math.max(syncDesk.current.revision, opts.deskRevision);
        syncDesk.current.blocked = false;
        setDeskConflict(false);
      }

      const prevCommittedRev = committedV2RevRef.current.get(scene.id) ?? -1;
      const existing = foliosRef.current.find((p) => p.id === scene.id);
      const isSelectPage = opts.action === "select_page";
      const alreadyUpToDate = Boolean(
        existing &&
          (prevCommittedRev >= scene.revision ||
            (existing.sceneV2 && existing.sceneV2.revision >= scene.revision))
      );
      // Deduplicate identical (pageId, revision) updates across SSE voice.canvas.commit and tool_call_done,
      // while always honoring explicit select_page switches even when the target page is already cached.
      if (
        (alreadyUpToDate || (!isSelectPage && prevCommittedRev >= scene.revision)) &&
        opts.action !== "clear"
      ) {
        if (isSelectPage && existing) {
          setCanvasPreview(null);
          setFolioPreview(null);
          setPreviewSelected(false);
          setDeskVisible(true);
          setActiveFolioId(scene.id);
          cardsExt?.clearSavedCard();
          return;
        }
        if (opts.reviewDrawing && opts.callId && opts.turnId && reviewedTurn.current !== opts.turnId) {
          reviewedTurn.current = opts.turnId;
          // `foliosRef.current` can still hold the previous revision while React is committing
          // the preceding `voice.canvas.commit` SSE update; never review a stale revision.
          const reviewPage =
            existing?.sceneV2 && existing.sceneV2.revision >= scene.revision
              ? existing
              : sceneV2ToDeskPage(scene, existing);
          void reviewInk(opts.callId, reviewPage, reviewPage.material ?? readStoredInkMaterial(), reviewPage.marks);
        }
        return;
      }
      committedV2RevRef.current.set(scene.id, scene.revision);

      const run = opts.turnId && deskRunRef.current?.id === opts.turnId ? deskRunRef.current : null;
      let nextPen: InkCursor;
      if (opts.action === "new_page") {
        nextPen = newCursor(0);
      } else if (opts.action === "clear") {
        const existingCursor = v2PageCursorsRef.current.get(scene.id) ?? existing?.pen;
        if (existingCursor) {
          existingCursor.stopped = false;
          existingCursor.replay = false;
          existingCursor.interrupted = false;
          existingCursor.v2Playback = existingCursor.v2Playback ?? new CanvasV2PlaybackState();
          existingCursor.v2Playback.reset(false);
          nextPen = existingCursor;
        } else {
          nextPen = newCursor(0);
        }
      } else {
        // Reuse the EXACT persistent InkCursor + CanvasV2PlaybackState so preview -> commit
        // and multi-layer calls NEVER remount InkBoard or replay earlier strokes!
        const existingCursor = v2PageCursorsRef.current.get(scene.id) ?? existing?.pen;
        if (existingCursor) {
          existingCursor.stopped = false;
          existingCursor.replay = false;
          existingCursor.interrupted = false;
          if (!existingCursor.v2Playback) existingCursor.v2Playback = new CanvasV2PlaybackState();
          if (opts.action === "user_patch") {
            existingCursor.v2Playback.markAllComplete(compileSceneV2(scene).groups);
          }
          nextPen = existingCursor;
        } else {
          nextPen = newCursor(0);
          if (isSelectPage || opts.action === "user_patch") {
            const playback = new CanvasV2PlaybackState();
            playback.markAllComplete(compileSceneV2(scene).groups);
            nextPen.v2Playback = playback;
          }
        }
      }
      v2PageCursorsRef.current.set(scene.id, nextPen);

      if (run) {
        run.result = scene.id;
        run.previous = scene.id;
        run.drawing = scene.id;
        run.pen = nextPen;
        run.appendSeeded = true;
      }

      const nextPage: DeskPage = {
        ...sceneV2ToDeskPage(scene, existing, existing?.folioNumber ?? ++folioCounterRef.current),
        pen: nextPen,
        ...(opts.callId ? { inkCallId: opts.callId } : {}),
        ...(existing && opts.action !== "new_page"
          ? {
              past: [...(existing.past ?? []).slice(-19), { ...existing, past: undefined, future: undefined }],
              future: []
            }
          : {})
      };

      setCanvasPreview((cur) => (isSelectPage || cur?.pageId === scene.id ? null : cur));
      setFolioPreview(null);
      setPreviewSelected(false);
      setDeskVisible(true);
      setFolios((current) => {
        const exists = current.some((p) => p.id === scene.id);
        return exists ? current.map((p) => (p.id === scene.id ? nextPage : p)) : [...current, nextPage];
      });
      setActiveFolioId(scene.id);
      cardsExt?.clearSavedCard();

      if (opts.reviewDrawing && opts.callId && opts.turnId && reviewedTurn.current !== opts.turnId) {
        reviewedTurn.current = opts.turnId;
        void reviewInk(opts.callId, nextPage, nextPage.material ?? readStoredInkMaterial(), nextPage.marks);
      }
    },
    [board?.id, cardsExt]
  );

  const activateTurn = useCallback((id: string) => {
    if (finishedTurnsRef.current.has(id)) return;
    if (deskTurnRef.current !== id) {
      restoreRequest.current++;
      heldDeskUpdatesRef.current = null;
      setFolioPreview(null);
      setCanvasPreview(null);
      // Ordinary conversation stays in the voice pane. The desk changes only when
      // a tool has actual content, keeping the current canvas mounted for edits.
      const previous = activeFolioIdRef.current;
      previewMarksRef.current = [];
      setPreviewMarks(previewMarksRef.current);
      deskRunRef.current = {
        id, previous, result: null, pen: newCursor(),
        committedCalls: new Set(), committedSteps: new Set()
      };
      setPreviewSelected(true);
    }
    deskTurnRef.current = id;
    activeTurnIdRef.current = id;
    setActiveTurnId(id);
  }, []);

  const retainInkPreview = useCallback(() => {
    const run = deskRunRef.current;
    const preview = previewRef.current;
    if (!run || (run.result && !run.appendSeeded) || !preview?.ink || preview.kind !== "whiteboard" ||
        (!run.pen.step && !run.pen.mark && !run.pen.fraction && !previewMarksRef.current.length)) return;
    run.pen.stopped = run.pen.interrupted = true;
    const base = run.appendSeeded && foliosRef.current.find(p=>p.id===(run.result ?? run.previous));
    if (base) {
      // The preview already contains the previous sheet. Keep the merged geometry exactly once.
      const additions = preview.ink.steps.slice(base.pen?.interrupted ? visibleSteps(base).length : base.ink?.steps.length);
      const pen = run.pen;
      run.result = base.id;
      setFolios(pages=>pages.map(p=>p.id===base.id ? {
        ...revisePage(p, {...preview,ink:{...preview.ink!,steps:additions,operation:'append'}},'',pen),
        ink: preview.ink, inkCallId:p.inkCallId
      } : p));
      setFolioPreview(null);
    } else {
      presentPage(run.id, {...preview,marks:previewMarksRef.current}, 'push');
    }
  }, [presentPage]);

  const reviewDeskUpdates = useCallback((state: "begin" | "keep" | "discard") => {
    const updates = heldDeskUpdatesRef.current;
    heldDeskUpdatesRef.current = state === "begin" ? [] : null;
    if (state === "discard") {
      if (deskRunRef.current) deskRunRef.current.draft = undefined;
      retainInkPreview();
      const sheet = foliosRef.current.find(p => p.id === deskRunRef.current?.result);
      if (sheet?.kind === "whiteboard" && sheet.pen) {
        sheet.pen.stopped = sheet.pen.interrupted = true;
        setFolios(pages => [...pages]);
      }
      if (canvasPreviewRef.current) {
        const previewCursor = v2PageCursorsRef.current.get(canvasPreviewRef.current.pageId);
        if (previewCursor) previewCursor.stopped = previewCursor.interrupted = true;
      }
      setCanvasPreview(null);
      setFolioPreview(null);
    }
    if (state === "keep") updates?.forEach((apply) => apply());
  }, [retainInkPreview]);

  const finishTurn = useCallback((id: string, failed = false) => {
    finishedTurnsRef.current.add(id);
    const flushLegacy = () => {
      publishDraft(id);
      const run = deskRunRef.current;
      if (run?.id !== id || !run.legacy) return;
      const { page, mode } = run.legacy;
      run.legacy = undefined;
      presentPage(id, page, mode);
    };
    if (failed && deskTurnRef.current===id) {
      if (deskRunRef.current?.id === id) deskRunRef.current.draft = undefined;
      retainInkPreview();
    }
    if (!failed) {
      if (heldDeskUpdatesRef.current) heldDeskUpdatesRef.current.push(flushLegacy);
      else flushLegacy();
    }
    if (activeTurnIdRef.current === id) activeTurnIdRef.current = null;
    setActiveTurnId((current) => current === id ? null : current);
    setForegroundTurnId((current) => current === id ? null : current);
    if (deskTurnRef.current === id) {
      setCanvasPreview(null);
      setFolioPreview(null);
      setDeskWhisper(null);
    }
  }, [presentPage,publishDraft,retainInkPreview]);

  useEffect(() => {
    if (!sessionId) return;
    setSessionStreamOpen(false);
    const close = api.streamSession(sessionId, latestSeqRef.current, (event) => {
      if (event.type === "voice.canvas.preview") {
        const preview = event.payload;
        if (
          preview.sessionId === sessionId &&
          preview.boardId === board?.id &&
          preview.turnId === deskTurnRef.current &&
          !finishedTurnsRef.current.has(preview.turnId) &&
          !cancellingRef.current.has(preview.turnId) &&
          !heldDeskUpdatesRef.current
        ) {
          // Drop late/stale preview packets that arrive after the corresponding revision has already committed.
          const committedRev = committedV2RevRef.current.get(preview.scene.id) ?? -1;
          if (preview.scene.revision <= committedRev) return;

          latencyTrackerRef.current.markFirstDrawAction(preview.turnId, preview.timing);
          const run = deskRunRef.current;
          if (!canvasPreviewRef.current && !run?.selection) setDeskVisible(true);
          const existing = foliosRef.current.find((p) => p.id === preview.scene.id);
          let cursor = v2PageCursorsRef.current.get(preview.scene.id) ?? existing?.pen;
          if (!cursor) {
            cursor = newCursor(0);
          } else {
            cursor.stopped = false;
            cursor.replay = false;
            cursor.interrupted = false;
            if (!cursor.v2Playback) cursor.v2Playback = new CanvasV2PlaybackState();
          }
          v2PageCursorsRef.current.set(preview.scene.id, cursor);
          if (run) {
            run.pen = cursor;
            run.appendSeeded = true;
          }
          setCanvasPreview({ pageId: preview.scene.id, scene: preview.scene });
        }
        return;
      }
      if (event.type === "voice.canvas.commit") {
        const commit = event.payload;
        if (commit.boardId !== board?.id) return;
        if (commit.turnId && (finishedTurnsRef.current.has(commit.turnId) || cancellingRef.current.has(commit.turnId))) return;
        if (commit.scene) {
          const apply = () =>
            applyCanvasV2Commit(commit.scene!, {
              turnId: commit.turnId,
              deskRevision: commit.deskRevision,
              action: commit.action
            });
          if (commit.turnId && heldDeskUpdatesRef.current) heldDeskUpdatesRef.current.push(apply);
          else apply();
        }
        return;
      }
      if (event.type === "voice.folio.preview") {
        const preview = event.payload;
        if (preview.sessionId === sessionId && preview.boardId === board?.id && preview.turnId === deskTurnRef.current &&
            !finishedTurnsRef.current.has(preview.turnId) && !cancellingRef.current.has(preview.turnId) && !heldDeskUpdatesRef.current) {
          const run = deskRunRef.current;
          if (run && (!run.result || preview.folio.ink?.operation === 'append') && !run.draft && !isHiddenDraft(preview.folio.ink)) {
            // CLI previews can arrive after the corresponding MCP commit. Never
            // fork the playing cursor for that batch, even during a later preview.
            if (run.committedSteps.size && preview.folio.ink && run.committedSteps.has(JSON.stringify(preview.folio.ink.steps))) return;
            if (preview.folio.ink?.steps.length) {
              latencyTrackerRef.current.markFirstDrawAction(preview.turnId, preview.timing);
              if (!previewRef.current && !run.selection) setDeskVisible(true);
            }
            const base = foliosRef.current.find(p => p.id === (run.result ?? run.previous) && p.kind === "whiteboard");
            if (run.result && !base) return;
            const resolvedPreview = resolveDeskEdit(base,preview.folio,preview.folio.ink?.operation === 'append' ? 'update' : 'push');
            if (resolvedPreview.kind === "whiteboard" && resolvedPreview.ink?.operation === "append" && base) {
              if (!run.appendSeeded) {
                run.pen = continueCursor(base);
                run.appendSeeded = true;
              }
              const user = messagesRef.current.find(m => m.turnId === preview.turnId && m.role === "user");
              const msg = user ? speakableTextFromMessage(user) : "";
              const visible = base.pen?.interrupted ? {...base,ink:{...base.ink,operation:'replace' as const,steps:visibleSteps(base)}} : base;
              setFolioPreview(mergeUpdatedFolio(visible, resolvedPreview, msg));
              return;
            }
            setFolioPreview(resolvedPreview);
          }
        }
        return;
      }
      if (event.type === "transcript.event") {
        const payload = event.payload;
        if (payload.sessionId !== sessionId) return;
        latestSeqRef.current = Math.max(latestSeqRef.current, payload.seq);
        setHasHistory(true);
        setHistoryMessages((current) => (current.length ? applyVoiceTranscriptEvent(current, payload) : current));
        if (payload.type === "turn_failed" || payload.type === "turn_done" || payload.type === "assistant_message_done") {
          if (payload.type === "turn_failed") {
            if (deskTurnRef.current === payload.turnId) heldDeskUpdatesRef.current = null;
            setFrontline((current) => current?.turnId === payload.turnId ? null : current);
            const isCancelled =
              cancellingRef.current.has(payload.turnId) ||
              /^\s*Turn cancelled\.?\s*$/i.test(payload.error ?? "");
            if (!isCancelled) {
              const errText =
                payload.error?.trim() ||
                (locale === "zh"
                  ? "模型回复失败，请检查模型配置或稍后重试。"
                  : "Model reply failed. Please check your model settings and try again.");
              setSubmitError(errText);
              if (/reasoning|effort|unsupported|model/i.test(errText)) {
                void queryClient.invalidateQueries({ queryKey: ["voice-runtime-capabilities", "inkvoice"] });
              }
            }
          }
          finishTurn(payload.turnId, payload.type === "turn_failed");
          setMessages((current) => applyVoiceTranscriptEvent(current, payload));
          return;
        }
        if (payload.boardId !== board?.id || finishedTurnsRef.current.has(payload.turnId)) return;
        setMessages((current) => applyVoiceTranscriptEvent(current, payload));

        if (payload.type === "context_boundary") {
          if (payload.reason === 'cross_day' && syncDesk.current?.topic !== payload.seq) {
            if (syncDesk.current) syncDesk.current.blocked = true;
            setTopicSeq(payload.seq);
            setActiveFolioId(null);
            if (deskRunRef.current) deskRunRef.current.previous = null;
          }
          if (payload.reason === "manual") showContextNotice(payload.label);
        } else if (payload.type === "assistant_message_start") {
          activateTurn(payload.turnId);
          setDeskWhisper(null);
          if (!locallySubmittedTurnIdsRef.current.has(payload.turnId) && !document.hidden) setForegroundTurnId(payload.turnId);
        } else if ((deskTurnRef.current && deskTurnRef.current !== payload.turnId) || cancellingRef.current.has(payload.turnId)) {
          return;
        } else if (payload.type === 'reasoning_summary_delta') {
          latencyTrackerRef.current.markModelFirstResponse(payload.turnId);
        } else if (payload.type === "assistant_text_delta") {
          if (payload.delta.trim()) {
            setFrontline(current => current?.turnId === payload.turnId && !current.thinking ? null : current);
          }
          if (!heldDeskUpdatesRef.current) publishDraft(payload.turnId);
          latencyTrackerRef.current.markModelFirstResponse(payload.turnId);
          setDeskWhisper(null);
        } else if (payload.type === "tool_call_start") {
          latencyTrackerRef.current.markModelFirstResponse(payload.turnId);
          toolCallNameByIdRef.current.set(payload.toolCallId, payload.name);
          setDeskWhisper(whisperForTool(locale, payload.name));
        } else if (payload.type === "tool_call_done") {
          const toolName = toolCallNameByIdRef.current.get(payload.toolCallId);
          toolCallNameByIdRef.current.delete(payload.toolCallId);
          if (toolName && isCanvasToolName(toolName)) {
            const out = payload.output as {
              scene?: unknown;
              deskRevision?: number;
              action?: "draw" | "diagram" | "edit" | "clear" | "new_page" | "inspect";
              reviewDrawing?: boolean;
            } | null;
            if (out?.scene && isCanvasSceneV2(out.scene)) {
              latencyTrackerRef.current.markFirstDrawAction(payload.turnId);
              const commitAction = out.action === "inspect" ? undefined : out.action;
              const apply = () =>
                applyCanvasV2Commit(out.scene as CanvasSceneV2, {
                  turnId: payload.turnId,
                  callId: payload.toolCallId,
                  deskRevision: out.deskRevision,
                  action: commitAction,
                  reviewDrawing: Boolean(out.reviewDrawing)
                });
              if (heldDeskUpdatesRef.current) heldDeskUpdatesRef.current.push(apply);
              else apply();
            }
            setDeskWhisper(null);
          } else if (toolName === "folio.present") {
            if ((payload.output?.folio as VoiceFolio | undefined)?.ink?.steps.length) {
              latencyTrackerRef.current.markFirstDrawAction(payload.turnId);
            }
            const apply = () => {
              applyFolioFromTool(payload.turnId, payload.toolCallId, payload.output);
            };
            if (heldDeskUpdatesRef.current) heldDeskUpdatesRef.current.push(apply);
            else apply();
            setDeskWhisper(null);
          } else if (toolName) {
            setDeskWhisper(t(locale, "voiceWhisperThinking"));
          }
        } else if (payload.type === "tool_call_failed") {
          const failedName = toolCallNameByIdRef.current.get(payload.toolCallId);
          if (failedName === "folio.present" || (failedName && isCanvasToolName(failedName))) {
            if (previewMarksRef.current.length) retainInkPreview();
            setCanvasPreview(null);
            setFolioPreview(null);
          }
          toolCallNameByIdRef.current.delete(payload.toolCallId);
          setDeskWhisper(null);
        } else if (payload.type === "worker_run_event") {
          const title = payload.item.title || "";
          if (/search|web|fetch|browse|google/i.test(title)) {
            setDeskWhisper(t(locale, "voiceWhisperSearch"));
          } else if (/folio/i.test(title)) {
            setDeskWhisper(t(locale, "voiceWhisperFolio"));
          }
        }
      }
    }, undefined, () => setSessionStreamOpen(true));
    return () => {
      setSessionStreamOpen(false);
      close();
    };
  }, [activateTurn, applyCanvasV2Commit, applyFolioFromTool, board?.id, finishTurn, locale, sessionId, showContextNotice, retainInkPreview, publishDraft]);

  const captureCurrentWhiteboardSnapshot = useCallback(async () => {
    const active =
      foliosRef.current.find((p) => p.id === activeFolioIdRef.current && p.kind === "whiteboard") ??
      foliosRef.current.find((p) => p.kind === "whiteboard") ??
      null;
    if (!active) return null;
    const material = active.material ?? readStoredInkMaterial();
    const marks = active.marks ?? [];
    const selectedIds = selectedObjectIdsRef.current[active.id] ?? [];
    let pngDataUrl: string | undefined;
    let svg: string | undefined;
    try {
      const pngFile = await exportInkPng(active, material, marks, 1600);
      pngDataUrl = await new Promise<string | undefined>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : undefined);
        reader.onerror = () => resolve(undefined);
        reader.readAsDataURL(pngFile);
      });
    } catch {
      // PNG rendering optional in jsdom or empty canvas
    }
    try {
      const svgFile = await exportInkSvg(active, material, marks);
      svg = await svgFile.text();
    } catch {
      // SVG rendering optional
    }
    return {
      pageId: active.id,
      pngDataUrl,
      svg,
      selectedIds,
      userMarks: marks
    };
  }, []);

  // Bridge external MCP whiteboard commits, live PNG snapshot requests, and interactive user handoff prompts.
  useEffect(() => {
    if (!board?.id || typeof window === "undefined") return;
    const boardId = board.id;

    let cancelled = false;
    void api.getPendingCanvasHandoff?.(boardId).then((res) => {
      if (!cancelled && res?.handoff && res.handoff.boardId === boardId) {
        setPendingHandoff(res.handoff);
      }
    }).catch(() => {});

    const onExternalCommit = (event: Event) => {
      const commit = (event as CustomEvent<{
        boardId: string;
        turnId?: string;
        deskRevision: number;
        scene: CanvasSceneV2 | null;
        action: "draw" | "diagram" | "edit" | "clear" | "new_page" | "select_page" | "user_patch";
      }>).detail;
      if (!commit || commit.boardId !== boardId) return;
      if (commit.turnId && (finishedTurnsRef.current.has(commit.turnId) || cancellingRef.current.has(commit.turnId))) return;
      if (commit.scene) {
        setDeskVisible(true);
        applyCanvasV2Commit(commit.scene, {
          turnId: commit.turnId,
          deskRevision: commit.deskRevision,
          action: commit.action
        });
      }
    };

    const onSnapshotRequest = (event: Event) => {
      const req = (event as CustomEvent<{ requestId: string; boardId: string; pageId?: string }>).detail;
      if (!req || req.boardId !== boardId || !api.sendCanvasSnapshot) return;
      window.setTimeout(() => {
        void (async () => {
          const snap = await captureCurrentWhiteboardSnapshot();
          await api.sendCanvasSnapshot?.({
            requestId: req.requestId,
            boardId,
            pageId: snap?.pageId ?? req.pageId,
            pngDataUrl: snap?.pngDataUrl,
            svg: snap?.svg,
            selectedIds: snap?.selectedIds,
            userMarks: snap?.userMarks
          }).catch(() => {});
        })();
      }, 60);
    };

    const onHandoffEvent = (event: Event) => {
      const detail = (event as CustomEvent<{
        kind: "requested" | "resolved";
        requestId: string;
        boardId: string;
        prompt?: string;
      }>).detail;
      if (!detail || detail.boardId !== boardId) return;
      if (detail.kind === "requested") {
        setPendingHandoff({
          requestId: detail.requestId,
          boardId: detail.boardId,
          prompt:
            detail.prompt ||
            (locale === "zh"
              ? "请在白板上完成修改或批注，然后点击「完成并交给 Agent」。"
              : "Review or annotate the whiteboard, then click Hand Off to Agent.")
        });
        setHandoffNote("");
        setDeskVisible(true);
      } else if (detail.kind === "resolved") {
        setPendingHandoff((cur) => (cur?.requestId === detail.requestId ? null : cur));
      }
    };

    window.addEventListener("inkvoice-canvas-commit", onExternalCommit);
    window.addEventListener("inkvoice-canvas-snapshot-request", onSnapshotRequest);
    window.addEventListener("inkvoice-canvas-handoff", onHandoffEvent);
    return () => {
      cancelled = true;
      window.removeEventListener("inkvoice-canvas-commit", onExternalCommit);
      window.removeEventListener("inkvoice-canvas-snapshot-request", onSnapshotRequest);
      window.removeEventListener("inkvoice-canvas-handoff", onHandoffEvent);
    };
  }, [api, applyCanvasV2Commit, board?.id, captureCurrentWhiteboardSnapshot, locale]);

  const handleResolveHandoff = useCallback(async (status: "submitted" | "cancelled") => {
    if (!pendingHandoff || submittingHandoff || !api.submitCanvasHandoff) return;
    setSubmittingHandoff(true);
    try {
      const snap = status === "submitted" ? await captureCurrentWhiteboardSnapshot() : null;
      await api.submitCanvasHandoff(pendingHandoff.requestId, {
        status,
        note: status === "submitted" ? handoffNote.trim() || undefined : undefined,
        pngDataUrl: snap?.pngDataUrl,
        svg: snap?.svg,
        selectedIds: snap?.selectedIds,
        userMarks: snap?.userMarks
      });
      setPendingHandoff(null);
      setHandoffNote("");
    } finally {
      setSubmittingHandoff(false);
    }
  }, [api, captureCurrentWhiteboardSnapshot, handoffNote, pendingHandoff, submittingHandoff]);

  const ensureVoiceSession = useCallback(async () => {
    if (!board || !agent) throw new Error(t(locale, "voiceHomeSubmitFailed"));
    if (sessionIdRef.current && syncedBoardIdRef.current === board.id) return sessionIdRef.current;
    if (sessionCreationRef.current) return sessionCreationRef.current;
    sessionCreationRef.current = api
      .getVoiceSession({
        boardId: board.id,
        agentId: agent.id,
        runtimeMode
      })
      .then((payload) => {
        const isFirstAttach = !sessionIdRef.current;
        if (isFirstAttach && !selectionEditedRef.current && appliedVoiceConfigKeyRef.current === voiceRuntimeConfigKey) {
          const saved = payload.session;
          const mode = saved.runtimeMode ?? effectiveVoiceRuntime.mode;
          setRuntimeMode(mode);
          if (mode !== effectiveVoiceRuntime.mode) setSkipPermissionPrompts(saved.runtimePreferences?.[mode]?.skipPermissionPrompts ?? false);
          const inkVoicePref = saved.runtimePreferences?.inkvoice;
          const savedModel = models.find(item => item.id === (inkVoicePref?.modelId ?? saved.preferredModelId));
          if (savedModel) {
            setSelectedModelId(savedModel.id);
            const effort = INKVOICE_THINKING_EFFORTS.find(value => value === (inkVoicePref?.thinkingEffort ?? saved.thinkingEffort));
            setThinkingEffort(effort ?? savedModel.thinking?.effort ?? "medium");
          }
          setCliSelections(current => ({ ...current, ...saved.runtimePreferences }));
        }
        const activeTurn = payload.activeTurn ?? null;
        const canResumeActiveTurn = Boolean(activeTurn && !finishedTurnsRef.current.has(activeTurn.id));
        if (isFirstAttach) {
          if (canResumeActiveTurn && activeTurn) {
            // Rewind SSE watermark to just before the active turn started so refreshing mid-turn
            // replays its user prompt, tool whispers, streamed text, and any completed folio cleanly.
            latestSeqRef.current =
              activeTurn.boardId === board.id && typeof payload.activeTurnAfterSeq === "number"
                ? payload.activeTurnAfterSeq
                : Math.max(latestSeqRef.current, payload.latestSeq);
          } else {
            // Advance the live SSE watermark to latestSeq BEFORE attaching the stream so re-entering /voice
            // keeps the desk clean instead of replaying historical messages and folios onto the stage.
            latestSeqRef.current = Math.max(latestSeqRef.current, payload.latestSeq);
          }
        }
        sessionIdRef.current = payload.session.id;
        syncedBoardIdRef.current = board.id;
        setHasHistory(Boolean(payload.hasHistory));
        if (canResumeActiveTurn && activeTurn) {
          // Treat the resumed active turn as locally known so replaying its assistant_message_start
          // never auto-opens the microphone via foregroundTurnId on page refresh.
          locallySubmittedTurnIdsRef.current.add(activeTurn.id);
          activateTurn(activeTurn.id);
        }
        setSessionId(payload.session.id);
        return payload.session.id;
      })
      .finally(() => {
        sessionCreationRef.current = null;
      });
    return sessionCreationRef.current;
  }, [activateTurn, agent, board, effectiveVoiceRuntime.mode, locale, models, runtimeMode, voiceRuntimeConfigKey]);

  const saveVoiceSelection = useCallback((patch: UpdateConversationSessionInput) => {
    selectionEditedRef.current = true;
    // A quick model + effort change must reach the session in click order.
    preferenceWriteRef.current = preferenceWriteRef.current.then(async () => {
      const id = sessionIdRef.current ?? await ensureVoiceSession();
      await api.updateSession(id, patch);
    }).catch(() => {
      setSubmitError(locale === "zh" ? "未能保存语音模型设置" : "Could not save voice model settings");
    });
  }, [ensureVoiceSession, locale]);

  useEffect(() => {
    if (appliedVoiceConfigKeyRef.current === voiceRuntimeConfigKey) return;
    // Wait until any in-flight turn finishes so toggling voice/main runtime never corrupts an active turn.
    if (activeTurnId) return;
    appliedVoiceConfigKeyRef.current = voiceRuntimeConfigKey;
    const nextMode = effectiveVoiceRuntime.mode;
    const nextInkVoiceModel =
      nextMode === "inkvoice" && effectiveVoiceRuntime.modelId
        ? models.find((item) => item.id === effectiveVoiceRuntime.modelId) ?? defaultModel
        : defaultModel;
    setRuntimeMode(nextMode);
    setSelectedModelId(nextInkVoiceModel?.id ?? null);
    setThinkingEffort(
      nextMode === "inkvoice" && effectiveVoiceRuntime.thinkingEffort
        ? (effectiveVoiceRuntime.thinkingEffort as ModelThinkingEffort)
        : (nextInkVoiceModel?.thinking?.effort ?? "medium")
    );
    setSkipPermissionPrompts(effectiveVoiceRuntime.skipPermissionPrompts ?? (nextMode !== "inkvoice"));
    setCliSelections(
      nextMode !== "inkvoice"
        ? { [nextMode]: { modelId: effectiveVoiceRuntime.modelId ?? null, thinkingEffort: effectiveVoiceRuntime.thinkingEffort ?? null } }
        : {}
    );
    setSubmitError(null);
    if (sessionIdRef.current) saveVoiceSelection({
      runtimeMode: nextMode,
      preferredModelId: null,
      thinkingEffort: null,
      runtimePreferences: {}
    });
  }, [activeTurnId, defaultModel, effectiveVoiceRuntime, models, saveVoiceSelection, voiceRuntimeConfigKey]);

  const handleRuntimeModeChange = useCallback((nextMode: ConversationRuntimeMode) => {
    if (nextMode === runtimeMode) return;
    setRuntimeMode(nextMode);
    setSkipPermissionPrompts(
      nextMode === effectiveVoiceRuntime.mode
        ? (effectiveVoiceRuntime.skipPermissionPrompts ?? (nextMode !== "inkvoice"))
        : nextMode !== "inkvoice"
    );
    setSubmitError(null);
    saveVoiceSelection({ runtimeMode: nextMode });
  }, [effectiveVoiceRuntime.mode, effectiveVoiceRuntime.skipPermissionPrompts, runtimeMode, saveVoiceSelection]);

  const handleRefreshRuntime = useCallback(() => {
    if (!board || runtimeRefreshing) return;
    setRuntimeRefreshing(true);
    void api.getRuntimeCapabilities(runtimeMode, { boardId: board.id, refresh: true })
      .then((caps) => {
        queryClient.setQueryData(["voice-runtime-capabilities", runtimeMode, board.id], caps);
      })
      .catch(() => undefined)
      .finally(() => setRuntimeRefreshing(false));
  }, [board, queryClient, runtimeMode, runtimeRefreshing]);

  useEffect(() => {
    if (!board || !agent) return;
    let cancelled = false;
    void ensureVoiceSession().catch((error) => {
      if (cancelled) return;
      setSubmitError(error instanceof Error ? error.message : t(locale, "voiceWorkerFollowFailed"));
    });
    return () => {
      cancelled = true;
    };
  }, [agent, board, ensureVoiceSession, locale]);

  const loadVoiceHistory = useCallback(async () => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const targetSessionId = await ensureVoiceSession();
      const payload = await api.sessionMessages(targetSessionId, { limit: 50 });
      latestSeqRef.current = Math.max(latestSeqRef.current, payload.latestSeq);
      setHistoryMessages((current) => mergeVoiceMessages(payload.messages, current));
      setHistoryOldestSeq(payload.oldestSeq);
      setHistoryHasMoreBefore(payload.hasMoreBefore);
      setHasHistory(payload.messages.length > 0 || payload.latestSeq > 0);
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : t(locale, "voiceHomeSubmitFailed"));
    } finally {
      setHistoryLoading(false);
    }
  }, [ensureVoiceSession, locale]);

  const handleOpenHistory = useCallback(() => {
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setHistoryOpen(true);
    void loadVoiceHistory();
  }, [loadVoiceHistory]);

  const handleCloseHistory = useCallback(() => {
    setHistoryOpen(false);
  }, []);

  const handleLoadEarlierHistory = useCallback(async () => {
    const targetSessionId = sessionIdRef.current;
    if (!targetSessionId || historyLoadingEarlier || !historyHasMoreBefore || !historyOldestSeq) return;
    setHistoryLoadingEarlier(true);
    setHistoryError(null);
    try {
      const incoming = await api.sessionMessages(targetSessionId, { limit: 50, beforeSeq: historyOldestSeq });
      setHistoryMessages((current) => mergeVoiceMessages(incoming.messages, current));
      setHistoryOldestSeq(incoming.oldestSeq);
      setHistoryHasMoreBefore(incoming.hasMoreBefore);
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : t(locale, "voiceHomeSubmitFailed"));
    } finally {
      setHistoryLoadingEarlier(false);
    }
  }, [historyHasMoreBefore, historyLoadingEarlier, historyOldestSeq, locale]);

  const handleResetContext = useCallback(async (discardResponse: () => void) => {
    if (resettingContext || activeTurnId || !board || !agent) return;
    restoreRequest.current++;
    setResettingContext(true);
    setSubmitError(null);
    try {
      const targetSessionId = await ensureVoiceSession();
      if (flushDesk.current && !await flushDesk.current()) return;
      const oldInkCacheKey = syncDesk.current?.key;
      const result = await api.resetSessionContext(targetSessionId, { reason: "manual" });
      if (result.resetApplied && syncDesk.current) syncDesk.current.blocked=true;
      if (result.resetApplied && oldInkCacheKey) {
        try {
          for (const suffix of ['',':revision',':pending']) localStorage.removeItem(oldInkCacheKey+suffix);
        } catch { /* Optional cache. */ }
      }
      discardResponse();
      latestSeqRef.current = Math.max(latestSeqRef.current, result.latestSeq);
      if (result.resetApplied) setTopicSeq(result.latestSeq);
      setMessages([]);
      deskRunRef.current = null;
      setCanvasPreview(null);
      setFolioPreview(null);
      v2PageCursorsRef.current.clear();
      committedV2RevRef.current.clear();
      setDraft("");
      setPendingUserEcho(null);
      setFolios(pages => pages.filter(page => page.kind === 'whiteboard' && (page.ink || page.sceneV2)));
      setActiveFolioId(null);
      setDeskWhisper(null);
      clearSavedCard();
      routeGeneration.current++;
      frontlineAbortRef.current?.abort();
      frontlineAbortRef.current = null;
      frontlineHistoryRef.current = [];
      discussionRef.current = undefined;
      setReferenceRequest(undefined);
      setFrontline(null);
      setQueuedPrompts([]);
      if (result.boundaryEvent) {
        setHasHistory(true);
        setHistoryMessages((current) =>
          current.length ? applyVoiceTranscriptEvent(current, result.boundaryEvent!) : current
        );
      }
      showContextNotice(t(locale, result.resetApplied ? "voiceNewTopicDone" : "voiceNewTopicAlreadyFresh"));
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : t(locale, "voiceNewTopicFailed"));
    } finally {
      setResettingContext(false);
    }
  }, [activeTurnId, agent, board, ensureVoiceSession, locale, resettingContext, showContextNotice, topicSeq]);

  const openRestoredInk = useCallback((folio: InkPage) => {
    const folioNumber = ++folioCounterRef.current;
    const id = `desk-restored-${objectId()}`;
    const page = reopenPage({ ...folio, id, folioNumber });
    setFolios(current => [...current, page]);
    setActiveFolioId(id);
    setPreviewSelected(false);
    setDeskVisible(true);
  }, []);

  const importPage=useCallback(async(file:Blob)=>{
    try {
      if(file.size>8000000) throw new Error();
      const raw=JSON.parse(await file.text());
      const entries:unknown[]=Array.isArray(raw?.pages)?raw.pages:[raw];
      if (!entries.length) throw new Error('Invalid page count');
      const restored=entries.map(entry=>readPage(entry));
      for(const page of restored) openRestoredInk(page);
    }catch {setSubmitError(locale==='zh'?'无法读取白板文件':'Could not open whiteboard');}
  },[locale,openRestoredInk]);
  useEffect(()=>{
    if(!loadedInkCacheKey || loadedInkCacheKey!==inkCacheKey) return;
    const url=new URL(location.href), id=url.searchParams.get('inkDocument');
    if(!id || !cardsExt?.cardDocuments) return;
    url.searchParams.delete('inkDocument');
    history.replaceState(history.state,'',url);
    const downloadUrl = cardsExt.cardDocuments.downloadUrl
      ? cardsExt.cardDocuments.downloadUrl(id)
      : resolveAssetPath(`/api/card-documents/${encodeURIComponent(id)}/download`);
    void fetch(downloadUrl).then(async r=>{
      if(!r.ok) throw new Error();
      await importPage(await r.blob());
    }).catch(()=>setSubmitError('无法读取白板附件'));
  },[loadedInkCacheKey,inkCacheKey,importPage,cardsExt,resolveAssetPath]);

  const blankPage = useCallback((): DeskPage => ({
      id: 'blank-' + objectId(), folioNumber: 0, kind: 'whiteboard', title: locale === 'zh' ? '手绘草稿' : 'Sketch',
      kicker: 'Ink', updatedAt: new Date().toISOString(), version: 1, pen: newCursor(),
      ink: { operation: 'replace', steps: [] }
  }), [locale]);
  const newInkPage = useCallback(() => {
    // Open a clean local blank whiteboard without persisting an empty page to history/DB.
    // Persistence happens lazily ONLY once the user draws/edits content or an agent draws on it.
    const hadActive = activeFolioIdRef.current !== null;
    if (deskRunRef.current) deskRunRef.current.selection = "tab";
    setPreviewSelected(false);
    setCanvasPreview(null);
    setFolioPreview(null);
    setActiveFolioId(null);
    setDeskVisible(true);
    clearSavedCard();
    if (hadActive && board?.id && api.patchCanvasV2) {
      void api.patchCanvasV2({ boardId: board.id, setActivePageId: null }).then((res) => {
        if (syncDesk.current) syncDesk.current.revision = Math.max(syncDesk.current.revision, res.deskRevision);
      }).catch(() => undefined);
    }
  }, [api, board?.id, clearSavedCard]);

  const submitVoice = useCallback(
    async (message: string, options?: { fromVoice?: boolean; isRetry?: boolean; discussion?: VoiceTask['discussion']; referenceImage?: string }): Promise<void | "local"> => {
      if (!board || !agent) return;
      const resume = referenceRequest && /^(?:就这[个张]|这[个张]|选好了|继续|用这[个张]|按这[个张]继续|use this|continue)[。！.!\s]*$/iu.test(message.trim());
      const trimmed = resume ? referenceRequest.text : message.trim();
      if (!trimmed) return;
      setSubmitError(null);
      const requestId = ++restoreRequest.current;
      const navigation = sketchNavigation(trimmed);
      if (navigation === 'new') {
        newInkPage();
        return 'local';
      }
      if (navigation === 'fit') {
        const sheet = foliosRef.current.find(p => p.id === activeFolioIdRef.current && p.ink);
        if (sheet) {
          setFolios(pages => pages.map(p => p.id === sheet.id ? { ...p, pen: {
            ...(p.pen ?? newCursor(p.ink!.steps.length)), camera: { mode: 'fit', x: 0, y: 0, zoom: 1 }
          } } : p));
          setPreviewSelected(false);
          setDeskVisible(true);
          return 'local';
        }
      }
      if (/^(?:请)?(?:再演示一遍|再演示一次|重播|回放|重新画一遍|再画一遍)(?:刚才的过程|刚才的画|这张图|绘画过程|白板)?[。！!？?]*$|^replay (?:the |this )?(?:drawing|whiteboard)[.!?]*$/i.test(trimmed)) {
        const page = foliosRef.current.find(p=>p.id===activeFolioIdRef.current && (p.ink?.steps.length || p.sceneV2));
        if (page) {
          if (page.sceneV2) {
            const base = v2PageCursorsRef.current.get(page.id) ?? page.pen ?? newCursor(0);
            const v2Playback = base.v2Playback ?? new CanvasV2PlaybackState();
            const replayCursor: InkCursor = { ...base, v2Playback, replay: true, stopped: false, interrupted: false };
            v2PageCursorsRef.current.set(page.id, replayCursor);
            setFolios(pages=>pages.map(p=>p.id===page.id ? {...p,pen:replayCursor} : p));
          } else {
            const replayCursor = { ...newCursor(), replay: true };
            setFolios(pages=>pages.map(p=>p.id===page.id ? {...p,pen:replayCursor} : p));
          }
          setPreviewSelected(false);
          setDeskVisible(true);
          return 'local' as const;
        }
      }
      if (isReopenInkCommand(trimmed)) {
        const pages = foliosRef.current;
        const saved = pages.find(page => page.kind === "whiteboard" && page.id === activeFolioIdRef.current)
          ?? pages.slice().reverse().find(page => page.kind === "whiteboard");
        if (saved) showSavedPage(saved.id);
        else if (syncDesk.current?.hasArchive) {
          showContextNotice(locale === 'zh' ? '暂无白板' : 'No whiteboards yet');
        }
        else {
          try {
            const { folio } = await queryClient.fetchQuery({
              queryKey: ["recent-voice-ink", board.id, sessionIdRef.current, topicSeq],
              queryFn: () => api.getLatestVoiceWhiteboard(board.id), staleTime: 10_000
            });
            if (requestId !== restoreRequest.current) return "local" as const;
            if (!folio) {
              showContextNotice(locale === "zh" ? "当前话题还没有画布" : "No drawing in this topic yet");
              return "local" as const;
            }
            openRestoredInk(folio);
          } catch {
            if (requestId === restoreRequest.current) setSubmitError(locale === "zh" ? "画布加载失败，请重试" : "Could not load the drawing. Please retry.");
            return "local" as const;
          }
        }
        setDeskVisible(true);
        return "local" as const;
      }
      const echoId = ++pendingUserEchoIdRef.current;
      const existingMessages = messagesRef.current;
      setFrontline(null);
      setDraft("");
      setPendingUserEcho({
        id: echoId,
        fromVoice: options?.fromVoice,
        text: trimmed,
        priorAssistantIds: new Set(existingMessages.filter((item) => item.role === "assistant").map((item) => item.id)),
        priorUserIds: new Set(existingMessages.filter((item) => item.role === "user").map((item) => item.id)),
        turnId: null
      });
      try {
        const sheet = visibleSheet.current ? foliosRef.current.find(page => page.id === activeFolioIdRef.current) : undefined;
        const sheetMarks = sheet?.marks;
        const sheetSelected = sheet ? selectedObjectIdsRef.current[sheet.id] : undefined;
        const discussion = resume ? referenceRequest.discussion : options && 'discussion' in options ? options.discussion : discussionRef.current;
        const windowSize = runtimeMode === 'inkvoice' ? model?.contextWindow : cliRuntimeSelection.model?.contextWindow ?? (runtimeMode === 'agy' ? AGY_VOICE_WINDOW : undefined);
        const context = inkContext(sheet, sheetMarks, sheetSelected, options?.referenceImage ? undefined : trimmed, inkContextBudget(windowSize));
        const referenceId: string | undefined = context && JSON.parse(context).designReference?.id;
        if (!referenceId && !options?.referenceImage && needsDesign(trimmed)) {
          const fromVoice = !!options?.fromVoice;
          const reply = locale === 'zh'
            ? `我不确定你指的是哪张原型。请选中原图${runtimeMode === 'pi' ? '' : '或发张截图'}，我再接着画。`
            : `Which prototype should I use? Select it on the board${runtimeMode === 'pi' ? '' : ' or send a screenshot'} to continue.`;
          setPendingUserEcho(null);
          setReferenceRequest({ text: trimmed, fromVoice, discussion });
          setFrontline({ userText: trimmed, reply, thinking: false, fromVoice, turnId: null });
          if (fromVoice) speakTextRef.current(reply);
          return 'local';
        }
        const image = options?.referenceImage ?? (referenceId && sheet && runtimeMode !== 'pi'
          ? await designPreview(sheet, visibleSteps(sheet), referenceId, sheet.material).catch(() => undefined) : undefined);
        if (requestId !== restoreRequest.current) {
          setPendingUserEcho(current => current?.id === echoId ? null : current);
          return 'local';
        }
        const ensuredSessionId = sessionIdRef.current ?? await ensureVoiceSession();
        const result = await api.submitBoardMessage({
          boardId: board.id,
          sessionId: ensuredSessionId,
          message: trimmed,
          voiceDiscussion: discussion,
          inkContext: context,
          inkReferenceImage: image,
          inkBaseCallId: sheet?.inkCallId,
          agentId: runtimeMode === "inkvoice" ? agent.id : undefined,
          modelId: runtimeMode === "inkvoice" ? model?.id : cliRuntimeSelection.model?.id ?? cliSelections[runtimeMode]?.modelId ?? undefined,
          thinkingEffort: runtimeMode === "inkvoice"
            ? thinkingEffort
            : cliRuntimeSelection.model?.supportsThinking
              ? cliRuntimeSelection.thinkingEffort ?? undefined
              : cliSelections[runtimeMode]?.thinkingEffort ?? undefined,
          mode: runtimeMode === "inkvoice" ? "chat" : "auto",
          approvalMode: runtimeMode === "inkvoice" ? "ask" : undefined,
          skipPermissionPrompts: runtimeMode === "inkvoice" ? undefined : skipPermissionPrompts,
          runtimeMode,
          responseMode: "voice"
        });
        setReferenceRequest(undefined);
        if (discussion === discussionRef.current) discussionRef.current = undefined;
        sessionIdRef.current = result.session.id;
        if (sheet && sheetMarks?.length) {
          const submitted = new Set(pendingMarks(sheetMarks).map(mark => mark.id));
          if (submitted.size) setFolios(prev=>prev.map(p=>p.id===sheet.id?{...p,marks:p.marks?.map(m=>submitted.has(m.id)?{...m,sent:true}:m)}:p));
        }
        syncedBoardIdRef.current = board.id;
        locallySubmittedTurnIdsRef.current.add(result.turn.id);
        latestSeqRef.current = Math.max(latestSeqRef.current, result.latestSeq);
        setHasHistory(true);
        setSessionId(result.session.id);
        latencyTrackerRef.current.bindTurn(result.turn.id);
        activateTurn(result.turn.id);
        if (options?.fromVoice) claimVoiceTurnRef.current(result.turn.id);
        setPendingUserEcho((current) => (current && current.id === echoId ? { ...current, turnId: result.turn.id } : current));
        setMessages((current) => mergeVoiceMessages(current, result.messages));
        setHistoryMessages((current) => (current.length ? mergeVoiceMessages(current, result.messages) : current));
      } catch (error) {
        setPendingUserEcho((current) => current?.id === echoId ? null : current);
        const isAlreadyActiveError = error instanceof Error && /turn is already active/i.test(error.message);
        if (isAlreadyActiveError) {
          try {
            const synced = await api.getVoiceSession({ boardId: board.id, agentId: agent.id, runtimeMode });
            if (synced.activeTurn && !finishedTurnsRef.current.has(synced.activeTurn.id)) {
              activateTurn(synced.activeTurn.id);
              activeTurnIdRef.current = synced.activeTurn.id;
              const shouldSpeak = Boolean(options?.fromVoice || voiceConversationRef.current);
              const outcome = await busyFrontlineRef.current?.(trimmed, { speak: shouldSpeak });
              return outcome === "interrupted" ? undefined : ("local" as const);
            }
            if (!synced.activeTurn && !options?.isRetry) {
              return await submitVoice(trimmed, { ...options, isRetry: true });
            }
          } catch {
            // fall through to show error if resync also fails
          }
        }
        setSubmitError(error instanceof Error ? error.message : t(locale, "voiceHomeSubmitFailed"));
        throw error;
      }
    },
    [activateTurn, agent, board, cliRuntimeSelection, cliSelections, ensureVoiceSession, locale, model, newInkPage, openRestoredInk, queryClient, referenceRequest, runtimeMode, showContextNotice, showSavedPage, skipPermissionPrompts, thinkingEffort, topicSeq]
  );

  const handleProactiveCommand = useCallback(async (notification: VoiceProactiveNotification, message: string) => {
    const approvalId = approvalIdFromNotification(notification);
    if (approvalId) {
      const decision = approvalDecisionFromVoiceText(message);
      if (decision) {
        setSubmitError(null);
        try {
          await api.resolveApproval(approvalId, { decision });
        } catch (error) {
          setSubmitError(error instanceof Error ? error.message : t(locale, "approvalResolveFailed"));
        }
        return true;
      }
      if (looksLikeFollowUpQuestion(message)) {
        await submitVoice(message, { fromVoice: true });
        return true;
      }
      return false;
    }

    const workerWatchId = workerWatchIdFromNotification(notification);
    if (!workerWatchId || !workerFollowExt) return false;
    const action = workerWatchActionFromVoiceText(message);
    if (action) {
      setSubmitError(null);
      try {
        const result = await workerFollowExt.onWatchAction(workerWatchId, action);
        const handledResult = result.result ?? null;
        if (action === "handle" && handledResult) {
          sessionIdRef.current = handledResult.session.id;
          locallySubmittedTurnIdsRef.current.add(handledResult.turn.id);
          latestSeqRef.current = Math.max(latestSeqRef.current, handledResult.latestSeq);
          setSessionId(handledResult.session.id);
          activateTurn(handledResult.turn.id);
          claimVoiceTurnRef.current(handledResult.turn.id);
          setForegroundTurnId(handledResult.turn.id);
          setMessages((current) => mergeVoiceMessages(current, handledResult.messages));
        }
      } catch (error) {
        setSubmitError(error instanceof Error ? error.message : t(locale, "voiceWorkerFollowFailed"));
      }
      return true;
    }

    if (looksLikeFollowUpQuestion(message)) {
      await submitVoice(message, { fromVoice: true });
      return true;
    }
    return false;
  }, [activateTurn, locale, submitVoice, workerFollowExt]);

  const handleProactiveActivate = useCallback(async (notification: VoiceProactiveNotification) => {
    if (notification.delivery !== "model_turn") return false;
    const workerWatchId = workerWatchIdFromNotification(notification);
    if (!workerWatchId || !workerFollowExt) return false;
    setSubmitError(null);
    try {
      const result = await workerFollowExt.onWatchAction(workerWatchId, "prompt");
      const promptResult = result.result ?? null;
      if (promptResult) {
        sessionIdRef.current = promptResult.session.id;
        latestSeqRef.current = Math.max(latestSeqRef.current, promptResult.latestSeq);
        setSessionId(promptResult.session.id);
        activateTurn(promptResult.turn.id);
        setForegroundTurnId(promptResult.turn.id);
        setMessages((current) => mergeVoiceMessages(current, promptResult.messages));
      }
      return true;
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : t(locale, "voiceWorkerFollowFailed"));
      return false;
    }
  }, [activateTurn, locale, workerFollowExt]);

  const interrupt = useCallback(async (activeTurnId = activeTurnIdRef.current) => {
    if (!activeTurnId || finishedTurnsRef.current.has(activeTurnId)) return;
    const pending = cancellingRef.current.get(activeTurnId);
    if (pending) return pending;
    retainInkPreview();
    setFolioPreview(null);
    const cancellation = api.cancelTurn(activeTurnId)
      .then(() => finishTurn(activeTurnId, true))
      .finally(() => cancellingRef.current.delete(activeTurnId));
    cancellingRef.current.set(activeTurnId, cancellation);
    await cancellation;
  }, [finishTurn, retainInkPreview]);

  const activeVocabulary = useMemo(() => {
    const active = folios.find(page => page.id === activeFolioId);
    if (!active) return undefined;
    const words = new Set<string>();
    if (active.title) words.add(active.title);
    for (const step of active.ink?.steps ?? []) {
      const label = boardLabel(step);
      if (label) words.add(label);
      for (const stroke of step.strokes ?? []) {
        if (stroke.name) words.add(stroke.name);
      }
    }
    return [...words].slice(0, 48);
  }, [activeFolioId, folios]);

  const handleSpeechLatencyEvent = useCallback((event: VoiceSpeechLatencyEvent) => {
    if (event.type === "capture") latencyTrackerRef.current.beginCapture(event.source, event.speechEndAt ?? event.at);
    else if (event.type === "stt_done") latencyTrackerRef.current.markSttDone(event.at);
    else if (event.type === "submit") latencyTrackerRef.current.markSubmit(event.source, event.at, event.speechEndAt);
  }, []);

  const routeVoice = useCallback(async (
    rawMessage: string,
    options?: { speak?: boolean }
  ): Promise<"frontline" | "interrupted" | "local"> => {
    const trimmed = rawMessage.trim();
    if (!trimmed) return "local";
    const shouldSpeak = options?.speak ?? true;
    const activeTurn = activeTurnIdRef.current;
    const tasks = queuedPromptsRef.current;
    const zh = locale === 'zh';
    const sendMain = async (text: string) => {
      setFrontline(null);
      if (shouldSpeak) claimVoiceTurnRef.current();
      const result = await submitVoice(text, { fromVoice: shouldSpeak });
      return result === 'local' ? 'local' as const : 'interrupted' as const;
    };
    // Preserve deterministic local commands and avoid routing unambiguous standalone work twice.
    const local = sketchNavigation(trimmed) || isReopenInkCommand(trimmed)
      || /^(?:请)?(?:再演示|重播|回放|重新画一遍|再画一遍|replay\b)/i.test(trimmed);
    const direct = !frontlineHistoryRef.current.length && /^(?:请|帮我|请你|给我|麻烦你)?(?:画一|绘制|创建卡片|搜索一下|查一下|修改文件|draw a |create a card)/i.test(trimmed);
    if (!activeTurn && (local || referenceRequest || (!tasks.length && (needsDesign(trimmed) || (!autoDetector && !frontlineHistoryRef.current.length) || direct)) || trimmed.length > 12000)) return sendMain(trimmed);

    const abort = new AbortController();
    frontlineAbortRef.current = abort;
    setSubmitError(null);
    const utterance = { userText: trimmed, fromVoice: shouldSpeak, turnId: activeTurn };
    setFrontline({ ...utterance, reply: null, thinking: true });

    const recentMsgs = messagesRef.current;
    const activeUserMsg = recentMsgs.find(m => m.turnId === activeTurn && m.role === "user");
    const activeAsstMsg = [...recentMsgs].reverse().find(m => m.turnId === activeTurn && m.role === "assistant");
    const run = deskRunRef.current;
    const batches = run && run.id === activeTurn ? run.committedSteps.size : 0;
    const progress = batches ? (zh ? `白板已更新 ${batches} 次。` : `Whiteboard updates: ${batches}.`) : '';
    const status = [progress, deskWhisperRef.current].filter(Boolean).join(' ');
    const savedSheet = visibleSheet.current
      ? foliosRef.current.find(p => p.id === activeFolioIdRef.current)
      : undefined;
    const currentSheet = savedSheet ?? (visibleSheet.current ? previewRef.current : undefined);
    const currentMarks = savedSheet ? savedSheet.marks : previewMarksRef.current;
    const recentMainContext = recentMsgs
      .filter(m => m.turnId !== activeTurn)
      .slice(-4)
      .map(m => ({
        role: m.role === "user" ? ("user" as const) : ("assistant" as const),
        text: (m.role === "user" ? userTextFromMessage(m) : speakableTextFromMessage(m)).slice(0, 280)
      }))
      .filter(item => item.text.trim().length > 0);

    try {
      const result = await api.voiceFrontline(
        {
          message: trimmed,
          locale,
          activeTurnId: activeTurn ?? undefined,
          modelId: runtimeMode === "inkvoice" ? model?.id : undefined,
          mainTask: {
            active: Boolean(activeTurnIdRef.current),
            userPrompt: activeUserMsg ? userTextFromMessage(activeUserMsg).slice(0, 380) : undefined,
            assistantPartial: activeAsstMsg ? speakableTextFromMessage(activeAsstMsg).slice(-560) : undefined,
            status: status.slice(0, 120) || undefined,
            whiteboardTitle: currentSheet?.title?.slice(0, 120),
            whiteboardSummary: currentSheet
              ? inkContext(currentSheet, currentMarks, [], undefined, 12_000)?.slice(0, 1100)
              : undefined,
            tasks: tasks.slice(-12).map(task => ({ id: task.id, parts: task.parts.slice(0, 24).map(part => part.slice(0, 360)) }))
          },
          frontlineHistory: frontlineHistoryRef.current.slice(-8),
          recentMainContext
        },
        abort.signal
      ).catch(error => {
        if (abort.signal.aborted) throw error;
        return { action: 'discuss_main', reply: '' } as VoiceFrontlineResult;
      });
      if (abort.signal.aborted || frontlineAbortRef.current !== abort) return "frontline";

      const respond = (reply: string) => {
        frontlineHistoryRef.current = [
          ...frontlineHistoryRef.current.slice(-6),
          { role: 'user', text: trimmed.slice(0, 380) },
          { role: 'assistant', text: reply.slice(0, 380) }
        ];
        setFrontline({ ...utterance, reply, thinking: false });
        if (shouldSpeak) speakTextRef.current(reply);
        return 'frontline' as const;
      };
      if (result.action === 'side_chat' || result.action === 'discuss_main') {
        const reply = result.reply.trim();
        if (!reply) {
          if (!activeTurn && !tasks.length && !activeTurnIdRef.current && !queuedPromptsRef.current.length) return sendMain(trimmed);
          return respond(zh ? '这句暂时没能回答，没有加入待办。' : 'I couldn’t answer that. Nothing was queued.');
        }
        if (result.action === 'discuss_main') discussionRef.current = { question: trimmed, answer: reply };
        return respond(reply);
      }
      if (result.action === 'edit_queue' || result.action === 'cancel_queue') {
        const target = tasks.find(task => task.id === result.taskId);
        const current = queuedPromptsRef.current;
        if (!target || !current.includes(target)) return respond(zh ? '待办已变化，你想改哪一项？' : 'The queue changed. Which task should I update?');
        if (result.action === 'cancel_queue') {
          setQueuedPrompts(current.filter(task => task !== target));
          return respond(zh ? '已取消这条待办。' : 'Removed the queued task.');
        }
        // A correction can be just a few words. Keep the original request next to it so
        // the main model, not the router, can resolve which constraint changed.
        const edits = result.edits?.map(edit => edit.op === 'replace' ? {
          ...edit, value: `${target.parts[edit.index]}\n${trimmed}`
        } : edit.op === 'add' ? { ...edit, value: trimmed } : edit);
        const updated = editVoiceTask(target, edits ?? []);
        if (!updated) return respond(zh ? '没改动待办，你想调整哪条要求？' : 'Which requirement should I change?');
        setQueuedPrompts(current.map(task => task === target ? updated : task));
        return respond(zh ? '已更新待办。' : 'Updated the queued task.');
      }

      if (result.action === "interrupt_main") {
        if (!activeTurn || activeTurnIdRef.current !== activeTurn || finishedTurnsRef.current.has(activeTurn)) {
          return respond(zh ? '原任务已结束。' : 'The original task has ended.');
        }
        // Explicit user interrupt: stop pen & cancel the active main turn cleanly
        const sheet = foliosRef.current.find(p => p.id === deskRunRef.current?.result);
        if (sheet?.pen && sheet.ink && sheet.pen.step < sheet.ink.steps.length) {
          sheet.pen.stopped = sheet.pen.interrupted = true;
          setFolios(pages => [...pages]);
        }
        await interrupt(activeTurn);
        if (abort.signal.aborted) return 'frontline';
        const nextPrompt = result.mainPrompt?.trim();
        if (nextPrompt) {
          return await sendMain(nextPrompt);
        }
        return respond(result.reply);
      }

      const nextTask = trimmed;
      const followUpTo = result.action === 'steer_main' && activeTurn ? activeTurn : undefined;
      if (followUpTo && activeTurnIdRef.current === followUpTo && sessionIdRef.current &&
          (runtimeMode === 'codex' || runtimeMode === 'agy')) {
        // ACP may resolve a steering prompt only when the entire turn finishes. Keep listening.
        const generation = routeGeneration.current;
        const delivery = api.steerVoiceTurn(followUpTo, sessionIdRef.current, nextTask);
        let timer: number | undefined;
        const receipt = await Promise.race([
          delivery,
          new Promise<null>(resolve => { timer = window.setTimeout(() => resolve(null), 800); })
        ]).finally(() => window.clearTimeout(timer));
        if (abort.signal.aborted) return 'frontline';
        if (!receipt) {
          void delivery.then(result => result.accepted, () => false).then(accepted => {
            if (!accepted && generation === routeGeneration.current) {
              setSubmitError(zh ? `未能确认补充指令，请检查当前任务：${trimmed}` : `Unconfirmed instruction, check the task: ${trimmed}`);
            }
          });
          return respond(zh ? '正在传递补充要求。' : 'Sending the update.');
        }
        if (receipt.accepted) return respond(zh ? '已发给当前任务。' : 'Sent to the running task.');
      }
      const current = queuedPromptsRef.current;
      if (!activeTurnIdRef.current && !current.length) return await sendMain(nextTask);
      const followUp = followUpTo && current.find(task => task.followUpTo === followUpTo);
      if (followUp) {
        const updated = editVoiceTask(followUp, [{ op: 'add', value: nextTask }]);
        if (updated) setQueuedPrompts(current.map(task => task === followUp ? updated : task));
      } else {
        setQueuedPrompts([...current, { ...createVoiceTask(nextTask, shouldSpeak, followUpTo), discussion: discussionRef.current }]);
        discussionRef.current = undefined;
      }
      return respond(zh ? '已加入待办。' : 'Queued for later.');
    } catch (error) {
      if (abort.signal.aborted) return "frontline";
      setFrontline(null);
      setSubmitError(error instanceof Error ? error.message : t(locale, "voiceHomeSubmitFailed"));
      return "frontline";
    } finally {
      if (frontlineAbortRef.current === abort) frontlineAbortRef.current = null;
    }
  }, [autoDetector, interrupt, locale, model?.id, referenceRequest, runtimeMode, setQueuedPrompts, submitVoice]);

  // Serialize utterances so each decision sees the prior edit, even when speech outpaces the router.
  const handleBusyVoiceFrontline = useCallback((message: string, options?: { speak?: boolean }) => {
    const generation = routeGeneration.current;
    setRouting(n => n + 1);
    const next = routeTail.current.then(() => generation === routeGeneration.current ? routeVoice(message, options) : 'local' as const);
    routeTail.current = next.then(() => undefined, () => undefined);
    return next.finally(() => setRouting(n => n - 1));
  }, [routeVoice]);

  const handleVoiceSubmit = useCallback(
    async (message: string) => (await handleBusyVoiceFrontline(message, { speak: true })) === 'interrupted' ? undefined : 'local' as const,
    [handleBusyVoiceFrontline]
  );

  const handleVoiceBusySubmit = useCallback(
    (message: string) => handleBusyVoiceFrontline(message, { speak: true }),
    [handleBusyVoiceFrontline]
  );

  useEffect(() => {
    return () => {
      routeGeneration.current++;
      frontlineAbortRef.current?.abort();
    };
  }, []);

  const speech = useConversationSpeech({
    speechApi: api,
    sessionId,
    messages,
    draft,
    onDraftChange: setDraft,
    onVoiceSubmit: handleVoiceSubmit,
    onVoiceBusySubmit: handleVoiceBusySubmit,
    endSilenceMs: 420,
    turnPolicy: { ...turnPolicy, modelId: resolvedTurnModelId },
    onVoiceInterrupt: interrupt,
    onInterruptionReview: reviewDeskUpdates,
    activeTurnId,
    interruptionMode,
    pendingApproval: notifications.find((item) => item.kind === "approval" && item.turnId === activeTurnId && item.sessionId === sessionId),
    assistantResponding: Boolean(activeTurnId),
    conversationDisabled: !board || !agent,
    pushToTalkOnly: manualInput,
    autoStartConversationKey: !manualInput && proactiveNotificationsOn ? foregroundTurnId : null,
    proactiveNotifications,
    onProactiveActivate: handleProactiveActivate,
    onProactiveCommand: handleProactiveCommand,
    proactiveCommandFallback: t(locale, "voiceProactiveCommandFallback"),
    vocabulary: activeVocabulary,
    onLatencyEvent: handleSpeechLatencyEvent,
    inkProgressRef,
    fallbacks: {
      microphoneUnavailable: t(locale, "microphoneUnavailable"),
      microphoneSecureContext: t(locale, "microphoneSecureContext"),
      microphonePermissionDenied: t(locale, "microphonePermissionDenied"),
      microphoneNotFound: t(locale, "microphoneNotFound"),
      microphoneBusy: t(locale, "microphoneBusy"),
      transcriptionFailed: t(locale, "transcriptionFailed"),
      synthesisFailed: t(locale, "speechSynthesisFailed")
    }
  });
  speakTextRef.current = speech.speakText ?? (() => undefined);
  claimVoiceTurnRef.current = speech.claimVoiceTurn ?? (() => undefined);
  clearVoiceOwnershipRef.current = speech.clearVoiceOwnership ?? (() => undefined);
  voiceConversationRef.current = speech.voiceConversation;
  busyFrontlineRef.current = routeVoice;
  useEffect(() => {
    speech.clearVoiceDraft?.();
  }, [board?.id, topicSeq, speech.clearVoiceDraft]);

  // The next utterance may still be editing the queue when the main turn finishes.
  const collecting = Boolean(speech.voiceDraft || speech.recording || speech.transcribing);
  useEffect(() => {
    if (collecting || activeTurnId || routing || draining || referenceRequest || !queuedPrompts.length || failedTask === queuedPrompts[0]) return;
    const next = queuedPrompts[0];
    if (queuedPromptsRef.current[0] !== next) return;
    const generation = routeGeneration.current;
    setDraining(true);
    setQueuedPrompts(queuedPrompts.slice(1));
    setFrontline(null);
    const shouldSpeak = Boolean(next.fromVoice || voiceConversationRef.current);
    if (shouldSpeak) claimVoiceTurnRef.current();
    void submitVoice(next.text, { fromVoice: shouldSpeak, discussion: next.discussion })
      .catch(() => {
        if (generation !== routeGeneration.current) return;
        setFailedTask(next);
        setQueuedPrompts([next, ...queuedPromptsRef.current]);
      })
      .finally(() => setDraining(false));
  }, [collecting, activeTurnId, routing, draining, referenceRequest, failedTask, queuedPrompts, setQueuedPrompts, submitVoice]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (
        typeof document !== "undefined" &&
        document.querySelector(".iv-settings-page, .pop-panel, .composer-sheet-scrim, .voice-skin-portal")
      ) {
        return;
      }
      if (historyOpen) {
        setHistoryOpen(false);
        return;
      }
      if (
        typeof document !== "undefined" &&
        document.querySelector(".ink-scene.is-folio-fullscreen")
      ) {
        return;
      }
      if (textComposerOpen) {
        if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        setTextComposerOpen(false);
        return;
      }
      if (speech.voiceConversation) void speech.toggleVoiceConversation();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [historyOpen, speech.toggleVoiceConversation, speech.voiceConversation, textComposerOpen]);

  const activeV2Preview = activeTurnId ? canvasPreview : null;
  const preview = activeTurnId ? folioPreview : null;
  const selectedFolio = useMemo(() => {
    if (preview && previewSelected) return null;
    if (activeV2Preview && deskRunRef.current?.selection !== "tab") {
      const existing = folios.find((item) => item.id === activeV2Preview.pageId);
      const cursor = v2PageCursorsRef.current.get(activeV2Preview.pageId) ?? existing?.pen;
      return {
        ...sceneV2ToDeskPage(activeV2Preview.scene, existing),
        pen: cursor
      };
    }
    if (activeFolioId) {
      return folios.find((item) => item.id === activeFolioId) ?? null;
    }
    return null;
  }, [activeFolioId, activeV2Preview, folios, preview, previewSelected]);

  const currentPage = folios.find(
    (page) => page === selectedFolio || (Boolean(selectedFolio?.sceneV2) && page.id === selectedFolio?.id)
  );
  const pageLocked = (page: VoiceFolio) => Boolean(
    resettingContext || switchingWorkspace || deskConflict || !syncDesk.current ||
    (activeTurnId && [deskRunRef.current?.previous, deskRunRef.current?.result, preview?.id, activeV2Preview?.pageId].includes(page.id))
  );
  const deletePage = (id: string) => {
    const page = folios.find(item => item.id === id);
    if (!page || pageLocked(page)) return;
    restoreRequest.current++;
    if (page.sceneV2 && board?.id && api.patchCanvasV2) {
      void api.patchCanvasV2({ boardId: board.id, deletePageId: id }).catch(() => undefined);
    }
    setFolios(pages => pages.filter(item => item.id !== id));
    setSelectedObjectIdsByFolio(current => {
      const { [id]: removed, ...remaining } = current;
      return remaining;
    });
    clearSavedCard(id);
    if (activeFolioId === id) {
      const next = folios.filter(item => item.id !== id && item.kind === page.kind)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (next) showSavedPage(next.id);
      else setActiveFolioId(null);
    }
  };
  const renamePage = (id: string, name: string) => {
    const title = name.trim();
    const page = folios.find(item => item.id === id);
    if (!page || !title || title === page.title || pageLocked(page)) return;
    const updatedAt = new Date().toISOString();
    if (page.sceneV2 && board?.id && api.patchCanvasV2) {
      void api.patchCanvasV2({ boardId: board.id, pageId: id, patch: { kind: "set_title", title } }).catch(() => undefined);
    }
    setFolios(pages => pages.map(item => item.id !== id ? item : {
      ...item,
      title,
      ...(item.sceneV2 ? { sceneV2: { ...item.sceneV2, title, updatedAt } } : {}),
      updatedAt,
      version: item.version + 1,
      past: item.past?.map(snapshot => ({ ...snapshot, title })),
      future: item.future?.map(snapshot => ({ ...snapshot, title }))
    }));
    clearSavedCard(id);
  };
  const drawingTurnId =
    (preview && !selectedFolio) ||
    Boolean(activeV2Preview && selectedFolio?.id === activeV2Preview.pageId) ||
    (currentPage?.inkCallId && deskRunRef.current?.committedCalls.has(currentPage.inkCallId))
      ? deskRunRef.current?.id
      : undefined;
  const changeRevision = (offset: -1 | 1) => {
    if (currentPage) setSelectedObjectIdsByFolio(prev => ({ ...prev, [currentPage.id]: [] }));
    let syncedV2: CanvasSceneV2 | undefined;
    setFolios((pages) => pages.map((page) => {
      if (page !== currentPage) return page;
      const { past = [], future = [], ...snapshot } = page;
      const pick = offset < 0 && past.length ? past[past.length - 1] : offset > 0 && future.length ? future[0] : null;
      if (!pick) return page;
      let target: DeskPage;
      if (pick.sceneV2) {
        const cursor = v2PageCursorsRef.current.get(pick.sceneV2.id) ?? page.pen ?? newCursor(0);
        const playback = cursor.v2Playback ?? (cursor.v2Playback = new CanvasV2PlaybackState());
        playback.markAllComplete(compileSceneV2(pick.sceneV2).groups);
        cursor.stopped = false;
        cursor.replay = false;
        cursor.interrupted = false;
        v2PageCursorsRef.current.set(pick.sceneV2.id, cursor);
        committedV2RevRef.current.set(pick.sceneV2.id, pick.sceneV2.revision);
        syncedV2 = pick.sceneV2;
        target = { ...pick, pen: cursor };
      } else {
        target = reopenPage(pick);
      }
      if (offset < 0) return { ...target, past: past.slice(0, -1), future: [snapshot, ...future] };
      return { ...target, past: [...past, snapshot], future: future.slice(1) };
    }));
    if (syncedV2 && board?.id && api.patchCanvasV2) {
      void api.patchCanvasV2({
        boardId: board.id,
        pageId: syncedV2.id,
        patch: { kind: "replace_scene", scene: syncedV2 }
      }).catch(() => undefined);
    }
    clearSavedCard();
  };
  const handleDismissFolio = useCallback(() => {
    setActiveFolioId(null);
  }, []);

  const handleSaveFolioAsCard = useCallback(async (folio: VoiceFolio) => {
    if (!board || !cardsExt || cardsExt.savingCard) return;
    setSubmitError(null);
    try {
      const material = (folio as DeskPage).material ?? readStoredInkMaterial();
      const marks = (folio as InkPage).marks ?? [];
      await cardsExt.saveFolioAsCard(folio, material, marks);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : t(locale, "voiceHomeSubmitFailed"));
    }
  }, [board, cardsExt, locale]);

  const handleToggleTextComposer = useCallback(() => {
    setTextComposerOpen(true);
  }, []);

  const handleExportPng = useCallback(async (folio: VoiceFolio) => {
    try {
      const file = await exportInkPng(folio, (folio as InkPage).material??readStoredInkMaterial(), (folio as InkPage).marks ?? []);
      const url = URL.createObjectURL(file);
      const a = document.createElement("a");
      a.href = url;
      a.download = file.name;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : t(locale, "voiceHomeSubmitFailed"));
    }
  }, [locale]);

  const handleExportSvg = useCallback(async (folio: VoiceFolio) => {
    try {
      const file = await exportInkSvg(folio, (folio as InkPage).material??readStoredInkMaterial(), (folio as InkPage).marks ?? []);
      const url = URL.createObjectURL(file);
      const a = document.createElement("a");
      a.href = url;
      a.download = file.name;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : t(locale, "voiceHomeSubmitFailed"));
    }
  }, [locale]);

  // Keep the same board and camera across the first stroke, without adding visits to history.
  const emptyDesk = !selectedFolio && !preview;
  const draftPage = useMemo(() => emptyDesk ? blankPage() : undefined, [emptyDesk, blankPage]);
  const editPage = currentPage ?? draftPage ?? (preview?.id ? folios.find(p=>p.id===preview.id) : undefined);
  const currentInkBusy = Boolean(
    activeTurnId &&
    (!selectedFolio || currentPage?.id === deskRunRef.current?.result || currentPage?.id === deskRunRef.current?.previous)
  );
  const changeInk = (input: Edit | UserInkMark[]) => {
    if (!editPage) {
      if (Array.isArray(input)) { previewMarksRef.current=input; setPreviewMarks(input); }
      return;
    }
    // Block destructive/positional edits (move/delete/transform) while drawing is actively in progress
    if (!Array.isArray(input)) {
      const cursorForEdit = editPage.sceneV2
        ? (v2PageCursorsRef.current.get(editPage.id) ?? editPage.pen)
        : editPage.pen;
      const v2Drawing = Boolean(editPage.sceneV2 && cursorForEdit?.v2Playback?.activeKey != null && !cursorForEdit.stopped);
      const penDrawing = v2Drawing || Boolean(editPage.pen && editPage.ink && editPage.pen.step < editPage.ink.steps.length && !editPage.pen.stopped);
      if (currentInkBusy || penDrawing) return;
    }
    const isBlankDraft = Boolean(draftPage && editPage === draftPage);
    if (isBlankDraft && Array.isArray(input) && input.length === 0) return;

    const useV2Edit = Boolean(editPage.sceneV2 || (isBlankDraft && board?.id && api.patchCanvasV2));
    if (useV2Edit) {
      const updatedAt = new Date().toISOString();
      const baseScene = editPage.sceneV2 ?? createEmptySceneV2({
        id: editPage.id,
        title: locale === "zh" ? "手绘草稿" : "Sketch",
        now: updatedAt
      });
      let patch: CanvasUserPatch | null = null;
      let applied: CanvasSceneV2 | null = null;
      if (Array.isArray(input)) {
        if (JSON.stringify(baseScene.userMarks) === JSON.stringify(input)) return;
        patch = { kind: "set_marks", userMarks: input as CanvasSceneV2["userMarks"] };
      } else if (input.action === "move") {
        if (!input.dx && !input.dy) return;
        patch = { kind: "move", ids: input.ids, dx: input.dx ?? 0, dy: input.dy ?? 0 };
      } else if (input.action === "grow") {
        patch = { kind: "transform", ids: input.ids, scale: 1.15 };
      } else if (input.action === "shrink") {
        patch = { kind: "transform", ids: input.ids, scale: 1 / 1.15 };
      } else if (input.action === "rotate") {
        patch = { kind: "transform", ids: input.ids, rotation: 15 };
      } else if (input.action === "clone") {
        patch = { kind: "clone", ids: input.ids, dx: 24, dy: 24 };
      } else if (input.action === "lock") {
        patch = { kind: "lock", ids: input.ids };
      } else if (input.action === "delete") {
        patch = { kind: "delete", ids: input.ids };
      } else if (input.action === "map") {
        const step = input.step;
        if (step.op === "transform" && step.to && baseScene.nodes[step.to]) {
          const prevNode = baseScene.nodes[step.to];
          const nextNode = {
            ...prevNode,
            ...(step.label ? { label: step.label } : {}),
            ...(step.detail !== undefined ? { detail: step.detail || undefined } : {})
          };
          applied = {
            ...baseScene,
            revision: baseScene.revision + 1,
            nodes: { ...baseScene.nodes, [step.to]: nextNode },
            updatedAt
          };
          patch = { kind: "replace_scene", scene: applied };
        } else if (step.op === "write" || step.op === "box") {
          const label = (step.label ?? step.text ?? "").trim();
          if (!label) return;
          const world = step.at ? { x: step.at[0], y: step.at[1] } : undefined;
          applied = applyCanvasOp(
            baseScene,
            {
              op: "diagram",
              nodes: [{
                id: step.id,
                kind: step.op === "box" ? "box" : "text",
                label,
                ...(step.detail ? { detail: step.detail } : {}),
                ...(step.from ? { parentId: step.from } : {}),
                ...(world ? { world } : {})
              }],
              edges: [],
              groups: [],
              plots: [],
              emphases: []
            },
            updatedAt
          );
          patch = { kind: "replace_scene", scene: applied };
        }
      }
      if (patch) {
        const nextScene = applied ?? applyCanvasOp(baseScene, { op: "user_patch", patch }, updatedAt);
        // Never persist a newly created draft if it still contains zero authored content.
        if (isBlankDraft && isCanvasSceneEmpty(nextScene)) return;
        const existingCursor = v2PageCursorsRef.current.get(editPage.id) ?? editPage.pen ?? newCursor(0);
        const playback = existingCursor.v2Playback ?? (existingCursor.v2Playback = new CanvasV2PlaybackState());
        playback.markAllComplete(compileSceneV2(nextScene).groups);
        existingCursor.stopped = false;
        existingCursor.replay = false;
        existingCursor.interrupted = false;
        v2PageCursorsRef.current.set(editPage.id, existingCursor);
        committedV2RevRef.current.set(editPage.id, nextScene.revision);
        if (isBlankDraft) {
          restoreRequest.current++;
          const promoted: DeskPage = {
            ...sceneV2ToDeskPage(nextScene, undefined, ++folioCounterRef.current),
            material: readStoredInkMaterial(),
            pen: existingCursor
          };
          setFolios((pages) => [...pages, promoted]);
          setActiveFolioId(promoted.id);
          setPreviewSelected(false);
          if (deskRunRef.current) deskRunRef.current.selection = "tab";
        } else {
          setFolios((pages) =>
            pages.map((page) => {
              if (page.id !== editPage.id) return page;
              const { past = [], future: _f, ...snapshot } = page;
              return {
                ...sceneV2ToDeskPage(nextScene, page),
                pen: existingCursor,
                past: [...past.slice(-19), snapshot],
                future: []
              };
            })
          );
        }
        if (board?.id && api.patchCanvasV2) {
          void api.patchCanvasV2({ boardId: board.id, pageId: editPage.id, patch }).then((res) => {
            if (syncDesk.current) syncDesk.current.revision = Math.max(syncDesk.current.revision, res.deskRevision);
          }).catch(() => undefined);
        }
        clearSavedCard();
        if (!Array.isArray(input) && input.action === "delete") {
          setSelectedObjectIdsByFolio((prev) => ({ ...prev, [editPage.id]: [] }));
        }
        return;
      }
    }
    const updatedAt=new Date().toISOString();
    const firstPage = draftPage && { ...draftPage, folioNumber: ++folioCounterRef.current, material: readStoredInkMaterial() };
    if (firstPage) {
      restoreRequest.current++;
      setActiveFolioId(firstPage.id);
      setPreviewSelected(false);
      if (deskRunRef.current) deskRunRef.current.selection = 'tab';
    }
    setFolios(pages=>(firstPage ? [...pages, firstPage] : pages).map(page=>{
      if(page.id!==editPage.id || !page.ink) return page;
      const {past=[],future,...snapshot}=page;
      const changes=Array.isArray(input)?{marks:input}:editObjects(page.ink,page.marks??[],input);
      if('ink' in changes && page.pen && page.pen.step>=page.ink.steps.length) {
        snapshot.pen={...page.pen};
        return {...snapshot,...changes,pen:{...page.pen,step:changes.ink.steps.length},version:page.version+1,updatedAt,past:[...past.slice(-19),snapshot]};
      }
      return {...snapshot,...changes,version:page.version+1,updatedAt,past:[...past.slice(-19),snapshot]};
    }));
    clearSavedCard();
    if(!Array.isArray(input) && input.action==='delete') setSelectedObjectIdsByFolio(prev=>({...prev,[editPage.id]:[]}));
  };

  const handleTextComposerSubmit = useCallback((rawText?: string) => {
    const text = (rawText ?? textComposerDraftStore.getDraft()).trim();
    if (!text || frontline?.thinking || speech.transcribing || speech.recording) return;
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    textComposerDraftStore.clearDraft();
    setTextComposerOpen(false);
    speech.clearError?.();
    const speakInVoiceMode = voiceConversationRef.current;
    if (activeTurnId) {
      if (speakInVoiceMode) speech.stopSpeaking();
      void handleBusyVoiceFrontline(text, { speak: speakInVoiceMode });
      return;
    }
    speech.discardResponse();
    if (!speakInVoiceMode) clearVoiceOwnershipRef.current();
    latencyTrackerRef.current.markSubmit("text");
    void submitVoice(text, { fromVoice: speakInVoiceMode }).catch(() => textComposerDraftStore.setDraft(text));
  }, [activeTurnId, frontline?.thinking, handleBusyVoiceFrontline, speech.clearError, speech.discardResponse, speech.recording, speech.stopSpeaking, speech.transcribing, submitVoice, textComposerDraftStore]);

  const stopResponse = async () => {
    routeGeneration.current++;
    frontlineAbortRef.current?.abort();
    frontlineAbortRef.current = null;
    setFrontline(current => (current?.thinking ? null : current));
    const sheet =
      foliosRef.current.find((p) => p.id === deskRunRef.current?.result) ??
      (canvasPreviewRef.current ? foliosRef.current.find((p) => p.id === canvasPreviewRef.current?.pageId) : undefined);
    if (sheet?.sceneV2 || canvasPreviewRef.current) {
      const targetId = canvasPreviewRef.current?.pageId ?? sheet?.id;
      const v2Cursor = (targetId ? v2PageCursorsRef.current.get(targetId) : undefined) ?? sheet?.pen;
      if (v2Cursor) {
        v2Cursor.stopped = v2Cursor.interrupted = true;
      }
      setCanvasPreview(null);
      setFolios((pages) => [...pages]);
    } else if (sheet?.pen && sheet.ink && sheet.pen.step < sheet.ink.steps.length) {
      sheet.pen.stopped = sheet.pen.interrupted = true;
      setFolios((pages) => [...pages]);
    }
    speech.discardResponse();
    try {
      await interrupt();
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : t(locale, "voiceHomeSubmitFailed"));
    }
  };

  const subtitle = voiceSubtitle(messages, pendingUserEcho, draft);
  const checking = speech.playbackHold === "checking";
  const phase = checking ? (speech.recording ? "hearing" : "transcribing") : speech.voiceConversation
    ? speech.voicePhase
    : speech.recording
      ? "hearing"
      : speech.transcribing
        ? "transcribing"
        : speech.speaking
          ? "speaking"
          : activeTurnId
            ? "waiting"
            : "wake";
  const captionReceding = subtitle.source === "assistant" && (phase === "hearing" || phase === "transcribing" || speech.recording);
  const longFormStatus = !speech.voiceDraft ? null : speech.voiceDraft.mode === 'explicit'
    ? (locale === 'zh' ? '慢慢想，我在听' : 'Take your time')
    : (locale === 'zh' ? '继续听你说' : 'Listening');
  const holdStatus = speech.playbackHold === "paused" ? t(locale, "voicePaused") : null;
  const status = longFormStatus ?? holdStatus ?? (speech.recording
    ? t(locale, "voiceHomeRecording")
    : speech.transcribing
      ? t(locale, "voiceConversationTranscribing")
      : frontline?.thinking
        ? (locale === "zh" ? "正在思考…" : "Thinking…")
        : speech.speaking
          ? t(locale, "voiceConversationSpeaking")
          : frontline
            ? (speech.voiceConversation ? t(locale, "voiceConversationListening") : "InkVoice")
            : activeTurnId
              ? t(locale, "voiceConversationWaiting")
              : voiceStatus(locale, speech.voiceConversation, speech.voicePhase, speech.wake.enabled));
  const interactionActive = speech.voiceConversation || speech.recording || speech.transcribing || speech.speaking || Boolean(activeTurnId || holdStatus);
  const unavailable = !speech.capabilities.transcription.enabled || (speech.autoSpeak && !speech.capabilities.synthesis.enabled);

  const thinking = phase === "transcribing" || phase === "waiting" || Boolean(activeTurnId && subtitle.source !== "assistant");
  const talking = phase === "hearing" || phase === "speaking";
  const hint = holdStatus ?? (checking ? status : speech.recording
    ? t(locale, "stopRecordingAndSend")
    : speech.transcribing || activeTurnId
      ? status
      : longFormStatus
        ? longFormStatus
        : speech.voiceConversation
          ? t(locale, "voiceHomeTapToEnd")
          : t(locale, speech.wake.enabled ? "voiceHomeWakeHint" : "voiceHomeTapToStart"));

  const menuPlacement = "above";
  const runtimeMenu = (
    <RuntimeModeMenu
      locale={locale}
      selectedMode={runtimeMode}
      defaultMode={defaultVoiceRuntimeMode}
      onModeChange={handleRuntimeModeChange}
      skipPermissionPrompts={runtimeMode !== "inkvoice" ? skipPermissionPrompts : undefined}
      onSkipPermissionPromptsChange={runtimeMode !== "inkvoice" ? setSkipPermissionPrompts : undefined}
      placement={menuPlacement}
    />
  );
  const modelMenu = runtimeMode === "inkvoice" ? (
    <ModelMenu
      locale={locale}
      models={models}
      runtimeModels={inkVoiceRuntimeModels}
      selectedModel={model}
      selectedEffort={thinkingEffort}
      onModelChange={(modelId) => {
        const nextModel = models.find((item) => item.id === modelId) ?? null;
        const nextRuntimeModel = inkVoiceRuntimeModels?.find((item) => item.id === modelId);
        const supported = nextRuntimeModel?.thinkingOptions.map((item) => item.value) ?? [];
        const fallbackEffort =
          (nextRuntimeModel?.defaultThinkingValue as ModelThinkingEffort | null | undefined) ??
          nextModel?.thinking?.effort ??
          "medium";
        const effort =
          modelId === model?.id && (!supported.length || supported.includes(thinkingEffort))
            ? thinkingEffort
            : fallbackEffort;
        setSelectedModelId(modelId);
        setThinkingEffort(effort);
        saveVoiceSelection({ modelSelection: { mode: "inkvoice", modelId, thinkingEffort: effort } });
      }}
      onThinkingEffortChange={(effort) => {
        setThinkingEffort(effort);
        if (model) saveVoiceSelection({ modelSelection: { mode: "inkvoice", modelId: model.id, thinkingEffort: effort } });
      }}
      placement={menuPlacement}
      loading={runtimeRefreshing}
      onRefresh={handleRefreshRuntime}
    />
  ) : (
    <RuntimeModelMenu
      locale={locale}
      models={runtimeCapabilitiesQuery.data?.models ?? []}
      selectedModel={cliRuntimeSelection.model}
      selectedEffort={cliRuntimeSelection.thinkingEffort}
      onModelChange={(modelId) => {
        const effort = modelId === cliRuntimeSelection.model?.id ? cliRuntimeSelection.thinkingEffort
          : resolveRuntimeSelection(runtimeCapabilitiesQuery.data, { modelId }).thinkingEffort;
        const selection = { modelId, thinkingEffort: effort };
        setCliSelections(current => ({ ...current, [runtimeMode]: selection }));
        saveVoiceSelection({ modelSelection: { mode: runtimeMode, ...selection } });
      }}
      onThinkingEffortChange={(effort) => {
        const modelId = cliRuntimeSelection.model?.id;
        if (!modelId) return;
        const selection = { modelId, thinkingEffort: effort };
        setCliSelections(current => ({ ...current, [runtimeMode]: selection }));
        saveVoiceSelection({ modelSelection: { mode: runtimeMode, ...selection } });
      }}
      placement={menuPlacement}
      loading={runtimeCapabilitiesQuery.isLoading || runtimeRefreshing}
      error={runtimeCapabilitiesQuery.data?.error ?? (runtimeCapabilitiesQuery.error instanceof Error ? runtimeCapabilitiesQuery.error.message : null)}
      onRefresh={handleRefreshRuntime}
    />
  );
  const effectiveCaption = speech.voiceDraft ? speech.voiceDraft.text : frontline ? (frontline.reply ?? frontline.userText) : subtitle.text;
  const effectiveCaptionOwn = speech.voiceDraft ? true : frontline ? !frontline.reply : subtitle.source === "user";
  const effectiveCaptionPrompt = speech.voiceDraft ? null : frontline ? (frontline.reply && !frontline.fromVoice ? frontline.userText : null) : subtitle.prompt;
  const effectiveThinking = speech.voiceDraft ? false : frontline
    ? frontline.thinking
    : (phase === "transcribing" || phase === "waiting" || Boolean(activeTurnId && subtitle.source !== "assistant"));
  const effectiveCaptionReceding = !effectiveCaptionOwn && (phase === "hearing" || phase === "transcribing" || speech.recording);

  const workspaceBusy = Boolean(activeTurnId || pendingUserEcho?.turnId === null || routing || draining || queuedPrompts.length ||
    speech.voiceConversation || collecting || speech.candidate?.status === 'reviewing' || resettingContext || savingCard);
  const switchWorkspace = async (id: string) => {
    if (!onWorkspaceChange || workspaceBusy || switchingWorkspace || board?.id === id) return;
    if (textComposerDraftStore.getDraft().trim() && !window.confirm(locale === 'zh'
      ? '切换工作区将丢弃未发送的输入，继续吗？' : 'Discard the unsent message and switch workspaces?')) return;
    setSwitchingWorkspace(true);
    try {
      if (flushDesk.current && !await flushDesk.current()) {
        showContextNotice(locale === 'zh' ? '白板未同步，暂未切换工作区' : 'Sync the whiteboard before switching workspaces');
        return;
      }
      await onWorkspaceChange(id);
    } catch {
      setSubmitError(t(locale, 'workspaceLoadFailed'));
    } finally {
      setSwitchingWorkspace(false);
    }
  };
  const view: VoiceView = {
    locale,
    phase,
    active: interactionActive || Boolean(frontline?.thinking),
    thinking: effectiveThinking,
    talking,
    status,
    hint,
    caption: effectiveCaption,
    captionOwn: effectiveCaptionOwn,
    captionPrompt: effectiveCaptionPrompt,
    captionReceding: effectiveCaptionReceding,
    frontlineActive: !speech.voiceDraft && Boolean(frontline),
    draftControls: speech.voiceDraft ? {
      canSend: Boolean(speech.voiceDraft.text), busy: speech.transcribing || speech.recording,
      send: () => void speech.submitVoiceDraft(), discard: speech.clearVoiceDraft
    } : undefined,
    mainTaskRunning: Boolean(activeTurnId),
    canReturnToMain: Boolean(frontline && subtitle.text && !referenceRequest),
    referenceRequest: referenceRequest && {
      selected: !!currentPage && deskVisible && hasSelectedPrototype(currentPage, selectedObjectIdsByFolio[currentPage.id]),
      canUpload: runtimeMode !== 'pi',
      busy: sendingReference || !!activeTurnId || !!routing || collecting,
      cancel: () => { setReferenceRequest(undefined); setFrontline(null); },
      send: async file => {
        if (sendingReference || activeTurnIdRef.current) return;
        const generation = routeGeneration.current;
        setSendingReference(true);
        try {
          const referenceImage = file ? await readReferenceImage(file) : undefined;
          if (generation !== routeGeneration.current || activeTurnIdRef.current) return;
          await submitVoice(referenceRequest.text, { ...referenceRequest, referenceImage });
        } catch {
          setSubmitError(locale === 'zh' ? '参考图发送失败，请重试。' : 'Could not send the reference. Please try again.');
        } finally { setSendingReference(false); }
      }
    },
    onDismissFrontline: () => setFrontline(null),
    queuedPrompts,
    onRetryQueuedPrompt: failedTask && queuedPrompts[0] === failedTask ? () => setFailedTask(null) : undefined,
    onCancelQueuedPrompt: (id: string) => setQueuedPrompts(queuedPromptsRef.current.filter(item => item.id !== id)),
    wakeEnabled: speech.wake.enabled,
    wakeBusy: speech.wake.recognizing,
    wakeDisabled: unavailable || speech.wake.recognizing,
    onToggleWake: speech.wake.toggle,
    workerFollowOn: workerFollowExt ? proactiveNotificationsOn : undefined,
    workerFollowBusy: workerFollowExt?.busy,
    workerFollowDisabled: !board || !agent || Boolean(workerFollowExt?.busy),
    onToggleWorkerFollow: workerFollowExt ? () => {
      const next = !proactiveNotificationsOn;
      setProactiveNotificationsOn(next);
      workerFollowExt.onToggle(next, async () => {
        await ensureVoiceSession();
      });
    } : undefined,
    conversationOn: speech.voiceConversation,
    micMuted: speech.micMuted,
    onToggleMicMute: speech.toggleMicMute,
    conversationDisabled: unavailable || !board || !agent || speech.recording || speech.transcribing,
    onToggleConversation: () => void speech.toggleVoiceConversation(),
    autoSpeak: speech.autoSpeak,
    onToggleAutoSpeak: () => {
      speech.toggleAutoSpeak();
      void queryClient.invalidateQueries({ queryKey: ["speechSettings"] });
    },
    recording: speech.recording,
    recordDisabled:
      !speech.capabilities.transcription.enabled ||
      !board ||
      !agent ||
      speech.voiceConversation ||
      speech.transcribing ||
      (!pushToTalk && Boolean(activeTurnId)),
    onToggleRecording: () => void speech.toggleRecording(true),
    talkMode: {
      recordOnly,
      changeInput: record => {
        if (record === recordOnly || speech.voiceConversation || speech.recording || speech.transcribing) return;
        speech.finishPushToTalk(true);
        setRecordOnly(record);
        try { localStorage.setItem('inkvoice.voice.input-mode', record ? 'record' : 'voice'); } catch { /* Session only. */ }
      },
      held: pushToTalk,
      change: hold => {
        if (hold && speech.voiceConversation) void speech.toggleVoiceConversation();
        speech.finishPushToTalk(true);
        setHoldMode(hold);
        try { localStorage.setItem("inkvoice.voice.talk-mode", hold ? "hold" : "live"); } catch { /* Session preference only. */ }
      },
      start: () => {
        // Version 2.0/3.0: Do not destroy active playback/turn on press; enter unified candidate pipeline first.
        void speech.toggleRecording(true, true);
      },
      finish: speech.finishPushToTalk
    },
    canInterrupt: Boolean(activeTurnId || speech.speaking || speech.playbackHold),
    onInterrupt: () => void stopResponse(),
    canPause: Boolean(speech.speaking || speech.playbackHold),
    checkingInterruption: checking,
    paused: speech.playbackHold === "paused",
    onTogglePause: speech.togglePlaybackPause,
    candidate: speech.candidate ?? null,
    pttSubmitMode: speech.pttSubmitMode ?? "auto",
    onPttSubmitModeChange: speech.setPttSubmitMode,
    onEditCandidate: speech.editCandidate,
    onSubmitCandidate: speech.submitCandidate ? (text?: string) => void speech.submitCandidate(text) : undefined,
    onDiscardCandidate: speech.discardCandidate,
    latency,
    interruptionMode,
    turnControl: {
      value: turnPolicy,
      auto: autoDetector?.model,
      models: models.map(({ id, model }) => ({ id, model })),
      change: policy => {
        setTurnPolicy(policy);
        try { localStorage.setItem("inkvoice:voice-turn", JSON.stringify(policy)); } catch { /* Session only. */ }
      }
    },
    onInterruptionModeChange: (mode) => {
      setInterruptionMode(mode);
      storeInterruptionMode(mode);
    },
    historyOpen,
    hasHistory,
    onOpenHistory: handleOpenHistory,
    resettingContext,
    resetContextDisabled: Boolean(activeTurnId) || speech.recording || speech.transcribing || resettingContext || !board || !agent,
    onResetContext: () => void handleResetContext(speech.discardResponse),
    contextNotice,
    error: speech.error ?? submitError,
    meters: speech.meters,
    desk: {
      folios,
      refreshDesk,
      draftPage,
      canvasStreaming: Boolean(activeV2Preview && selectedFolio?.id === activeV2Preview.pageId),
      inkCursor:
        draftPage?.pen ??
        (selectedFolio?.sceneV2
          ? (v2PageCursorsRef.current.get(selectedFolio.sceneV2.id) ?? currentPage?.pen)
          : selectedFolio
            ? currentPage?.pen
            : deskRunRef.current?.pen),
      inkHeld: Boolean(speech.playbackHold),
      inkBusy: currentInkBusy,
      inkSpeaking: speech.speaking || Boolean(activeTurnId && speech.voiceConversation && (!selectedFolio || currentPage?.id === deskRunRef.current?.result)),
      inkSpeech: speech.activeSpeechText,
      speechClock: speech.speechClockRef,
      onInkGesture: speech.onInkGesture,
      onInkProgress: (progress) => {
        inkProgressRef.current = progress;
      },
      onStepNarration: (_stepKey, narrationText) => {
        const clean = narrationText.trim();
        if (!clean || !speech.autoSpeak || !speech.capabilities.synthesis.enabled || speech.playbackHold) return;
        const canSpeakStep = speech.voiceConversation || Boolean(activeTurnIdRef.current || speech.speaking);
        if (!canSpeakStep) return;
        const turnKey = activeTurnIdRef.current ?? deskTurnRef.current ?? null;
        if (stepNarrationHistoryRef.current.turnId !== turnKey) {
          stepNarrationHistoryRef.current = { turnId: turnKey, spoken: new Set() };
        }
        const normalized = clean.replace(/[\s，。！？,.!?]+/gu, "").toLowerCase();
        if (!normalized || stepNarrationHistoryRef.current.spoken.has(normalized)) return;
        const activeAssistantText = turnKey
          ? messagesRef.current
              .filter((m) => m.turnId === turnKey && m.role === "assistant")
              .map((m) => speakableTextFromMessage(m))
              .join(" ")
              .replace(/[\s，。！？,.!?]+/gu, "")
              .toLowerCase()
          : "";
        if (activeAssistantText && activeAssistantText.includes(normalized)) return;
        stepNarrationHistoryRef.current.spoken.add(normalized);
        speech.queueNarration?.(clean);
      },
      reloadDesk:deskConflict ? async () => {
        const sync=syncDesk.current;
        if (!sync || !board) return;
        try {
          const remote=await api.getInkDesk(board.id);
          if (syncDesk.current!==sync) return;
          const { pages, active } = remote.payload ? readDesk(remote.payload) : {pages:[], active:null};
          const backup=JSON.stringify({pages:foliosRef.current.filter(p=>p.ink).map(archivePage),active:activeFolioIdRef.current});
          const a=document.createElement('a');
          a.href=URL.createObjectURL(new Blob([backup],{type:'application/json'}));
          a.download=`ink-backup-${Date.now()}.json`;
          a.click();
          setTimeout(()=>URL.revokeObjectURL(a.href),1000);
          localStorage.setItem(sync.key+':backup',backup);
          localStorage.removeItem(sync.key+':pending');
          localStorage.removeItem(sync.key);
          const key=`inkvoice:voice-ink:v1:${board.id}:${remote.topic}`;
          localStorage.setItem(`inkvoice:voice-ink:v1:${board.id}:topic`,String(remote.topic));
          localStorage.setItem(key+':revision',String(remote.revision));
          if(remote.payload) localStorage.setItem(key,remote.payload);
          syncDesk.current={key,topic:remote.topic,revision:remote.revision,last:deskSnapshot(pages,active),blocked:false,tail:Promise.resolve(),hasArchive:!!remote.payload};
          folioCounterRef.current=Math.max(folioCounterRef.current,...pages.map(p=>p.folioNumber));
          setFolios(pages);
          setSelectedObjectIdsByFolio({});
          setActiveFolioId(active);
          setDeskConflict(false);
          setSubmitError(null);
        } catch {setSubmitError('未能完成备份或读取云端版本，本地画板已保留。');}
      } : undefined,
      userAnnotations: editPage ? (editPage.marks ?? noMarks) : previewMarks,
      onUserAnnotationsChange: changeInk,
      material:editPage?.material,
      onMaterial:material=>{
        if(!currentPage) return;
        setFolios(pages=>pages.map(p=>p.id===currentPage.id?{...p,material,version:p.version+1,updatedAt:new Date().toISOString()}:p));
        cardsExt?.clearSavedCard();
      },
      onImportPage:importPage,
      onExportSource:page=>{
        const file=sourceFile(page,(page as DeskPage).material??readStoredInkMaterial());
        const a=document.createElement('a');
        a.download=file.name;
        a.href=URL.createObjectURL(file);
        a.click();
        setTimeout(()=>URL.revokeObjectURL(a.href),1000);
      },
      onNewPage: newInkPage,
      pageLocked,
      onDeletePage: deletePage,
      onRenamePage: renamePage,
      selectedIds: currentPage ? (selectedObjectIdsByFolio[currentPage.id] ?? []) : undefined,
      onSelectObjects: editPage ? ids=>setSelectedObjectIdsByFolio(prev=>({...prev,[editPage.id]:ids})) : undefined,
      onEditObjects: changeInk,
      onFirstStrokePainted: drawingTurnId ? () => {
        const tracker = latencyTrackerRef.current;
        const before = tracker.getLatest();
        if (before?.turnId !== drawingTurnId || before.firstStrokeMs != null || before.firstDrawActionMs == null) return;
        tracker.markFirstStrokePainted();
        const sample = tracker.getLatest();
        if (sample?.firstStrokeMs != null) void api.reportInkLatency(sample).catch(() => {});
      } : undefined,
      onExportPng: (folio) => void handleExportPng(folio),
      onExportSvg: (folio) => void handleExportSvg(folio),
      recentInk: canResumeTranscript && !resettingContext && !folios.length && recentInk.data?.folio ? {
        title: recentInk.data.folio.title,
        open: () => {
          restoreRequest.current++;
          openRestoredInk(recentInk.data.folio!);
        }
      } : undefined,
      onInkDemo: (x) => {
        restoreRequest.current++;
        const demo = currentPage?.id.startsWith("ink-demo-") && currentPage.version === 1 ? currentPage : null;
        const id = demo?.id ?? `ink-demo-${++folioCounterRef.current}`;
        const { folio } = normalizeVoiceFolioPayload({
          kind: "whiteboard", title: x == null ? (locale === "zh" ? "商品拍摄机位" : "Product photography") : (locale === "zh" ? "抛物线的切线" : "Tangent to a parabola"),
          ink: { steps: x == null ? [
            { id: "view", op: "sketch", label: locale === "zh" ? "俯拍 45°" : "45° down", strokes: [
              { kind: "line", id: "table", points: [4,91,96,91], color: "ink" },
              { kind: "rect", id: "product", name: "商品", points: [68,47,77,51] },
              { kind: "curve", id: "product", points: [69,51,69,60,62,54,62,65] },
              { kind: "curve", id: "product", points: [76,51,76,60,83,54,83,65] },
              { kind: "line", id: "product", points: [62,65,62,88,65,90,80,90,83,88,83,65] },
              { kind: "curve", id: "product", points: [62,66,72,68,83,66] },
              { kind: "curve", id: "product", points: [62,82,72,84,83,82] },
              { kind: "hatch", id: "product", points: [76,69,82,81] },
              { kind: "line", id: "tripod", points: [7,90,21,33,39,90,21,33,21,90] },
              { kind: "line", id: "camera", name: "相机", points: [6,20,19,7,33,21,20,34,6,20] },
              { kind: "line", id: "camera", points: [11,14,10,12,15,7,17,9] },
              { kind: "oval", id: "camera", points: [14,17,19,22] },
              { kind: "line", id: "lens", name: "镜头", points: [23,31,33,41,40,34,30,24,23,31] },
              { kind: "line", id: "lens", points: [31,39,38,32] },
              { kind: "dash", id: "ray", points: [37,38,61,62], color: "red" },
              { kind: "line", id: "ray", points: [54,60,61,62,59,55], color: "red" },
              { kind: "line", id: "axis", points: [35,63,61,63] },
              { kind: "curve", id: "angle", name: "俯拍角度", points: [44,63,44,55,49,50], color: "red" }
            ] },
            { op: "point", to: "angle" }
          ] : [
            { id: "plot", op: "plot", tangentAt: x },
            { id: "slope", op: "write", text: `${locale === "zh" ? "切线斜率" : "Slope"} = ${x * 2}` },
            { op: "circle", to: "slope" }
          ] }
        }, { fallbackId: id, folioNumber: folioCounterRef.current });
        if (!folio) return;
        const page = { ...folio, pen: newCursor() };
        setFolios(pages => demo ? pages.map(item => item === demo ? page : item) : [...pages, page]);
        clearSavedCard();
        setActiveFolioId(id);
      },
      preview,
      onSelectLive: () => {
        if (deskRunRef.current) deskRunRef.current.selection = "live";
        setPreviewSelected(true);
      },
      visible: deskVisible,
      onToggleDesk: () => {
        const page = selectedFolio;
        if (!deskVisible && page) return showSavedPage(page.id);
        setDeskVisible(!deskVisible);
      },
      canUndo: !currentInkBusy && Boolean(currentPage?.past?.length),
      canRedo: !currentInkBusy && Boolean(currentPage?.future?.length),
      onRevision: changeRevision,
      onDiscuss: (prompt) => {
        if (activeTurnId || speech.transcribing || speech.recording) return;
        speech.discardResponse();
        void submitVoice(prompt).catch(() => undefined);
      },
      activeFolio: selectedFolio,
      whisper: deskWhisper,
      savingCard,
      savedCardFolioId,
      onSelectFolio: showSavedPage,
      onDismissFolio: handleDismissFolio,
      onSaveFolioAsCard: cardsExt ? (folio) => void handleSaveFolioAsCard(folio) : undefined,
      textInput: {
        open: textComposerOpen,
        busy: Boolean(frontline?.thinking) || speech.recording || speech.transcribing,
        draftStore: textComposerDraftStore,
        onToggle: handleToggleTextComposer,
        onSubmit: handleTextComposerSubmit
      }
    },
    modelMenu,
    runtimeMenu,
    brandSlot: hostExtension?.brandSlot,
    onOpenFullSettings: hostExtension?.onOpenFullSettings,
    fullSettingsLabel: hostExtension?.fullSettingsLabel,
    workspaceLabel: t(locale, "enterWorkspace"),
    workspace: board && onWorkspaceChange && data.boards.length > 1 ? {
      id: board.id,
      name: board.name || t(locale, 'workspaceFallback'),
      options: data.boards,
      disabledReason: switchingWorkspace ? (locale === 'zh' ? '正在切换工作区…' : 'Switching workspace…')
        : workspaceBusy ? (locale === 'zh' ? '请先结束通话或完成当前对话' : 'Finish the call or current turn first')
        : undefined,
      change: id => void switchWorkspace(id)
    } : undefined,
    labels: {
      startConversation: t(locale, "startVoiceConversation"),
      stopConversation: t(locale, "stopVoiceConversation"),
      startRecording: t(locale, "startRecording"),
      stopRecording: t(locale, "stopRecordingAndSend"),
      stopGeneration: t(locale, activeTurnId ? "stopGeneration" : "voiceStopSpeech"),
      enableWake: t(locale, "enableVoiceWake"),
      disableWake: t(locale, "disableVoiceWake"),
      enableWorkerFollow: t(locale, "enableWorkerFollow"),
      disableWorkerFollow: t(locale, "disableWorkerFollow"),
      openHistory: t(locale, "voiceHistoryToggle"),
      newTopic: t(locale, "voiceNewTopic")
    }
  };

  const displayedHistory = useMemo(
    () => (historyMessages.length ? mergeVoiceMessages(historyMessages, messages) : messages),
    [historyMessages, messages]
  );

  return (
    <main className={`voice-home phase-${phase} skin-ink is-light${pendingHandoff ? " has-handoff-banner" : ""}`} inert={switchingWorkspace} aria-busy={switchingWorkspace}>
      {pendingHandoff ? (
        <div className="iv-handoff-banner" role="region" aria-label={locale === "zh" ? "白板交给 Agent" : "Hand off whiteboard to agent"}>
          <div className="iv-handoff-copy">
            <span className="iv-handoff-badge">{locale === "zh" ? "Agent 等待确认" : "Agent waiting"}</span>
            <p>{pendingHandoff.prompt}</p>
          </div>
          <div className="iv-handoff-controls">
            <input
              type="text"
              className="iv-handoff-input"
              value={handoffNote}
              onChange={(e) => setHandoffNote(e.target.value)}
              placeholder={locale === "zh" ? "补充说明（可选），如：把红圈处拆分…" : "Optional note for the agent…"}
              disabled={submittingHandoff}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleResolveHandoff("submitted");
                }
              }}
            />
            <button
              type="button"
              className="iv-handoff-btn primary"
              disabled={submittingHandoff}
              onClick={() => void handleResolveHandoff("submitted")}
            >
              {submittingHandoff
                ? (locale === "zh" ? "提交中…" : "Sending…")
                : (locale === "zh" ? "完成并交给 Agent" : "Hand Off to Agent")}
            </button>
            <button
              type="button"
              className="iv-handoff-btn"
              disabled={submittingHandoff}
              onClick={() => void handleResolveHandoff("cancelled")}
            >
              {locale === "zh" ? "取消" : "Cancel"}
            </button>
          </div>
        </div>
      ) : null}
      <InkLayout view={view} />
      {historyOpen && typeof document !== "undefined"
        ? createPortal(
            <VoiceHistoryDrawer
              locale={locale}
              assistantName={assistantName}
              light={document.documentElement.dataset.theme !== "dark"}
              messages={displayedHistory}
              loading={historyLoading}
              loadingEarlier={historyLoadingEarlier}
              hasMoreBefore={historyHasMoreBefore}
              error={historyError}
              resettingContext={resettingContext}
              resetContextDisabled={view.resetContextDisabled}
              onLoadEarlier={() => void handleLoadEarlierHistory()}
              onResetContext={view.onResetContext}
              onClose={handleCloseHistory}
            />,
            document.body
          )
        : null}
    </main>
  );
}

function VoiceHistoryDrawer({
  locale,
  assistantName,
  light,
  messages,
  loading,
  loadingEarlier,
  hasMoreBefore,
  error,
  resettingContext,
  resetContextDisabled,
  onLoadEarlier,
  onResetContext,
  onClose
}: {
  locale: Locale;
  assistantName: string;
  light: boolean;
  messages: ConversationMessage[];
  loading: boolean;
  loadingEarlier: boolean;
  hasMoreBefore: boolean;
  error: string | null;
  resettingContext: boolean;
  resetContextDisabled: boolean;
  onLoadEarlier: () => void;
  onResetContext: () => void;
  onClose: () => void;
}) {
  const pointerDownOnScrimRef = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const earlierAnchor = useRef<{ node: Element; top: number } | null>(null);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || loadingEarlier) return;
    const anchor = earlierAnchor.current;
    earlierAnchor.current = null;
    if (anchor && body.contains(anchor.node)) {
      body.scrollTop += anchor.node.getBoundingClientRect().top - anchor.top;
    } else if (followLatest.current) {
      body.scrollTop = body.scrollHeight;
    }
  }, [messages, loading, loadingEarlier]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (followLatest.current) body.scrollTop = body.scrollHeight;
    });
    observer.observe(body);
    return () => observer.disconnect();
  }, []);
  const formatTime = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };

  return (
    <div
      className={`voice-history-scrim${light ? " is-light" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={t(locale, "voiceHistoryTitle")}
      onPointerDown={(event) => {
        pointerDownOnScrimRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && pointerDownOnScrimRef.current) onClose();
        pointerDownOnScrimRef.current = false;
      }}
    >
      <section className="voice-history-sheet">
        <header className="voice-history-head">
          <div className="voice-history-title">
            <History size={15} />
            <strong>{t(locale, "voiceHistoryTitle")}</strong>
          </div>
          <div className="voice-history-head-actions">
            <button
              type="button"
              className="voice-history-action-btn"
              disabled={resetContextDisabled}
              onClick={onResetContext}
              title={t(locale, "voiceNewTopic")}
              aria-label={t(locale, "voiceNewTopic")}
            >
              {resettingContext ? <Loader2 size={13} className="spin" /> : <MessageSquarePlus size={13} />}
              <span>{t(locale, "voiceNewTopic")}</span>
            </button>
            <button
              type="button"
              className="voice-history-close-btn"
              onClick={onClose}
              title={t(locale, "close")}
              aria-label={t(locale, "close")}
            >
              <X size={16} />
            </button>
          </div>
        </header>

        <div className="voice-history-body" ref={bodyRef} onScroll={event => {
          const body = event.currentTarget;
          followLatest.current = body.scrollHeight - body.scrollTop - body.clientHeight < 48;
        }}>
          {hasMoreBefore ? (
            <div className="voice-history-more">
              <button
                type="button"
                className="voice-history-more-btn"
                disabled={loading || loadingEarlier}
                onClick={() => {
                  const node = bodyRef.current?.querySelector('.voice-history-list > :first-child');
                  if (node) earlierAnchor.current = { node, top: node.getBoundingClientRect().top };
                  followLatest.current = false;
                  onLoadEarlier();
                }}
              >
                {loadingEarlier ? <Loader2 size={13} className="spin" /> : null}
                <span>{t(locale, "voiceHistoryLoadEarlier")}</span>
              </button>
            </div>
          ) : null}

          {error ? <div className="voice-history-error" role="alert">{error}</div> : null}

          {loading && messages.length === 0 ? (
            <div className="voice-history-empty">
              <Loader2 size={16} className="spin" />
              <span>{t(locale, "voiceHistoryLoading")}</span>
            </div>
          ) : messages.length === 0 ? (
            <div className="voice-history-empty">
              <span>{t(locale, "voiceHistoryEmpty")}</span>
            </div>
          ) : (
            <div className="voice-history-list">
              {messages.map((message) => {
                const boundaryPart = message.parts.find(
                  (part): part is Extract<(typeof message.parts)[number], { type: "context_boundary" }> =>
                    part.type === "context_boundary"
                );
                if (boundaryPart) {
                  if (boundaryPart.reason === "compaction") return null;
                  return (
                    <div key={message.id} className="voice-history-boundary" role="separator">
                      <div className="voice-history-boundary-line">
                        <span>{boundaryPart.label}</span>
                      </div>
                      {boundaryPart.summary ? (
                        <details className="voice-history-summary">
                          <summary>{t(locale, "voiceContextSummaryLabel")}</summary>
                          <pre>{boundaryPart.summary}</pre>
                        </details>
                      ) : null}
                    </div>
                  );
                }

                const text = message.parts
                  .map((part) => (part.type === "text" ? part.text : part.type === "error" ? part.message : ""))
                  .filter(Boolean)
                  .join("\n")
                  .trim();
                if (!text) return null;

                const isUser = message.role === "user";
                return (
                  <article key={message.id} className={`voice-history-item${isUser ? " is-user" : " is-assistant"}`}>
                    <div className="voice-history-item-meta">
                      <span>{isUser ? (locale === "zh" ? "你" : "You") : assistantName}</span>
                      <time>{formatTime(message.createdAt)}</time>
                    </div>
                    <p className="voice-history-item-text">{text}</p>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}


function voiceStatus(locale: Locale, active: boolean, phase: ReturnType<typeof useConversationSpeech>["voicePhase"], wakeEnabled: boolean) {
  if (!active) return t(locale, wakeEnabled ? "voiceHomeStandby" : "voiceHomeReady");
  const keys = {
    idle: "voiceHomeReady",
    listening: "voiceConversationListening",
    hearing: "voiceConversationHearing",
    transcribing: "voiceConversationTranscribing",
    waiting: "voiceConversationWaiting",
    speaking: "voiceConversationSpeaking"
  } as const;
  return t(locale, keys[phase]);
}

function whisperForTool(locale: Locale, toolName: InkVoiceToolName | string): string {
  if (toolName === "research.web_search") return t(locale, "voiceWhisperSearch");
  if (toolName === "folio.present" || toolName.startsWith("canvas.")) {
    return locale === "zh" ? "正在白板上绘制…" : "Drawing on the whiteboard…";
  }
  if (toolName.startsWith("board.")) return t(locale, "voiceWhisperBoard");
  return t(locale, "voiceWhisperThinking");
}

function looksLikeFollowUpQuestion(message: string) {
  const trimmed = message.trim();
  if (trimmed.length >= 8) return true;
  return /[？?]|什么|哪|怎么|为什么|详细|改了|看看|说说|告诉我|what|which|why|how|show|explain/i.test(trimmed);
}

function approvalIdFromNotification(notification: VoiceProactiveNotification) {
  return notification.kind === "approval" ? notification.approvalId ?? null : null;
}

function approvalDecisionFromVoiceText(value: string): "approve" | "deny" | null {
  const normalized = normalizeApprovalCommand(value);
  if (!normalized) return null;
  const denyPhrases = ["不批准", "不要批准", "拒绝", "不同意", "不可以", "否决", "deny", "reject", "no", "cancel"];
  if (denyPhrases.some((phrase) => normalized.includes(normalizeApprovalCommand(phrase)))) return "deny";
  const approvePhrases = ["批准", "同意", "确认授权", "确认", "授权", "可以", "approve", "yes", "confirm", "ok", "okay"];
  return approvePhrases.some((phrase) => normalized.includes(normalizeApprovalCommand(phrase))) ? "approve" : null;
}

function normalizeApprovalCommand(value: string) {
  return value
    .toLowerCase()
    .replace(/[\s,.;:!?"'()[\]{}，。！？、：；“”‘’（）【】]/g, "");
}

function workerWatchIdFromNotification(notification: VoiceProactiveNotification) {
  return notification.kind === "worker_watch" ? notification.workerWatchId ?? null : null;
}

function workerWatchActionFromVoiceText(value: string): "handle" | "dismiss" | "release_to_background" | null {
  const normalized = normalizeWorkerWatchCommand(value);
  if (!normalized) return null;
  const releasePhrases = ["交给后台", "放回后台", "后台处理", "转后台", "返回后台", "release", "background", "handoff"];
  if (releasePhrases.some((phrase) => normalized.includes(normalizeWorkerWatchCommand(phrase)))) return "release_to_background";
  const dismissPhrases = ["不用", "不用了", "暂时不用", "不要处理", "不处理", "先不处理", "忽略", "跳过", "取消", "dismiss", "skip", "no"];
  if (dismissPhrases.some((phrase) => normalized.includes(normalizeWorkerWatchCommand(phrase)))) return "dismiss";
  const handlePhrases = ["处理", "继续", "查看", "看一下", "开始", "跟进", "handle", "continue", "review", "check", "yes"];
  if (handlePhrases.some((phrase) => normalized.includes(normalizeWorkerWatchCommand(phrase)))) return "handle";
  return null;
}

function normalizeWorkerWatchCommand(value: string) {
  return value
    .toLowerCase()
    .replace(/[\s,.;:!?"'()[\]{}，。！？、：；“”‘’（）【】]/g, "");
}

type PendingUserEcho = {
  id: number;
  fromVoice?: boolean;
  text: string;
  priorAssistantIds: Set<string>;
  priorUserIds: Set<string>;
  turnId: string | null;
};

function isContextBoundaryMessage(message: ConversationMessage) {
  return message.parts.some((part) => part.type === "context_boundary" && part.reason !== "compaction");
}

function userTextFromMessage(message: ConversationMessage) {
  return message.parts
    .filter((part): part is Extract<(typeof message.parts)[number], { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function voiceSubtitle(
  messages: ConversationMessage[],
  pendingUserEcho: PendingUserEcho | null,
  draft: string
): { text: string; source: "user" | "assistant" | null; prompt: string | null } {
  const draftText = draft.trim();
  if (draftText) {
    return { text: draftText, source: "user", prompt: null };
  }

  let startIndex = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (isContextBoundaryMessage(messages[index])) {
      startIndex = index + 1;
      break;
    }
  }

  let latestUser: { message: ConversationMessage; text: string; index: number } | null = null;
  for (let index = messages.length - 1; index >= startIndex; index -= 1) {
    const message = messages[index];
    if (message.role !== "user") continue;
    const text = userTextFromMessage(message);
    if (text) {
      latestUser = { message, text, index };
      break;
    }
  }

  // Steering appends a user event after the assistant message has already started.
  const assistantScanFloor = latestUser ? latestUser.index + 1 : startIndex;
  let latestTurnAssistant: { message: ConversationMessage; text: string } | null = null;
  for (let index = messages.length - 1; index >= startIndex; index -= 1) {
    const message = messages[index];
    if (index < assistantScanFloor && (!latestUser?.message.turnId || latestUser.message.turnId !== message.turnId)) break;
    if (message.role !== "assistant") continue;
    if (message.status === "failed") break;
    const text = speakableTextFromMessage(message);
    if (text) {
      latestTurnAssistant = { message, text };
      break;
    }
  }

  if (pendingUserEcho?.text) {
    const supersededByOtherUserTurn = Boolean(
      latestUser &&
        !pendingUserEcho.priorUserIds.has(latestUser.message.id) &&
        pendingUserEcho.turnId !== null &&
        latestUser.message.turnId !== pendingUserEcho.turnId
    );
    if (!supersededByOtherUserTurn) {
      const hasNewAssistantReply = Boolean(
        latestTurnAssistant && !pendingUserEcho.priorAssistantIds.has(latestTurnAssistant.message.id) &&
        (!pendingUserEcho.turnId || !latestTurnAssistant.message.turnId || latestTurnAssistant.message.turnId === pendingUserEcho.turnId)
      );
      if (hasNewAssistantReply && latestTurnAssistant) {
        const prompt =
          latestUser &&
          (!latestUser.message.turnId ||
            !latestTurnAssistant.message.turnId ||
            latestUser.message.turnId === latestTurnAssistant.message.turnId)
            ? latestUser.text
            : pendingUserEcho.turnId && latestTurnAssistant.message.turnId === pendingUserEcho.turnId
              ? pendingUserEcho.text
              : null;
        return { text: latestTurnAssistant.text, source: "assistant", prompt: pendingUserEcho.fromVoice ? null : prompt };
      }
      return { text: pendingUserEcho.text, source: "user", prompt: null };
    }
  }

  if (latestTurnAssistant) {
    const prompt =
      latestUser &&
      (!latestUser.message.turnId ||
        !latestTurnAssistant.message.turnId ||
        latestUser.message.turnId === latestTurnAssistant.message.turnId)
        ? latestUser.text
        : null;
    return { text: latestTurnAssistant.text, source: "assistant", prompt };
  }

  if (latestUser) {
    return { text: latestUser.text, source: "user", prompt: null };
  }

  return { text: "", source: null, prompt: null };
}

function applyVoiceTranscriptEvent(messages: ConversationMessage[], event: Extract<GatewayEvent, { type: "transcript.event" }>["payload"]) {
  if (event.type === "context_boundary") {
    return mergeVoiceMessages(messages, [{
      id: event.id, sessionId: event.sessionId, boardId: event.boardId, turnId: event.turnId, agentId: null,
      role: "assistant", status: "complete",
      parts: [{ type: "context_boundary", reason: event.reason, label: event.label, summary: event.summary ?? null }],
      createdAt: event.createdAt, updatedAt: event.createdAt
    }]);
  }
  if (event.type === "user_message") {
    return mergeVoiceMessages(messages, [{
      id: event.id, sessionId: event.sessionId, boardId: event.boardId, turnId: event.turnId, agentId: null,
      role: "user", status: "complete", parts: [{ type: "text", text: event.text }], createdAt: event.createdAt, updatedAt: event.createdAt
    }]);
  }
  if (event.type === "assistant_message_start") {
    return mergeVoiceMessages(messages, [{
      id: event.messageId, sessionId: event.sessionId, boardId: event.boardId, turnId: event.turnId, agentId: event.agentId,
      role: "assistant", status: "streaming", parts: [], createdAt: event.createdAt, updatedAt: event.createdAt
    }]);
  }
  const messageId = "messageId" in event && typeof event.messageId === "string" ? event.messageId : null;
  const index = messageId
    ? messages.findIndex((message) => message.id === messageId)
    : findLatestVoiceAssistantIndex(messages, event.turnId);
  if (index < 0) return messages;
  const next = messages.slice();
  const message = { ...next[index], parts: next[index].parts.map((part) => ({ ...part })) };
  next[index] = message;
  if (event.type === "assistant_text_delta") {
    const last = message.parts.at(-1);
    if (last?.type === "text") last.text += event.delta;
    else message.parts.push({ type: "text", text: event.delta });
  } else if (event.type === "assistant_message_done") {
    message.status = "complete";
  } else if (event.type === "turn_failed") {
    const cancelled = /^\s*Turn cancelled\.?\s*$/i.test(event.error ?? "");
    message.status = cancelled ? "complete" : "failed";
    if (!cancelled && event.error?.trim()) {
      const last = message.parts.at(-1);
      if (!(last?.type === "error" && last.message === event.error.trim())) {
        message.parts.push({ type: "error", message: event.error.trim() });
      }
    }
  }
  message.updatedAt = event.createdAt;
  return next;
}

function findLatestVoiceAssistantIndex(messages: ConversationMessage[], turnId: string) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "assistant" && message.turnId === turnId) return index;
  }
  return -1;
}

function messageOrderRank(message: ConversationMessage): number {
  if (message.parts.some((part) => part.type === "context_boundary")) return 0;
  if (message.role === "user") return 1;
  return 2;
}

function mergeMessageRecord(
  existing: ConversationMessage | undefined,
  incoming: ConversationMessage
): ConversationMessage {
  if (!existing) return incoming;
  if (existing.role === "assistant" && incoming.role === "assistant") {
    const existingTextLen = existing.parts.reduce(
      (sum, part) => sum + (part.type === "text" ? part.text.length : 0),
      0
    );
    const incomingTextLen = incoming.parts.reduce(
      (sum, part) => sum + (part.type === "text" ? part.text.length : 0),
      0
    );
    // Never let an empty initial streaming stub from submitBoardMessage HTTP response
    // overwrite assistant text that has already arrived over SSE.
    const keepExistingParts =
      existingTextLen > incomingTextLen ||
      (existing.parts.length > 0 && incoming.parts.length === 0);
    const status =
      existing.status === "complete" || existing.status === "failed"
        ? existing.status
        : incoming.status;
    return {
      ...incoming,
      status,
      parts: keepExistingParts ? existing.parts : incoming.parts,
      updatedAt: existing.updatedAt > incoming.updatedAt ? existing.updatedAt : incoming.updatedAt
    };
  }
  return incoming;
}

function mergeVoiceMessages(current: ConversationMessage[], incoming: ConversationMessage[]) {
  const byId = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) {
    byId.set(message.id, mergeMessageRecord(byId.get(message.id), message));
  }
  return Array.from(byId.values()).sort((left, right) => {
    const byTime = left.createdAt.localeCompare(right.createdAt);
    if (byTime !== 0) return byTime;
    if (left.turnId && left.turnId === right.turnId) {
      const rankDiff = messageOrderRank(left) - messageOrderRank(right);
      if (rankDiff !== 0) return rankDiff;
    }
    return 0;
  });
}
