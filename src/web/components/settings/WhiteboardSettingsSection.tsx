import { Check, Gauge, Palette, RotateCcw } from "lucide-react";
import { useState } from "react";
import type { Locale } from "../../i18n.js";
import {
  DEFAULT_INK_MATERIAL,
  readInkSpeed,
  readStoredInkMaterial,
  readTempo,
  storeInkMaterialPreference,
  storeInkSpeedPreference,
  storeTempoPreference,
  type InkMaterial,
  type Tempo
} from "../../preferences.js";
import { InkMaterialContext, useSurface } from "../../voiceSkins/InkMaterials.js";
import { INK_COLOR_MODES, INK_PAPERS, INK_PENS, INK_PRESETS } from "../../voiceSkins/inkMaterialPalette.js";
import { formatInkSpeed, INK_SPEED_PRESETS, MAX_INK_SPEED, MIN_INK_SPEED, tempos } from "../../voiceSkins/inkTempo.js";
import { MenuButton } from "../MenuButton.js";

function MaterialPreviewCanvas({ material, dark, zh }: { material: InkMaterial; dark: boolean; zh: boolean }) {
  return (
    <InkMaterialContext.Provider value={{ material, dark }}>
      <MaterialPreviewSvg material={material} zh={zh} />
    </InkMaterialContext.Provider>
  );
}

function MaterialPreviewSvg({ material, zh }: { material: InkMaterial; zh: boolean }) {
  const { surface } = useSurface(material);
  return (
    <div {...surface} className="ink-sample ink-stock iv-material-preview-box" aria-hidden="true">
      <svg viewBox="0 0 260 90" width="260" height="90">
        <path
          className="pen-blue is-hachure"
          d="M22 26 L36 16 L52 16 L22 40 L22 54 L68 16 L84 16 L26 65 L42 65 L100 16 L116 16 L58 65 L74 65 L126 20 L126 34 L90 65 L106 65 L126 48"
        />
        <path className="pen-ink" d="M21 17 Q74 15 127 17 L126 65 Q73 67 21 65 Z" />
        <text x="40" y="49" fontSize="24" className="pen-ink ink-hand-text" stroke="none" fill="currentColor">
          {zh ? "手绘板书" : "InkVoice"}
        </text>
        <path
          className="pen-red"
          d="M134 41 Q164 35 191 41 M183 35 L192 41 L183 47 M221 15 C195 14 191 67 220 68 C248 69 250 15 217 17"
        />
      </svg>
    </div>
  );
}

