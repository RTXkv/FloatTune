//! 网易云音频会话的观测：是否在出声（峰值电平）与会话状态。
//!
//! 走 Windows Core Audio：枚举默认渲染设备的音频会话，找到属于 cloudmusic.exe 的会话。
//!
//! - `PeakMonitor`：按会话的峰值电平判断"此刻是否在出声"。这是不依赖任何插件、
//!   又没有 OS 迟滞的播放/暂停信号（实测播放指令发出后 160ms 即有读数，不出声时为 0）。
//!   InfLink 的即时状态推送在网易云长时间运行后会失效，会话的 Active/Inactive
//!   有数秒迟滞且会误报——两者都不能作为暂停判定的主信号。
//!
//! 快路径线程每拍（~120ms）取一次锁存，因此：
//! - 进程句柄用 win32::ProcessHandle RAII 包装，杜绝 OpenProcess 句柄泄漏；
//! - COM 每线程只初始化一次（线程与应用等长，无需 CoUninitialize）；
//! - COM 对象（枚举器/设备/会话管理器）仍每次重建：开销为微秒级，
//!   而跨调用缓存会在用户切换默认音频设备后失效（陈旧句柄），得不偿失。

use crate::win32::ProcessHandle;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::time::Duration;
use windows::core::{Interface, PWSTR};
use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
use windows::Win32::Media::Audio::{
    eMultimedia, eRender, AudioSessionStateActive, IAudioSessionControl, IAudioSessionControl2,
    IAudioSessionEnumerator, IAudioSessionManager2, IMMDeviceEnumerator, ISimpleAudioVolume,
};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::Threading::{QueryFullProcessImageNameW, PROCESS_NAME_WIN32};
use windows::core::GUID;

/// CLSID_MMDeviceEnumerator（windows crate 未生成该常量，手动定义）
const CLSID_MMDEVICE_ENUMERATOR: GUID =
    GUID::from_u128(0xbcde0395_e52f_467c_8e3d_c4579291692e);

/// 出声判定阈值（线性峰值）：数字静音为 0，-60dBFS 以下的极弱信号也当作没出声
const PEAK_MIN: f32 = 0.001;
/// 会话音量低于此值（或被静音）时，峰值无法反映是否在播放——读了也不可信，当作"未知"
const VOL_MIN: f32 = 0.02;
/// 电平采样周期
const PEAK_SAMPLE_MS: u64 = 50;

/// COM 初始化：每线程一次（重复 CoInitializeEx 即便返回 S_FALSE 也需要
/// 配对 CoUninitialize，高频轮询路径反复 init/uninit 纯属浪费）。
fn ensure_com_initialized() {
    thread_local! {
        static DONE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }
    if !DONE.with(std::cell::Cell::get) {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        DONE.with(|c| c.set(true));
    }
}

fn pid_process_name(pid: u32) -> Option<String> {
    let handle = ProcessHandle::open(pid)?;
    unsafe {
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        QueryFullProcessImageNameW(
            handle.0,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .ok()?;
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        Some(
            full.rsplit(['\\', '/'])
                .next()
                .unwrap_or("")
                .to_lowercase(),
        )
    }
}

/// 枚举默认渲染设备上属于 cloudmusic.exe 的音频会话，逐个交给回调。
/// 返回 None = 枚举失败（没有默认设备等），此时连一个会话都没回调。
fn with_cloudmusic_sessions(mut f: impl FnMut(&IAudioSessionControl)) -> Option<()> {
    ensure_com_initialized();
    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&CLSID_MMDEVICE_ENUMERATOR, None, CLSCTX_ALL).ok()?;
        let device = enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia).ok()?;
        let manager: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None).ok()?;
        let enum_session: IAudioSessionEnumerator = manager.GetSessionEnumerator().ok()?;
        let count = enum_session.GetCount().ok()?;
        for i in 0..count {
            let Ok(control) = enum_session.GetSession(i) else {
                continue;
            };
            let is_ncm = control
                .cast::<IAudioSessionControl2>()
                .ok()
                .and_then(|c| c.GetProcessId().ok())
                .and_then(pid_process_name)
                .is_some_and(|name| name == "cloudmusic.exe");
            if is_ncm {
                f(&control);
            }
        }
        Some(())
    }
}

