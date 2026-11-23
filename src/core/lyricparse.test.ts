import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseLrc,
  parseYrc,
  parseTrans,
  makeTransLookup,
  detectLang,
  isCreditLine,
  shouldShowTrans,
  currentLineIndex,
  currentKaraokeIndex,
} from "./lyricparse.ts";

// 取自网易歌词接口的真实返回形态：开头是结构化署名行，之后才是正文
const LRC = [
  '{"t":-1000,"c":[{"tx":"作曲: "},{"tx":"Stephan Moccio"}]}',
  "[00:00.000]作词 : Moccio, Nova",
  "[00:03.540]A New Day Has Come",
  "[00:09.47]A New Day Has Come",
  "[00:28.650]I was waiting for so long",
  "[00:34.450]For a miracle to come",
  "",
  "[ti:A New Day Has Come]",
].join("\n");

const YRC = [
  '{"t":0,"c":[{"tx":"作曲: "},{"tx":"Stephan Moccio"}]}',
  "[2670,330](2670,55,0)作(2725,55,0)词 (2780,55,0): (2835,55,0)Moccio(2890,55,0), (2945,55,0)Nova",
  "[3120,5910](3120,120,0)A (3240,1410,0)New (4650,1530,0)Day (6180,1530,0)Has (7710,1320,0)Come",
  "[28260,5310](28260,240,0)I (28500,300,0)was (28800,840,0)waiting",
].join("\n");

// ---------------- LRC ----------------

test("parseLrc 解析时间戳与正文，跳过结构化行和元数据行", () => {
  const lines = parseLrc(LRC);
  assert.deepEqual(
    lines.map((l) => [l.time, l.text]),
    [
      [3540, "A New Day Has Come"],
      [9470, "A New Day Has Come"],
      [28650, "I was waiting for so long"],
      [34450, "For a miracle to come"],
    ]
  );
});

test("parseLrc 默认丢弃署名行，keepCredits 可保留", () => {
  assert.equal(parseLrc(LRC).length, 4);
  const kept = parseLrc(LRC, { keepCredits: true });
  assert.equal(kept.length, 5);
  assert.equal(kept[0].text, "作词 : Moccio, Nova");
});

test("parseLrc 支持一行多时间戳与 2 位小数秒", () => {
  const lines = parseLrc("[00:01.20][01:34.5]副歌\r\n[00:02]第二句");
  assert.deepEqual(
    lines.map((l) => l.time),
    [1200, 2000, 94500]
  );
  assert.ok(lines.every((l) => l.text.length > 0));
});

test("parseLrc 对空串与纯结构化内容返回空", () => {
  assert.deepEqual(parseLrc(""), []);
  assert.deepEqual(parseLrc('{"t":0,"c":[{"tx":"作曲: "}]}'), []);
});

test("currentLineIndex 在间奏返回 -1", () => {
  const lines = parseLrc(LRC);
  assert.equal(currentLineIndex(lines, 0), -1);
  assert.equal(currentLineIndex(lines, 3540), 0);
  assert.equal(currentLineIndex(lines, 9000), 0);
  assert.equal(currentLineIndex(lines, 99999), 3);
});

// ---------------- 署名行 ----------------

test("识别各种署名行", () => {
  const credits = [
    "作词 : Moccio, Nova",
    "作曲: 周杰伦",
    "编曲：钟兴民",
    "词：林夕",
    "曲: 陈小霞",
    "作词：唐恬",
    "制作人 : 陈镇川",
    "编曲 屠颖",
    "作詞：林夕",
    "Lyrics by: John Smith",
    "Producer：Someone",
    "Written By : X",
    "Mixed by：Y",
  ];
  for (const c of credits) assert.ok(isCreditLine(c), `应识别为署名行: ${c}`);
});

test("歌词正文不会被误判为署名行", () => {
  const lyrics = [
    "词不达意",
    "曲终人散",
    "作曲家在街角",
    "词 达意",
    "A New Day Has Come",
    "Music makes the people come together",
    "I wrote the words you never heard",
    "Written in the stars",
    "Mix it up",
    "Strings of my heart",
    "生活不止眼前的苟且",
    "",
  ];
  for (const l of lyrics) assert.ok(!isCreditLine(l), `不应判为署名行: ${l}`);
});

