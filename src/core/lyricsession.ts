// "当前这首歌的歌词"请求状态机。不依赖 Tauri 与 DOM（网络与定时器通过构造参数注入），
// 可直接用 Node 单测（见 lyricsession.test.ts）。卡片与条形各持有一个实例。
import type { KaraokeLine, LyricLang, LyricLine } from "./lyricparse";

/** 解析完成的一套歌词 */
export interface LoadedLyrics {
  songId: number;
  /** 整句歌词；纯音乐或没有歌词时为空 */
  lines: LyricLine[];
  kar: KaraokeLine[];
  /** 按整句歌词的时间查译文 */
  transAtLrc: (timeMs: number) => string;
  /** 按逐字行首时间查译文（逐字译文对不上时回退到整句译文） */
  transAtKar: (timeMs: number) => string;
  /** 是否带有任何译文 */
  hasTrans: boolean;
  /** 原文语种 */
  lang: LyricLang;
  /** 纯音乐或没有歌词 */
  instrumental: boolean;
  /** 歌曲时长（毫秒），0 = 未知 */
  durationMs: number;
  /** 搜索得到的封面（data URL），"" = 没有 */
  coverB64: string;
}

/** 失败分类："" = 没有失败；net = 网络/接口不可达（可重试）；nomatch / nolyric = 结论性失败 */
export type FailKind = "" | "net" | "nomatch" | "nolyric";

export interface LoadResult {
  lyrics: LoadedLyrics | null;
  fail: FailKind;
  message: string;
}

/** 发起歌词请求所需的曲目信息 */
export interface TrackInfo {
  title: string;
  artist: string;
  song_id: number | null;
  duration_ms: number;
  timeline_valid: boolean;
}

/** 取一次歌词并解析（不缓存、不重试） */
export type LyricFetcher = (
  title: string,
  artist: string,
  durationMs: number | null,
  songId: number | null
) => Promise<LoadResult>;

export interface LyricSessionCallbacks {
  /** 切到新歌：调用方清空当前歌词显示 */
  onReset(): void;
  /** 歌词数据就绪或更新：调用方刷新显示 */
  onLoaded(lyrics: LoadedLyrics): void;
}

export interface LyricSessionDeps {
  fetch: LyricFetcher;
  setTimer: (fn: () => void, ms: number) => number;
  clearTimer: (id: number) => void;
}

/** 网络失败后的重试退避：3s → 6s → 12s … 封顶 60s */
const NET_RETRY_BASE_MS = 3000;
const NET_RETRY_MAX_MS = 60_000;

/**
 * 解决的问题：
 * - 歌词样式从"关闭"切回其他样式时，当前这首歌要补加载（此前要等下一首）
 * - InfLink 的精确歌曲 ID 总是在切歌后约 1 秒才到，首次请求只能走搜索匹配。
 *   ID 到了之后若指向另一首歌，后台按 ID 换成准确的歌词（搜索结果保留到替换成功）
 * - 搜索低置信/无歌词时，ID 到了再按 ID 试一次（事件驱动，不靠定时器猜）
 * - 网络失败按指数退避重试，不再固定每 3 秒打一次接口
 * - 切歌时让在途请求的结果作废，旧歌的慢结果不会覆盖新歌
 */
export class LyricSession {
  private key = "";
  /** 每次重新发起请求 +1；回调据此丢弃过期结果 */
  private token = 0;
  private inflight = false;
  /** 网络失败的退避等待中 */
  private waiting = false;
  private loaded = false;
  /** 当前结果是否按精确 ID 取得 */
  private byExactId = false;
  /** 当前结果对应的歌曲 ID */
  private resolvedId = 0;
  /** 上一次请求携带的 ID（null = 走的搜索） */
  private requestedId: number | null = null;
  private failed: FailKind = "";
  /** 升级尝试过且失败的 ID，同一首歌内不再重复尝试 */
  private triedUpgradeId: number | null = null;
  private retries = 0;
  private timer = 0;
  private last: { t: TrackInfo; want: boolean; cb: LyricSessionCallbacks } | null = null;

  constructor(private deps: LyricSessionDeps) {}

  /** 每次曲目或设置变化时调用 */
  ensure(t: TrackInfo, want: boolean, cb: LyricSessionCallbacks): void {
    this.last = { t, want, cb };
    const key = `${t.title}|${t.artist}`;
    if (key !== this.key) {
      this.cancel();
      this.key = key;
      this.loaded = false;
      this.byExactId = false;
      this.resolvedId = 0;
      this.requestedId = null;
      this.failed = "";
      this.triedUpgradeId = null;
      this.retries = 0;
      cb.onReset();
    }
    if (!want || this.inflight || this.waiting) return;
    const sid = t.song_id ?? null;
    if (!this.loaded) {
      // 结论性失败之后，只有"现在有了之前没用过的精确 ID"才值得再试
      const awaitingId = this.failed === "nomatch" || this.failed === "nolyric";
      if (awaitingId && !(sid !== null && sid !== this.requestedId)) return;
      this.start(t, sid, cb, false);
      return;
    }
    // 已按搜索结果加载，而精确 ID 指向另一首歌：后台换成准确的
    if (!this.byExactId && sid !== null && sid !== this.resolvedId && sid !== this.triedUpgradeId) {
      this.start(t, sid, cb, true);
    }
  }

  /** 不再使用：作废在途请求与定时器 */
  dispose(): void {
    this.cancel();
    this.key = "";
  }

  private cancel(): void {
    this.token += 1;
    this.inflight = false;
    this.waiting = false;
    if (this.timer) {
      this.deps.clearTimer(this.timer);
      this.timer = 0;
    }
  }

  private start(t: TrackInfo, sid: number | null, cb: LyricSessionCallbacks, upgrade: boolean): void {
    this.inflight = true;
    this.requestedId = sid;
    const token = ++this.token;
    const durHint = t.timeline_valid && t.duration_ms > 0 ? t.duration_ms : null;
    void this.deps.fetch(t.title, t.artist, durHint, sid).then((r) => {
      // 已切歌，或已被更新的请求取代
      if (token !== this.token) return;
      this.inflight = false;
      const l = r.lyrics;
      const usable = !!l && (l.lines.length > 0 || l.kar.length > 0);
      if (l && (!upgrade || usable)) {
        this.loaded = true;
        this.byExactId = sid !== null;
        this.resolvedId = l.songId;
        this.failed = "";
        this.retries = 0;
        cb.onLoaded(l);
        return;
      }
      if (upgrade) {
        // 升级没换来更好的结果：保留现有歌词，本首歌内不再试
        this.triedUpgradeId = sid;
        return;
      }
      this.failed = r.fail;
      if (r.fail === "net") this.scheduleRetry();
      // nomatch / nolyric：等精确 ID 到位后由下一次 ensure 触发重试
    });
  }

  private scheduleRetry(): void {
    if (this.timer) return;
    const delay = Math.min(NET_RETRY_BASE_MS * 2 ** this.retries, NET_RETRY_MAX_MS);
    this.retries = Math.min(this.retries + 1, 6);
    this.waiting = true;
    this.failed = "";
    this.timer = this.deps.setTimer(() => {
      this.timer = 0;
      this.waiting = false;
      const last = this.last;
      if (last) this.ensure(last.t, last.want, last.cb);
    }, delay);
  }
}
