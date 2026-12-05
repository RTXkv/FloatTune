//! 可见性管理：显示/隐藏统一由 Rust 决策。
//!
//! 两段式隐藏（WebView2 157 透明窗口冻结陷阱的实测最终方案）：
//!   溶解 dissolve = 页面淡出到 opacity 0.004（CSS 过渡 0.45s）→ 480ms 后窗口 hide()。
//!   hide 的目的：低 alpha 常驻仍有合成开销且偶发残影，彻底隐藏最干净；
//!   恢复 restore = show + 尺寸抖动强制重绘（防恢复空白）+ 直接注入 opacity='' 淡回。
//!
//! 可见 = （未开启仅播放时显示 或 正在播放）且（未开启全屏隐藏 或 前台非全屏）
//!       且未开启临时隐身（幽灵模式：~8% 透明 + 全穿透，不溶解不 hide）
//!
//! 竞态防护（generation 机制）：每个窗口一个代数计数器。所有延迟任务
//! （隐藏延迟线程 / 溶解 hide 定时器 / 恢复淡入线程）持有启动时的代数，
//! 执行前校验代数未变；期间任何一次状态翻转都会推进代数使旧任务失效。
//! 代数推进与溶解标记在同一个互斥锁内完成，杜绝“检查-执行”间隙竞态。

use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Default, Clone)]
struct VisState {
    dissolved: bool,
    /// 幽灵模式（临时隐身）：窗口显示中但降到 ~8% 透明 + 全穿透
    ghosted: bool,
    gen: u64,
}

static VIS: std::sync::OnceLock<Mutex<HashMap<String, VisState>>> = std::sync::OnceLock::new();

fn vis_map() -> &'static Mutex<HashMap<String, VisState>> {
    VIS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn vis_state_of(label: &str) -> VisState {
    vis_map()
        .lock()
        .unwrap()
        .get(label)
        .cloned()
        .unwrap_or_default()
}

fn with_vis(label: &str, f: impl FnOnce(&mut VisState)) {
    let mut m = vis_map().lock().unwrap_or_else(|e| e.into_inner());
    f(m.entry(label.to_string()).or_default());
}

fn gen_of(label: &str) -> u64 {
    vis_state_of(label).gen
}

/// 推进代数：使该窗口所有未决延迟任务失效。返回新代数。
fn bump_gen(label: &str) -> u64 {
    let mut g = 0;
    with_vis(label, |st| {
        st.gen += 1;
        g = st.gen;
    });
    g
}

pub fn is_dissolved(label: &str) -> bool {
    vis_state_of(label).dissolved
}

pub fn is_ghosted(label: &str) -> bool {
    vis_state_of(label).ghosted
}

/// mark_onscreen 会清 ghosted；幽灵模式下的窗口经 show_mode 恢复显示后，
/// 用这里把幽灵标记补回（不推代数：幽灵态没有未决延迟任务）
pub fn remark_ghosted(label: &str) {
    with_vis(label, |st| st.ghosted = true);
}

/// 恢复流程的 ±1px 尺寸抖动进行中。抖动产生的 Resized 事件不得写入位置记忆
///（只差 1px 且会被随后的复位覆盖，但能精准避开就不留脏数据）
static NUDGING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn is_nudging() -> bool {
    NUDGING.load(std::sync::atomic::Ordering::Relaxed)
}

/// 标记窗口恢复显示：清除溶解标记并推进代数（使未决的隐藏/溶解任务失效）。
/// 仅应在“窗口变为可见”的路径调用（show_mode / 恢复分支）。
pub fn mark_onscreen(label: &str) {
    with_vis(label, |st| {
        st.dissolved = false;
        st.ghosted = false;
        st.gen += 1;
    });
}