// ---------------- 逐字 ----------------

test("parseYrc 解析行与字，丢弃署名行和元数据行", () => {
  const lines = parseYrc(YRC);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].start, 3120);
  assert.equal(lines[0].dur, 5910);
  assert.equal(
    lines[0].words.map((w) => w.text).join(""),
    "A New Day Has Come"
  );
  assert.deepEqual(lines[0].words[1], { text: "New ", start: 3240, dur: 1410 });
  assert.equal(lines[1].words.length, 3);
});

test("parseYrc 按行首排序，空内容返回空", () => {
  assert.deepEqual(parseYrc(""), []);
  assert.deepEqual(parseYrc('{"t":0}\n[1,2](1,1,0)'), []);
  const sorted = parseYrc("[9000,10](9000,10,0)b\n[1000,10](1000,10,0)a");
  assert.deepEqual(
    sorted.map((l) => l.start),
    [1000, 9000]
  );
});

test("currentKaraokeIndex 前奏返回 -1", () => {
  const lines = parseYrc(YRC);
  assert.equal(currentKaraokeIndex(lines, 0), -1);
  assert.equal(currentKaraokeIndex(lines, 3120), 0);
  assert.equal(currentKaraokeIndex(lines, 28260), 1);
});

// ---------------- 译文对齐 ----------------

const TLRC = [
  "[00:03.540]新的一天已经来临",
  "[00:09.470]新的一天已经来临",
  "[00:28.650]漫长等待",
  "[00:34.450]等待奇迹的出现",
].join("\n");

test("译文按时间对齐原文行", () => {
  const orig = parseLrc(LRC);
  const look = makeTransLookup(parseTrans(TLRC));
  assert.deepEqual(
    orig.map((l) => look(l.time)),
    ["新的一天已经来临", "新的一天已经来临", "漫长等待", "等待奇迹的出现"]
  );
});

test("没有译文时返回空串；超出容差不算对齐", () => {
  assert.equal(makeTransLookup([])(1000), "");
  const look = makeTransLookup(parseTrans("[00:10.000]只有这一句"));
  assert.equal(look(10000), "只有这一句");
  assert.equal(look(10400), "只有这一句");
  assert.equal(look(10700), "");
  // 容差 600ms 以内（之前/之后）都算对齐
  assert.equal(look(9500), "只有这一句");
  assert.equal(look(10590), "只有这一句");
  assert.equal(look(9300), "");
  assert.equal(look(8999), "");
});

test("优先取时间戳完全一致的那一行", () => {
  const look = makeTransLookup(parseTrans("[00:10.000]第一句\n[00:10.400]第二句"));
  assert.equal(look(10000), "第一句");
  assert.equal(look(10400), "第二句");
});

test("同一时间戳的多条译文并成一行", () => {
  const t = parseTrans("[00:12.34]前半句\n[00:12.34]后半句\n[00:20.00]下一句");
  assert.deepEqual(
    t.map((l) => l.text),
    ["前半句 后半句", "下一句"]
  );
});

test("译文查找是纯函数式缓存：重复查询同一时间点结果稳定", () => {
  const look = makeTransLookup(parseTrans(TLRC));
  assert.equal(look(28650), look(28650));
  assert.equal(look(28650), "漫长等待");
});

// ---------------- 语种 ----------------