/// 网易云的音频会话是否处于 Inactive（兜底信号：有数秒迟滞且会误报，仅峰值电平不可用时参考）
/// 返回 None = 找不到网易云的会话
pub fn cloudmusic_session_inactive() -> Option<bool> {
    let mut media_state: Option<bool> = None;
    with_cloudmusic_sessions(|control| {
        // 网易云可能有两个会话：只看第一个
        if media_state.is_none() {
            media_state = unsafe { control.GetState() }
                .ok()
                .map(|st| st != AudioSessionStateActive);
        }
    })?;
    media_state
}

/// 读一次网易云各会话的峰值电平：返回 (最大峰值, 是否全部被静音/音量为 0)；None = 没有网易云会话
fn cloudmusic_peak() -> Option<(f32, bool)> {
    let mut any = false;
    let mut audible = false;
    let mut peak = 0.0f32;
    with_cloudmusic_sessions(|control| unsafe {
        any = true;
        let muted = control
            .cast::<ISimpleAudioVolume>()
            .ok()
            .is_some_and(|v| {
                v.GetMute().map(|b| b.as_bool()).unwrap_or(true)
                    || v.GetMasterVolume().map(|x| x < VOL_MIN).unwrap_or(true)
            });
        if muted {
            return;
        }
        audible = true;
        if let Ok(meter) = control.cast::<IAudioMeterInformation>() {
            if let Ok(p) = meter.GetPeakValue() {
                peak = peak.max(p);
            }
        }
    })?;
    Some((peak, !audible))
}

/// "网易云此刻是否在出声"的共享状态。
///
/// `state` 是瞬时值（给命令验证用）；`latched` 是给决策循环的锁存——
/// 采样每 50ms 一次，偶发的零读数（乐句间隙）不会让一整拍被误判为静音。
pub struct PeakMonitor {
    /// 0 = 未知（没有会话 / 会话被静音），1 = 静音，2 = 出声
    state: AtomicU8,
    /// 自决策循环上次取走以来是否出现过声音
    latched: AtomicBool,
}

static PEAK: PeakMonitor = PeakMonitor {
    state: AtomicU8::new(0),
    latched: AtomicBool::new(false),
};
static PEAK_STARTED: AtomicBool = AtomicBool::new(false);

/// 全局电平监视器（`start_peak_sampler` 之后才有数据）
pub fn peak_monitor() -> &'static PeakMonitor {
    &PEAK
}

/// 启动电平采样线程（幂等）。采样只读 Core Audio 接口，不可能阻塞决策循环。
pub fn start_peak_sampler() {
    if PEAK_STARTED.swap(true, Ordering::Relaxed) {
        return;
    }
    std::thread::Builder::new()
        .name("peak-sample".into())
        .spawn(|| loop {
            let (state, sound) = match cloudmusic_peak() {
                Some((p, false)) => (if p > PEAK_MIN { 2 } else { 1 }, p > PEAK_MIN),
                _ => (0, false),
            };
            PEAK.state.store(state, Ordering::Relaxed);
            if sound {
                PEAK.latched.store(true, Ordering::Relaxed);
            }
            std::thread::sleep(Duration::from_millis(PEAK_SAMPLE_MS));
        })
        .expect("spawn peak sampler");
}

impl PeakMonitor {
    /// 决策循环每拍调用：这一拍内是否出过声。None = 电平不可用（没有会话 / 被静音）
    pub fn take_sounding(&self) -> Option<bool> {
        if self.state.load(Ordering::Relaxed) == 0 {
            // 会话被静音时把锁存清掉，解除静音后的第一拍从干净状态开始
            let _ = self.latched.swap(false, Ordering::Relaxed);
            return None;
        }
        Some(self.latched.swap(false, Ordering::Relaxed))
    }

    /// 瞬时值（命令验证用）：None = 电平不可用
    pub fn is_sounding(&self) -> Option<bool> {
        match self.state.load(Ordering::Relaxed) {
            0 => None,
            1 => Some(false),
            _ => Some(true),
        }
    }
}