/// 尝试开始溶解：校验、标记、推进代数在锁内原子完成。
/// expected = Some(g) 时要求当前代数仍为 g（延迟线程用，防止与恢复决策竞态）。
/// 成功返回用于 hide 定时器校验的新代数；已溶解或代数过期返回 None。
fn begin_dissolve(label: &str, expected: Option<u64>) -> Option<u64> {
    let mut m = vis_map().lock().unwrap_or_else(|e| e.into_inner());
    let st = m.entry(label.to_string()).or_default();
    if st.dissolved {
        return None;
    }
    if let Some(g) = expected {
        if st.gen != g {
            return None;
        }
    }
    st.gen += 1;
    st.dissolved = true;
    st.ghosted = false;
    Some(st.gen)
}

/// 把窗口收缩隐藏（两段式：淡出 → 480ms 后 hide）。无条件版本，
/// 供 show_mode 收缩“其他形态”窗口使用；已溶解时为 no-op。
pub fn dissolve(w: &tauri::WebviewWindow, app: &AppHandle) {
    run_dissolve(w, app, None);
}

/// 带代数校验的溶解：供延迟隐藏线程使用，防止与恢复决策竞态。
fn dissolve_checked(w: &tauri::WebviewWindow, app: &AppHandle, expected_gen: u64) {
    run_dissolve(w, app, Some(expected_gen));
}

fn run_dissolve(w: &tauri::WebviewWindow, app: &AppHandle, expected: Option<u64>) {
    let label = w.label().to_string();
    let Some(gen) = begin_dissolve(&label, expected) else {
        return;
    };
    crate::flog!(
        "[vis] dissolve {} (fade) tid={:?}",
        label,
        std::thread::current().id()
    );
    let _ = w.set_ignore_cursor_events(true);
    // 同步分区穿透线程的状态缓存（轮询对已溶解窗口停摆，需外部告知实际值）
    crate::passthrough_note(&label, true);
    // 淡出（前端 CSS 过渡 0.45s）→ 完全透明后 hide（顺带摘幽灵类，
    // 否则 body.ghost 的 !important 会压过溶解用的 0.004 内联）
    let _ = w.eval(
        "document.body.classList.remove('ghost');\
         document.getElementById('app').style.opacity='0.004';",
    );
    let _ = app.emit_to(&label, "vis", false);
    let app2 = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(480));
        // 期间发生过恢复/切换（代数已推进）→ 放弃隐藏，交由最新决策
        if gen_of(&label) != gen {
            return;
        }
        if let Some(w2) = app2.get_webview_window(&label) {
            let _ = w2.hide();
            crate::flog!(
                "[vis] dissolve done (faded+hidden) tid={:?}",
                std::thread::current().id()
            );
        }
    });
}

/// 当前是否应该可见（与具体形态无关的公共条件）。隐身（幽灵模式）期间恒不可见。
pub fn should_be_visible(app: &AppHandle) -> bool {
    let state = app.state::<crate::AppState>();
    let s = state.settings.lock().unwrap_or_else(|e| e.into_inner());
    let fs = state.fullscreen.load(std::sync::atomic::Ordering::Relaxed);
    let playing = state.snapshot.lock().unwrap_or_else(|e| e.into_inner()).status == "playing";
    let stealth = state.stealth.load(std::sync::atomic::Ordering::Relaxed);
    (!s.show_only_playing || playing) && (!s.hide_fullscreen || !fs) && !stealth
}

/// 临时隐身（幽灵模式）：窗口降到 ~8% 透明度且点击完全穿透，
/// 播放状态/歌词/控制等后台逻辑照常运行，只是“看不见也点不着”。
/// 纯手动：再次以 off 调用即恢复（入口 = 托盘菜单 / 可选全局快捷键 Alt+F12）。
pub fn set_stealth(app: &AppHandle, on: bool) {
    let cur = app
        .state::<crate::AppState>()
        .stealth
        .swap(on, std::sync::atomic::Ordering::Relaxed);
    if cur == on {
        return; // 幂等：重复请求不重复刷托盘
    }
    crate::flog!("[vis] stealth -> {}", on);
    update_visibility(app);
    crate::tray::refresh_tray(app);
}

