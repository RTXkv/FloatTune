// 角落毛玻璃卡片：封面(动态取色) + 歌名/歌手 + 歌词(+译文) + 进度 + 控制
import "../styles/card.css";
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
import { restartLyricScroll, stopLyricScroll, marqueeSetPlaying } from "./marquee";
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

/** 从封面 data URL 提取主色调（简单量化平均） */
function extractAccent(dataUrl: string): Promise<[number, number, number]> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = 16;
      c.height = 16;
      const ctx = c.getContext("2d");
      if (!ctx) return resolve([64, 58, 88]);
      ctx.drawImage(img, 0, 0, 16, 16);
      const data = ctx.getImageData(0, 0, 16, 16).data;
      let r = 0,
        g = 0,
        b = 0,
        n = 0;
      for (let i = 0; i < data.length; i += 4) {
        r += data[i];
        g += data[i + 1];
        b += data[i + 2];
        n++;
      }
      resolve([Math.round(r / n), Math.round(g / n), Math.round(b / n)]);
    };
    img.onerror = () => resolve([64, 58, 88]);
    img.src = dataUrl;
  });
}

/** 日志心跳间隔（tick 数）：100 × 100ms = 10 秒一条。此前卡片窗口漏了 tick++，
 *  实际每 100ms 写一条日志，十几分钟就把日志文件刷满轮转掉 */
const HEARTBEAT_EVERY = 100;

