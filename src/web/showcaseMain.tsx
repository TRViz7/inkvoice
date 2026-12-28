import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactDOM from "react-dom/client";
import {
  Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Copy, Download,
  ExternalLink, FileJson, History, Moon, MoreHorizontal, RotateCcw, Search,
  Sun, Workflow, X
} from "lucide-react";
import "./design-tokens.css";
import "./styles.css";
import "./voiceSkins/ink.css";
import "./showcase.css";
import { InkBoard, InkDrawingTools, newCursor, type InkCursor, type UserInkMark } from "./voiceSkins/InkBoard.js";
import { compileSceneV2 } from "./voiceSkins/canvasSceneV2.js";
import { CanvasV2PlaybackState } from "./voiceSkins/canvasDiffPlayback.js";
import { InkMaterialContext, useInkMaterial } from "./voiceSkins/InkMaterials.js";
import type { InkMaterial } from "./voiceSkins/inkMaterialPalette.js";
import { readPage } from "./voiceSkins/inkArchive.js";
import { exportInkPng } from "./voiceSkins/inkReview.js";
import type { Tempo } from "./voiceSkins/inkTempo.js";
import type { InkPlaybackProgress, VoiceFolioDesk } from "./voiceSkins/types.js";
import { createConversationDraftStore } from "./conversationDraftStore.js";

import inkWashRaw from "../../examples/ink-wash-landscape.inkvoice.json";
import bambooShadowRaw from "../../examples/bamboo-shadow.inkvoice.json";
import calligraphyRaw from "../../examples/calligraphy-wordmark.inkvoice.json";
import pelicanRaw from "../../examples/pelican-bicycle-iphone.inkvoice.json";
import isoGearRaw from "../../examples/isometric-gear.inkvoice.json";
import retroPcRaw from "../../examples/sketch-retro-pc-cottage.inkvoice.json";
import mascotRaw from "../../examples/inkvoice-mascot.inkvoice.json";
import isoPhoneRaw from "../../examples/isometric-smartphone.inkvoice.json";
import mcpArchRaw from "../../examples/mcp-architecture.inkvoice.json";
import authFlowRaw from "../../examples/auth-flowchart.inkvoice.json";
import isoVanityRaw from "../../examples/isometric-vanity.inkvoice.json";

type ShowcaseLang = "en" | "zh";

type ShowcaseEntry = {
  slug: string;
  label: string;
  tabEn: string;
  labelEn: string;
  styleTag: string;
  styleLabel: string;
  styleLabelEn: string;
  prompt: string;
  promptEn: string;
  defaultPaper: InkMaterial["paper"];
  defaultSpeed: number;
  raw: unknown;
};

