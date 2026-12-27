import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactDOM from "react-dom/client";
import { Check, Copy, Download, Moon, RotateCcw, Sparkles, Sun, Workflow } from "lucide-react";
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

type ShowcaseEntry = {
  slug: string;
  label: string;
  labelEn: string;
  styleTag: string;
  styleLabel: string;
  prompt: string;
  defaultPaper: InkMaterial["paper"];
  defaultSpeed: number;
  raw: unknown;
};

const EXAMPLES: ShowcaseEntry[] = [
  {
    slug: "ink-wash-landscape",
    label: "雨歇江山",
    labelEn: "Ink Wash Landscape",
    styleTag: "wash",
    styleLabel: "水墨晕染 · 题字印章",
    prompt: "画一幅中国水墨山水画《雨歇江山》：采用 wash 水墨风格，远山用低透明度淡墨晕染并留白出山腰云雾，中景画错落墨山与水岸树影，江面画一叶孤舟与淡淡水波倒影，右上角竖排题写「雨歇江山」并落一枚朱砂方印。",
    defaultPaper: "white",
    defaultSpeed: 1.6,
    raw: inkWashRaw
  },
  {
    slug: "bamboo-shadow",
    label: "竹影",
    labelEn: "Bamboo Shadow Ink",
    styleTag: "ink",
    styleLabel: "墨竹写意 · 淡影留白",
    prompt: "画一幅极简东方水墨写意《竹影》：画面留白为主，从左下向右上方斜出一竿墨竹，用带笔锋压感的深青墨笔触写出细劲竹节与尖锐修长的竹叶，背后以极低透明度的淡墨叠画一层若有若无的墙面竹影，右下角点一片随风飘落的孤叶并盖一枚小巧朱砂方印。",
    defaultPaper: "humanist",
    defaultSpeed: 1.4,
    raw: bambooShadowRaw
  },
  {
    slug: "calligraphy-wordmark",
    label: "Parlio 艺术字标",
    labelEn: "Calligraphy Wordmark",
    styleTag: "pressure",
    styleLabel: "钢笔压感 · 水彩底晕",
    prompt: "设计一个手写连笔艺术字标「parlio」：主字用带压感粗细变化的钢笔笔触（pen + pressure）写出流畅连笔与起收锋，i 字母上方点一抹朱砂火苗点缀，背景叠加淡青灰水彩扫晕（wash）和两道纤细暖金装饰弧线，右下角配小方印。",
    defaultPaper: "white",
    defaultSpeed: 2.0,
    raw: calligraphyRaw
  },
  {
    slug: "pelican-bicycle-iphone",
    label: "鹈鹕骑单车 · iPhone",
    labelEn: "Pelican on a Bicycle",
    styleTag: "illustration",
    styleLabel: "多层彩绘 · UI 融合",
    prompt: "画一部竖屏 iPhone 锁屏界面，壁纸是「一只鹈鹕骑着复古单车沿着海岸线骑行」的彩绘插画：上方保留灵动岛与 8:20 锁屏时钟，背景用 wash 淡彩铺出蓝天、白云、远海与沙滩，前景用精细钢笔描边搭配色块分层绘制鹈鹕、车架与辐条。",
    defaultPaper: "white",
    defaultSpeed: 2.5,
    raw: pelicanRaw
  },
  {
    slug: "isometric-gear",
    label: "直齿齿轮 · CAD 轴测",
    labelEn: "Isometric CAD Gear",
    styleTag: "cad",
    styleLabel: "机械压感 · 铅笔中心线",
    prompt: "用正等轴测视角画一个直齿圆柱齿轮的机械手绘 CAD 工程图：用带轻压感的钢笔（fountain/pen）勾勒完整 3D 外齿廓、齿厚立面、中央轮毂、减重孔与带键槽的内孔，再用淡色铅笔（pencil）补全轴测中心线与分度圆参考线。",
    defaultPaper: "humanist",
    defaultSpeed: 2.2,
    raw: isoGearRaw
  },
  {
    slug: "sketch-retro-pc-cottage",
    label: "复古电脑与小屋",
    labelEn: "Pencil & Watercolor Sketch",
    styleTag: "sketch+wash",
    styleLabel: "铅笔素描 · 淡彩晕染",
    prompt: "在白板上左右并排画两幅温暖的铅笔淡彩手绘插画：左边是一台带 CRT 显示器、立式主机、键盘和鼠标的复古台式电脑并标注部件名，右边是一座冒着炊烟的小木屋与栅栏；用 pencil 铅笔柔和勾线，再叠加低饱和度暖黄与浅褐 wash 轻晕上色。",
    defaultPaper: "white",
    defaultSpeed: 2.2,
    raw: retroPcRaw
  },
  {
    slug: "inkvoice-mascot",
    label: "InkVoice 助手插画",
    labelEn: "Character Illustration",
    styleTag: "character",
    styleLabel: "角色插画 · 柔彩光晕",
    prompt: "画一个可爱的 AI 语音白板助手机器人半身角色插画：戴着蓝色耳麦、屏幕脸上露出弯弯笑眼、身穿深蓝西装外套、右手握着钢笔划出蓝色弧线与星光，背后叠加柔和的浅蓝圆形 wash 光晕，外轮廓用清晰钢笔描边，底部居中标注「InkVoice · 语音白板助手」。",
    defaultPaper: "white",
    defaultSpeed: 2.2,
    raw: mascotRaw
  },
  {
    slug: "isometric-smartphone",
    label: "手机正等轴测图",
    labelEn: "Isometric Smartphone",
    styleTag: "isometric",
    styleLabel: "工业线稿 · 上色对照",
    prompt: "画一张智能手机的正等轴测工业设计对照图：左侧先用精准工业线稿画出手机斜视角机身、圆角中框、屏幕与三摄模组结构，右侧并排绘制同一视角的上色渲染版（金属边框、深邃屏幕高光与镜头玻璃层次）。",
    defaultPaper: "grid",
    defaultSpeed: 2.0,
    raw: isoPhoneRaw
  },
  {
    slug: "mcp-architecture",
    label: "MCP 实时协作架构",
    labelEn: "MCP Architecture Diagram",
    styleTag: "diagram",
    styleLabel: "结构化架构图 · 人文科技纸",
    prompt: "用架构图（canvas_diagram）画出 InkVoice MCP 实时协作闭环：上方分区「Agent 实时绘图链路」包含 AI Agents → MCP 网关 → Canvas V2；下方分区「人机协同修改闭环」包含手绘白板 → 人类圈注 → 快照交回，并连回 AI Agents 形成多模态闭环。",
    defaultPaper: "humanist",
    defaultSpeed: 1.6,
    raw: mcpArchRaw
  },
  {
    slug: "auth-flowchart",
    label: "登录认证全流程",
    labelEn: "Auth Flowchart (16 Nodes)",
    styleTag: "flowchart",
    styleLabel: "复杂多分支流程图",
    prompt: "用流程图（canvas_diagram）画出完整的用户登录认证流程：包含提交账号密码、服务端核验、失败次数检查与重试/限流分支、短信验证码发送与有效期校验分支，以及通过后建立会话进入首页；两条重试线分别回到各自输入框且不穿线。",
    defaultPaper: "humanist",
    defaultSpeed: 2.2,
    raw: authFlowRaw
  },
  {
    slug: "isometric-vanity",
    label: "梳妆台正等轴测草图",
    labelEn: "Isometric Vanity Sketch",
    styleTag: "sketch",
    styleLabel: "室内铅笔草图",
    prompt: "用铅笔素描（sketch）风格画一张木质梳妆台的正等轴测室内家具草图：包含椭圆形台面镜、带双抽屉的桌体、圆凳与台面上的瓶罐摆件，保留轻松自然的手绘铅笔线条与结构辅助线。",
    defaultPaper: "plain",
    defaultSpeed: 1.8,
    raw: isoVanityRaw
  }
];