// 各语种测试语料都是为测试写的通用句子，不含任何真实歌词
const JA = ["君のことがずっと好きだった", "夢の中でまた会えたらいいな", "ありがとう、さよなら"];
const KO = ["너를 사랑해 나는 여기 있어", "오늘도 너를 기다려"];
const ZH = ["故事的小黄花从那年就飘着", "我在这里等你回来"];
const EN = [
  "I was waiting for so long",
  "For a miracle to come",
  "You know that I would never let you go",
  "It's just the way that we have always been",
];
const DE = [
  "Du hast mich gefragt und ich hab nichts gesagt",
  "Ich will dich hier, du bist alles was ich habe",
  "Wir sind wieder hier und die Nacht ist noch nicht vorbei",
];
const FR = [
  "Je ne sais pas quoi faire",
  "Mais tu es toujours là et je pense à toi",
  "Nous avons toute la vie devant nous",
];
const RU = ["Я тебя никогда не забуду", "Ты всегда здесь со мной"];

test("按文字系统识别：日/韩/中", () => {
  assert.equal(detectLang(JA), "ja");
  assert.equal(detectLang(KO), "ko");
  assert.equal(detectLang(ZH), "zh");
});

test("拉丁字母语言靠功能词：英语不算外语，德/法算", () => {
  assert.equal(detectLang(EN), "en");
  assert.equal(detectLang(DE), "other");
  assert.equal(detectLang(FR), "other");
});

test("非拉丁文字（西里尔）归入需要译文", () => {
  assert.equal(detectLang(RU), "other");
});

test("混有少量英文词的外语仍是外语；混有零星外语词的英语仍是英语", () => {
  assert.equal(detectLang([...DE, "Oh baby yeah yeah", "Baby I love you tonight"]), "other");
  assert.equal(detectLang([...EN, "C'est la vie, mon ami", "café"]), "en");
});

test("中文歌里的英文句子不改变中文判定", () => {
  assert.equal(detectLang([...ZH, ...EN.slice(0, 2)]), "zh");
});

test("判不出来（哼唱/符号）按英语处理，即不显示译文", () => {
  assert.equal(detectLang(["La la la la la", "Oh oh oh", "Hmm mm", ""]), "en");
  assert.equal(detectLang([]), "en");
});

test("只有变音字母、没有功能词的短句也算外语", () => {
  assert.equal(detectLang(["Über den Wolken", "Tür auf, Herz aus"]), "other");
});

test("shouldShowTrans：auto 对非中文且非英语生效", () => {
  assert.equal(shouldShowTrans("auto", "ja"), true);
  assert.equal(shouldShowTrans("auto", "ko"), true);
  assert.equal(shouldShowTrans("auto", "other"), true);
  assert.equal(shouldShowTrans("auto", "en"), false);
  assert.equal(shouldShowTrans("auto", "zh"), false);
  assert.equal(shouldShowTrans("always", "en"), true);
  assert.equal(shouldShowTrans("always", "zh"), true);
  assert.equal(shouldShowTrans("off", "ja"), false);
  assert.equal(shouldShowTrans("乱填的值", "ja"), false);
});

test("补充署名形态：合声/原唱/OP 与不带冒号的 prod by", () => {
  for (const c of ["合声：周杰伦", "原唱: 张三", "OP：某传媒", "SP: 某唱片", "prod by Bizy", "Prod By Someone", "Mixed by DJ X", "钢琴：李四", "后期：王五"]) {
    assert.ok(isCreditLine(c), `应识别为署名行: ${c}`);
  }
  for (const l of ["Prod me up before you go go", "OP 和 SP 不是歌词开头会有的词", "钢琴声在夜里响起"]) {
    assert.ok(!isCreditLine(l), `不应判为署名行: ${l}`);
  }
});

test("逐字译文对不上时，回退到整句译文", () => {
  // 逐字行首 3120，逐字译文只覆盖了别的行；整句译文在 3540（偏 420ms，在容差内）
  const ytl = parseTrans("[00:09.120]第二句译文");
  const tl = parseTrans("[00:03.540]第一句译文\n[00:09.470]第二句译文");
  const look = makeTransLookup(ytl, tl);
  assert.equal(look(3120), "第一句译文");
  // 逐字译文有精确匹配时优先用它
  assert.equal(look(9120), "第二句译文");
  // 两边都没有 → 空
  assert.equal(look(60000), "");
  // 没有回退来源时保持原行为
  assert.equal(makeTransLookup(ytl)(3120), "");
});