const EXAMPLES: ShowcaseEntry[] = [
  {
    slug: "ink-wash-landscape",
    label: "雨歇江山",
    tabEn: "Ink Wash",
    labelEn: "Ink Wash Landscape",
    styleTag: "wash",
    styleLabel: "水墨晕染 · 题字印章",
    styleLabelEn: "Ink Wash · Calligraphy & Seal",
    prompt: "画一幅中国水墨山水画《雨歇江山》：采用 wash 水墨风格，远山用低透明度淡墨晕染并留白出山腰云雾，中景画错落墨山与水岸树影，江面画一叶孤舟与淡淡水波倒影，右上角竖排题写「雨歇江山」并落一枚朱砂方印。",
    promptEn: "Draw a traditional Chinese ink-wash landscape titled \"雨歇江山\" in wash style: use low-opacity pale ink washes for distant mountains with blank negative space for valley mist, layered dark ink peaks and riverside trees in the midground, a lone boat with soft ripples on the river, vertical calligraphy in the top-right corner, and a small vermilion seal stamp.",
    defaultPaper: "white",
    defaultSpeed: 1.6,
    raw: inkWashRaw
  },
  {
    slug: "bamboo-shadow",
    label: "竹影",
    tabEn: "Bamboo Shadow",
    labelEn: "Bamboo Shadow",
    styleTag: "ink",
    styleLabel: "墨竹写意 · 淡影留白",
    styleLabelEn: "Minimalist Ink · Negative Space",
    prompt: "画一幅极简东方水墨写意《竹影》：画面留白为主，从左下向右上方斜出一竿墨竹，用带笔锋压感的深青墨笔触写出细劲竹节与尖锐修长的竹叶，背后以极低透明度的淡墨叠画一层若有若无的墙面竹影，右下角点一片随风飘落的孤叶并盖一枚小巧朱砂方印。",
    promptEn: "Draw a minimalist Eastern ink-wash painting \"Bamboo Shadow\": leave generous clean negative space, sweep a diagonal ink bamboo culm from bottom-left to top-right with crisp nodes and sharp slender leaves using pressure-sensitive deep teal-ink strokes, layer a faint low-opacity wall bamboo shadow behind it, and finish with a single drifting leaf and a small vermilion chop seal at bottom-right.",
    defaultPaper: "humanist",
    defaultSpeed: 1.4,
    raw: bambooShadowRaw
  },
  {
    slug: "calligraphy-wordmark",
    label: "Parlio 艺术字标",
    tabEn: "Parlio Wordmark",
    labelEn: "Parlio Calligraphy Wordmark",
    styleTag: "pressure",
    styleLabel: "钢笔压感 · 水彩底晕",
    styleLabelEn: "Pen Pressure · Watercolor Wash",
    prompt: "设计一个手写连笔艺术字标「parlio」：主字用带压感粗细变化的钢笔笔触（pen + pressure）写出流畅连笔与起收锋，i 字母上方点一抹朱砂火苗点缀，背景叠加淡青灰水彩扫晕（wash）和两道纤细暖金装饰弧线，右下角配小方印。",
    promptEn: "Design a cursive handwritten calligraphy wordmark \"parlio\": write flowing connected letters with pressure-varied pen strokes (pen + pressure), dot the \"i\" with a vermilion flame accent, layer a soft slate-blue watercolor wash and two delicate warm-gold arcs behind it, and sign bottom-right with a small square seal.",
    defaultPaper: "white",
    defaultSpeed: 2.0,
    raw: calligraphyRaw
  },
  {
    slug: "pelican-bicycle-iphone",
    label: "鹈鹕骑单车 · iPhone",
    tabEn: "Pelican · iPhone",
    labelEn: "Pelican on a Bicycle",
    styleTag: "illustration",
    styleLabel: "多层彩绘 · UI 融合",
    styleLabelEn: "Layered Color · UI Mockup",
    prompt: "画一部竖屏 iPhone 锁屏界面，壁纸是「一只鹈鹕骑着复古单车沿着海岸线骑行」的彩绘插画：上方保留灵动岛与 8:20 锁屏时钟，背景用 wash 淡彩铺出蓝天、白云、远海与沙滩，前景用精细钢笔描边搭配色块分层绘制鹈鹕、车架与辐条。",
    promptEn: "Draw a vertical iPhone lock screen whose wallpaper is a coastal illustration of a pelican riding a vintage bicycle along the shoreline: include the Dynamic Island and an 8:20 lock-screen clock at the top, lay down sky, clouds, sea, and beach in soft wash layers, and draw the pelican, bike frame, and wheel spokes with crisp precision strokes and layered fills.",
    defaultPaper: "white",
    defaultSpeed: 2.5,
    raw: pelicanRaw
  },
  {
    slug: "isometric-gear",
    label: "直齿齿轮 · CAD 轴测",
    tabEn: "CAD Gear",
    labelEn: "Isometric Spur Gear",
    styleTag: "cad",
    styleLabel: "机械压感 · 铅笔中心线",
    styleLabelEn: "Technical CAD · Pencil Guides",
    prompt: "用正等轴测视角画一个直齿圆柱齿轮的机械手绘 CAD 工程图：用带轻压感的钢笔（fountain/pen）勾勒完整 3D 外齿廓、齿厚立面、中央轮毂、减重孔与带键槽的内孔，再用淡色铅笔（pencil）补全轴测中心线与分度圆参考线。",
    promptEn: "Draw an isometric mechanical CAD illustration of a spur gear: use light-pressure fountain/pen strokes for the 3D outer involute teeth, face-width depth walls, central hub, lightening holes, and keyed bore, then add faint pencil isometric centerlines and pitch-circle construction lines.",
    defaultPaper: "humanist",
    defaultSpeed: 2.2,
    raw: isoGearRaw
  },
  {
    slug: "sketch-retro-pc-cottage",
    label: "复古电脑与小屋",
    tabEn: "Retro PC & Cottage",
    labelEn: "Retro PC & Cottage",
    styleTag: "sketch+wash",
    styleLabel: "铅笔素描 · 淡彩晕染",
    styleLabelEn: "Pencil Sketch · Soft Watercolor",
    prompt: "在白板上左右并排画两幅温暖的铅笔淡彩手绘插画：左边是一台带 CRT 显示器、立式主机、键盘和鼠标的复古台式电脑并标注部件名，右边是一座冒着炊烟的小木屋与栅栏；用 pencil 铅笔柔和勾线，再叠加低饱和度暖黄与浅褐 wash 轻晕上色。",
    promptEn: "Draw two warm pencil-and-wash illustrations side by side: on the left, a retro desktop computer with CRT monitor, tower, keyboard, mouse, and part labels; on the right, a cozy wooden cottage with chimney smoke and fence. Sketch softly with pencil lines and tint with muted warm yellow and light brown watercolor washes.",
    defaultPaper: "white",
    defaultSpeed: 2.2,
    raw: retroPcRaw
  },
  {
    slug: "inkvoice-mascot",
    label: "InkVoice 助手插画",
    tabEn: "InkVoice Mascot",
    labelEn: "InkVoice Mascot",
    styleTag: "character",
    styleLabel: "角色插画 · 柔彩光晕",
    styleLabelEn: "Character Art · Soft Halo Wash",
    prompt: "画一个可爱的 AI 语音白板助手机器人半身角色插画：戴着蓝色耳麦、屏幕脸上露出弯弯笑眼、身穿深蓝西装外套、右手握着钢笔划出蓝色弧线与星光，背后叠加柔和的浅蓝圆形 wash 光晕，外轮廓用清晰钢笔描边，底部居中标注「InkVoice · 语音白板助手」。",
    promptEn: "Draw a friendly half-body AI whiteboard robot mascot wearing blue headphones, smiling crescent eyes on a screen face, and a navy blazer, holding a fountain pen sketching a blue arc and sparkles. Layer a soft circular sky-blue wash halo behind it, outline cleanly in ink, and add a centered caption below.",
    defaultPaper: "white",
    defaultSpeed: 2.2,
    raw: mascotRaw
  },
  {
    slug: "isometric-smartphone",
    label: "手机正等轴测图",
    tabEn: "Isometric Phone",
    labelEn: "Isometric Smartphone",
    styleTag: "isometric",
    styleLabel: "工业线稿 · 上色对照",
    styleLabelEn: "Wireframe · Shaded Comparison",
    prompt: "画一张智能手机的正等轴测工业设计对照图：左侧先用精准工业线稿画出手机斜视角机身、圆角中框、屏幕与尺寸标注，右侧并排绘制同一视角的上色渲染版（金属边框、深邃屏幕高光与玻璃层次）。",
    promptEn: "Draw a side-by-side isometric industrial design comparison of a smartphone: precise orthographic wireframe on the left showing rounded chassis, display, and dimension callouts, paired with a shaded rendered version on the right with metallic bezel, deep screen highlights, and glass layers.",
    defaultPaper: "grid",
    defaultSpeed: 2.0,
    raw: isoPhoneRaw
  },
  {
    slug: "mcp-architecture",
    label: "MCP 实时协作架构",
    tabEn: "MCP Loop",
    labelEn: "MCP Collaboration Loop",
    styleTag: "diagram",
    styleLabel: "结构化架构图 · 人文科技纸",
    styleLabelEn: "Architecture Diagram · Humanist Paper",
    prompt: "用架构图（canvas_diagram）画出 InkVoice MCP 实时协作闭环：上方分区「Agent 实时绘图链路」包含 AI Agents → MCP 网关 → Canvas V2；下方分区「人机协同修改闭环」包含手绘白板 → 人类圈注 → 快照交回，并连回 AI Agents 形成多模态闭环。",
    promptEn: "Draw an architecture diagram (canvas_diagram) of the InkVoice MCP collaboration loop: top group \"Agent Live Drawing Pipeline\" with AI Agents → MCP Server → Canvas V2; bottom group \"Human-in-the-Loop Feedback\" with Whiteboard → Human Edits → Handoff looping back to AI Agents.",
    defaultPaper: "humanist",
    defaultSpeed: 1.6,
    raw: mcpArchRaw
  },
  {
    slug: "auth-flowchart",
    label: "登录认证全流程",
    tabEn: "Auth Flowchart",
    labelEn: "Auth Flowchart (16 Nodes)",
    styleTag: "flowchart",
    styleLabel: "复杂多分支流程图",
    styleLabelEn: "Multi-Branch Flowchart",
    prompt: "用流程图（canvas_diagram）画出完整的用户登录认证流程：包含提交账号密码、服务端核验、失败次数检查与重试/限流分支、短信验证码发送与有效期校验分支，以及通过后建立会话进入首页；两条重试线分别回到各自输入框且不穿线。",
    promptEn: "Draw a complete user authentication flowchart (canvas_diagram) covering credential submission, server verification, failed-attempt checks with retry/rate-limit branches, SMS OTP dispatch and TTL validation, and session creation to home page, routing both retry edges cleanly back to their respective inputs without crossing.",
    defaultPaper: "humanist",
    defaultSpeed: 2.2,
    raw: authFlowRaw
  },
  {
    slug: "isometric-vanity",
    label: "梳妆台正等轴测草图",
    tabEn: "Isometric Vanity",
    labelEn: "Isometric Vanity Sketch",
    styleTag: "sketch",
    styleLabel: "室内铅笔草图",
    styleLabelEn: "Interior Pencil Sketch",
    prompt: "用铅笔素描（sketch）风格画一张木质梳妆台的正等轴测室内家具草图：包含椭圆形台面镜、带双抽屉的桌体、圆凳与台面上的瓶罐摆件，保留轻松自然的手绘铅笔线条与结构辅助线。",
    promptEn: "Draw an isometric interior furniture pencil sketch (sketch) of a wooden vanity table featuring an oval tabletop mirror, two drawers, a round stool, and tabletop jars, keeping natural hand-drawn graphite lines and light construction guides.",
    defaultPaper: "plain",
    defaultSpeed: 1.8,
    raw: isoVanityRaw
  }
];

