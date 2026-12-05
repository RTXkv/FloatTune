// 悬浮歌词条：歌名/歌手 + 当前歌词(+译文) + 上一首/播放暂停/下一首 + 底部细进度条
import "../styles/strip.css";
import { store } from "../core/store";
import { PositionClock, fmtTime } from "../core/clock";
import { createLyricSession, type LoadedLyrics } from "../core/lyrics";
import {
  currentLineIndex,
  shouldShowTrans,
  type KaraokeLine,
  type LyricLang,
  type LyricLine,
} from "../core/lyricparse";
import { renderKaraoke, currentKaraokeIndex } from "../core/karaoke";
import { marquee, restartLyricScroll, stopLyricScroll, marqueeSetPlaying } from "./marquee";
import { createSubLine } from "./subline";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

const KAOMOJI = [
  "(´･ω･`)",
  "ヾ(≧▽≦*)o",
  "(๑•̀ㅂ•́)و✧",
  "(＾▽＾)",
  "(*´▽`*)",
  "(￣▽￣)～■",
  "(・ω・)ノ",
  "(◕‿◕)",
];

const ICONS = {
  prev: `<svg viewBox="0 0 24 24"><path d="M6 5h2.4v14H6zM20 5v14l-10-7z"/></svg>`,
  next: `<svg viewBox="0 0 24 24"><path d="M15.6 5H18v14h-2.4zM4 5v14l10-7z"/></svg>`,
  play: `<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>`,
  pause: `<svg viewBox="0 0 24 24"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>`,
  gear: `<svg viewBox="0 0 24 24"><path d="M19.4 13c.04-.32.06-.65.06-1s-.02-.68-.06-1l2.1-1.65a.5.5 0 0 0 .12-.64l-2-3.46a.5.5 0 0 0-.61-.22l-2.49 1a7.3 7.3 0 0 0-1.73-1L14.4 2.4a.5.5 0 0 0-.5-.4h-4a.5.5 0 0 0-.5.42l-.37 2.65c-.63.26-1.2.6-1.74 1l-2.48-1a.5.5 0 0 0-.61.22l-2 3.46a.5.5 0 0 0 .12.64L4.43 11a8.16 8.16 0 0 0 0 2l-2.1 1.65a.5.5 0 0 0-.12.64l2 3.46c.14.24.42.34.61.22l2.49-1c.54.4 1.11.74 1.73 1l.37 2.62c.05.24.26.41.5.41h4c.25 0 .46-.18.5-.42l.37-2.65a7.3 7.3 0 0 0 1.73-1l2.49 1c.23.09.5 0 .61-.22l2-3.46a.5.5 0 0 0-.12-.64L19.4 13zM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7z"/></svg>`,
};

/** 日志心跳间隔（tick 数）：100 × 100ms = 10 秒一条 */
const HEARTBEAT_EVERY = 100;