export function WhiteboardSettingsSection({
  locale,
  dark,
  onPreferenceChange
}: {
  locale: Locale;
  dark: boolean;
  onPreferenceChange: () => void;
}) {
  const zh = locale === "zh";
  const langIdx = zh ? 0 : 1;
  const [tempo, setTempo] = useState<Tempo>(() => readTempo());
  const [drawSpeed, setDrawSpeed] = useState<number>(() => readInkSpeed());
  const [material, setMaterial] = useState<InkMaterial>(() => readStoredInkMaterial());

  const tempoDescriptions: Record<Tempo, string> = {
    slow: zh ? "慢速舒展运笔，便于边听讲解边跟读板书" : "Unhurried strokes that follow explanations gently",
    natural: zh ? "均衡自然的板书速度（推荐）" : "Balanced handwriting rhythm (recommended)",
    brisk: zh ? "紧凑迅速落笔，更快呈现完整画面" : "Brisk strokes to complete visuals faster"
  };

  const matchedPresetIndex = INK_PRESETS.findIndex((preset) =>
    Object.entries(preset.value).every(([key, value]) => material[key as keyof InkMaterial] === value)
  );

  function updateMaterial(next: InkMaterial) {
    setMaterial(next);
    storeInkMaterialPreference(next);
    onPreferenceChange();
  }

  return (
    <div className="iv-settings-stack">
      <section className="settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading">
            <Gauge size={17} />
            <strong>{zh ? "运笔绘制节奏" : "Drawing Pace"}</strong>
          </div>
        </div>
        <p className="iv-panel-desc">
          {zh
            ? "调整白板逐笔书写动画的节奏，以匹配你的阅读与听讲习惯。"
            : "Control how briskly strokes animate onto the canvas during explanations."}
        </p>
        <div className="iv-choice-grid cols-3" role="radiogroup" aria-label={zh ? "运笔节奏" : "Drawing pace"}>
          {(Object.keys(tempos) as Tempo[]).map((id) => {
            const active = tempo === id;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`iv-choice-card${active ? " active" : ""}`}
                onClick={() => {
                  setTempo(id);
                  storeTempoPreference(id);
                  onPreferenceChange();
                }}
              >
                <div className="iv-choice-card-head">
                  <span className="iv-choice-card-title">{tempos[id][langIdx]}</span>
                  <span className="iv-choice-card-check" aria-hidden="true">
                    {active ? <Check size={11} /> : null}
                  </span>
                </div>
                <p className="iv-choice-card-desc">{tempoDescriptions[id]}</p>
              </button>
            );
          })}
        </div>
        <div className="iv-range-field" style={{ marginTop: 14 }}>
          <div className="iv-range-head">
            <span>{zh ? "绘制速度倍率（白板右下角也可随时微调）" : "Drawing speed multiplier (also adjustable live on the board)"}</span>
            <output>{formatInkSpeed(drawSpeed)}</output>
          </div>
          <input
            type="range"
            min={MIN_INK_SPEED}
            max={MAX_INK_SPEED}
            step={0.1}
            value={drawSpeed}
            aria-label={zh ? "绘制速度倍率" : "Drawing speed multiplier"}
            onChange={(e) => {
              const next = storeInkSpeedPreference(e.target.valueAsNumber);
              setDrawSpeed(next);
              onPreferenceChange();
            }}
          />
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 4 }}>
            {INK_SPEED_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                className={`btn sm ${Math.abs(drawSpeed - preset) < 0.05 ? "primary" : "ghost"}`}
                onClick={() => {
                  const next = storeInkSpeedPreference(preset);
                  setDrawSpeed(next);
                  onPreferenceChange();
                }}
              >
                {formatInkSpeed(preset)}
              </button>
            ))}
          </div>
        </div>
      </section>

      <section className="settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading">
            <Palette size={17} />
            <strong>{zh ? "默认纸笔材质" : "Default Paper & Pen"}</strong>
          </div>
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => updateMaterial(DEFAULT_INK_MATERIAL)}
          >
            <RotateCcw size={13} />
            <span>{zh ? "恢复默认" : "Reset"}</span>
          </button>
        </div>
        <p className="iv-panel-desc">
          {zh
            ? "设置新建白板的默认纸张、笔触与墨色；在白板工具栏中仍可针对单页即时调整。"
            : "Set default paper stock, nib, and ink color for new boards. Individual sheets can still be customized on the canvas."}
        </p>
        <div className="iv-material-grid">
          <MaterialPreviewCanvas material={material} dark={dark} zh={zh} />
          <div className="form-grid two-col">
            <div className="field-block">
              <span>{zh ? "快捷预设" : "Preset"}</span>
              <MenuButton
                className="settings-select-menu"
                label={matchedPresetIndex >= 0 ? INK_PRESETS[matchedPresetIndex].name[langIdx] : (zh ? "自定义" : "Custom")}
                menuLabel={zh ? "快捷预设" : "Preset"}
                selectedValue={String(matchedPresetIndex)}
                options={INK_PRESETS.map((preset, index) => ({
                  value: String(index),
                  label: preset.name[langIdx]
                }))}
                onSelect={(val) => {
                  const preset = INK_PRESETS[Number(val)];
                  if (preset) updateMaterial(preset.value);
                }}
              />
            </div>
            <div className="field-block">
              <span>{zh ? "纸张底纹" : "Paper stock"}</span>
              <MenuButton
                className="settings-select-menu"
                label={INK_PAPERS[material.paper][langIdx]}
                menuLabel={zh ? "纸张底纹" : "Paper stock"}
                selectedValue={material.paper}
                options={Object.entries(INK_PAPERS).map(([value, names]) => ({ value, label: names[langIdx] }))}
                onSelect={(value) => updateMaterial({ ...material, paper: value as InkMaterial["paper"] })}
              />
            </div>
            <div className="field-block">
              <span>{zh ? "笔触质感" : "Pen nib"}</span>
              <MenuButton
                className="settings-select-menu"
                label={INK_PENS[material.pen][langIdx]}
                menuLabel={zh ? "笔触质感" : "Pen nib"}
                selectedValue={material.pen}
                options={Object.entries(INK_PENS).map(([value, names]) => ({ value, label: names[langIdx] }))}
                onSelect={(value) => updateMaterial({ ...material, pen: value as InkMaterial["pen"] })}
              />
            </div>
            <div className="field-block">
              <span>{zh ? "墨水配色" : "Ink palette"}</span>
              <MenuButton
                className="settings-select-menu"
                label={INK_COLOR_MODES[material.color][langIdx]}
                menuLabel={zh ? "墨水配色" : "Ink palette"}
                selectedValue={material.color}
                options={Object.entries(INK_COLOR_MODES).map(([value, names]) => ({ value, label: names[langIdx] }))}
                onSelect={(value) => updateMaterial({ ...material, color: value as InkMaterial["color"] })}
              />
            </div>
            <label className="iv-range-field">
              <div className="iv-range-head">
                <span>{zh ? "笔压粗细" : "Stroke pressure"}</span>
                <output>{material.pressure.toFixed(1)}</output>
              </div>
              <input
                type="range"
                min="0.6"
                max="1.8"
                step="0.1"
                value={material.pressure}
                onChange={(event) => updateMaterial({ ...material, pressure: Number(event.target.value) })}
              />
            </label>
            <label className="iv-range-field">
              <div className="iv-range-head">
                <span>{zh ? "纸面纹理" : "Paper grain"}</span>
                <output>{material.grain}%</output>
              </div>
              <input
                type="range"
                min="0"
                max="100"
                step="1"
                value={material.grain}
                onChange={(event) => updateMaterial({ ...material, grain: Number(event.target.value) })}
              />
            </label>
          </div>
        </div>
      </section>
    </div>
  );
}
