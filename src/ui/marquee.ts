// 歌词跑马灯与长句滚动。
//
// 两套机制：
// - marqueeElement：往返滚动（WAAPI），用于纯音乐的颜文字占位
// - restartLyricScroll：单句单向滚动（CSS 关键帧 lyricScroll），用于超长歌词行。
//   终点由 JS 实测溢出后写入 --lyr-end；句内 65% 处滚完，尾部停留可读。
//   细节见各函数注释——这里的层叠关系踩过坑。
const anims = new WeakMap<HTMLElement, Animation>();
const allAnims = new Set<Animation>();

/**
 * 对已构建好内容的行容器做往返滚动（不修改其内容）。
 * 溢出量 = el.scrollWidth - el.clientWidth
 */
export function marqueeElement(el: HTMLElement): void {
  const old = anims.get(el);
  if (old) {
    old.cancel();
    allAnims.delete(old);
    anims.delete(el);
  }
  // 等布局稳定后测量
  requestAnimationFrame(() => {
    // 基准 = 元素自身盒宽（被容器钳宽时 scrollWidth 与 clientWidth 的差才是真实溢出）
    const dist = el.scrollWidth - el.clientWidth;
    if (dist <= 8) return;
    const dur = Math.max(3000, dist * 60); // 约 17px/s 的可读速度
    const a = el.animate(
      [
        { transform: "translateX(0)" },
        { transform: `translateX(${-dist}px)`, offset: 0.5 },
        { transform: "translateX(0)" },
      ],
      { duration: dur * 2, easing: "ease-in-out", iterations: Infinity, delay: 1200 }
    );
    anims.set(el, a);
    allAnims.add(a);
  });
}

/** 设置文本并按需往返滚动（纯文本行使用） */
export function marquee(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
  marqueeElement(el);
}

/** 暂停/恢复所有往返滚动（跟随播放状态） */
export function marqueeSetPlaying(playing: boolean) {
  for (const a of allAnims) {
    if (playing) void a.play();
    else void a.pause();
  }
}

/**
 * 单句单向滚动：仅当行溢出视口时启用，句内 65% 处滚完。
 * durMs = 该句的时长。
 *
 * 暂停时由样式表规则 `body.paused .lyr-anim { animation-play-state: paused !important }`
 * 冻结——必须 !important：这里设置的是内联 animation 简写，普通样式表规则压不过它。
 */
export function restartLyricScroll(el: HTMLElement, durMs: number): void {
  // 溢出量 = 行内容宽度 - 视口内容宽度（扣除 padding）
  const view = el.parentElement;
  let dist = 0;
  if (view) {
    const cs = getComputedStyle(view);
    const avail =
      view.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    dist = el.scrollWidth - avail + 20; // 终点多留 20px：末字不贴边
  }
  const overflowing = dist > 8;
  el.classList.toggle("lyr-anim", overflowing);
  if (!overflowing) {
    stopLyricScroll(el);
    return;
  }
  el.style.setProperty("--lyr-end", `${-dist}px`);
  // 重启动画（内容变化后必须强制重启）
  el.style.animation = "none";
  void el.offsetWidth;
  el.style.animation = `lyricScroll ${Math.max(2000, Math.round(durMs * 0.65))}ms linear 0.3s forwards`;
}

/**
 * 停止滚动并复位变换。切歌/纯音乐/行不再溢出时都要调用：fill:forwards 的
 * lyricScroll 动画结束后会把 transform 钉在终点 --lyr-end 上，不复位的话新内容
 * （如纯音乐颜文字）会被顶到容器边缘。
 *
 * 这里移除内联 animation 属性而不是写 "none"：写 "none" 会连样式表里 .swap 的
 * 换行入场动画一起压掉（内联样式优先级高于普通样式表规则）。
 */
export function stopLyricScroll(el: HTMLElement): void {
  el.classList.remove("lyr-anim");
  el.style.removeProperty("animation");
  el.style.setProperty("--lyr-end", "0px");
}