export function mountCard() {
  const app = document.getElementById("app")!;
  app.innerHTML = `
    <div class="card">
      <div class="card-head dz">
        <div class="cover-sm no-cover" id="cover-sm">♪</div>
        <div class="card-meta">
          <div class="title">FloatTune</div>
          <div class="artist">等待网易云音乐…</div>
        </div>
      </div>
      <div class="card-lyric dz"><div class="line cur">♪</div><div class="line nxt"></div></div>
      <div class="card-progress dz">
        <div class="bar"><div class="fill"></div></div>
        <div class="time">0:00 / --:--</div>
      </div>
      <div class="card-ctrl">
        <button class="cbtn" id="c-prev">${ICONS.prev}</button>
        <button class="cbtn big" id="c-play">${ICONS.play}</button>
        <button class="cbtn" id="c-next">${ICONS.next}</button>
        <button class="cbtn small" id="c-settings" title="设置">${ICONS.gear}</button>
      </div>
      <div class="rs rs-e"></div>
      <div class="rs rs-s"></div>
      <div class="rs rs-se"></div>
    </div>
  `;

  // 小封面拖动窗口；其他分区穿透（同极简浮窗）
  (app.querySelector("#cover-sm") as HTMLElement).addEventListener("mousedown", (e: MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    void invoke("begin_drag").catch(() => {});
  });

  // 滚轮微调歌词偏移
  const bindNudgeWheel = (el: HTMLElement | null) => {
    if (!el) return;
    el.addEventListener("wheel", (e) => {
      e.preventDefault();
      clock.calibrate(clock.nowMs() + (e.deltaY < 0 ? 500 : -500));
    }, { passive: false });
  };
  bindNudgeWheel(app.querySelector("#cover-sm"));
  bindNudgeWheel(app.querySelector(".card-ctrl"));

  function reportRegions() {
    const dpr = window.devicePixelRatio || 1;
    const rects: Array<[number, number, number, number, number]> = [];
    const picks: Array<[string, number]> = [
      ["#cover-sm", 1],
      [".card-ctrl", 0],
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
    void invoke("update_strip_regions", { window: "card", rects }).catch(() => {});
  }
  new ResizeObserver(() => reportRegions()).observe(app);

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

  const cardEl = app.querySelector(".card") as HTMLDivElement;
  const coverSm = app.querySelector("#cover-sm") as HTMLDivElement;
  const titleEl = app.querySelector(".title") as HTMLDivElement;
  const artistEl = app.querySelector(".artist") as HTMLDivElement;
  const lyricBox = app.querySelector(".card-lyric") as HTMLDivElement;
  let lineCur = app.querySelector(".line.cur") as HTMLDivElement;
  let lineNxt = app.querySelector(".line.nxt") as HTMLDivElement;
  const fillEl = app.querySelector(".fill") as HTMLDivElement;
  const timeEl = app.querySelector(".time") as HTMLDivElement;
  const playBtn = app.querySelector("#c-play") as HTMLButtonElement;

  // 自绘拖动：跟随鼠标移动窗口（不触发系统 Snap 分屏提示）
  app.querySelectorAll<HTMLElement>(".dz").forEach((el) => {
    el.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
      e.preventDefault();
      void invoke("begin_drag").catch(() => {});
    });
  });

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
  /** 按整句/逐字行首时间查译文；没有译文时恒为空串 */
  let transAtLrc: (ms: number) => string = () => "";
  let transAtKar: (ms: number) => string = () => "";
  let hasTrans = false;
  let lyricLang: LyricLang = "en";
  /** 歌词内容版本：切歌 +1，同首歌的歌词被替换（按精确 ID 升级）也 +1 */
  let lyricVer = 0;
  let lastMk = "";
  let apiDuration = 0;
  let apiCover = "";
  let lastLyricIdx = -2;
  let lastCover = "";
  let lastTransMode = "";
  let lastIcon = "";
  let idleMark = "(´･ω･`)";
  let lastPlaying: boolean | null = null;
  /** 译文副行：有译文时顶替"下一句"预览，不增加卡片高度 */
  const sub = createSubLine(lyricBox, "line trans");

  function render() {
    const t = store.track;
    const s = store.settings;
    if (!t || !s) return;

    clock.syncTrack(t.title);
    const playing = t.status === "playing";
    clock.setPlaying(playing);
    // 暂停态：封面变灰、长句滚动冻结（样式表依赖 body.paused）
    document.body.classList.toggle("paused", !playing);

    const cov = apiCover || t.cover_b64 || "";
    if (cov && cov !== lastCover) {
      lastCover = cov;
      // 封面交叉淡入：旧图快速淡出、换图后淡回（160ms），替代生硬瞬切
      coverSm.style.opacity = "0";
      window.setTimeout(() => {
        if (lastCover !== cov) return; // 期间又切了封面，交给下一次淡入
        coverSm.style.backgroundImage = `url("${cov}")`;
        coverSm.classList.remove("no-cover");
        coverSm.textContent = "";
        coverSm.style.opacity = "";
      }, 160);
      void extractAccent(cov).then(([r, g, b]) => {
        // 取色是异步的：期间封面可能又换了，别把旧封面的颜色写上去
        if (lastCover !== cov) return;
        // 提亮一档给进度条渐变用（纯 accent 偏暗时看不清）
        const lift = (c: number) => Math.round(c + (255 - c) * 0.45);
        cardEl.style.setProperty("--accent", `rgb(${r},${g},${b})`);
        cardEl.style.setProperty("--accent-soft", `rgba(${r},${g},${b},0.35)`);
        cardEl.style.setProperty(
          "--accent-bright",
          `rgb(${lift(r)},${lift(g)},${lift(b)})`
        );
      });
    } else if (!cov && lastCover) {
      lastCover = "";
      coverSm.style.opacity = "0";
      window.setTimeout(() => {
        if (lastCover) return; // 期间又来了新封面
        coverSm.style.backgroundImage = "";
        coverSm.classList.add("no-cover");
        coverSm.textContent = "♪";
        coverSm.style.opacity = "";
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
    if (playing !== lastPlaying) {
      lastPlaying = playing;
      marqueeSetPlaying(playing);
    }
    lineCur.style.fontSize = `${s.lyric_font_size}px`;
    lineNxt.style.fontSize = `${Math.max(11, s.lyric_font_size - 2)}px`;
    // 译文开关变了：当前句的副行需要重算
    if (s.lyric_trans !== lastTransMode) {
      lastTransMode = s.lyric_trans;
      lastLyricIdx = -2;
    }

    applyIdleSettings();
  }

  // 构建滚动歌词源：逐字优先，无逐字用整句时间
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

  function applyIdleSettings() {
    const s = store.settings!;
    cardEl.style.setProperty("--active-op", String(s.active_opacity));
    cardEl.style.setProperty("--idle-op", String(s.idle_opacity));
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
    // 清掉上一首长句的 lyricScroll 残留（forwards 填充会把 transform 钉在
    // 滚动终点，不复位的话纯音乐颜文字会被顶到卡片边缘）
    stopLyricScroll(lineCur);
    lineCur.textContent = idleMark;
    lineNxt.textContent = "";
    sub.clear();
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
    stopLyricScroll(lineCur);
    sub.clear();
    render();
  }

  function ensureLyrics() {
    const t = store.track;
    const s = store.settings;
    if (!t || !s) return;
    session.ensure(t, s.lyric_style !== "off", { onReset: resetLyrics, onLoaded: applyLyrics });
  }

  /** 滚动歌词样式切换时歌词容器的两套结构互转（行结构 ↔ 单条横条） */
  function applyStyleScroll() {
    const s = store.settings;
    if (!s) return;
    const scroll = s.lyric_style === "scroll";
    lyricBox.classList.toggle("scroll", scroll);
    if (scroll) {
      if (lyricBox.querySelector(".line")) lyricBox.innerHTML = "";
    } else if (lyricBox.querySelector(".lstrip")) {
      lyricBox.innerHTML = '<div class="line cur">♪</div><div class="line nxt"></div>';
      lineCur = app.querySelector(".card-lyric .line.cur") as HTMLDivElement;
      lineNxt = app.querySelector(".card-lyric .line.nxt") as HTMLDivElement;
      lastLyricIdx = -2;
    }
  }

  /** 副行：有译文显示译文，否则显示"下一句"预览 */
  function setSecondLine(trans: string, durMs: number, next: string) {
    if (trans) {
      lineNxt.style.display = "none";
      sub.set(trans, durMs, lineCur);
    } else {
      sub.clear();
      lineNxt.style.display = "";
      lineNxt.textContent = next;
    }
  }

  function highlight(pos: number) {
    const s = store.settings;
    if (!s) return;
    applyStyleScroll();
    if (s.lyric_style === "off") {
      lineCur.style.display = "none";
      lineNxt.style.display = "none";
      sub.clear();
      return;
    }
    const showTrans = hasTrans && shouldShowTrans(s.lyric_trans, lyricLang);
    if (s.lyric_style === "scroll") {
      if (karLines.length === 0 && lyricLines.length === 0) return;
      highlightScroll(pos, showTrans);
      return;
    }
    lineCur.style.display = "";
    if (s.lyric_style === "karaoke" && karLines.length > 0) {
      const idx = currentKaraokeIndex(karLines, pos);
      // 前奏提前显示第一句（未唱部分不点亮），不用颜文字
      const line = idx >= 0 ? karLines[idx] : karLines[0] ?? null;
      renderKaraoke(lineCur, line, pos, idleMark);
      // 长句单向整行滚动：从行首滚到行尾，尾部停留
      const mk = line ? `${lyricVer}|${line.start}` : "";
      if (lastMk !== mk) {
        lastMk = mk;
        restartLyricScroll(lineCur, line ? line.dur : 8000);
      }
      setSecondLine(
        line && showTrans ? transAtKar(line.start) : "",
        line ? line.dur : 8000,
        idx >= 0 && idx + 1 < karLines.length
          ? karLines[idx + 1].words.map((w) => w.text).join("")
          : ""
      );
      return;
    }
    if (lyricLines.length === 0) return;
    const idx = currentLineIndex(lyricLines, pos);
    if (idx === lastLyricIdx) return;
    lastLyricIdx = idx;
    const text = idx >= 0 ? lyricLines[idx].text : idleMark;
    if (lineCur.textContent !== text) {
      lineCur.classList.remove("swap");
      void lineCur.offsetWidth;
      lineCur.classList.add("swap");
      lineCur.textContent = text;
    }
    // LRC 行同样单向整行滚动（时长 = 本句到下一句的时间）
    const durMs =
      idx >= 0 && idx + 1 < lyricLines.length
        ? Math.max(2000, lyricLines[idx + 1].time - lyricLines[idx].time)
        : 8000;
    restartLyricScroll(lineCur, durMs);
    setSecondLine(
      idx >= 0 && showTrans ? transAtLrc(lyricLines[idx].time) : "",
      durMs,
      idx >= 0 && idx + 1 < lyricLines.length ? lyricLines[idx + 1].text : ""
    );
  }

  // 滚动歌词：单行横条。逐字歌跟字点亮；无逐字按句时长匀速滚动
  function highlightScroll(pos: number, showTrans: boolean) {
    if (karLines.length === 0 && lyricLines.length === 0) {
      if (lyricBox.textContent !== idleMark) {
        lyricBox.innerHTML = "";
        const span = document.createElement("span");
        span.className = "lstrip";
        span.textContent = idleMark;
        lyricBox.appendChild(span);
      }
      return;
    }
    lineNxt.style.display = "none";

    // 当前行（未到第一句时显示第一句，不点亮）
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

    // 切换行时重建 DOM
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

    // 长句单向整行滚动
    if (lastMk !== stripKey) {
      lastMk = stripKey;
      restartLyricScroll(strip, cur.end - cur.start);
    }
    // 译文副行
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

  app.querySelector("#c-prev")!.addEventListener("click", () => store.media("prev"));
  app.querySelector("#c-next")!.addEventListener("click", () => store.media("next"));
  playBtn.addEventListener("click", () => store.media("playpause"));
  app.querySelector("#c-settings")!.addEventListener("click", () => {
    invoke("show_settings_window").catch(() => {});
  });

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
    const posShown = Math.max(0, pos);
    timeEl.textContent = `${fmtTime(posShown)} / ${dur > 0 ? fmtTime(dur) : "--:--"}`;
    highlight(pos);
    if (tick % HEARTBEAT_EVERY === 0) {
      invoke("debug_log", {
        msg: `state st=${t.status} pos=${Math.round(clock.nowMs())} ll=${lyricLines.length} kl=${karLines.length} lang=${lyricLang} cur="${lineCur.textContent.slice(0, 24)}" op="${app.style.opacity || "-"}" ghost=${document.body.classList.contains("ghost")}`,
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
