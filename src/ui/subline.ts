// 副行：挂在歌词容器末尾的小字行（歌词译文）。卡片与条形共用。
import { restartLyricScroll, stopLyricScroll } from "./marquee";

export interface SubLine {
  /**
   * 设置副行内容。durMs = 该句时长（溢出时与主行同款单向滚动）。
   * 内容没变则什么都不做（每 100ms 调一次）。
   *
   * fitWith：空间不够时不显示副行（小尺寸的条形、大字号下不硬挤）
   * - 元素：主行元素，按"主行 + 副行"的总高度判断
   * - "content"：按容器里全部内容的总高度判断（多行样式：上下文行本来就可能放不下）
   * - 不传：不判断
   */
  set(text: string, durMs: number, fitWith?: HTMLElement | "content" | null): void;
  /** 清空副行 */
  clear(): void;
}

export function createSubLine(container: HTMLElement, className: string): SubLine {
  let el: HTMLElement | null = null;
  let text = "";

  /** 取副行元素。歌词容器会被整体重建（切换歌词样式时），所以要按需重新挂上 */
  function get(): HTMLElement {
    if (!el || el.parentElement !== container) {
      el = container.querySelector<HTMLElement>(`.${className}`);
      if (!el) {
        el = document.createElement("div");
        el.className = className;
        container.appendChild(el);
      }
      // 元素换了（或容器重建后留有旧内容）：缓存失效，下一次 set 必须真正写入
      text = "\u0000";
    }
    return el;
  }

  function set(next: string, durMs: number, fitWith?: HTMLElement | "content" | null): void {
    const e = get();
    if (next === text) return;
    text = next;
    if (!next) {
      stopLyricScroll(e);
      e.textContent = "";
      e.style.visibility = "";
      return;
    }
    e.textContent = next;
    restartLyricScroll(e, durMs);
    if (container.clientHeight > 0) {
      const noRoom =
        fitWith === "content"
          ? container.scrollHeight > container.clientHeight
          : fitWith
            ? fitWith.offsetHeight + e.offsetHeight + 2 > container.clientHeight
            : false;
      e.style.visibility = noRoom ? "hidden" : "";
    }
  }

  return { set, clear: () => set("", 0) };
}
