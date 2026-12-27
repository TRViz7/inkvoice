import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App.js";
import "./design-tokens.css";
import "./styles.css";
import "./voiceSkins/ink.css";
import "./settings.css";
import { initThemeSync } from "./preferences.js";

window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  const key = "inkvoice.preload_reload";
  const last = Number(sessionStorage.getItem(key) || "0");
  if (Date.now() - last > 10_000) {
    sessionStorage.setItem(key, String(Date.now()));
    window.location.reload();
  }
});

initThemeSync();

function setupMobileViewportSync() {
  if (typeof window === "undefined" || !window.visualViewport) return;
  const isTouchViewport = () =>
    window.matchMedia("(hover: none) and (pointer: coarse)").matches || window.innerWidth <= 768;

  const vv = window.visualViewport;
  let rafId = 0;
  let settleTimer = 0;
  let lastHeight = -1;
  let lastOffsetTop = -1;

  const sync = () => {
    rafId = 0;
    if (!isTouchViewport()) {
      if (lastHeight !== -1 || lastOffsetTop !== -1) {
        lastHeight = -1;
        lastOffsetTop = -1;
        document.documentElement.style.removeProperty("--app-height");
        document.documentElement.style.removeProperty("--app-offset-top");
      }
      return;
    }
    // Preserve intentional pinch-zoom without fighting the user's scale/pan.
    if (vv.scale > 1.02) return;

    const nextHeight = Math.round(vv.height);
    if (nextHeight > 0 && nextHeight !== lastHeight) {
      lastHeight = nextHeight;
      document.documentElement.style.setProperty("--app-height", `${nextHeight}px`);
    }
    const nextOffsetTop = Math.max(0, Math.round(vv.offsetTop));
    if (nextOffsetTop !== lastOffsetTop) {
      lastOffsetTop = nextOffsetTop;
      document.documentElement.style.setProperty("--app-offset-top", `${nextOffsetTop}px`);
    }
  };

  const scheduleSync = () => {
    if (!rafId) rafId = window.requestAnimationFrame(sync);
  };

  const scheduleSettle = () => {
    scheduleSync();
    if (settleTimer) window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      settleTimer = 0;
      if (isTouchViewport() && vv.scale <= 1.02 && (window.scrollY > 0 || vv.offsetTop > 0)) {
        window.scrollTo(0, 0);
      }
      scheduleSync();
    }, 280);
  };

  sync();
  vv.addEventListener("resize", scheduleSync);
  vv.addEventListener("scroll", scheduleSync);
  window.addEventListener("orientationchange", scheduleSettle);
  window.addEventListener("focusout", scheduleSettle);
}

setupMobileViewportSync();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

