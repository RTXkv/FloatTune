// 给界面验证页（harness/index.html）准备真实的歌词数据。
// 用法：node harness/fetch.mjs        （需要能访问 music.163.com）
// 输出 harness/.data/{ja,de,en}.txt —— 含完整歌词，只放本地，不入库。
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, ".data");
mkdirSync(outDir, { recursive: true });

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
  Referer: "https://music.163.com",
};
const json = async (url) => {
  const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
};

// 日语：优先挑带逐字歌词（yrc + ytlrc）的条目，才能验证卡拉OK样式下的译文
const TARGETS = [
  ["ja", "紅蓮華 LiSA", true],
  ["de", "Du Hast Rammstein", false],
  ["en", "A New Day Has Come Celine Dion", true],
  ["inst", "Flower Dance DJ Okawari", false], // 纯音乐
];

for (const [key, query, wantYrc] of TARGETS) {
  const search = await json(
    `https://music.163.com/api/search/get?s=${encodeURIComponent(query)}&type=1&limit=8&offset=0`
  );
  const songs = search?.result?.songs ?? [];
  if (!songs.length) throw new Error(`搜不到: ${query}`);
  let picked = null;
  for (const song of songs) {
    const lyric = await json(
      `https://music.163.com/api/song/lyric/v1?os=pc&id=${song.id}&lv=-1&kv=-1&tv=-1&rv=-1&yv=-1&yt=-1`
    );
    const hasYrc = !!(lyric?.yrc?.lyric && lyric?.ytlrc?.lyric);
    const hasTrans = !!(lyric?.tlyric?.lyric || lyric?.ytlrc?.lyric);
    if (!picked) picked = { song, lyric };
    // 纯音乐必须挑网易明确标注 pureMusic 的条目（有些条目带人声对白歌词，没被标注）
    const ok = key === "inst" ? lyric?.pureMusic === true : hasTrans && (!wantYrc || hasYrc);
    if (ok) {
      picked = { song, lyric };
      break;
    }
  }
  const out = {
    id: picked.song.id,
    name: picked.song.name,
    artist: picked.song.artists.map((a) => a.name).join("/"),
    dur: picked.song.duration,
    lyric: picked.lyric,
  };
  writeFileSync(join(outDir, `${key}.txt`), JSON.stringify(out));
  console.log(
    `${key}: 《${out.name}》 ${out.artist} (id ${out.id}) yrc=${!!picked.lyric?.yrc?.lyric} tlyric=${!!picked.lyric?.tlyric?.lyric} ytlrc=${!!picked.lyric?.ytlrc?.lyric}`
  );
}
