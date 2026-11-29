//! 网易云公开接口：免登录搜索歌曲、拉取歌词（LRC + 逐字），带本地缓存。
//! 不使用任何账号 Cookie，不影响播放记录。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::net::ToSocketAddrs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// 路由偏好（代理失联的粘性记忆）。
///
/// 背景：HTTP 库优先采用环境变量代理（HTTP_PROXY/HTTPS_PROXY），Windows 系统代理
/// 只在环境变量为空时才生效。而环境变量里常留着早已换端口的本地代理地址
/// （例如 Clash 换了端口、或代理软件没开），此时系统代理/直连都正常，
/// 所有歌词请求却会被拒。因此每条请求都有两条路由：
///   `http`   = 默认路由（环境变量代理 → 系统代理）
///   `direct` = 直连（网易是国内服务，直连始终可用）
/// 优先路由**连接失败**（不是业务失败）时换另一条重试一次；兜底成功就把偏好
/// 粘到该路由，10 分钟后重新探测，代理恢复后自动切回。
#[derive(Default)]
struct RoutePref {
    prefer_direct: std::sync::atomic::AtomicBool,
    /// 当前偏好的有效截止时刻（Unix 毫秒）；0 = 尚未探测
    until_ms: std::sync::atomic::AtomicU64,
    probing: std::sync::atomic::AtomicBool,
}

/// 偏好有效期：到期后在后台线程重新探测环境变量代理是否恢复
const ROUTE_PREF_TTL_MS: u64 = 10 * 60 * 1000;
/// 本地代理端口的探测超时（Windows 上回环端口拒绝连接要 ~2s 才返回，必须设短超时）
const PROXY_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(250);

impl RoutePref {
    fn load(&self) -> bool {
        self.prefer_direct.load(std::sync::atomic::Ordering::Relaxed)
    }

    fn set(&self, direct: bool, now_ms: u64) {
        self.prefer_direct.store(direct, std::sync::atomic::Ordering::Relaxed);
        self.until_ms.store(now_ms + ROUTE_PREF_TTL_MS, std::sync::atomic::Ordering::Relaxed);
    }

    /// 当前应优先直连吗。偏好过期时在后台线程重新探测（探测期间沿用旧偏好，
    /// 不阻塞请求线程，也不会重复起线程）
    fn prefer_direct(self: &std::sync::Arc<Self>) -> bool {
        let now = unix_ms();
        if now >= self.until_ms.load(std::sync::atomic::Ordering::Relaxed)
            && !self.probing.swap(true, std::sync::atomic::Ordering::AcqRel)
        {
            let pref = self.clone();
            std::thread::spawn(move || {
                let dead = env_loopback_proxy_dead();
                pref.set(dead, unix_ms());
                pref.probing.store(false, std::sync::atomic::Ordering::Release);
                if dead {
                    crate::flog!("[netease] 环境变量里的本地代理不可达，优先直连（10 分钟后重探）");
                }
            });
        }
        self.load()
    }
}

/// 解析代理地址为 (host, port)。支持 `http://127.0.0.1:7897`、
/// `http://user:pw@10.0.0.1:3128`、`socks5://localhost:1080`、`127.0.0.1:8080`
/// （纯函数，可测试）
fn parse_proxy_host_port(raw: &str) -> Option<(String, u16)> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let with_scheme = if s.contains("://") { s.to_string() } else { format!("http://{s}") };
    let url = reqwest::Url::parse(&with_scheme).ok()?;
    let host = url.host_str()?.to_string();
    let port = url.port_or_known_default()?;
    Some((host, port))
}

/// 是否回环地址（只有本地代理才做主动探测；远端代理延迟高，探测会误判，
/// 一律交给请求期的连接失败回退）
fn is_loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost")
        || host.trim_matches(['[', ']']) == "::1"
        || host.parse::<std::net::IpAddr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
}

/// 环境变量里的本地代理是否失联。true = 至少有一个回环代理端口连不上
fn env_loopback_proxy_dead() -> bool {
    loopback_proxy_dead(
        [
            "HTTPS_PROXY",
            "https_proxy",
            "HTTP_PROXY",
            "http_proxy",
            "ALL_PROXY",
            "all_proxy",
        ]
        .into_iter()
        .filter_map(|k| std::env::var(k).ok()),
    )
}

/// 给定一组代理地址，判断其中的回环代理是否至少有一个连不上。
/// 远端代理与无法解析的地址一律忽略（视为可用，交给请求期回退）。
fn loopback_proxy_dead<I: IntoIterator<Item = String>>(proxies: I) -> bool {
    let mut dead = false;
    for v in proxies {
        let Some((host, port)) = parse_proxy_host_port(&v) else { continue };
        if !is_loopback_host(&host) {
            continue;
        }
        let Ok(addrs) = format!("{host}:{port}").to_socket_addrs() else { continue };
        let addrs: Vec<std::net::SocketAddr> = addrs.collect();
        if addrs.is_empty() {
            continue;
        }
        let alive = addrs
            .iter()
            .any(|a| std::net::TcpStream::connect_timeout(a, PROXY_PROBE_TIMEOUT).is_ok());
        if !alive {
            dead = true;
        }
    }
    dead
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone)]
pub struct NeteaseClient {
    /// 默认路由：环境变量代理 → Windows 系统代理
    http: reqwest::Client,
    /// 直连路由（代理失联时的兜底）
    direct: reqwest::Client,
    pref: Arc<RoutePref>,
}