/// 幽灵化：整窗降到 ~8% 透明度 + 点击完全穿透。首次进入时推进代数，
/// 取消未决的溶解任务（幽灵模式不溶解、不 hide，窗口保持存活随时淡回）。
/// 返回是否发生了状态翻转（幂等重入返回 false，不刷日志不重复调用 Win32）。
fn ghostify(w: &tauri::WebviewWindow, label: &str) -> bool {
    let mut first = false;
    with_vis(label, |st| {
        if !st.ghosted {
            st.ghosted = true;
            st.gen += 1;
            first = true;
        }
    });
    if first {
        let _ = w.set_ignore_cursor_events(true);
        crate::passthrough_note(label, true);
        // 不发 vis 事件：前端 vis 监听器会把 opacity 写成 0.004/""，与幽灵档打架。
        // 调光本体走 body.ghost CSS 类（!important，任何内联/其他规则都洗不掉），
        // 内联 0.08 只是双保险；eval 是 fire-and-forget，页面装载竞态下可能丢一次
        // → 300ms 后重发一次兜底（幂等字符串，重复执行无副作用）；失败落日志便于追查
        const GHOST_ON: &str = "document.body.classList.add('ghost');\
             var a=document.getElementById('app'); if(a) a.style.opacity='0.08';";
        if let Err(e) = w.eval(GHOST_ON) {
            crate::flog!("[vis] ghost eval failed: {}", e);
        }
        let w2 = w.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(300));
            let _ = w2.eval(GHOST_ON);
        });
        crate::flog!("[vis] ghost on {}", label);
    }
    first
}

/// 解除幽灵：恢复穿透状态（按点击穿透锁设置）并淡回正常透明度。
fn unghost(w: &tauri::WebviewWindow, label: &str, clickthrough_lock: bool) -> bool {
    let mut first = false;
    with_vis(label, |st| {
        if st.ghosted {
            st.ghosted = false;
            first = true;
        }
    });
    if first {
        let _ = w.set_ignore_cursor_events(clickthrough_lock);
        crate::passthrough_note(label, clickthrough_lock);
        let _ = w.eval(
            "document.body.classList.remove('ghost');\
             var a=document.getElementById('app'); if(a) a.style.opacity='';",
        );
        crate::flog!("[vis] ghost off {}", label);
    }
    first
}

/// 把一个**从未显示过**的窗口登记为"已隐藏"。
/// 只在启动时用：不该显示的窗口（开机自启时网易云没在放歌）不会先显示两秒再淡出。
/// 之后播放开始时走正常的恢复流程。
pub fn mark_never_shown_hidden(label: &str) {
    with_vis(label, |st| {
        st.dissolved = true;
        st.gen += 1;
    });
}