const EN_SCENE_STRINGS: Record<string, string> = {
  // mcp-architecture
  "Agent 实时绘图链路": "Agent Live Drawing Pipeline",
  "人机协同修改闭环": "Human-in-the-Loop Feedback",
  "MCP 网关": "MCP Server",
  "HTTP & stdio 协议": "HTTP & stdio MCP",
  "分层场景与幂等更新": "Layered scenes & diffs",
  "手绘白板": "Whiteboard",
  "SSE 逐笔运笔动画": "SSE live pen replay",
  "人类圈注": "Human Edits",
  "红笔标注 / 拖拽 / 备注": "Sketch / drag / notes",
  "快照交回": "Handoff",
  "校验落库": "validate",
  "实时推流": "live stream",
  "等待审阅": "review",
  "提交修改": "hand back",
  "多模态闭环": "multimodal",
  // inkvoice-mascot
  "InkVoice · 语音白板助手": "InkVoice · AI Whiteboard Agent",
  // sketch-retro-pc-cottage
  "显示器": "Monitor",
  "主机": "Tower",
  "键盘": "Keyboard",
  "鼠标": "Mouse",
  "小房子": "Cottage",
  // isometric-smartphone
  "正等轴测图": "Isometric",
  "单位 mm": "Unit: mm",
  // auth-flowchart
  "提交登录信息": "Submit Credentials",
  "输入账号和密码": "Enter account & password",
  "核验账号和密码": "Verify Credentials",
  "服务端检查账号状态": "Server checks account status",
  "核验是否通过？": "Valid?",
  "账号正常且密码正确": "Active account & match",
  "提示登录失败": "Show Login Error",
  "记录本次失败": "Record failed attempt",
  "允许再次登录？": "Retry Allowed?",
  "检查登录失败次数": "Check failure count",
  "重新输入密码": "Re-enter Password",
  "可同时修改账号": "Account editable too",
  "暂时限制登录": "Temporarily Locked",
  "请稍后再试": "Try again later",
  "需短信验证？": "SMS OTP Required?",
  "根据登录策略判断": "Based on login policy",
  "发送短信验证码": "Send SMS OTP",
  "发送至已绑定手机号": "To verified phone",
  "输入短信验证码": "Enter SMS Code",
  "过期可申请重发": "Resend if expired",
  "验证码有效？": "Code Valid?",
  "核对验证码和有效期": "Check code & TTL",
  "允许再次验证？": "Retry Allowed?",
  "检查并记录失败次数": "Track failed attempts",
  "重新填写验证码": "Re-enter Code",
  "核对收到的短信": "Check received SMS",
  "暂停短信验证": "Pause SMS Verify",
  "请稍后重新登录": "Re-login later",
  "建立登录会话": "Create Session",
  "认证成功": "Authenticated",
  "进入首页": "Open Home",
  "是": "Yes",
  "否": "No"
};