impl NeteaseClient {
    pub fn new() -> Self {
        let build = |direct: bool| {
            let mut b = reqwest::Client::builder()
                .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36")
                // 连接阶段单独限时：代理端口失联/被黑洞时 4s 内失败并触发路由回退，
                // 不占满整体 8s 超时
                .connect_timeout(std::time::Duration::from_secs(4))
                .timeout(std::time::Duration::from_secs(8));
            if direct {
                b = b.no_proxy();
            }
            b.build().expect("reqwest client")
        };
        Self {
            http: build(false),
            direct: build(true),
            pref: Arc::new(RoutePref::default()),
        }
    }
}

/// 双路由执行：优先路由**连接失败**时换另一条路由重试一次。
/// 只有连接层失败（代理失联、超时）才回退——接口返回的业务错误不算，
/// 避免把限流/下架等情况误判成网络问题。兜底成功则把偏好粘到该路由。
async fn via_route<'a, T, F, Fut>(
    client: &'a NeteaseClient,
    mut send: F,
) -> Result<T, reqwest::Error>
where
    F: FnMut(&'a reqwest::Client) -> Fut,
    Fut: std::future::Future<Output = Result<T, reqwest::Error>>,
{
    let direct_first = client.pref.prefer_direct();
    let (first, second): (&reqwest::Client, &reqwest::Client) =
        if direct_first { (&client.direct, &client.http) } else { (&client.http, &client.direct) };
    match send(first).await {
        Ok(v) => Ok(v),
        Err(e) if e.is_connect() => match send(second).await {
            Ok(v) => {
                let second_is_direct = std::ptr::eq(second, &client.direct);
                client.pref.set(second_is_direct, unix_ms());
                crate::flog!(
                    "[netease] 路由回退：{} 连接失败（{}），改走 {} 成功",
                    if direct_first { "直连" } else { "代理" },
                    e.without_url(),
                    if second_is_direct { "直连" } else { "代理" }
                );
                Ok(v)
            }
            Err(e2) => Err(e2),
        },
        Err(e) => Err(e),
    }
}

/// 进程级共享客户端（reqwest 内部连接池跨请求复用；此前每次命令重建 Client，
/// 连接池白白丢弃）
static SHARED_CLIENT: std::sync::OnceLock<NeteaseClient> = std::sync::OnceLock::new();

pub fn shared_client() -> &'static NeteaseClient {
    SHARED_CLIENT.get_or_init(NeteaseClient::new)
}