/// 依据播放状态/全屏状态重算当前形态窗口的可见性。
/// 隐藏流程：锚定延迟（扣除检测耗时）→ 复核 → 收缩动画。
/// 恢复流程：推进代数 → show + 置顶 + 抖动重绘 → 淡回。
pub fn update_visibility(app: &AppHandle) {
    let state = app.state::<crate::AppState>();
    let s = state.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let stealth = state.stealth.load(std::sync::atomic::Ordering::Relaxed);
    let visible = should_be_visible(app);
    let Some(w) = app.get_webview_window(&s.mode) else { return };
    let hidden = is_dissolved(&s.mode);

    if visible {
        if hidden {
            if stealth {
                // 走到恢复分支说明 stealth 已被判定为可见 —— 标志与可见性判定失联，
                // 幽灵类可能还挂在页面上（!important 会压过恢复的淡回），先摘掉
                crate::flog!("[vis] WARNING: restore while stealth flag set (flag lost?)");
                let _ = w.eval("document.body.classList.remove('ghost');");
            }
            // 恢复：mark_onscreen 推进代数，使 dissolve 的 hide 定时器等旧任务失效
            crate::flog!("[vis] restore {} tid={:?}", s.mode, std::thread::current().id());
            mark_onscreen(&s.mode);
            let _ = w.show();
            crate::win32::reassert_topmost(&w);
            let _ = w.set_ignore_cursor_events(s.clickthrough_lock);
            crate::passthrough_note(&s.mode, s.clickthrough_lock);
            let sz = w.inner_size().unwrap_or_default();
            if sz.width == 0 || sz.height == 0 {
                // 取不到尺寸（窗口异常）：跳过抖动，直接淡回
                let _ = w.eval("document.getElementById('app').style.opacity='';");
                let _ = app.emit_to(&s.mode, "vis", true);
                return;
            }
            // show 后尺寸抖动强制 WebView2 重绘（防冻结 Blank）；期间产生的
            // Resized 事件由 NUDGING 挡住，不写入位置记忆
            NUDGING.store(true, std::sync::atomic::Ordering::Relaxed);
            let _ = w.set_size(tauri::PhysicalSize::new(sz.width + 1, sz.height + 1));
            let app2 = app.clone();
            let mode2 = s.mode.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(90));
                if let Some(w2) = app2.get_webview_window(&mode2) {
                    // 尺寸总是复位（否则 +1px 会被记进位置记忆）；
                    // 期间窗口又被隐藏的话不淡入，交给溶解流程
                    NUDGING.store(false, std::sync::atomic::Ordering::Relaxed);
                    let _ = w2.set_size(tauri::PhysicalSize::new(sz.width, sz.height));
                    if is_dissolved(&mode2) {
                        crate::flog!("[vis] restore cancelled (hidden again)");
                        return;
                    }
                    // 淡回
                    let _ = w2.eval("document.getElementById('app').style.opacity='';");
                    let _ = app2.emit_to(&mode2, "vis", true);
                }
                crate::flog!("[vis] restore done (nudge+fadein)");
            });
        } else {
            // 已可见：解除幽灵（若在幽灵态），推进代数取消所有未决的隐藏任务
            unghost(&w, &s.mode, s.clickthrough_lock);
            bump_gen(&s.mode);
        }
    } else if !hidden {
        if stealth {
            // 临时隐身：不溶解、不 hide，整窗降到 ~8% 透明 + 全穿透（可随时淡回）
            ghostify(&w, &s.mode);
        } else {
            crate::flog!(
                "[vis] hide scheduled {} (delay={}s)",
                s.mode, s.hide_delay_secs
            );
            let app2 = app.clone();
            let mode = s.mode.clone();
            // 记录当前代数：延迟期间任何状态翻转都会推进代数，使本任务作废
            let gen = gen_of(&s.mode);
            // 延迟锚定到"物理暂停时刻"：扣除状态检测本身的耗时，
            // 保证从真实暂停到消失的总时长 = 用户设定值
            let detected_lag_ms = {
                let snap = state.snapshot.lock().unwrap_or_else(|e| e.into_inner()).clone();
                let now_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                now_ms.saturating_sub(snap.status_changed_at)
            };
            let wait_ms = (s.hide_delay_secs as u64 * 1000).saturating_sub(detected_lag_ms);
            let delay = std::time::Duration::from_millis(wait_ms);
            crate::flog!("[vis] hide delay={}ms", wait_ms);
            std::thread::spawn(move || {
                // 等待锚定后的延迟；期间恢复播放/切换形态则整个取消
                std::thread::sleep(delay);
                if gen_of(&mode) != gen {
                    return;
                }
                if should_be_visible(&app2) {
                    return; // 延迟期间恢复播放，什么都不用做
                }
                if let Some(w2) = app2.get_webview_window(&mode) {
                    dissolve_checked(&w2, &app2, gen);
                }
            });
        }
    }
    // !visible && hidden：已溶解，无需动作
}