function localizeSceneRaw(raw: unknown, lang: ShowcaseLang): unknown {
  if (lang !== "en" || !raw || typeof raw !== "object") return raw;
  const clone = structuredClone(raw) as Record<string, unknown>;
  const translate = (value: unknown): unknown => {
    if (typeof value === "string") return EN_SCENE_STRINGS[value] ?? value;
    return value;
  };
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    for (const key of ["label", "detail", "text"]) {
      if (typeof obj[key] === "string") obj[key] = translate(obj[key]);
    }
    for (const value of Object.values(obj)) {
      if (value && typeof value === "object") visit(value);
    }
  };
  if (clone.sceneV2 && typeof clone.sceneV2 === "object") {
    visit(clone.sceneV2);
  }
  return clone;
}

declare global {
  interface Window {
    __INKVOICE_SHOWCASE__?: {
      slug: string;
      lang: ShowcaseLang;
      done: boolean;
      firstStroke: boolean;
      fraction: number;
      pendingMarks: number;
      replay: () => void;
      select: (slug: string) => void;
    };
  }
}

const VALID_PAPERS: InkMaterial["paper"][] = ["humanist", "plain", "grid", "white", "board", "ruled"];

function detectDefaultLang(): ShowcaseLang {
  if (typeof navigator === "undefined") return "en";
  return navigator.language?.toLowerCase().startsWith("zh") ? "zh" : "en";
}

function parseParams() {
  const params = new URLSearchParams(window.location.search);
  const demo = params.get("demo") ?? EXAMPLES[0].slug;
  const entry = EXAMPLES.find((item) => item.slug === demo) ?? EXAMPLES[0];
  const clean = params.get("clean") === "1";
  const badge = params.get("badge") !== "0";
  const instant = params.get("instant") === "1";
  const speedRaw = Number(params.get("speed"));
  const speed = Number.isFinite(speedRaw) && speedRaw >= 0.5 && speedRaw <= 6 ? speedRaw : entry.defaultSpeed;
  const tempoParam = params.get("tempo");
  const tempo: Tempo = tempoParam === "slow" || tempoParam === "natural" || tempoParam === "brisk" ? tempoParam : "brisk";
  const paperParam = params.get("paper") as InkMaterial["paper"] | null;
  const paper: InkMaterial["paper"] =
    paperParam && VALID_PAPERS.includes(paperParam) ? paperParam : entry.defaultPaper;
  const theme = params.get("theme") === "dark" ? "dark" : "light";
  const langParam = params.get("lang")?.toLowerCase();
  const lang: ShowcaseLang =
    langParam === "en" ? "en" : langParam === "zh" || langParam === "zh-cn" ? "zh" : detectDefaultLang();
  return { entry, clean, badge, instant, speed, tempo, paper, theme, lang };
}

