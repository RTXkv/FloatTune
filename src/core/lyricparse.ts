// 歌词文本解析的纯函数：LRC / 逐字(yrc) / 翻译对齐 / 语种识别。
// 不依赖 DOM 与 Tauri，可直接用 Node 单测（见同目录 *.test.ts）。

/** 整句歌词（LRC） */
export interface LyricLine {
  time: number;
  text: string;
}

/** 逐字歌词的一个字/词 */
export interface KaraokeWord {
  text: string;
  start: number;
  dur: number;
}

/** 逐字歌词的一行 */
export interface KaraokeLine {
  start: number;
  dur: number;
  words: KaraokeWord[];
}

/** 译文行 */
export interface TransLine {
  time: number;
  text: string;
}

/**
 * 原文语种。
 * - zh / ja / ko：按文字系统判定，可靠
 * - en / other：拉丁字母语言靠功能词统计区分（"other" = 英语以外的拉丁语系
 *   及其他一切非中英文语言）
 */
export type LyricLang = "zh" | "ja" | "ko" | "en" | "other";

// ---------------- 署名行 ----------------

// 带冒号的中文署名键。单字键（词/曲/译）必须有冒号，否则会误伤
// "词 不达意" 这类以单字开头的歌词
const CJK_COLON_KEYS =
  "作词|作詞|作曲|编曲|編曲|词曲|詞曲|填词|編詞|编词|制作人|製作人|出品人?|发行|發行|" +
  "监制|監製|统筹|統籌|企划|企劃|录音|錄音|混音|母带|母帶|和声|和聲|合声|合唱|吉他|贝斯|貝斯|" +
  "键盘|鍵盤|钢琴|鋼琴|弦乐|弦樂|打击乐|打擊樂|鼓|琵琶|二胡|编排|編排|编配|編配|改编|改編|" +
  "配唱|译词|譯詞|翻译|翻譯|演唱|原唱|翻唱|人声|人聲|混缩|缩混|縮混|后期|後期|" +
  "OP|SP|词|詞|曲|译|譯";
// 不带冒号、以空白分隔内容的键（只收两字以上的键）
const CJK_SPACE_KEYS =
  "作词|作詞|作曲|编曲|編曲|词曲|詞曲|填词|制作人|製作人|监制|監製|录音|錄音|混音|" +
  "和声|和聲|吉他|贝斯|貝斯|弦乐|弦樂|编配|編配|改编|改編";
// 英文署名键。必须有冒号——"Written by X" 这种不带冒号的不算，避免误伤歌词
const EN_KEYS =
  "lyrics?|lyricist|lyricists|music|composer|composers|composed|written|words|arranger|" +
  "arranged|arrangement|producer|produced|mix|mixed|mixing|mixer|engineer|engineered|" +
  "engineering|recorded|recording|vocals?|vocalist|guitar|guitars|bass|drums?|drummer|" +
  "keyboards?|strings|master(?:ed|ing)?|performed|performance";

const CREDIT_RE = new RegExp(
  "^(?:\\s*(?:" +
    CJK_COLON_KEYS +
    ")\\s*[:：]" +
    "|\\s*(?:" +
    CJK_SPACE_KEYS +
    ")\\s+\\S" +
    "|\\s*(?:" +
    EN_KEYS +
    ")\\s*(?:by\\b)?\\s*[:：]" +
    // "prod by xxx" / "mixed by xxx"：不带冒号的制作署名，正文不会这样开头
    "|\\s*(?:prod|produced|mixed|mastered)\\s+by\\s+\\S)",
  "i"
);

/**
 * 是否为歌词开头的署名行（作词/作曲/编曲…）。
 *
 * 网易的 LRC 把这些信息也做成带时间戳的行（"[00:00.000]作词 : 某某"），逐字歌词里
 * 甚至是一整行可点亮的"歌词"。不过滤的话，每首歌的前奏都会先把署名当歌词显示一遍。
 */
export function isCreditLine(text: string): boolean {
  return CREDIT_RE.test(text);
}

// ---------------- LRC ----------------

/**
 * 解析 LRC。支持一行多时间戳（[00:12.00][01:34.00]）。
 * - 默认丢弃署名行
 * - mergeSameTime：把时间戳相同的多行并成一行（译文常把一句长原文拆成两行）
 */
