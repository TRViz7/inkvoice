import type { ReactNode, RefObject } from "react";
import type { VoiceFolio } from "../../shared/voiceFolio.js";
import type { ConversationDraftStore } from "../conversationDraftStore.js";
import type { Locale } from "../i18n.js";
import type { VoicePhaseName } from "../voiceAudioLevels.js";
import type { SpeechClockSnapshot, VoiceAudioMeters } from "../useConversationSpeech.js";
import type { TurnPolicy } from "../voiceTurn.js";
import type { InterruptionMode } from "../voiceInterruption.js";
import type { PttSubmitMode, VoiceCandidate } from "../voiceCandidate.js";
import type { VoiceTurnLatency } from "../voiceLatency.js";

export type InkPlaybackProgress = {
  active: boolean;
  pageId?: string;
  fraction: number;
  remainingMs: number;
  pendingMarks: number;
  hasMore: boolean;
};

export type VoiceFolioDesk = {
  tempo?: import('./inkTempo.js').Tempo;
  drawSpeed?: number;
  setDrawSpeed?: (speed: number) => void;
  inkMode?: import('../../shared/voiceInk.js').InkMode;
  setInkMode?: (mode: import('../../shared/voiceInk.js').InkMode) => void;
  setTempo?: (tempo: import('./inkTempo.js').Tempo) => void;
  folios: VoiceFolio[];
  inkCursor?: import("./InkBoard.js").InkCursor;
  inkHeld?: boolean;
  /** True while an active turn is currently drawing/updating this whiteboard sheet. */
  inkBusy?: boolean;
  /** True while a Canvas V2 live streaming preview overlay is active on the mounted page. */
  canvasStreaming?: boolean;
  inkSpeaking?: boolean;
  inkSpeech?: string | null;
  speechClock?: RefObject<SpeechClockSnapshot>;
  onInkGesture?: (active: boolean) => void;
  onStepNarration?: (stepKey: string, text: string) => void;
  onInkProgress?: (progress: InkPlaybackProgress) => void;
  reloadDesk?: () => void;
  userAnnotations?: import("./InkBoard.js").UserInkMark[];
  onUserAnnotationsChange?: (marks: import("./InkBoard.js").UserInkMark[]) => void;
  selectedIds?: string[];
  onSelectObjects?: (ids: string[]) => void;
  onEditObjects?: (edit: import('./inkEditing.js').Edit) => void;
  onNewPage?: () => void;
  refreshDesk?: () => Promise<void>;
  draftPage?: VoiceFolio;
  onRenamePage?: (id: string, title: string) => void;
  onDeletePage?: (id: string) => void;
  pageLocked?: (folio: VoiceFolio) => boolean;
  material?: import('./inkMaterialPalette.js').InkMaterial;
  onMaterial?: (material:import('./inkMaterialPalette.js').InkMaterial)=>void;
  onImportPage?: (file: File) => void;
  onExportSource?: (folio: VoiceFolio) => void;
  onFirstStrokePainted?: () => void;
  onExportPng?: (folio: VoiceFolio) => void;
  onExportSvg?: (folio: VoiceFolio) => void;
  onInkDemo?: (x?: number) => void;
  recentInk?: { title: string; open: () => void };
  preview?: VoiceFolio | null;
  onSelectLive?: () => void;
  activeFolio: VoiceFolio | null;
  whisper: string | null;
  savingCard?: boolean;
  savedCardFolioId?: string | null;
  onSelectFolio: (id: string) => void;
  canUndo: boolean;
  canRedo: boolean;
  onRevision: (offset: -1 | 1) => void;
  onDiscuss: (prompt: string) => void;
  visible: boolean;
  onToggleDesk: () => void;
  onDismissFolio: () => void;
  onSaveFolioAsCard?: (folio: VoiceFolio) => void;
  textInput: {
    open: boolean;
    busy: boolean;
    draftStore: ConversationDraftStore;
    onToggle: () => void;
    onSubmit: (text?: string) => void;
  };
};