function ShowcaseApp() {
  const initial = useMemo(() => parseParams(), []);
  const [slug, setSlug] = useState(initial.entry.slug);
  const [lang, setLang] = useState<ShowcaseLang>(initial.lang);
  const [dark, setDark] = useState(initial.theme === "dark");
  const [speed, setSpeed] = useState(initial.speed);
  const [tempo] = useState<Tempo>(initial.tempo);
  const [playNonce, setPlayNonce] = useState(0);
  const [playing, setPlaying] = useState(!initial.instant);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [galleryQuery, setGalleryQuery] = useState("");
  const [actionsOpen, setActionsOpen] = useState(false);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [dockHeight, setDockHeight] = useState(112);
  const [marksBySlug, setMarksBySlug] = useState<Record<string, UserInkMark[]>>({});
  const materials = useInkMaterial();
  const [paperOverride, setPaperOverride] = useState<InkMaterial["paper"] | null>(initial.paper);
  const draftStore = useMemo(() => createConversationDraftStore(), []);
  const progressRef = useRef({ done: false, firstStroke: false, fraction: 0, pendingMarks: 1 });
  const navRef = useRef<HTMLElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLElement>(null);
  const activeChipRef = useRef<HTMLButtonElement>(null);
  const isZh = lang === "zh";

  const currentIdx = useMemo(() => {
    const idx = EXAMPLES.findIndex((item) => item.slug === slug);
    return idx >= 0 ? idx : 0;
  }, [slug]);
  const currentEntry = EXAMPLES[currentIdx];

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }, [dark]);

  useEffect(() => {
    document.documentElement.lang = isZh ? "zh-CN" : "en";
  }, [isZh]);

  useEffect(() => {
    if (dockCollapsed || initial.clean) return;
    activeChipRef.current?.scrollIntoView({ behavior: "instant", inline: "center", block: "nearest" });
  }, [slug, lang, dockCollapsed, initial.clean]);

  // Close popovers on outside click / Escape (mirrors InkLayout.tsx)
  useEffect(() => {
    if (!galleryOpen && !actionsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (galleryOpen && navRef.current && target && !navRef.current.contains(target)) {
        setGalleryOpen(false);
      }
      if (actionsOpen && rightRef.current && target && !rightRef.current.contains(target)) {
        setActionsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setGalleryOpen(false);
        setActionsOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [galleryOpen, actionsOpen]);

  // Sync --voice-height so .ink-hud-right lifts cleanly above .ink-air on narrow viewports
  useEffect(() => {
    const el = dockRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => setDockHeight(Math.ceil(el.getBoundingClientRect().height));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [dockCollapsed, initial.clean]);

  const page = useMemo(() => {
    const localized = localizeSceneRaw(currentEntry.raw, lang);
    const parsed = readPage(localized);
    const playback = new CanvasV2PlaybackState();
    if (initial.instant && parsed.sceneV2) {
      playback.markAllComplete(compileSceneV2(parsed.sceneV2).groups);
    }
    const cursor: InkCursor = {
      ...newCursor(0),
      v2Playback: playback,
      replay: !initial.instant,
      camera: { x: 0, y: 0, zoom: 1, mode: "fit" }
    };
    return {
      ...parsed,
      pen: cursor
    };
  }, [currentEntry, lang, playNonce, initial.instant]);

  const material = useMemo<InkMaterial>(() => {
    const paper = paperOverride ?? currentEntry.defaultPaper;
    return {
      ...materials.material,
      paper,
      color: paper === "humanist" ? "humanist" : materials.material.color,
      custom: true
    };
  }, [materials.material, paperOverride, currentEntry.defaultPaper]);

  const appearance = useMemo(() => ({ material, dark }), [material, dark]);

  const handleSelect = useCallback((nextSlug: string) => {
    const target = EXAMPLES.find((item) => item.slug === nextSlug);
    if (!target) return;
    progressRef.current = { done: false, firstStroke: false, fraction: 0, pendingMarks: 1 };
    setSlug(nextSlug);
    setPaperOverride(target.defaultPaper);
    setSpeed(target.defaultSpeed);
    setCopiedPrompt(false);
    setGalleryOpen(false);
    setPlaying(!initial.instant);
    setPlayNonce((n) => n + 1);
    if (!initial.clean) {
      const url = new URL(window.location.href);
      url.searchParams.set("demo", nextSlug);
      window.history.replaceState(null, "", url.toString());
    }
  }, [initial.clean, initial.instant]);

  const handleStep = useCallback((delta: number) => {
    const next = EXAMPLES[(currentIdx + delta + EXAMPLES.length) % EXAMPLES.length];
    if (next) handleSelect(next.slug);
  }, [currentIdx, handleSelect]);

  const handleToggleLang = useCallback(() => {
    const next: ShowcaseLang = isZh ? "en" : "zh";
    progressRef.current = { done: false, firstStroke: false, fraction: 0, pendingMarks: 1 };
    setLang(next);
    setCopiedPrompt(false);
    setPlaying(!initial.instant);
    setPlayNonce((n) => n + 1);
    if (!initial.clean) {
      const url = new URL(window.location.href);
      url.searchParams.set("lang", next);
      window.history.replaceState(null, "", url.toString());
    }
  }, [initial.clean, initial.instant, isZh]);

  const handleReplay = useCallback(() => {
    progressRef.current = { done: false, firstStroke: false, fraction: 0, pendingMarks: 1 };
    setPlaying(true);
    setPlayNonce((n) => n + 1);
  }, []);

  const currentPrompt = isZh ? currentEntry.prompt : currentEntry.promptEn;
  const currentTitle = isZh ? currentEntry.label : currentEntry.labelEn;
  const currentStyleLabel = isZh ? currentEntry.styleLabel : currentEntry.styleLabelEn;

  const handleCopyPrompt = useCallback(() => {
    void navigator.clipboard?.writeText(currentPrompt).then(() => {
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 1800);
    }).catch(() => undefined);
  }, [currentPrompt]);

  const handleProgress = useCallback((progress: InkPlaybackProgress) => {
    const done = !progress.active && progress.pendingMarks === 0;
    progressRef.current = {
      done,
      firstStroke: progressRef.current.firstStroke || progress.fraction > 0,
      fraction: progress.fraction,
      pendingMarks: progress.pendingMarks
    };
    setPlaying(!done);
    if (window.__INKVOICE_SHOWCASE__) {
      window.__INKVOICE_SHOWCASE__.done = done;
      window.__INKVOICE_SHOWCASE__.firstStroke = progressRef.current.firstStroke;
      window.__INKVOICE_SHOWCASE__.fraction = progressRef.current.fraction;
      window.__INKVOICE_SHOWCASE__.pendingMarks = progressRef.current.pendingMarks;
    }
  }, []);

  useEffect(() => {
    progressRef.current = { done: initial.instant, firstStroke: initial.instant, fraction: initial.instant ? 1 : 0, pendingMarks: initial.instant ? 0 : 1 };
    window.__INKVOICE_SHOWCASE__ = {
      slug,
      lang,
      done: initial.instant,
      firstStroke: initial.instant,
      fraction: initial.instant ? 1 : 0,
      pendingMarks: initial.instant ? 0 : 1,
      replay: handleReplay,
      select: handleSelect
    };
  }, [slug, lang, playNonce, handleReplay, handleSelect, initial.instant]);

  const userMarks = marksBySlug[slug] ?? [];

  const handleExportPng = useCallback(async () => {
    const file = await exportInkPng(page, material, userMarks, 1600);
    const a = document.createElement("a");
    a.download = `${slug}.png`;
    a.href = URL.createObjectURL(file);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }, [material, page, slug, userMarks]);

  const handleExportJson = useCallback(() => {
    const blob = new Blob([JSON.stringify(currentEntry.raw, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.download = `${slug}.inkvoice.json`;
    a.href = URL.createObjectURL(blob);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }, [currentEntry.raw, slug]);

  const filteredExamples = useMemo(() => {
    const q = galleryQuery.trim().toLowerCase();
    if (!q) return EXAMPLES;
    return EXAMPLES.filter((item) =>
      [item.label, item.labelEn, item.tabEn, item.styleTag, item.styleLabel, item.styleLabelEn]
        .some((field) => field.toLowerCase().includes(q))
    );
  }, [galleryQuery]);

  const desk: VoiceFolioDesk = {
    folios: [page],
    activeFolio: page,
    inkCursor: page.pen,
    tempo,
    drawSpeed: speed,
    setDrawSpeed: setSpeed,
    material,
    onMaterial: (next) => {
      materials.change(next);
      setPaperOverride(next.paper);
    },
    userAnnotations: userMarks,
    onUserAnnotationsChange: (marks) => setMarksBySlug((prev) => ({ ...prev, [slug]: marks })),
    onFirstStrokePainted: () => {
      progressRef.current.firstStroke = true;
      if (window.__INKVOICE_SHOWCASE__) window.__INKVOICE_SHOWCASE__.firstStroke = true;
    },
    onInkProgress: handleProgress,
    onExportPng: () => void handleExportPng(),
    whisper: null,
    onSelectFolio: () => {},
    canUndo: false,
    canRedo: false,
    onRevision: () => {},
    onDiscuss: () => {},
    visible: true,
    onToggleDesk: () => {},
    onDismissFolio: () => {},
    textInput: {
      open: false,
      busy: false,
      draftStore,
      onToggle: () => {},
      onSubmit: () => {}
    }
  };

  return (
    <InkMaterialContext.Provider value={appearance}>
      <main className={`voice-home skin-ink iv-showcase-root${initial.clean ? " is-clean" : ""}`}>
        <div className="ink-scene has-folio">
          {!initial.clean && (
            <div className="ink-top">
              <nav ref={navRef} className="ink-navigation" aria-label="InkVoice Showcase">
                <a
                  className="ink-brand"
                  href="https://github.com/TRViz7/inkvoice"
                  target="_blank"
                  rel="noreferrer"
                  title="InkVoice · GitHub"
                  aria-label="InkVoice on GitHub"
                >
                  <Workflow />
                </a>
                <i className="ink-divider" />
                <div className="ink-page-wrap">
                  <button
                    type="button"
                    className="ink-pill ink-page-trigger"
                    aria-expanded={galleryOpen}
                    aria-haspopup="dialog"
                    title={isZh ? "切换作品画廊" : "Switch showcase artwork"}
                    onClick={() => {
                      setActionsOpen(false);
                      setGalleryOpen((open) => !open);
                    }}
                  >
                    <History />
                    {playing && <i className="ink-live-dot" aria-hidden="true" />}
                    <span className="ink-page-title">{currentTitle}</span>
                    <ChevronDown className="ink-caret" />
                  </button>
                  {galleryOpen && (
                    <div className="ink-history" role="dialog" aria-label={isZh ? "作品画廊" : "Artwork gallery"}>
                      <div className="ink-history-head">
                        <strong>{isZh ? "作品画廊" : "Live Showcase"}</strong>
                        <small>{`${currentIdx + 1}/${EXAMPLES.length}`}</small>
                        <button
                          type="button"
                          className="ink-pill"
                          aria-label={isZh ? "关闭" : "Close"}
                          onClick={() => setGalleryOpen(false)}
                        >
                          <X />
                        </button>
                      </div>
                      <label className="ink-history-search">
                        <Search />
                        <input
                          type="search"
                          value={galleryQuery}
                          placeholder={isZh ? "筛选作品或画风…" : "Filter works or styles…"}
                          onChange={(e) => setGalleryQuery(e.target.value)}
                        />
                      </label>
                      <div className="ink-history-list">
                        {filteredExamples.length === 0 ? (
                          <p>{isZh ? "没有匹配的作品" : "No matching artworks"}</p>
                        ) : (
                          filteredExamples.map((item) => {
                            const idx = EXAMPLES.findIndex((entry) => entry.slug === item.slug);
                            const active = item.slug === slug;
                            return (
                              <div key={item.slug} className={`ink-history-row${active ? " is-active" : ""}`}>
                                <button
                                  type="button"
                                  className="ink-history-open"
                                  onClick={() => handleSelect(item.slug)}
                                >
                                  <span className="iv-showcase-gallery-idx">
                                    {String(idx + 1).padStart(2, "0")}
                                  </span>
                                  <div className="iv-showcase-gallery-meta">
                                    <span>{isZh ? item.label : item.labelEn}</span>
                                    <span className="iv-showcase-gallery-sub">
                                      {isZh ? item.styleLabel : item.styleLabelEn}
                                    </span>
                                  </div>
                                  <time>{item.styleTag}</time>
                                </button>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </div>
                <i className="ink-divider" />
                <div className="ink-revisions">
                  <button
                    type="button"
                    className="ink-pill"
                    title={isZh ? "上一幅作品" : "Previous artwork"}
                    aria-label={isZh ? "上一幅作品" : "Previous artwork"}
                    onClick={() => handleStep(-1)}
                  >
                    <ChevronLeft />
                  </button>
                  <button
                    type="button"
                    className="ink-pill"
                    title={isZh ? "下一幅作品" : "Next artwork"}
                    aria-label={isZh ? "下一幅作品" : "Next artwork"}
                    onClick={() => handleStep(1)}
                  >
                    <ChevronRight />
                  </button>
                </div>
              </nav>

              <div ref={rightRef} className="ink-right">
                <button
                  type="button"
                  className="ink-pill"
                  title={isZh ? "重播逐笔绘制" : "Replay stroke-by-stroke"}
                  aria-label={isZh ? "重播逐笔绘制" : "Replay stroke-by-stroke"}
                  onClick={handleReplay}
                >
                  <RotateCcw />
                </button>
                <div className="ink-actions-wrap">
                  <button
                    type="button"
                    className="ink-pill"
                    title={isZh ? "更多操作与导出" : "More actions & export"}
                    aria-label={isZh ? "更多操作与导出" : "More actions & export"}
                    aria-haspopup="menu"
                    aria-expanded={actionsOpen}
                    onClick={() => {
                      setGalleryOpen(false);
                      setActionsOpen((open) => !open);
                    }}
                  >
                    <MoreHorizontal />
                  </button>
                  {actionsOpen && (
                    <div className="ink-actions-popover" role="menu" aria-label={isZh ? "导出与链接" : "Export & links"}>
                      <div className="ink-actions-section">
                        <strong>{isZh ? "保存与导出" : "Export"}</strong>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setActionsOpen(false);
                            void handleExportPng();
                          }}
                        >
                          <Download />
                          <span>{isZh ? "导出 PNG" : "Export PNG"}</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setActionsOpen(false);
                            handleExportJson();
                          }}
                        >
                          <FileJson />
                          <span>{isZh ? "下载源文件 (JSON)" : "Source (.inkvoice.json)"}</span>
                        </button>
                      </div>
                      <div className="ink-actions-section">
                        <strong>InkVoice</strong>
                        <a
                          role="menuitem"
                          href="https://github.com/TRViz7/inkvoice"
                          target="_blank"
                          rel="noreferrer"
                          onClick={() => setActionsOpen(false)}
                        >
                          <ExternalLink />
                          <span>{isZh ? "打开 GitHub 仓库" : "GitHub Repository"}</span>
                        </a>
                      </div>
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="ink-pill iv-lang-pill"
                  title={isZh ? "Switch to English" : "切换为中文"}
                  aria-label={isZh ? "Switch to English" : "切换为中文"}
                  onClick={handleToggleLang}
                >
                  {isZh ? "EN" : "中文"}
                </button>
                <button
                  type="button"
                  className="ink-pill"
                  title={dark ? (isZh ? "切换浅色模式" : "Switch to light mode") : (isZh ? "切换深色模式" : "Switch to dark mode")}
                  aria-label={dark ? (isZh ? "浅色模式" : "Light mode") : (isZh ? "深色模式" : "Dark mode")}
                  onClick={() => setDark((d) => !d)}
                >
                  {dark ? <Sun /> : <Moon />}
                </button>
              </div>
            </div>
          )}

          <div className="ink-layout">
            <InkDrawingTools>
              <section
                className="ink-work"
                style={{ "--voice-height": `${initial.clean ? 0 : dockHeight}px` } as React.CSSProperties}
              >
                <InkBoard
                  key={`${slug}:${lang}:${playNonce}`}
                  page={page}
                  desk={desk}
                  zh={isZh}
                  drawing
                />
                {initial.badge && initial.clean && (
                  <div className="iv-showcase-badge">
                    <b>{currentTitle}</b>
                    <span>{currentStyleLabel}</span>
                    <code>{currentEntry.styleTag}</code>
                  </div>
                )}
              </section>
            </InkDrawingTools>

            {!initial.clean && (
              <section
                ref={dockRef}
                className={`ink-air iv-showcase-dock${dockCollapsed ? " is-compact-bar" : ""}`}
                aria-label={isZh ? "复现提示词与作品切换" : "Reproducible prompt and showcase switcher"}
              >
                <div className="ink-voice-card">
                  <div className="ink-voice-card-head">
                    <div className="ink-voice-card-lead">
                      <div className={`ink-state${playing ? " is-on" : ""}`}>
                        <i aria-hidden="true" />
                        <span>{currentTitle}</span>
                      </div>
                      <span className="iv-showcase-dock-style">{currentStyleLabel}</span>
                      <span className="iv-showcase-dock-count">{`${currentIdx + 1} / ${EXAMPLES.length}`}</span>
                    </div>
                    <div className="ink-voice-card-actions">
                      <button
                        type="button"
                        className={`iv-copy-btn${copiedPrompt ? " is-copied" : ""}`}
                        onClick={handleCopyPrompt}
                      >
                        {copiedPrompt ? <Check /> : <Copy />}
                        <span>
                          {copiedPrompt
                            ? (isZh ? "已复制" : "Copied")
                            : (isZh ? "复制提示词" : "Copy Prompt")}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="ink-pill"
                        title={dockCollapsed ? (isZh ? "展开提示词与作品栏" : "Expand prompt & gallery") : (isZh ? "收起底部栏" : "Collapse dock")}
                        aria-label={dockCollapsed ? (isZh ? "展开提示词与作品栏" : "Expand prompt & gallery") : (isZh ? "收起底部栏" : "Collapse dock")}
                        onClick={() => setDockCollapsed((c) => !c)}
                      >
                        {dockCollapsed ? <ChevronUp /> : <ChevronDown />}
                      </button>
                    </div>
                  </div>
                  {!dockCollapsed && (
                    <div className="iv-showcase-dock-body">
                      <p className="iv-showcase-dock-prompt">{currentPrompt}</p>
                      <div className="iv-showcase-strip" role="tablist" aria-label={isZh ? "作品列表" : "Artworks"}>
                        {EXAMPLES.map((item) => (
                          <button
                            key={item.slug}
                            ref={item.slug === slug ? activeChipRef : undefined}
                            type="button"
                            className="iv-chip"
                            aria-pressed={item.slug === slug}
                            onClick={() => handleSelect(item.slug)}
                          >
                            {isZh ? item.label : item.tabEn}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </section>
            )}
          </div>
        </div>
      </main>
    </InkMaterialContext.Provider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ShowcaseApp />
  </React.StrictMode>
);