/// 歌名归一：去空白/常见标点 + 小写。
/// （"晴天 Live" vs "晴天 (Live)" 的括号差异不应破坏精确匹配）
fn norm_title(s: &str) -> String {
    s.chars()
        .filter(|c| {
            !c.is_whitespace()
                && !matches!(
                    c,
                    '(' | ')' | '（' | '）' | '[' | ']' | '【' | '】' | '-' | '－' | '·' | '～' | '~'
                )
        })
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// 匹配打分（纯函数，可测试）。
/// 特征：歌名精确/包含、歌手集合精确匹配、时长差、版本差异词。
fn score_candidate(
    cand_name: &str,
    cand_artists: &[String],
    cand_duration_ms: u64,
    query_title: &str,
    query_artist_tokens: &[String],
    query_duration_ms: Option<u64>,
) -> i32 {
    let nt = norm_title(query_title);
    let sn = norm_title(cand_name);
    let mut sc = 0;
    if sn == nt {
        sc += 100;
    } else if sn.contains(&nt) || nt.contains(&sn) {
        sc += 40;
    }

    // 歌手：候选歌手名与查询 token **互相精确**匹配（防"周杰伦"误配
    // "周杰伦Cover"），全中加分，一无所中重罚
    let cand_artists_n: Vec<String> = cand_artists
        .iter()
        .map(|a| norm(a))
        .filter(|n| !n.is_empty())
        .collect();
    let mut matched = 0usize;
    for t in query_artist_tokens {
        if cand_artists_n.iter().any(|c| c == t) {
            matched += 1;
        }
    }
    if matched > 0 {
        sc += 30 * matched as i32;
        if matched == query_artist_tokens.len() {
            sc += 15;
        }
    } else if !query_artist_tokens.is_empty() {
        sc -= 50;
    }

    // 时长特征：InfLink 在位时有真实歌曲时长
    if let Some(cur) = query_duration_ms {
        if cand_duration_ms > 0 {
            let diff = (cand_duration_ms as i64 - cur as i64).abs();
            if diff <= 2000 {
                sc += 120;
            } else if diff <= 5000 {
                sc += 60;
            } else if diff > 15_000 {
                sc -= 80;
            }
        }
    }

    // 版本差异词：候选是 Live/伴奏/翻唱而查询没提 → 惩罚
    let query_has_marker = VERSION_MARKERS.iter().any(|m| nt.contains(m));
    if !query_has_marker {
        let marker_hit = VERSION_MARKERS
            .iter()
            .any(|m| sn.contains(m) || cand_artists_n.iter().any(|c| c.contains(m)));
        if marker_hit {
            sc -= 60;
        }
    }
    sc
}

/// 搜索失败分类：网络问题（前端可重试）vs 无高置信结果（不重试）
pub enum ResolveFail {
    Net(String),
    NoResult,
    LowConfidence(i32),
}

impl ResolveFail {
    /// 结构化错误前缀：net: / nomatch:（前端按前缀决定是否重试）
    pub fn to_reason(&self) -> String {
        match self {
            ResolveFail::Net(e) => format!("net: {}", e),
            ResolveFail::NoResult => "nomatch: search returned nothing".into(),
            ResolveFail::LowConfidence(s) => {
                format!("nomatch: best score {} below threshold", s)
            }
        }
    }
}

fn norm(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// 版本差异词：候选歌名含这些词而查询不含 → 大概率是 Live/伴奏/翻唱等错配
const VERSION_MARKERS: [&str; 10] = [
    "live", "现场", "伴奏", "remix", "cover", "翻唱", "instrumental", "piano", "demo", "rehearsal",
];

/// 最低匹配分：低于此值视为不可信，宁可不显示歌词（前端降级为颜文字）
const MIN_MATCH_SCORE: i32 = 60;

#[derive(Deserialize, Debug, Clone)]
struct SearchResp {
    #[serde(default)]
    result: Option<SearchResult>,
}

#[derive(Deserialize, Debug, Clone)]
struct SearchResult {
    #[serde(default)]
    songs: Option<Vec<SearchSong>>,
}

#[derive(Deserialize, Debug, Clone)]
struct SearchSong {
    id: u64,
    name: String,
    #[serde(default)]
    artists: Vec<Artist>,
    #[serde(default)]
    duration: u64,
    #[serde(default, rename = "album")]
    album: Option<SearchAlbum>,
}

#[derive(Deserialize, Debug, Clone)]
struct SearchAlbum {
    #[serde(default, rename = "picUrl")]
    pic_url: Option<String>,
}

#[derive(Deserialize, Debug, Clone)]
struct Artist {
    #[serde(default)]
    name: String,
}

/// 歌词载荷（返回给前端，兼作缓存格式）
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LyricPayload {
    pub song_id: u64,
    pub title: String,
    pub artist: String,
    pub duration_ms: Option<u64>,
    /// 纯 LRC 文本（[mm:ss.xx] 行）
    pub lrc: String,
    /// 逐字歌词原始文本（yrc/qrc/ttml，可能为空）
    pub timed: Option<String>,
    /// 专辑封面直链
    pub cover_url: Option<String>,
    /// 封面已转好的 data URL（缓存后离线可用）
    pub cover_b64: Option<String>,
    pub source: String,
    /// 逐句中文翻译（LRC 格式，时间戳对齐 lrc）
    #[serde(default)]
    pub tlyric: String,
    /// 逐字歌词对应的中文翻译（LRC 格式，时间戳对齐 yrc 行首）
    #[serde(default)]
    pub ytlrc: String,
    /// 网易标注的纯音乐标志（接口未提供时为 None）
    #[serde(default)]
    pub pure_music: Option<bool>,
    /// 缓存格式版本：低于当前版本的缓存条目缺字段，视为过期并联网重取
    #[serde(default)]
    pub schema: u32,
}

/// 歌词缓存格式版本。v0 = 引入翻译字段之前的条目（没有翻译）；
/// 旧条目下次播放时自动重取一次并覆盖。
const LYRIC_SCHEMA: u32 = 1;

/// 歌词接口的原始返回（解析在前端做，这里只负责取字段）
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LyricRaw {
    pub lrc: String,
    pub timed: Option<String>,
    pub tlyric: String,
    pub ytlrc: String,
    pub pure_music: Option<bool>,
}

/// 从 v1 响应取各歌词块。响应结构异常时对应字段为空，绝不 panic
fn parse_v1(v1: &serde_json::Value) -> LyricRaw {
    let get = |key: &str| -> Option<String> {
        v1.get(key)
            .and_then(|k| k.get("lyric"))
            .and_then(|l| l.as_str())
            .map(str::to_string)
            .filter(|s| !s.is_empty())
    };
    LyricRaw {
        lrc: get("lrc").unwrap_or_default(),
        timed: get("yrc").or_else(|| get("qrc")).or_else(|| get("ttml")),
        tlyric: get("tlyric").unwrap_or_default(),
        ytlrc: get("ytlrc").unwrap_or_default(),
        pure_music: v1.get("pureMusic").and_then(|v| v.as_bool()),
    }
}

/// 从老接口响应取歌词块
fn parse_legacy(legacy: &serde_json::Value) -> LyricRaw {
    let get = |key: &str| -> Option<String> {
        legacy
            .get(key)
            .and_then(|k| k.get("lyric"))
            .and_then(|l| l.as_str())
            .map(str::to_string)
            .filter(|s| !s.is_empty())
    };
    LyricRaw {
        lrc: get("lrc").unwrap_or_default(),
        tlyric: get("tlyric").unwrap_or_default(),
        ..Default::default()
    }
}

impl NeteaseClient {
    /// 标题+歌手 → (song_id, duration_ms, 封面直链, 匹配分)
    ///
    /// 打分特征：歌名精确/包含、歌手集合精确匹配、时长差（InfLink 提供真实时长）、
    /// 版本差异词惩罚。低于 MIN_MATCH_SCORE 返回 None（不强行选错配结果）。
    pub async fn resolve(
        &self,
        title: &str,
        artist: &str,
        current_duration_ms: Option<u64>,
    ) -> Result<(u64, Option<u64>, Option<String>, i32), ResolveFail> {
        let query = format!("{title} {artist}");
        let resp: SearchResp = get_json_with_retry(
            self,
            "https://music.163.com/api/search/get",
            &[
                ("s", query),
                ("type", "1".to_string()),
                ("limit", "8".to_string()),
                ("offset", "0".to_string()),
            ],
        )
        .await
        .ok_or_else(|| ResolveFail::Net("search request failed".into()))?;

        let songs = resp.result.and_then(|r| r.songs).unwrap_or_default();
        if songs.is_empty() {
            return Err(ResolveFail::NoResult);
        }
        // 查询歌手按集合切分（、/,/／），用于候选歌手的精确匹配
        let artist_tokens: Vec<String> = artist
            .split(['/', '、', ',', '，', '＆', '&'])
            .map(norm)
            .filter(|s| !s.is_empty())
            .collect();

        let score = |s: &SearchSong| -> i32 {
            score_candidate(
                &s.name,
                &s.artists.iter().map(|a| a.name.clone()).collect::<Vec<_>>(),
                s.duration,
                title,
                &artist_tokens,
                current_duration_ms,
            )
        };

        let mut best = songs.clone();
        best.sort_by_key(|s| std::cmp::Reverse(score(s)));
        let best_score = score(&best[0]);
        crate::flog!(
            "[netease] resolve \"{}|{}\" dur={:?} -> id={} score={} (candidates={})",
            title,
            artist,
            current_duration_ms,
            best[0].id,
            best_score,
            best.len()
        );
        if best_score < MIN_MATCH_SCORE {
            crate::flog!("[netease] match below threshold, refusing to guess");
            return Err(ResolveFail::LowConfidence(best_score));
        }
        let hit = &best[0];
        let pic = hit
            .album
            .as_ref()
            .and_then(|a| a.pic_url.clone())
            .map(|u| {
                let base = u.split('?').next().unwrap_or(&u).to_string();
                format!("{base}?param=400y400")
            });
        Ok((
            hit.id,
            if hit.duration > 0 { Some(hit.duration) } else { None },
            pic,
            best_score,
        ))
    }

    /// 拉取歌词：优先 v1 接口（原文 + 逐字 + 翻译），回退老接口。
    /// Err = 两个接口都网络失败（前端可重试）；Ok 且原文为空 = 确实没有歌词（不重试）
    pub async fn fetch_lyric(&self, id: u64) -> Result<LyricRaw, String> {
        let id_s = id.to_string();
        let v1: serde_json::Value = get_json_with_retry(
            self,
            "https://music.163.com/api/song/lyric/v1",
            &[
                ("os", "pc".into()),
                ("id", id_s.clone()),
                ("lv", "-1".into()),
                ("kv", "-1".into()),
                ("tv", "-1".into()),
                ("rv", "-1".into()),
                ("yv", "-1".into()),
                ("yt", "-1".into()),
            ],
        )
        .await
        .unwrap_or(serde_json::Value::Null);

        if !v1.is_null() {
            let raw = parse_v1(&v1);
            if !raw.lrc.is_empty() {
                return Ok(raw);
            }
            // v1 可达但没有原文歌词：试老接口（逐字/翻译/纯音乐标志沿用 v1 的结果）
            let legacy = self.fetch_lyric_legacy(&id_s).await;
            let old = parse_legacy(&legacy);
            if !old.lrc.is_empty() {
                return Ok(LyricRaw { lrc: old.lrc, tlyric: old.tlyric, ..raw });
            }
            return Ok(raw);
        }

        let legacy = self.fetch_lyric_legacy(&id_s).await;
        if legacy.is_null() {
            return Err("net: both lyric endpoints unreachable".into());
        }
        Ok(parse_legacy(&legacy))
    }

    /// 老接口兜底（只有原文与翻译，没有逐字）
    async fn fetch_lyric_legacy(&self, id_s: &str) -> serde_json::Value {
        get_json_with_retry(
            self,
            "https://music.163.com/api/song/lyric",
            &[
                ("os", "pc".into()),
                ("id", id_s.to_string()),
                ("lv", "-1".into()),
                ("kv", "-1".into()),
                ("tv", "-1".into()),
            ],
        )
        .await
        .unwrap_or(serde_json::Value::Null)
    }
}

/// 曲目 id 映射缓存（标题|歌手 → id），避免重复搜索
fn trackmap_path(dir: &std::path::Path) -> PathBuf {
    dir.join("trackmap.json")
}

/// 容量上限：只增不减的映射表长期会膨胀；超限整体清空重建
///（代价 = 后续每首歌重新搜索一次，与 payload 内存缓存同一策略）
const TRACKMAP_MAX: usize = 5000;

fn load_trackmap(dir: &std::path::Path) -> HashMap<String, TrackKey> {
    fs::read_to_string(trackmap_path(dir))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

#[derive(Serialize, Deserialize, Clone)]
pub struct TrackKey {
    pub song_id: u64,
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub pic_url: Option<String>,
    /// 匹配分（v2 缓存字段；旧缓存缺省 0，低于门槛的条目会被重新解析修正）
    #[serde(default)]
    pub score: i32,
}

/// 单次 GET-JSON，失败自动重试一次（网络抖动；500ms 退避）
/// 单次 GET-JSON（内部带路由回退），失败自动整体重试一次（网络抖动；500ms 退避）
async fn get_json_with_retry<T: serde::de::DeserializeOwned>(
    client: &NeteaseClient,
    url: &str,
    query: &[(&str, String)],
) -> Option<T> {
    for attempt in 0..2u32 {
        let r: Result<T, reqwest::Error> = via_route(client, |http| async move {
            http.get(url)
                .query(query)
                .header("Referer", "https://music.163.com")
                .send()
                .await?
                .json::<T>()
                .await
        })
        .await;
        if r.is_ok() {
            return r.ok();
        }
        if attempt == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
    }
    None
}

impl NeteaseClient {
    /// 下载封面图为 data URL
    async fn fetch_cover_image(&self, url: &str) -> Option<String> {
        let bytes = via_route(self, |http| async move { http.get(url).send().await?.bytes().await })
            .await
            .ok()?;
        if bytes.is_empty() || bytes.len() > 1_500_000 {
            return None;
        }
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        Some(format!("data:image/jpeg;base64,{}", b64))
    }
}

/// 歌词缓存文件：appdata/lyrics/{id}.json
fn lyric_cache_path(dir: &std::path::Path, id: u64) -> PathBuf {
    dir.join("lyrics").join(format!("{id}.json"))
}

/// 原子写：临时文件 + rename 替换（进程被杀不留截断文件）
fn atomic_write(path: &std::path::Path, data: &str) {
    let tmp = path.with_extension("tmp");
    if let Err(e) = fs::write(&tmp, data) {
        crate::flog!("[netease] 缓存写入失败 {}: {}", path.display(), e);
        return;
    }
    if let Err(e) = fs::rename(&tmp, path) {
        crate::flog!("[netease] 缓存替换失败 {}: {}", path.display(), e);
        let _ = fs::remove_file(&tmp);
    }
}

/// 内存 payload 缓存 + 全局请求闸门。
///
/// 性能评估（任务书要求结论化）：本应用只有 strip/card 两个窗口并发请求，
/// 请求频率 = 切歌频率（秒级），闸门排队的最坏等待 ≈ 前一请求的网络耗时
/// （≤8s 超时）。改按 song_id single-flight 需要引入 per-key Notify/表结构
/// 与失败清理状态机，收益仅限"两窗口同时请求不同歌"的场景——该场景实际
/// 不存在（两窗口始终跟随同一首歌）。结论：保留全局闸门，不为复杂化而
/// 重构。锁跨越网络 await 是设计使然（串行化排队）；payload_mem() 的
/// std Mutex 仅在同步 get/insert 中短暂持有，不跨 await。
static FETCH_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static PAYLOAD_MEM: std::sync::OnceLock<Mutex<HashMap<String, LyricPayload>>> =
    std::sync::OnceLock::new();

/// 内存缓存上限：超过整体清空（重建成本低，不做 LRU 换简单性）
const PAYLOAD_MEM_MAX: usize = 32;

fn payload_mem() -> &'static Mutex<HashMap<String, LyricPayload>> {
    PAYLOAD_MEM.get_or_init(|| Mutex::new(HashMap::new()))
}

/// payload 缓存身份（纯函数可测试）：
/// - 精确 song_id → "id:{id}"：同名同歌手的不同歌曲（不同 ID）天然隔离，
///   精确 ID 请求绝不命中搜索路径的缓存
/// - 无 ID → "t:{title}|{artist}"：搜索路径自己的命名空间
fn payload_key(song_id: Option<u64>, title: &str, artist: &str) -> String {
    match song_id {
        Some(id) => format!("id:{}", id),
        None => format!("t:{}|{}", norm(title), norm(artist)),
    }
}

/// 写入内存 payload 缓存（带容量上限；超限整体清空，重建成本低）
fn payload_mem_put(key: String, p: LyricPayload) {
    let mut m = payload_mem().lock().unwrap_or_else(|e| e.into_inner());
    if m.len() >= PAYLOAD_MEM_MAX {
        m.clear();
    }
    m.insert(key, p);
}

/// 搜索记录里的封面直链：按 标题|歌手 查，且必须对应同一首歌（song_id 一致）。
/// 用于按精确 ID 取歌词时补上搜索封面
fn search_pic_for(
    dir: &std::path::Path,
    key: &Mutex<HashMap<String, TrackKey>>,
    title: &str,
    artist: &str,
    sid: u64,
) -> Option<String> {
    let nk = format!("t:{}|{}", norm(title), norm(artist));
    let mut map = key.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let mut from_disk = false;
    if map.is_empty() {
        map = load_trackmap(dir);
        from_disk = true;
    }
    let pic = map
        .get(&nk)
        .filter(|k| k.song_id == sid)
        .and_then(|k| k.pic_url.clone());
    if from_disk {
        // 磁盘映射装回内存缓存：ID 路径自身不产生搜索记录，不写回的话
        // 内存映射永远为空，每次切歌都要重新读盘解析整个 trackmap
        *key.lock().unwrap_or_else(|e| e.into_inner()) = map.clone();
    }
    pic
}

/// 完整管线：内存 payload 缓存 →（闸门）→ 内存映射缓存 → 磁盘映射缓存 →
/// InfLink ID 直取 / 搜索匹配 → 歌词 → 落盘。
/// 错误带结构化前缀（net:/nomatch:/nolyric:），前端按前缀决定是否重试。
pub async fn fetch_lyrics_full(
    client: &NeteaseClient,
    dir: &std::path::Path,
    title: &str,
    artist: &str,
    duration_ms: Option<u64>,
    song_id_hint: Option<u64>,
    key: &Mutex<HashMap<String, TrackKey>>,
) -> Result<LyricPayload, String> {
    let nk = payload_key(song_id_hint, title, artist);
    if let Some(p) = payload_mem().lock().unwrap_or_else(|e| e.into_inner()).get(&nk) {
        return Ok(p.clone());
    }
    let _gate = FETCH_GATE.lock().await;
    // 双重检查：排队期间同请求可能已被先到者完成
    if let Some(p) = payload_mem().lock().unwrap_or_else(|e| e.into_inner()).get(&nk) {
        return Ok(p.clone());
    }

    // 1. 定位歌曲 ID：InfLink 精确 ID 优先（零误配），
    //    否则走 id 映射缓存（内存优先，磁盘兜底；低置信条目重新解析）
    let (song_id, dur_cached, pic_url) = if let Some(sid) = song_id_hint {
        // 精确 ID 本身不带封面直链：从同一首歌的搜索记录里取（有的话）
        (sid, duration_ms, search_pic_for(dir, key, title, artist, sid))
    } else {
        let mut map = key.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if map.is_empty() {
            map = load_trackmap(dir);
            // 装回内存缓存（同 search_pic_for：磁盘只读一次）
            *key.lock().unwrap_or_else(|e| e.into_inner()) = map.clone();
        }
        match map.get(&nk) {
            Some(k) if k.pic_url.is_some() && k.score >= MIN_MATCH_SCORE => {
                (k.song_id, k.duration_ms, k.pic_url.clone())
            }
            _ => {
                let (sid, dur, pic, score) = client
                    .resolve(title, artist, duration_ms)
                    .await
                    .map_err(|e| e.to_reason())?;
                let entry = TrackKey {
                    song_id: sid,
                    duration_ms: dur,
                    pic_url: pic.clone(),
                    score,
                };
                map.insert(nk.clone(), entry.clone());
                if map.len() > TRACKMAP_MAX {
                    crate::flog!("[netease] trackmap 超过 {} 条，清空重建", TRACKMAP_MAX);
                    map.clear();
                    map.insert(nk.clone(), entry);
                }
                if let Ok(s) = serde_json::to_string(&map) {
                    atomic_write(&trackmap_path(dir), &s);
                }
                *key.lock().unwrap_or_else(|e| e.into_inner()) = map.clone();
                (sid, dur, pic)
            }
        }
    };

    // 2. 歌词缓存。歌词内容不变，同版本缓存永久有效；旧版本条目缺字段
    //    （如没有翻译），视为过期，联网重取后覆盖
    let cache = lyric_cache_path(dir, song_id);
    // 过期条目里的封面继续沿用：升级缓存只需重取歌词，不必把封面再下载一遍
    // （否则每首老歌第一次播放都要多下一次封面图；按 ID 取时还会把封面弄丢）
    let mut old_cover: Option<String> = None;
    if let Ok(s) = fs::read_to_string(&cache) {
        if let Ok(p) = serde_json::from_str::<LyricPayload>(&s) {
            if p.schema >= LYRIC_SCHEMA {
                payload_mem_put(nk, p.clone());
                return Ok(p);
            }
            crate::flog!("[netease] 歌词缓存 v{} 过期，重取 id={}", p.schema, song_id);
            old_cover = p.cover_b64;
        }
    }

    // 3. 在线拉取
    let raw = client.fetch_lyric(song_id).await?;
    if raw.lrc.trim().is_empty() && raw.timed.is_none() {
        return Err("nolyric: 这首歌没有歌词（可能是纯音乐）".into());
    }
    let cover_b64 = match (&pic_url, &old_cover) {
        (_, Some(c)) => Some(c.clone()),
        (Some(u), None) => client.fetch_cover_image(u).await,
        (None, None) => None,
    };
    let payload = LyricPayload {
        song_id,
        title: title.into(),
        artist: artist.into(),
        duration_ms: dur_cached,
        lrc: raw.lrc,
        timed: raw.timed,
        cover_url: pic_url,
        cover_b64,
        source: "netease-public".into(),
        tlyric: raw.tlyric,
        ytlrc: raw.ytlrc,
        pure_music: raw.pure_music,
        schema: LYRIC_SCHEMA,
    };
    let _ = fs::create_dir_all(cache.parent().unwrap());
    if let Ok(s) = serde_json::to_string(&payload) {
        atomic_write(&cache, &s);
    }
    payload_mem_put(nk, payload.clone());
    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn artists(names: &[&str]) -> Vec<String> {
        names.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn exact_title_and_artist_scores_high() {
        let sc = score_candidate(
            "晴天", &artists(&["周杰伦"]), 269000, "晴天", &["周杰伦".into()], Some(269000),
        );
        // 歌名 100 + 歌手 30+15 + 时长 120 = 265
        assert_eq!(sc, 265);
    }

    #[test]
    fn artist_mismatch_is_penalized_below_threshold() {
        // 同名不同人：歌名 100 - 歌手不匹配 50 = 50 < 60 门槛 → 拒选
        let sc = score_candidate(
            "晴天", &artists(&["某人Cover"]), 269000, "晴天", &["周杰伦".into()], None,
        );
        assert!(sc < MIN_MATCH_SCORE);
    }

    #[test]
    fn duration_mismatch_penalized() {
        // 歌名歌手都对但时长差 30s：100+45-80 = 65，仍然过线但明显降分
        let sc = score_candidate(
            "晴天", &artists(&["周杰伦"]), 239000, "晴天", &["周杰伦".into()], Some(269000),
        );
        assert_eq!(sc, 65);
    }

    #[test]
    fn live_version_penalized() {
        let base = score_candidate(
            "晴天", &artists(&["周杰伦"]), 0, "晴天", &["周杰伦".into()], None,
        );
        let live = score_candidate(
            "晴天 (Live)", &artists(&["周杰伦"]), 0, "晴天", &["周杰伦".into()], None,
        );
        // Live 版歌名带后缀：歌名匹配等级从精确(100)降为包含(40)，再加
        // 版本词惩罚(-60)，总分必须显著低于原版
        assert!(live <= base - 60, "live={} base={}", live, base);
        assert!(live < MIN_MATCH_SCORE + 45, "live={} 应接近被拒选", live);
    }

    #[test]
    fn query_with_marker_not_penalized() {
        // 用户明确搜 Live 版：候选 Live 不惩罚
        let sc = score_candidate(
            "晴天 (Live)", &artists(&["周杰伦"]), 0, "晴天 Live", &["周杰伦".into()], None,
        );
        assert!(sc >= MIN_MATCH_SCORE);
    }

    #[test]
    fn multi_artist_partial_match() {
        // 合唱曲：查询两个歌手只中一个 → 30 分，无全中奖励
        let sc = score_candidate(
            "曲", &artists(&["甲", "乙"]), 0, "曲", &["甲".into(), "丙".into()], None,
        );
        // 歌名 100 + 歌手 30 - 全中未达成 = 130
        assert_eq!(sc, 130);
    }
}

#[cfg(test)]
mod payload_key_tests {
    use super::*;

    /// 任务书场景 1：同名同歌手不同 song_id → 必须是不同的缓存身份
    #[test]
    fn same_title_artist_different_ids_are_distinct() {
        let a = payload_key(Some(100), "晴天", "周杰伦");
        let b = payload_key(Some(200), "晴天", "周杰伦");
        assert_ne!(a, b);
        assert_eq!(a, "id:100");
        assert_eq!(b, "id:200");
    }

    /// 场景 2：先请求 ID A 再请求 ID B（顺序无关的身份）
    #[test]
    fn request_order_a_then_b() {
        let ka = payload_key(Some(100), "晴天", "周杰伦");
        let kb = payload_key(Some(200), "晴天", "周杰伦");
        // A 的缓存绝不会被 B 命中，反之亦然
        assert_ne!(ka, kb);
        // 再请求一次 A（重复播放同一首）
        assert_eq!(payload_key(Some(100), "晴天", "周杰伦"), ka);
    }

    /// 场景 3：反序（先 B 后 A）身份同样稳定
    #[test]
    fn request_order_b_then_a() {
        let kb = payload_key(Some(200), "晴天", "周杰伦");
        let ka = payload_key(Some(100), "晴天", "周杰伦");
        assert_ne!(kb, ka);
        assert_eq!(payload_key(Some(200), "晴天", "周杰伦"), kb);
    }

    /// 场景 4：搜索请求与精确 ID 请求交替 → 不同命名空间互相隔离
    #[test]
    fn search_and_id_namespaces_isolated() {
        let search = payload_key(None, "晴天", "周杰伦");
        let by_id = payload_key(Some(100), "晴天", "周杰伦");
        // ID 请求绝不命中搜索路径的缓存（前缀隔离）
        assert_ne!(search, by_id);
        assert!(search.starts_with("t:"));
        assert!(by_id.starts_with("id:"));
    }

    /// 补充：无 ID 路径的归一身份（空白/大小写差异同身份）
    #[test]
    fn search_key_normalized() {
        assert_eq!(
            payload_key(None, "晴天", "周杰伦"),
            payload_key(None, "晴天 ", "周 杰 伦")
        );
    }

    /// 补充：ID 身份与标题无关（标题字符串变化不影响 id: 键）
    #[test]
    fn id_key_ignores_title_drift() {
        assert_eq!(
            payload_key(Some(100), "晴天", "周杰伦"),
            payload_key(Some(100), "晴 天（Live）", "周杰伦")
        );
    }
}

#[cfg(test)]
mod proxy_route_tests {
    use super::*;

    #[test]
    fn parses_common_proxy_forms() {
        assert_eq!(
            parse_proxy_host_port("http://127.0.0.1:7897"),
            Some(("127.0.0.1".into(), 7897))
        );
        // 带账号密码
        assert_eq!(
            parse_proxy_host_port("http://user:pw@10.0.0.1:3128"),
            Some(("10.0.0.1".into(), 3128))
        );
        // 省略 scheme
        assert_eq!(
            parse_proxy_host_port("127.0.0.1:8080"),
            Some(("127.0.0.1".into(), 8080))
        );
        // socks5 + 主机名
        assert_eq!(
            parse_proxy_host_port("socks5://localhost:1080"),
            Some(("localhost".into(), 1080))
        );
        // 省略端口 → 用 scheme 默认端口
        assert_eq!(
            parse_proxy_host_port("https://proxy.example.com/"),
            Some(("proxy.example.com".into(), 443))
        );
    }

    #[test]
    fn rejects_unparseable_proxy() {
        assert_eq!(parse_proxy_host_port(""), None);
        assert_eq!(parse_proxy_host_port("   "), None);
        assert_eq!(parse_proxy_host_port("http://"), None);
    }

    /// 真实探测：起一个本地监听端口（应判可用），再指向一个必然没人监听的端口
    /// （应判失联）。不读写进程环境变量，不影响其他测试
    #[test]
    fn probes_live_and_dead_loopback_ports() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let live = listener.local_addr().unwrap().to_string();
        // 找一个确定空闲的端口后立刻释放它，作为"失联代理"地址
        let dead_addr = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
            l.local_addr().unwrap().port()
        };
        assert!(!loopback_proxy_dead([format!("http://{live}")]));
        assert!(loopback_proxy_dead([format!("http://127.0.0.1:{dead_addr}")]));
        // 远端代理不探测 → 不判失联
        assert!(!loopback_proxy_dead(["http://10.255.255.1:9999".to_string()]));
        // 垃圾值忽略
        assert!(!loopback_proxy_dead(["".to_string(), "http://".to_string()]));
    }

    /// 真实网络端到端：在本机"环境变量代理已失效"的条件下仍能取到歌词。
    /// 依赖网络与运行环境，默认忽略；手动运行：
    ///   HTTPS_PROXY=http://127.0.0.1:1 HTTP_PROXY=http://127.0.0.1:1     ///     cargo test e2e_lyric_with_dead_env_proxy -- --ignored --nocapture
    #[test]
    #[ignore]
    fn e2e_lyric_with_dead_env_proxy() {
        let was_dead = env_loopback_proxy_dead();
        let client = NeteaseClient::new();
        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let raw = rt
            .block_on(client.fetch_lyric(2309212))
            .expect("lyric fetch should succeed via route fallback");
        assert!(
            raw.lrc.contains("A New Day Has Come"),
            "unexpected lyric: {}",
            &raw.lrc[..raw.lrc.len().min(60)]
        );
        // 这首歌有中文翻译与逐字歌词，两个字段都应被带回
        assert!(raw.tlyric.contains("新的一天"), "tlyric 缺失");
        assert!(raw.timed.as_deref().is_some_and(|t| t.contains("[3120,5910]")), "yrc 缺失");
        // 只有"代理确实失联"的前提下，才应记住直连偏好；代理正常时不应切直连
        assert_eq!(client.pref.prefer_direct(), was_dead, "直连偏好应与代理是否失联一致");
    }

    #[test]
    fn loopback_detection() {
        for h in ["127.0.0.1", "localhost", "LOCALHOST", "::1", "[::1]", "127.5.6.7"] {
            assert!(is_loopback_host(h), "{h} 应判为回环");
        }
        for h in ["10.0.0.1", "proxy.example.com", "192.168.1.2", "0.0.0.0"] {
            assert!(!is_loopback_host(h), "{h} 不应判为回环");
        }
    }
}

#[cfg(test)]
mod lyric_parse_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_v1_fields() {
        let v = json!({
            "pureMusic": false,
            "lrc": {"version": 1, "lyric": "[00:03.540]A New Day Has Come"},
            "tlyric": {"version": 1, "lyric": "[00:03.540]新的一天已经来临"},
            "romalrc": {"version": 0, "lyric": ""},
            "yrc": {"version": 1, "lyric": "[3120,5910](3120,120,0)A (3240,1410,0)New"},
            "ytlrc": {"version": 1, "lyric": "[00:03.120]新的一天已经来临"},
            "yromalrc": {"version": 0, "lyric": ""}
        });
        let raw = parse_v1(&v);
        assert_eq!(raw.lrc, "[00:03.540]A New Day Has Come");
        assert_eq!(raw.tlyric, "[00:03.540]新的一天已经来临");
        assert_eq!(raw.ytlrc, "[00:03.120]新的一天已经来临");
        assert_eq!(
            raw.timed.as_deref(),
            Some("[3120,5910](3120,120,0)A (3240,1410,0)New")
        );
        assert_eq!(raw.pure_music, Some(false));
    }

    #[test]
    fn pure_music_response() {
        let v = json!({
            "pureMusic": true,
            "briefDesc": "x",
            "lrc": {"version": 0, "lyric": "{\"t\":0,\"c\":[{\"tx\":\"作曲: \"}]}\n[00:05.00]纯音乐，请欣赏\n"},
            "yrc": {"version": 0, "lyric": ""}
        });
        let raw = parse_v1(&v);
        assert_eq!(raw.pure_music, Some(true));
        assert!(raw.lrc.contains("纯音乐"));
        assert_eq!(raw.timed, None);
        assert_eq!(raw.tlyric, "");
    }

    /// 空串一律归一为 None/空，前端不必区分"缺失"与"空"
    #[test]
    fn empty_blocks_normalize() {
        let v = json!({"lrc": {"lyric": "[00:01.00]a"}, "yrc": {"lyric": ""},
                       "qrc": {"lyric": "[100,200](100,50,0)a"}, "tlyric": {"lyric": ""}});
        let raw = parse_v1(&v);
        assert_eq!(raw.timed.as_deref(), Some("[100,200](100,50,0)a"));
        assert_eq!(raw.tlyric, "");
        assert_eq!(raw.pure_music, None);
    }

    /// 字段类型异常（接口改版/风控页）不得 panic
    #[test]
    fn malformed_response_does_not_panic() {
        let v = json!({"lrc": "oops", "tlyric": null, "pureMusic": "yes", "yrc": {"lyric": 42}});
        let raw = parse_v1(&v);
        assert_eq!(raw, LyricRaw::default());
        assert_eq!(parse_legacy(&json!({"lrc": {"lyric": "[00:01.00]x"}})).lrc, "[00:01.00]x");
        assert_eq!(parse_legacy(&serde_json::Value::Null), LyricRaw::default());
    }

    /// 旧版缓存文件（没有翻译等新字段）必须能读出来，且 schema=0 会被判过期
    #[test]
    fn old_cache_payload_deserializes() {
        let old = json!({
            "song_id": 1, "title": "t", "artist": "a", "duration_ms": null,
            "lrc": "[00:01.00]x", "timed": null, "cover_url": null, "cover_b64": null,
            "source": "netease-public"
        });
        let p: LyricPayload = serde_json::from_value(old).expect("old cache must parse");
        assert_eq!(p.schema, 0);
        assert!(p.schema < LYRIC_SCHEMA);
        assert_eq!(p.tlyric, "");
        assert_eq!(p.pure_music, None);
    }
}