export function parseLrc(
  lrc: string,
  opts: { keepCredits?: boolean; mergeSameTime?: boolean } = {}
): LyricLine[] {
  const out: LyricLine[] = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (stamps.length === 0) continue;
    const text = raw.replace(/\[[^\]]*\]/g, "").trim();
    if (!text) continue;
    if (!opts.keepCredits && isCreditLine(text)) continue;
    for (const m of stamps) {
      const min = parseInt(m[1], 10);
      const sec = parseInt(m[2], 10);
      const fracRaw = m[3] ?? "0";
      const frac = parseInt(fracRaw.padEnd(3, "0").slice(0, 3), 10);
      out.push({ time: (min * 60 + sec) * 1000 + frac, text });
    }
  }
  out.sort((a, b) => a.time - b.time);
  return opts.mergeSameTime ? mergeSameTime(out) : out;
}

function mergeSameTime(lines: LyricLine[]): LyricLine[] {
  const out: LyricLine[] = [];
  for (const l of lines) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.time - l.time) <= 30) {
      last.text = `${last.text} ${l.text}`;
    } else {
      out.push({ ...l });
    }
  }
  return out;
}

/** 当前应该高亮的行下标（-1 = 还没到第一句） */
export function currentLineIndex(lines: LyricLine[], posMs: number): number {
  let idx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].time <= posMs) {
      idx = i;
      break;
    }
  }
  return idx;
}

// ---------------- 逐字歌词 ----------------

/**
 * 解析 yrc 文本。行格式: [行起始ms,行时长ms](字起始,字时长,0)字(字起始,字时长,0)字...
 * 元数据行（JSON）与非标准行自动跳过，署名行丢弃。
 */
export function parseYrc(yrc: string): KaraokeLine[] {
  const lines: KaraokeLine[] = [];
  for (const raw of yrc.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith("{")) continue;
    const m = t.match(/^\[(\d+),(\d+)\](.*)$/);
    if (!m) continue;
    const words: KaraokeWord[] = [];
    const re = /\((\d+),(\d+),\d+\)([^(]*)/g;
    let wm: RegExpExecArray | null;
    while ((wm = re.exec(m[3]))) {
      const text = wm[3];
      if (text) words.push({ text, start: +wm[1], dur: Math.max(1, +wm[2]) });
    }
    if (!words.length) continue;
    // 署名行在逐字歌词里也是一行，前奏时会被当成歌词显示出来
    if (isCreditLine(words.map((w) => w.text).join(""))) continue;
    lines.push({ start: +m[1], dur: +m[2], words });
  }
  lines.sort((a, b) => a.start - b.start);
  return lines;
}

/** 当前应显示的逐字行下标（-1 = 间奏/未开始） */
export function currentKaraokeIndex(lines: KaraokeLine[], pos: number): number {
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].start <= pos) idx = i;
    else break;
  }
  return idx;
}

// ---------------- 译文对齐 ----------------

/** 译文与原文行首允许的最大时间差（先找完全一致的，找不到再在范围内取最近的） */
const TRANS_TOLERANCE_MS = 600;

/** 解析译文 LRC（同一时间戳的多行并成一行） */
export function parseTrans(lrc: string): TransLine[] {
  return parseLrc(lrc, { mergeSameTime: true }) as TransLine[];
}

/**
 * 按原文行首时间查译文。返回的函数供每次心跳调用：同一时间点直接命中缓存，
 * 内部二分查找。
 *
 * fallback：第一份译文里找不到时的回退来源。逐字歌词的译文（ytlrc）时间戳
 * 偶尔与逐字行首对不上，而整句译文（tlyric）是全的——此时退而按时间就近取
 * 整句译文，宁可对得略松也不要整句没有译文。
 */
export function makeTransLookup(
  lines: TransLine[],
  fallback: TransLine[] = []
): (timeMs: number) => string {
  if (!lines.length && !fallback.length) return () => "";
  const nearest = (list: TransLine[], timeMs: number): TransLine | null => {
    let lo = 0;
    let hi = list.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].time <= timeMs) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    // 候选只可能是"最后一个不晚于 timeMs 的行"和"它后面的第一行"
    let best: TransLine | null = null;
    let bestD = Infinity;
    for (const c of [list[idx] ?? null, list[idx + 1] ?? null]) {
      if (!c) continue;
      const d = Math.abs(c.time - timeMs);
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    return best && bestD <= TRANS_TOLERANCE_MS ? best : null;
  };
  let lastTime = NaN;
  let lastText = "";
  return (timeMs: number) => {
    if (timeMs === lastTime) return lastText;
    const hit = nearest(lines, timeMs) ?? nearest(fallback, timeMs);
    lastTime = timeMs;
    lastText = hit ? hit.text : "";
    return lastText;
  };
}

// ---------------- 语种识别 ----------------

/**
 * 只在英语里有意义的功能词。刻意不含 is / was / me / we / in / a / no / so / on /
 * for / do / of / her 这类在德语、法语、西班牙语、北欧语里同样常见的词。
 */
