// 逐字歌词（yrc）的渲染。解析部分见 lyricparse.ts
import type { KaraokeLine } from "./lyricparse";

export { parseYrc, currentKaraokeIndex } from "./lyricparse";
export type { KaraokeLine, KaraokeWord } from "./lyricparse";

/**
 * 把一行逐字歌词渲染进容器并按 pos 更新每个字的点亮进度。
 * 结构: <span class="kw" style="--p:0..1">字</span>...
 * 行切换时重建内容；line 为 null 时显示占位符 idle。
 */
export function renderKaraoke(
  el: HTMLElement,
  line: KaraokeLine | null,
  pos: number,
  idle = "♪"
): void {
  const key = line ? line.start + "|" + line.words.map((w) => w.text).join("") : "";
  if (el.dataset.karKey !== key) {
    el.dataset.karKey = key;
    el.innerHTML = "";
    if (line) {
      for (const w of line.words) {
        const span = document.createElement("span");
        span.className = "kw";
        span.textContent = w.text;
        el.appendChild(span);
      }
    } else {
      // 行间隙/前奏：显示占位（通常为随机颜文字）而不是清空
      el.textContent = idle;
    }
  }
  if (!line) return;
  const spans = el.children;
  line.words.forEach((wd, i) => {
    const span = spans[i] as HTMLElement | undefined;
    if (!span) return;
    const p = Math.max(0, Math.min(1, (pos - wd.start) / wd.dur)).toFixed(3);
    // 值没变不写样式（心跳 100ms × 每字一次的无效写会强制样式重算）
    if (span.style.getPropertyValue("--p") !== p) {
      span.style.setProperty("--p", p);
    }
  });
}