export type VoiceView = {
  locale: Locale;
  phase: VoicePhaseName;
  /** True whenever any part of the pipeline is running, so standby can be told apart from activity. */
  active: boolean;
  thinking: boolean;
  talking: boolean;

  /** Localised phase label, already resolved from the real runtime state. */
  status: string;
  /** Short call to action under the status. */
  hint: string;
  /** The live caption and who is speaking it. */
  caption: string;
  captionOwn: boolean;
  /** Compact user utterance shown above the assistant's reply for the active turn. */
  captionPrompt?: string | null;
  /** Softly dims a finished previous reply while the user is actively speaking/transcribing the next turn. */
  captionReceding?: boolean;
  /** True when the floating card is currently displaying an ephemeral Voice Frontline exchange. */
  frontlineActive?: boolean;
  /** True while the main conversation / whiteboard flow has an active turn running in the background. */
  mainTaskRunning?: boolean;
  /** True when user can switch the card view back to the main flow's latest reply after a side-chat. */
  canReturnToMain?: boolean;
  onDismissFrontline?: () => void;
  referenceRequest?: { selected: boolean; canUpload: boolean; busy: boolean; send: (file?: File) => void; cancel: () => void };
  /** Follow-up tasks queued by the Voice Frontline to run as soon as the active main turn finishes. */
  queuedPrompts?: Array<{ id: string; text: string }>;
  onRetryQueuedPrompt?: () => void;
  draftControls?: { canSend: boolean; busy: boolean; send: () => void; discard: () => void };
  onCancelQueuedPrompt?: (id: string) => void;

  wakeEnabled: boolean;
  wakeBusy: boolean;
  wakeDisabled: boolean;
  onToggleWake: () => void;

  workerFollowOn?: boolean;
  workerFollowBusy?: boolean;
  workerFollowDisabled?: boolean;
  onToggleWorkerFollow?: () => void;

  conversationOn: boolean;
  micMuted: boolean;
  onToggleMicMute: () => void;
  conversationDisabled: boolean;
  onToggleConversation: () => void;
  autoSpeak?: boolean;
  onToggleAutoSpeak?: () => void;

  recording: boolean;
  recordDisabled: boolean;
  onToggleRecording: () => void;
  talkMode?: {
    recordOnly: boolean;
    changeInput: (record: boolean) => void;
    held: boolean;
    change: (hold: boolean) => void;
    start: () => void;
    finish: (discard?: boolean) => void;
  };

  canInterrupt: boolean;
  onInterrupt: () => void;
  turnControl?: {
    value: TurnPolicy;
    auto?: string;
    models: { id: string; model: string }[];
    change: (policy: TurnPolicy) => void;
  };
  interruptionMode: InterruptionMode;
  onInterruptionModeChange: (mode: InterruptionMode) => void;
  canPause: boolean;
  checkingInterruption: boolean;
  paused: boolean;
  onTogglePause: () => void;

  /** Version 3.0 unified voice candidate pipeline (live + PTT). */
  candidate?: VoiceCandidate | null;
  pttSubmitMode?: PttSubmitMode;
  onPttSubmitModeChange?: (mode: PttSubmitMode) => void;
  onEditCandidate?: (text: string) => void;
  onSubmitCandidate?: (text?: string) => void;
  onDiscardCandidate?: () => void;

  /** Item 1 end-to-end voice-to-ink latency breakdown for the latest turn. */
  latency?: VoiceTurnLatency | null;

  historyOpen: boolean;
  hasHistory: boolean;
  onOpenHistory: () => void;

  resettingContext: boolean;
  resetContextDisabled: boolean;
  onResetContext: () => void;
  contextNotice: string | null;

  error: string | null;
  meters: VoiceAudioMeters | null;
  desk?: VoiceFolioDesk;

  /** The shared model picker, rendered by the page so each layout only has to place it. */
  modelMenu: ReactNode;
  /** Runtime picker shared with the regular conversation composer. */
  runtimeMenu: ReactNode;

  brandSlot?: ReactNode;
  onOpenFullSettings?: () => void;
  fullSettingsLabel?: string;
  workspaceLabel: string;
  workspace?: {
    id: string;
    name: string;
    options: { id: string; name: string }[];
    disabledReason?: string;
    change: (id: string) => void;
  };
  labels: {
    startConversation: string;
    stopConversation: string;
    startRecording: string;
    stopRecording: string;
    stopGeneration: string;
    enableWake: string;
    disableWake: string;
    enableWorkerFollow: string;
    disableWorkerFollow: string;
    openHistory: string;
    newTopic: string;
  };
};