const EN_MARKERS = new Set(
  (
    "the you and your it my to with this but are not that have has will just like know " +
    "they them their from when what were been would could should about again because " +
    "every only some these those never always together really i all he she his " +
    "dont cant wont aint youre im ive ill hes shes its lets theres were gonna wanna"
  ).split(" ")
);

/** 其他语言的常见功能词（德/法/西/葡/意/荷/北欧），同样避开英语同形词 */
const NON_EN_MARKERS = new Set(
  (
    // 德语
    "ich du dich mir mich und nicht die das der den dem des ist wir uns sie mit ein eine " +
    "einen einem auf im von zu zum zur dass wie wenn auch aus nur kein keine hab habe " +
    "hast bist mein deine dein soll wird kann muss ohne alles nichts noch schon hier " +
    "oder aber dann denn doch mal was immer nie wieder welt liebe herz leben nach durch " +
    // 法语
    "je tu il elle ils elles est et ne pas les des que qui dans avec sur nous vous mon " +
    "mes au sa cette ces mais comme encore jamais toujours bien tout toute tous vie amour " +
    "coeur cœur faire suis sommes etre être moi toi lui leur " +
    // 西班牙语
    "el en tu por con para un una los las se pero mas más como todo vida amor " +
    "corazon corazón siempre nunca quiero " +
    // 葡萄牙语
    "não nao voce você eu com mais assim gente tudo nada agora mundo " +
    // 意大利语
    "che di non più piu sei mio mia amore vita cuore tutto questa questo sempre mai nel " +
    "della sono " +
    // 荷兰语
    "ik jij je het een van niet wij jou mijn zijn ben bent heeft maar ook nog wel " +
    "wereld liefde hart " +
    // 北欧语
    "jag älskar alskar dig mig är ar och inte att som det för har vill kan aldrig " +
    "alltid kärlek karlek värld varld liv hjärta hjarta"
  ).split(" ")
);

/** 是否显示译文。auto = 非中文歌词才显示，英语除外 */
export function shouldShowTrans(mode: string, lang: LyricLang): boolean {
  if (mode === "always") return true;
  if (mode !== "auto") return false;
  return lang === "ja" || lang === "ko" || lang === "other";
}

const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const HANGUL_RE = /\p{Script=Hangul}/gu;
const HAN_RE = /\p{Script=Han}/gu;
const LATIN_RE = /\p{Script=Latin}/gu;
const LETTER_RE = /\p{L}/gu;

/**
 * 判定歌词语种。
 *
 * 文字系统优先：有假名 = 日语；有谚文 = 韩语；汉字不少于拉丁字母 = 中文。
 * 拉丁字母语言用功能词统计：英语证据压倒性多才算英语，否则算"其他"
 * （德语、法语、西班牙语、俄语转写……都归这里，一律需要译文）。
 * 判不出来（哼唱、纯符号）按英语处理——即不显示译文。
 */
export function detectLang(texts: string[]): LyricLang {
  const all = texts.join("\n");
  const count = (re: RegExp, s: string): number => (s.match(re) ?? []).length;

  // 任何假名都是日语的强特征
  if (count(KANA_RE, all) > 0) return "ja";
  if (count(HANGUL_RE, all) > 0) return "ko";

  // 逐行看是汉字为主还是拉丁字母为主，按行数定中文——中文歌夹一两段英文
  // 仍是中文歌（按字母个数算的话，一段英文就可能压过整首中文）
  let hanLines = 0;
  let latinLines = 0;
  for (const line of texts) {
    const h = count(HAN_RE, line);
    const l = count(LATIN_RE, line);
    if (h === 0 && l === 0) continue;
    if (h >= l) hanLines++;
    else latinLines++;
  }
  if (hanLines > 0 && hanLines >= latinLines) return "zh";

  // 非拉丁文字为主（西里尔、阿拉伯、泰文……）：需要译文
  if (count(LATIN_RE, all) * 2 < count(LETTER_RE, all)) return "other";

  const tokens = all.toLowerCase().match(/[\p{L}\p{M}']+/gu) ?? [];
  if (tokens.length === 0) return "en";
  let en = 0;
  let other = 0;
  let diacritics = 0;
  for (const t of tokens) {
    if (EN_MARKERS.has(t)) en++;
    else if (NON_EN_MARKERS.has(t)) other++;
    if (/[^\u0000-\u007F]/.test(t)) diacritics++;
  }
  // 变音字母（ä ö ü ß é ç ñ …）是"非英语"的证据，但封顶，免得零星外来词盖过功能词
  other += Math.min(diacritics, 3);
  if (other === 0) return "en";
  if (en === 0) return "other";
  return en * 4 >= other ? "en" : "other";
}
