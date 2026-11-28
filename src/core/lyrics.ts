// 歌词获取：Rust 侧负责网络与缓存，这里把接口返回解析成可用的一套歌词
// （请求状态机见 lyricsession.ts）。
import { invoke } from "@tauri-apps/api/core";
import {
  parseLrc,
  parseYrc,
  parseTrans,
  makeTransLookup,
  detectLang,
} from "./lyricparse";
import { LyricSession, type LoadResult } from "./lyricsession";

export { LyricSession };
export type {
  FailKind,
  LoadResult,
  LoadedLyrics,
  LyricSessionCallbacks,
  TrackInfo,
} from "./lyricsession";

export interface LyricPayload {
  song_id: number;
  title: string;
  artist: string;
  duration_ms: number | null;
  lrc: string;
  timed: string | null;
  cover_url: string | null;
  cover_b64: string | null;
  source: string;
  /** 逐句中文翻译（LRC，时间戳对齐 lrc） */
  tlyric: string;
  /** 逐字歌词对应的中文翻译（LRC，时间戳对齐 yrc 行首） */
  ytlrc: string;
  /** 网易标注的纯音乐标志（接口未提供时为 null） */
  pure_music: boolean | null;
  /** 缓存格式版本 */
  schema: number;
}

/** 用真实网络与窗口定时器创建歌词请求会话（界面模块使用） */
export function createLyricSession(): LyricSession {
  return new LyricSession({
    fetch: fetchLyrics,
    setTimer: (fn, ms) => window.setTimeout(fn, ms),
    clearTimer: (id) => window.clearTimeout(id),
  });
}

/** 取一次歌词并解析。不缓存、不重试，结果分类交给 LyricSession */
export async function fetchLyrics(
  title: string,
  artist: string,
  durationMs: number | null,
  songId: number | null
): Promise<LoadResult> {
  try {
    const payload = await invoke<LyricPayload>("fetch_lyrics", {
      title,
      artist,
      durationMs,
      songId,
    });
    const lines = parseLrc(payload.lrc);
    const kar = payload.timed ? parseYrc(payload.timed) : [];
    // 纯音乐：优先用网易的标志；没有标志时沿用启发式（网易会给纯音乐标
    // "纯音乐，请欣赏"，行数很少且命中关键词）
    const joined = lines.map((l) => l.text).join("|");
    const instrumental =
      payload.pure_music === true ||
      // 整句和逐字歌词都没有才算没歌词（只有逐字歌词的歌不能当纯音乐丢掉）
      (lines.length === 0 && kar.length === 0) ||
      (lines.length > 0 && lines.length <= 4 && /纯音乐|请欣赏|instrumental/i.test(joined));
    const origTexts = lines.length
      ? lines.map((l) => l.text)
      : kar.map((l) => l.words.map((w) => w.text).join(""));
    const lang = detectLang(origTexts);
    const transLrc = parseTrans(payload.tlyric);
    const transKar = parseTrans(payload.ytlrc);
    void invoke("debug_log", {
      msg: `lyrok lines=${lines.length} kar=${kar.length} trans=${transLrc.length}/${transKar.length} lang=${lang} inst=${instrumental}`,
    }).catch(() => {});
    return {
      fail: "",
      message: "",
      lyrics: {
        songId: payload.song_id,
        lines: instrumental ? [] : lines,
        kar: instrumental ? [] : kar,
        transAtLrc: makeTransLookup(transLrc),
        transAtKar: makeTransLookup(transKar, transLrc),
        hasTrans: transLrc.length > 0 || transKar.length > 0,
        lang,
        instrumental,
        durationMs: payload.duration_ms ?? 0,
        coverB64: payload.cover_b64 ?? "",
      },
    };
  } catch (e) {
    const message = String(e);
    // Rust 侧的错误带结构化前缀；认不出来的按网络问题处理（可重试）
    const fail = message.startsWith("net:")
      ? "net"
      : message.startsWith("nomatch:")
        ? "nomatch"
        : message.startsWith("nolyric:")
          ? "nolyric"
          : "net";
    void invoke("debug_log", {
      msg: `lyrfail(${fail}) "${title}": ${message.slice(0, 140)}`,
    }).catch(() => {});
    return { lyrics: null, fail, message };
  }
}
