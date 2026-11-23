// 入口：根据窗口参数挂载对应形态的 UI
import { store } from "./core/store";
import "./styles/base.css";

// 前端运行时错误写进日志文件。此前是写到窗口标题——WebView2 里外部读不到，
// 等于没有诊断通道。同一窗口 5 秒内只报一次，防止每个心跳都抛错时刷爆日志
let lastErrorAt = 0;
function reportError(kind: string, detail: string) {
  const now = Date.now();
  if (now - lastErrorAt < 5000) return;
  lastErrorAt = now;
  const winName = new URLSearchParams(location.search).get("win") ?? "?";
  invoke("debug_log", { msg: `jserr ${kind} ${winName}: ${detail.slice(0, 200)}` }).catch(() => {});
}
window.addEventListener("error", (e) =>
  reportError("error", `${e.message} @${e.filename}:${e.lineno}`)
);
window.addEventListener("unhandledrejection", (e) => {
  const r = (e as PromiseRejectionEvent).reason;
  reportError("rejection", String(r?.message ?? r));
});

import { invoke } from "@tauri-apps/api/core";

const win = new URLSearchParams(location.search).get("win") ?? "strip";
invoke("debug_log", { msg: `boot ${win}` }).catch(() => {});

store
  .init()
  .then(async () => {
    await invoke("debug_log", { msg: `init-ok ${win}` }).catch(() => {});
    switch (win) {
      case "strip": {
        const m = await import("./ui/strip");
        m.mountStrip();
        break;
      }
      case "card": {
        const m = await import("./ui/card");
        m.mountCard();
        break;
      }
      case "settings": {
        const m = await import("./ui/settings");
        m.mountSettings();
        break;
      }
    }
    await invoke("debug_log", { msg: `mount-ok ${win}` }).catch(() => {});
  })
  .catch((e) => {
    invoke("debug_log", { msg: `init-fail ${win}: ${String(e).slice(0, 150)}` }).catch(() => {});
  });