declare global {
  interface Window {
    __INKVOICE_SHOWCASE__?: {
      slug: string;
      done: boolean;
      firstStroke: boolean;
      fraction: number;
      pendingMarks: number;
      replay: () => void;
      select: (slug: string) => void;
    };
  }
}

const SPEED_OPTIONS = [1.0, 1.5, 2.0, 3.0] as const;
const VALID_PAPERS: InkMaterial["paper"][] = ["humanist", "plain", "grid", "white", "board", "ruled"];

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
  return { entry, clean, badge, instant, speed, tempo, paper, theme };
}

function ShowcaseApp() {
  const initial = useMemo(() => parseParams(), []);
  const [slug, setSlug] = useState(initial.entry.slug);
  const [dark, setDark] = useState(initial.theme === "dark");
  const [speed, setSpeed] = useState(initial.speed);
  const [tempo] = useState<Tempo>(initial.tempo);
  const [playNonce, setPlayNonce] = useState(0);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [marksBySlug, setMarksBySlug] = useState<Record<string, UserInkMark[]>>({});
  const materials = useInkMaterial();
  const [paperOverride, setPaperOverride] = useState<InkMaterial["paper"] | null>(initial.paper);
  const draftStore = useMemo(() => createConversationDraftStore(), []);
  const progressRef = useRef({ done: false, firstStroke: false, fraction: 0, pendingMarks: 1 });

  const currentEntry = useMemo(
    () => EXAMPLES.find((item) => item.slug === slug) ?? EXAMPLES[0],
    [slug]
  );

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }, [dark]);

  const page = useMemo(() => {
    const parsed = readPage(currentEntry.raw);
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
  }, [currentEntry, playNonce, initial.instant]);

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
    setPlayNonce((n) => n + 1);
    if (!initial.clean) {
      const url = new URL(window.location.href);
      url.searchParams.set("demo", nextSlug);
      window.history.replaceState(null, "", url.toString());
    }
  }, [initial.clean]);

  const handleReplay = useCallback(() => {
    progressRef.current = { done: false, firstStroke: false, fraction: 0, pendingMarks: 1 };
    setPlayNonce((n) => n + 1);
  }, []);

  const handleCopyPrompt = useCallback(() => {
    void navigator.clipboard?.writeText(currentEntry.prompt).then(() => {
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 1800);
    }).catch(() => undefined);
  }, [currentEntry.prompt]);

  const handleProgress = useCallback((progress: InkPlaybackProgress) => {
    progressRef.current = {
      done: !progress.active && progress.pendingMarks === 0,
      firstStroke: progressRef.current.firstStroke || progress.fraction > 0,
      fraction: progress.fraction,
      pendingMarks: progress.pendingMarks
    };
    if (window.__INKVOICE_SHOWCASE__) {
      window.__INKVOICE_SHOWCASE__.done = progressRef.current.done;
      window.__INKVOICE_SHOWCASE__.firstStroke = progressRef.current.firstStroke;
      window.__INKVOICE_SHOWCASE__.fraction = progressRef.current.fraction;
      window.__INKVOICE_SHOWCASE__.pendingMarks = progressRef.current.pendingMarks;
    }
  }, []);

  useEffect(() => {
    progressRef.current = { done: initial.instant, firstStroke: initial.instant, fraction: initial.instant ? 1 : 0, pendingMarks: initial.instant ? 0 : 1 };
    window.__INKVOICE_SHOWCASE__ = {
      slug,
      done: initial.instant,
      firstStroke: initial.instant,
      fraction: initial.instant ? 1 : 0,
      pendingMarks: initial.instant ? 0 : 1,
      replay: handleReplay,
      select: handleSelect
    };
  }, [slug, playNonce, handleReplay, handleSelect, initial.instant]);

  const userMarks = marksBySlug[slug] ?? [];

  const handleExportPng = useCallback(async () => {
    const file = await exportInkPng(page, material, userMarks, 1600);
    const a = document.createElement("a");
    a.download = `${slug}.png`;
    a.href = URL.createObjectURL(file);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }, [material, page, slug, userMarks]);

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
      <div className={`iv-showcase-shell${initial.clean ? " is-clean" : ""}`}>
        {!initial.clean && (
          <header className="iv-showcase-bar">
            <div className="iv-showcase-brand">
              <Workflow />
              <span>InkVoice Showcase</span>
            </div>
            <div className="iv-showcase-tabs" role="tablist" aria-label="Whiteboard examples">
              {EXAMPLES.map((item) => (
                <button
                  key={item.slug}
                  type="button"
                  className="iv-showcase-tab"
                  aria-pressed={item.slug === slug}
                  onClick={() => handleSelect(item.slug)}
                >
                  <span>{item.label}</span>
                  <small>{item.styleTag}</small>
                </button>
              ))}
            </div>
            <div className="iv-showcase-controls">
              <button
                type="button"
                className="iv-showcase-btn"
                title="切换回放倍速"
                onClick={() => {
                  const idx = SPEED_OPTIONS.findIndex((s) => Math.abs(s - speed) < 0.05);
                  setSpeed(SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length]);
                }}
              >
                {speed.toFixed(1).replace(/\.0$/, "")}x
              </button>
              <button type="button" className="iv-showcase-btn is-primary" onClick={handleReplay}>
                <RotateCcw />
                <span>重播运笔</span>
              </button>
              <button type="button" className="iv-showcase-btn" onClick={() => void handleExportPng()}>
                <Download />
                <span>PNG</span>
              </button>
              <button
                type="button"
                className="iv-showcase-btn"
                aria-label={dark ? "浅色模式" : "深色模式"}
                onClick={() => setDark((d) => !d)}
              >
                {dark ? <Sun /> : <Moon />}
              </button>
            </div>
          </header>
        )}

        <main className="iv-showcase-stage">
          <InkDrawingTools>
            <InkBoard
              key={`${slug}:${playNonce}`}
              page={page}
              desk={desk}
              zh
              drawing
            />
          </InkDrawingTools>
          {initial.badge && initial.clean && (
            <div className="iv-showcase-badge">
              <b>{currentEntry.label}</b>
              <span>{currentEntry.styleLabel}</span>
              <code>{currentEntry.styleTag}</code>
            </div>
          )}
          {!initial.clean && (
            <aside className="iv-showcase-prompt" aria-label="复现提示词">
              <div className="iv-showcase-prompt-head">
                <div className="iv-showcase-prompt-title">
                  <Sparkles />
                  <b>{currentEntry.label}</b>
                  <span>{currentEntry.styleLabel}</span>
                </div>
                <button type="button" className="iv-showcase-copy" onClick={handleCopyPrompt}>
                  {copiedPrompt ? <Check /> : <Copy />}
                  <span>{copiedPrompt ? "已复制提示词" : "复制复现提示词"}</span>
                </button>
              </div>
              <p>{currentEntry.prompt}</p>
            </aside>
          )}
        </main>
      </div>
    </InkMaterialContext.Provider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ShowcaseApp />
  </React.StrictMode>
);