export function mountStrip() {
  const app = document.getElementById("app")!;
  app.innerHTML = `
    <div class="strip-glass">
      <div class="cover no-cover" id="strip-cover">♪</div>
      <div class="meta">
        <div class="title">FloatTune</div>
        <div class="artist">等待网易云音乐…</div>
      </div>
      <div class="ctrl">
        <button class="cbtn" id="btn-prev" title="上一首">${ICONS.prev}</button>
        <button class="cbtn" id="btn-play" title="播放/暂停">${ICONS.play}</button>
        <button class="cbtn" id="btn-next" title="下一首">${ICONS.next}</button>
      </div>
      <div class="lyric"><div class="lyric-line">♪</div></div>
      <button class="cbtn small" id="btn-settings" title="设置">${ICONS.gear}</button>
      <div class="progress"><div class="progress-fill"></div></div>
      <div class="rs rs-e"></div>
      <div class="rs rs-s"></div>
      <div class="rs rs-se"></div>
    </div>
  `;

  // 边缘拖拽调整窗口大小
  const cw = getCurrentWindow();
  const bindResize = (sel: string, dir: string) => {
    app.querySelector(sel)!.addEventListener("mousedown", (e) => {
      e.preventDefault();
      void cw.startResizeDragging(dir as never);
    });
  };
  bindResize(".rs-e", "East");
  bindResize(".rs-s", "South");
  bindResize(".rs-se", "SouthEast");

  const coverEl = app.querySelector(".cover") as HTMLDivElement;
  const titleEl = app.querySelector(".title") as HTMLDivElement;
  const artistEl = app.querySelector(".artist") as HTMLDivElement;
  const lyricBox = app.querySelector(".lyric") as HTMLDivElement;
  const playBtn = app.querySelector("#btn-play") as HTMLButtonElement;
  const fillEl = app.querySelector(".progress-fill") as HTMLDivElement;

  // 只有封面可以拖动窗口；功能键+缩放手柄可点击；其余全部穿透
  (app.querySelector("#strip-cover") as HTMLElement).addEventListener("mousedown", (e: MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    void invoke("begin_drag").catch(() => {});
  });

  // 滚轮微调歌词偏移：上滚提前 0.5s，下滚延后 0.5s
  const bindNudgeWheel = (el: HTMLElement | null) => {
    if (!el) return;
    el.addEventListener("wheel", (e) => {
      e.preventDefault();
      clock.calibrate(clock.nowMs() + (e.deltaY < 0 ? 500 : -500));
    }, { passive: false });
  };
  bindNudgeWheel(app.querySelector(".cover"));
  bindNudgeWheel(app.querySelector(".ctrl"));

  function reportRegions() {
    const dpr = window.devicePixelRatio || 1;
    const rects: Array<[number, number, number, number, number]> = [];
    const picks: Array<[string, number]> = [
      ["#strip-cover", 1],
      [".ctrl", 0],
      ["#btn-settings", 0],
      [".rs-e", 0],
      [".rs-s", 0],
      [".rs-se", 0],
    ];
    for (const [sel, kind] of picks) {
      const el = app.querySelector(sel) as HTMLElement | null;
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        rects.push([r.left * dpr, r.top * dpr, r.width * dpr, r.height * dpr, kind]);
      }
    }
    void invoke("update_strip_regions", { window: "strip", rects }).catch(() => {});
  }
  new ResizeObserver(() => reportRegions()).observe(app);

  const clock = new PositionClock();
  // 歌词微调（设置窗口广播）
  void listen<number>("lyric-nudge", (e) => clock.calibrate(clock.nowMs() + e.payload));
  // InfLink 提供真实进度 → 直接校准时钟（歌词与卡拉OK绝对同步）
  // InfLink 真实进度：记录用于暂停回吸；播放中仅在"大跳变"（拖进度/换歌）
  // 时校准时钟——每秒常态校准会与时钟互相拖拽导致 1/16 速度爬行
  let lastRealPos = -1;
  let lastRealApplied = -1;
  void listen<[number, number]>("smtc:timeline", (e) => {
    lastRealPos = e.payload[0];
    const drift = Math.abs(clock.nowMs() - lastRealPos);
    if (drift > 3000) {
      clock.calibrate(lastRealPos);
    }
  });
  // 暂停/播放 → 渐隐/渐显（Rust 决策，前端只做动画）
  void listen<boolean>("vis", (e) => {
    const el = document.getElementById("app");
    // 两段式隐藏的前半段：淡出到 0.004（Rust 在 480ms 后 hide 窗口；恢复时淡回）。
    // 实测低 alpha 不锁存——之前的锁存结论是 toggle 丢包导致的误判。
    if (el) el.style.opacity = e.payload ? "" : "0.004";
    if (e.payload) setTimeout(() => reportRegions(), 120);
  });

  // ---------- 歌词 ----------
  const session = createLyricSession();
  let lyricLines: LyricLine[] = [];
  let karLines: KaraokeLine[] = [];
  let scrollLines: Array<{
    start: number;
    end: number;
    text: string;
    karLine: KaraokeLine | null;
  }> = [];
  let transAtLrc: (ms: number) => string = () => "";
  let transAtKar: (ms: number) => string = () => "";
  let hasTrans = false;
  let lyricLang: LyricLang = "en";
  /** 歌词内容版本：切歌 +1，同首歌的歌词被替换（按精确 ID 升级）也 +1 */
  let lyricVer = 0;
  let apiDuration = 0;
  let apiCover = "";
  let lastLyricIdx = -2;
  let lastTransMode = "";
  let lastIcon = "";
  let idleMark = "(´･ω･`)";
  let lastPlaying: boolean | null = null;
  let lastMk = "";
  /** 译文副行：主句下方的小字；条形高度不够时自动不显示 */
  const sub = createSubLine(lyricBox, "lyric-trans");

  // ---------- 渲染 ----------
  function render() {
    const t = store.track;
    const s = store.settings;
    if (!t || !s) return;

    clock.syncTrack(t.title);
    const playing = t.status === "playing";
    clock.setPlaying(playing);

    const cov = apiCover || t.cover_b64 || "";
    if (coverEl.dataset.src !== cov) {
      coverEl.dataset.src = cov;
      // 封面交叉淡入：旧图快速淡出、换图后淡回（160ms），替代生硬瞬切
      coverEl.style.opacity = "0";
      window.setTimeout(() => {
        if (coverEl.dataset.src !== cov) return; // 期间又切了封面
        if (cov) {
          coverEl.style.backgroundImage = `url("${cov}")`;
          coverEl.classList.remove("no-cover");
          coverEl.textContent = "";
        } else {
          coverEl.style.backgroundImage = "";
          coverEl.classList.add("no-cover");
          coverEl.textContent = "♪";
        }
        coverEl.style.opacity = "";
      }, 160);
    }

    const title = t.title || "未在播放";
    if (titleEl.textContent !== title) titleEl.textContent = title;
    if (artistEl.textContent !== t.artist) artistEl.textContent = t.artist;
    // 只在图标真的变了时才重写（此前每次状态更新都重写一遍 innerHTML）
    const icon = playing ? ICONS.pause : ICONS.play;
    if (icon !== lastIcon) {
      lastIcon = icon;
      playBtn.innerHTML = icon;
    }

    // 暂停态：封面变灰、长句滚动冻结（样式表依赖 body.paused）
    document.body.classList.toggle("paused", !playing);
    if (playing !== lastPlaying) {
      lastPlaying = playing;
      marqueeSetPlaying(playing);
    }
    // 译文开关变了：当前句的副行需要重算
    if (s.lyric_trans !== lastTransMode) {
      lastTransMode = s.lyric_trans;
      lastLyricIdx = -2;
    }
    applyIdleSettings();
  }

  /**
   * 让歌词容器的结构跟随样式：
   * - 多行渐隐：上一句 / 当前句 / 下一句
   * - 其他：一行（歌词滚动样式会在心跳里把它换成单条横条）
   *
   * 此前只在"多行 ↔ 当前一句"之间转换，从多行切到逐字、或从滚动切回来时
   * 结构不换，歌词会一直空白到重启。
   */
  function applyStyle(style: string) {
    lyricBox.dataset.style = style;
    lyricBox.style.display = style === "off" ? "none" : "";
    if (style === "multi") {
      if (!lyricBox.classList.contains("multi")) {
        lyricBox.classList.add("multi");
        lyricBox.innerHTML = `<div class="l-prev"></div><div class="l-cur"></div><div class="l-next"></div>`;
        lastLyricIdx = -2;
      }
      return;
    }
    lyricBox.classList.remove("multi");
    if (style !== "scroll" && !lyricBox.querySelector(".lyric-line")) {
      lyricBox.innerHTML = `<div class="lyric-line">♪</div>`;
      lastLyricIdx = -2;
    }
  }

  function applyIdleSettings() {
    const s = store.settings!;
    app.style.setProperty("--active-op", String(s.active_opacity));
    app.style.setProperty("--idle-op", String(s.idle_opacity));
    app.style.setProperty("--lyric-size", `${s.lyric_font_size}px`);
  }

  /** 切到新歌：清空上一首的歌词显示 */
  function resetLyrics() {
    lyricLines = [];
    karLines = [];
    scrollLines = [];
    transAtLrc = () => "";
    transAtKar = () => "";
    hasTrans = false;
    lyricLang = "en";
    lyricVer += 1;
    apiDuration = 0;
    apiCover = "";
    lastLyricIdx = -2;
    lastMk = "";
    idleMark = KAOMOJI[Math.floor(Math.random() * KAOMOJI.length)];
    sub.clear();
    setLyricText(idleMark);
    render();
  }

  /** 歌词数据就绪（或被更准确的结果替换） */
  function applyLyrics(l: LoadedLyrics) {
    lyricLines = l.lines;
    karLines = l.kar;
    transAtLrc = l.transAtLrc;
    transAtKar = l.transAtKar;
    hasTrans = l.hasTrans;
    lyricLang = l.lang;
    lyricVer += 1;
    buildScroll();
    if (l.durationMs > 0 && !store.track?.timeline_valid) apiDuration = l.durationMs;
    if (l.coverB64) apiCover = l.coverB64;
    lastLyricIdx = -2;
    lastMk = "";
    // 内容可能变短：清掉旧行的滚动残留，下一次心跳重新判断
    const line = lyricBox.querySelector<HTMLElement>(".lyric-line");
    if (line) stopLyricScroll(line);
    sub.clear();
    render();
  }

  function ensureLyrics() {
    const t = store.track;
    const s = store.settings;
    if (!t || !s) return;
    session.ensure(t, s.lyric_style !== "off", { onReset: resetLyrics, onLoaded: applyLyrics });
  }

  /** 一行结构下写入当前句（多行样式由 highlight 维护） */
  function setLyricText(text: string, durMs = 8000, trans = "") {
    const line = lyricBox.querySelector(".lyric-line") as HTMLElement | null;
    if (!line) return;
    // 仅当逐字数据存在（卡拉OK分支会接管）才跳过；无逐字的歌走这里正常显示
    if (store.settings?.lyric_style === "karaoke" && karLines.length > 0) return;
    if (line.textContent !== text) {
      line.classList.remove("swap");
      void line.offsetWidth;
      line.classList.add("swap");
      line.textContent = text;
    }
    restartLyricScroll(line, durMs);
    sub.set(trans, durMs, line);
  }

  function buildScroll() {
    if (karLines.length > 0) {
      scrollLines = karLines.map((l, i) => ({
        start: l.start,
        end: i + 1 < karLines.length ? karLines[i + 1].start : l.start + l.dur,
        text: l.words.map((w) => w.text).join(""),
        karLine: l,
      }));
    } else {
      scrollLines = lyricLines.map((l, i) => ({
        start: l.time,
        end: i + 1 < lyricLines.length ? lyricLines[i + 1].time : l.time + 8000,
        text: l.text,
        karLine: null,
      }));
    }
  }

  // 滚动歌词（条形）：单行横条，逐字歌点亮，无逐字按句时长匀速滚动
  function highlightScroll(pos: number, showTrans: boolean) {
    if (karLines.length === 0 && lyricLines.length === 0) {
      if (lyricBox.querySelector(".lstrip")) {
        lyricBox.innerHTML = '<div class="lyric-line">♪</div>';
      }
      const line = lyricBox.querySelector(".lyric-line") as HTMLElement | null;
      if (line && line.textContent !== idleMark) marquee(line, idleMark);
      sub.clear();
      return;
    }
    let idx = -1;
    for (let i = scrollLines.length - 1; i >= 0; i--) {
      if (scrollLines[i].start <= pos) {
        idx = i;
        break;
      }
    }
    if (idx < 0) idx = 0;
    const cur = scrollLines[idx];
    if (!cur) return;
    const stripKey = `${lyricVer}|${idx}`;
    let strip = lyricBox.querySelector(".lstrip") as HTMLElement | null;
    if (!strip || strip.dataset.key !== stripKey) {
      lyricBox.innerHTML = '<div class="lstrip"></div>';
      strip = lyricBox.querySelector(".lstrip") as HTMLElement;
      strip.dataset.key = stripKey;
      if (cur.karLine) {
        for (const w of cur.karLine.words) {
          const span = document.createElement("span");
          span.className = "kw";
          span.textContent = w.text;
          strip.appendChild(span);
        }
      } else {
        strip.textContent = cur.text;
      }
    }
    // 长句单向整行滚动（与卡片同款）：行重建时启动，句内 65% 完成
    if (lastMk !== stripKey) {
      lastMk = stripKey;
      restartLyricScroll(strip, cur.end - cur.start);
    }
    sub.set(
      showTrans ? (cur.karLine ? transAtKar(cur.start) : transAtLrc(cur.start)) : "",
      cur.end - cur.start,
      strip
    );
    // 逐字进度点亮（值不变不写，减少高频样式重算）
    if (cur.karLine) {
      const spans = strip.children;
      const t = Math.max(cur.start, Math.min(pos, cur.end));
      cur.karLine.words.forEach((wd, i) => {
        const sp = spans[i] as HTMLElement | undefined;
        if (!sp) return;
        const pr = Math.max(0, Math.min(1, (t - wd.start) / wd.dur)).toFixed(3);
        if (sp.style.getPropertyValue("--p") !== pr) {
          sp.style.setProperty("--p", pr);
        }
      });
    }
  }

  function highlight(pos: number) {
    const s = store.settings;
    if (!s) return;
    applyStyle(s.lyric_style);
    if (s.lyric_style === "off") return;
    const showTrans = hasTrans && shouldShowTrans(s.lyric_trans, lyricLang);
    if (s.lyric_style === "scroll") {
      highlightScroll(pos, showTrans);
      return;
    }
    if (s.lyric_style === "karaoke" && karLines.length > 0) {
      // 逐字点亮（每次心跳都更新点亮进度）
      const lineEl = lyricBox.querySelector(".lyric-line") as HTMLElement | null;
      if (!lineEl) return;
      const idx = currentKaraokeIndex(karLines, pos);
      // 前奏提前显示第一句（未唱部分不点亮），不用颜文字
      const line = idx >= 0 ? karLines[idx] : karLines[0] ?? null;
      renderKaraoke(lineEl, line, pos, idleMark);
      // 长句单向整行滚动：句内 65% 完成滑动，尾部停留可读
      const mk = line ? `${lyricVer}|${line.start}` : "";
      if (lastMk !== mk) {
        lastMk = mk;
        restartLyricScroll(lineEl, line ? line.dur : 8000);
      }
      sub.set(line && showTrans ? transAtKar(line.start) : "", line ? line.dur : 8000, lineEl);
      return;
    }
    if (lyricLines.length === 0) {
      // 纯音乐：多行样式由本分支维护（setLyricText 只管一行结构），
      // 必须在这里清成颜文字，否则 l-cur 永远停在上一首的歌词
      if (lyricBox.classList.contains("multi")) {
        const prev = lyricBox.querySelector(".l-prev") as HTMLElement | null;
        const cur = lyricBox.querySelector(".l-cur") as HTMLElement | null;
        const next = lyricBox.querySelector(".l-next") as HTMLElement | null;
        if (cur && cur.textContent !== idleMark) {
          cur.textContent = idleMark;
          if (prev) prev.textContent = "";
          if (next) next.textContent = "";
        }
        sub.clear();
      }
      return;
    }
    const idx = currentLineIndex(lyricLines, pos);
    if (idx === lastLyricIdx) return;
    lastLyricIdx = idx;
    const text = idx >= 0 ? lyricLines[idx].text : idleMark;
    const durMs =
      idx >= 0 && idx + 1 < lyricLines.length
        ? Math.max(2000, lyricLines[idx + 1].time - lyricLines[idx].time)
        : 8000;
    const trans = idx >= 0 && showTrans ? transAtLrc(lyricLines[idx].time) : "";
    if (lyricBox.classList.contains("multi")) {
      const prev = lyricBox.querySelector(".l-prev") as HTMLElement | null;
      const cur = lyricBox.querySelector(".l-cur") as HTMLElement | null;
      const next = lyricBox.querySelector(".l-next") as HTMLElement | null;
      if (!cur) return;
      cur.textContent = text;
      if (prev) prev.textContent = idx > 0 ? lyricLines[idx - 1].text : "";
      if (next) next.textContent = idx >= 0 && idx + 1 < lyricLines.length ? lyricLines[idx + 1].text : "";
      // 多行本来就三行，再加译文多半放不下：放不下就自动不显示
      sub.set(trans, durMs, "content");
    } else {
      setLyricText(text, durMs, trans);
    }
  }

  // ---------- 控制按钮 ----------
  app.querySelector("#btn-prev")!.addEventListener("click", () => store.media("prev"));
  app.querySelector("#btn-next")!.addEventListener("click", () => store.media("next"));
  playBtn.addEventListener("click", () => store.media("playpause"));
  app.querySelector("#btn-settings")!.addEventListener("click", () => {
    invoke("show_settings_window").catch(() => {});
  });

  // ---------- 闲置变淡 ----------
  let idleTimer = 0;
  function wake() {
    document.body.classList.remove("idle");
    window.clearTimeout(idleTimer);
    const s = store.settings;
    if (s?.idle_dim) {
      idleTimer = window.setTimeout(
        () => document.body.classList.add("idle"),
        Math.max(1, s.idle_seconds) * 1000
      );
    }
  }
  window.addEventListener("mousemove", wake);
  window.addEventListener("mousedown", wake);
  wake();

  // ---------- 进度/歌词心跳 ----------
  let tick = 0;
  setInterval(() => {
    const t = store.track;
    if (!t) return;
    tick += 1;
    // 暂停时把进度回吸到最后一个真实位置（InfLink 停止推送前的那一下）；
    // timeline 已失效（InfLink 掉线）时不回吸，防止吸到残留位置
    if (t.status !== "playing" && t.timeline_valid && lastRealPos >= 0 && lastRealApplied !== lastRealPos) {
      clock.calibrate(lastRealPos);
      lastRealApplied = lastRealPos;
    }
    const dur = t.timeline_valid && t.duration_ms > 0 ? t.duration_ms : apiDuration;
    const pos = clock.nowMs();
    fillEl.classList.toggle("empty", dur <= 0);
    if (dur > 0) {
      fillEl.style.width = `${Math.min(100, Math.max(0, (pos / dur) * 100))}%`;
    } else {
      fillEl.style.width = "0%";
    }
    playBtn.title = dur > 0 ? `${fmtTime(pos)} / ${fmtTime(dur)}` : fmtTime(pos);
    highlight(pos);
    if (tick % HEARTBEAT_EVERY === 0) {
      invoke("debug_log", {
        msg: `stripst st=${t.status} style=${store.settings?.lyric_style} ll=${lyricLines.length} kl=${karLines.length} lang=${lyricLang} op="${app.style.opacity || "-"}" ghost=${document.body.classList.contains("ghost")}`,
      }).catch(() => {});
      // 每 30s 与 Rust 快照对账一次：事件丢失造成的状态失联自愈（见 store.resyncStatus）
      if (tick % (HEARTBEAT_EVERY * 3) === 0) void store.resyncStatus();
    }
  }, 100);

  store.subscribe(() => {
    render();
    ensureLyrics();
  });
  render();
  ensureLyrics();
  wake();
}
