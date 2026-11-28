// 副行：挂在歌词容器末尾的小字行（歌词译文）。卡片与条形共用。
import { restartLyricScroll, stopLyricScroll } from "./marquee";

export interface SubLine {
  /**
   * 设置副行内容。durMs = 该句时长（溢出时与主行同款单向滚动）。
   * 内容没变则什么都不做（每 100ms 调一次）。
   *
   * fitWith：空间不够时副行不占位（display:none），小尺寸的条形、大字号下不硬挤
   * - 元素：主行元素，按"主行 + 副行"的总高度判断
   * - "content"：按容器里全部内容的总高度判断（多行样式：连同上下文行一起算）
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

  /**
   * 加上副行后放得下吗。
   *
   * 必须用各行内容的自然高度（scrollHeight），不能用盒子高度：歌词行带
   * overflow:hidden，在纵向弹性布局里是"可压缩"的——放不下时浏览器不会让内容
   * 溢出，而是把行压扁（16px 的字被压进 9px 高的盒子里），容器于是永远报告
   * "没有溢出"。
   */
  function fits(e: HTMLElement, fitWith: HTMLElement | "content"): boolean {
    if (container.clientHeight <= 0) return true;
    const gap = parseFloat(getComputedStyle(container).rowGap) || 0;
    if (fitWith === "content") {
      const kids = Array.from(container.children) as HTMLElement[];
      const total = kids.reduce((sum, c) => sum + c.scrollHeight, 0);
      return total + gap * Math.max(0, kids.length - 1) <= container.clientHeight;
    }
    return fitWith.scrollHeight + e.scrollHeight + gap <= container.clientHeight;
  }

  function set(next: string, durMs: number, fitWith?: HTMLElement | "content" | null): void {
    const e = get();
    if (next === text) {
      // 内容没变。除非此刻正因放不下而隐藏（窗口可能被拉高了），否则什么都不做
      if (!next || e.style.display !== "none") return;
    } else {
      text = next;
      if (!next) {
        stopLyricScroll(e);
        e.textContent = "";
        e.style.display = "";
        return;
      }
      e.textContent = next;
      restartLyricScroll(e, durMs);
    }
    if (!fitWith) {
      e.style.display = "";
      return;
    }
    // 先让它参与布局再量（display:none 的元素量不出高度）
    e.style.display = "";
    if (!fits(e, fitWith)) e.style.display = "none";
  }

  return { set, clear: () => set("", 0) };
}
