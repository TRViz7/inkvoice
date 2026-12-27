import { Check, Globe, Keyboard, Monitor, Moon, Palette, Sun } from "lucide-react";
import type { Locale } from "../../i18n.js";
import {
  applyThemePreference,
  setLocalePreference,
  type ThemeMode
} from "../../preferences.js";

export function GeneralSettingsSection({
  locale,
  themeMode,
  onPreferenceChange
}: {
  locale: Locale;
  themeMode: ThemeMode;
  onPreferenceChange: () => void;
}) {
  const zh = locale === "zh";

  const themeOptions: Array<{ value: ThemeMode; label: string; desc: string; icon: typeof Sun }> = [
    {
      value: "light",
      label: zh ? "浅色纸面" : "Light",
      desc: zh ? "清爽明亮的纸白界面与高对比墨色" : "Bright paper canvas with crisp ink contrast",
      icon: Sun
    },
    {
      value: "dark",
      label: zh ? "深色夜间" : "Dark",
      desc: zh ? "低眩光暗色工作台与自适应板书配色" : "Low-glare dark studio with adaptive ink palette",
      icon: Moon
    },
    {
      value: "system",
      label: zh ? "跟随系统" : "System",
      desc: zh ? "自动匹配操作系统的浅色或深色外观" : "Automatically match your OS appearance",
      icon: Monitor
    }
  ];

  const languageOptions: Array<{ value: Locale; title: string; subtitle: string }> = [
    {
      value: "zh",
      title: "简体中文",
      subtitle: "界面导航、设置项与白板工具提示使用简体中文"
    },
    {
      value: "en",
      title: "English",
      subtitle: "Use English for interface labels, settings, and canvas controls"
    }
  ];

  const shortcuts: Array<{ label: string; keys: string[] }> = [
    { label: zh ? "按住说话（按住模式）" : "Push to talk (Hold mode)", keys: ["Space"] },
    { label: zh ? "撤销 / 重做白板修改" : "Undo / Redo canvas edits", keys: ["Ctrl/⌘", "Z"] },
    { label: zh ? "关闭弹层或退出专注视图" : "Close overlay or exit focus", keys: ["Esc"] },
    { label: zh ? "缩放画布视角" : "Zoom canvas", keys: ["Ctrl/⌘", "Wheel"] }
  ];

  return (
    <div className="iv-settings-stack">
      <section className="settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading">
            <Palette size={17} />
            <strong>{zh ? "外观主题" : "Appearance"}</strong>
          </div>
        </div>
        <p className="iv-panel-desc">
          {zh
            ? "切换应用与白板的整体明暗主题；白板纸张与墨色会自动适配当前主题。"
            : "Choose how InkVoice looks. Whiteboard paper and ink strokes automatically adapt to the active theme."}
        </p>
        <div className="iv-choice-grid cols-3" role="radiogroup" aria-label={zh ? "外观主题" : "Appearance"}>
          {themeOptions.map((option) => {
            const active = themeMode === option.value;
            const Icon = option.icon;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={active}
                className={`iv-choice-card${active ? " active" : ""}`}
                onClick={() => {
                  applyThemePreference(option.value);
                  onPreferenceChange();
                }}
              >
                <div className={`iv-theme-preview is-${option.value}`} aria-hidden="true">
                  <div className="iv-theme-preview-bar">
                    <i />
                    <i />
                    <i />
                  </div>
                  <div className="iv-theme-preview-lines">
                    <span />
                    <span />
                  </div>
                </div>
                <div className="iv-choice-card-head">
                  <span className="iv-choice-card-title">
                    <Icon size={14} />
                    <span>{option.label}</span>
                  </span>
                  <span className="iv-choice-card-check" aria-hidden="true">
                    {active ? <Check size={11} /> : null}
                  </span>
                </div>
                <p className="iv-choice-card-desc">{option.desc}</p>
              </button>
            );
          })}
        </div>
      </section>

      <section className="settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading">
            <Globe size={17} />
            <strong>{zh ? "界面语言" : "Interface Language"}</strong>
          </div>
        </div>
        <p className="iv-panel-desc">
          {zh
            ? "即时切换前端界面与白板工具提示语言。"
            : "Switch interface and whiteboard control language immediately."}
        </p>
        <div className="iv-choice-grid cols-2" role="radiogroup" aria-label={zh ? "界面语言" : "Interface Language"}>
          {languageOptions.map((option) => {
            const active = locale === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={active}
                className={`iv-choice-card${active ? " active" : ""}`}
                onClick={() => {
                  setLocalePreference(option.value);
                  onPreferenceChange();
                }}
              >
                <div className="iv-choice-card-head">
                  <span className="iv-choice-card-title">{option.title}</span>
                  <span className="iv-choice-card-check" aria-hidden="true">
                    {active ? <Check size={11} /> : null}
                  </span>
                </div>
                <p className="iv-choice-card-desc">{option.subtitle}</p>
              </button>
            );
          })}
        </div>
      </section>

      <section className="settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading">
            <Keyboard size={17} />
            <strong>{zh ? "常用快捷键" : "Keyboard Shortcuts"}</strong>
          </div>
        </div>
        <div className="iv-shortcut-grid">
          {shortcuts.map((item) => (
            <div key={item.label} className="iv-shortcut-item">
              <span>{item.label}</span>
              <span className="iv-shortcut-keys">
                {item.keys.map((key) => (
                  <kbd key={key} className="kbd">{key}</kbd>
                ))}
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
