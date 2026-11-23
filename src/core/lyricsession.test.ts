import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LyricSession,
  type FailKind,
  type LoadedLyrics,
  type LoadResult,
  type TrackInfo,
} from "./lyricsession.ts";

/** 一次成功的请求结果 */
function ok(songId: number, text = "歌词"): LoadResult {
  return {
    fail: "",
    message: "",
    lyrics: {
    songId,
    lines: [{ time: 0, text }],
    kar: [],
    transAtLrc: () => "",
    transAtKar: () => "",
    hasTrans: false,
    lang: "zh",
    instrumental: false,
    durationMs: 0,
    coverB64: "",
    },
  };
}

function fail(kind: FailKind): LoadResult {
  return { lyrics: null, fail: kind, message: kind };
}

const track = (title: string, songId: number | null = null): TrackInfo => ({
  title,
  artist: "歌手",
  song_id: songId,
  duration_ms: 0,
  timeline_valid: false,
});

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

/** 假的网络与定时器环境 */
function setup(responder: (title: string, songId: number | null) => Promise<LoadResult> | LoadResult) {
  const calls: Array<{ title: string; songId: number | null; dur: number | null }> = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const session = new LyricSession({
    fetch: async (title, _artist, dur, songId) => {
      calls.push({ title, songId, dur });
      return responder(title, songId);
    },
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => {},
  });
  const events: string[] = [];
  const cb = {
    onReset: () => events.push("reset"),
    onLoaded: (l: LoadedLyrics) => events.push(`loaded:${l.songId}`),
  };
  /** 触发所有已排队的退避定时器（模拟时间到点） */
  const fireTimers = () => {
    const pending = timers.splice(0, timers.length);
    for (const t of pending) t.fn();
  };
  return { session, calls, timers, events, cb, fireTimers };
}

test("新歌：先清空再加载，请求带上时长提示", async () => {
  const env = setup((t) => ok(1, t));
  const t = { ...track("歌A"), duration_ms: 200000, timeline_valid: true };
  env.session.ensure(t, true, env.cb);
  assert.deepEqual(env.events, ["reset"]);
  await flush();
  assert.deepEqual(env.events, ["reset", "loaded:1"]);
  assert.deepEqual(env.calls, [{ title: "歌A", songId: null, dur: 200000 }]);
});

test("歌词关闭时不发请求；切回开启后同一首歌补加载（无需等下一首）", async () => {
  const env = setup((t) => ok(1, t));
  const t = track("歌A");
  env.session.ensure(t, false, env.cb);
  await flush();
  assert.equal(env.calls.length, 0, "歌词关闭时不应请求");

  env.session.ensure(t, true, env.cb);
  await flush();
  assert.equal(env.calls.length, 1, "开启后应补加载");
  assert.deepEqual(env.events, ["reset", "loaded:1"]);
});

test("歌词关闭期间切歌：切回开启后加载的是新歌", async () => {
  const env = setup((t) => ok(1, t));
  env.session.ensure(track("歌A"), false, env.cb);
  await flush();
  env.session.ensure(track("歌B"), false, env.cb);
  await flush();
  env.session.ensure(track("歌B"), true, env.cb);
  await flush();
  assert.deepEqual(
    env.calls.map((c) => c.title),
    ["歌B"]
  );
});

test("搜索结果与精确 ID 一致时不重复请求", async () => {
  const env = setup((_t, sid) => ok(sid ?? 100));
  const t = track("歌A");
  env.session.ensure(t, true, env.cb);
  await flush();
  env.session.ensure({ ...t, song_id: 100 }, true, env.cb);
  await flush();
  assert.equal(env.calls.length, 1);
  assert.deepEqual(env.events, ["reset", "loaded:100"]);
});

test("精确 ID 晚到且指向另一首歌：后台按 ID 换成准确的歌词", async () => {
  const env = setup((_t, sid) => (sid === null ? fail("nomatch") : ok(sid!)));
  const t = track("歌A");
  // 首次只有标题（搜索低置信）→ 结论性失败，不重试
  env.session.ensure(t, true, env.cb);
  await flush();
  assert.equal(env.calls.length, 1);
  // 同样的信息再 ensure 多少次都不该再打接口
  env.session.ensure(t, true, env.cb);
  env.session.ensure(t, true, env.cb);
  await flush();
  assert.equal(env.calls.length, 1);
  // ID 到了 → 按 ID 取一次
  env.session.ensure({ ...t, song_id: 777 }, true, env.cb);
  await flush();
  assert.deepEqual(
    env.calls.map((c) => c.songId),
    [null, 777]
  );
  assert.deepEqual(env.events, ["reset", "loaded:777"]);
});

test("搜索成功但 ID 指向另一首歌：升级替换，旧结果保留到替换成功", async () => {
  let upgraded: LoadResult = ok(555, "准确歌词");
  const env = setup((_t, sid) => (sid === null ? ok(100, "搜索歌词") : upgraded));
  const t = track("歌A");
  env.session.ensure(t, true, env.cb);
  await flush();
  env.session.ensure({ ...t, song_id: 555 }, true, env.cb);
  await flush();
  assert.deepEqual(env.events, ["reset", "loaded:100", "loaded:555"]);
  // 升级完成后不再重复
  env.session.ensure({ ...t, song_id: 555 }, true, env.cb);
  await flush();
  assert.equal(env.calls.length, 2);
});

test("升级失败（网络/空歌词）时保留搜索结果，且同一首歌内不再反复尝试", async () => {
  // 第三种：按 ID 取回来的是空歌词（那个条目没有歌词）
  const emptyById = ok(0);
  emptyById.lyrics!.lines = [];
  for (const outcome of [fail("net"), fail("nolyric"), emptyById]) {
    const env = setup((_t, sid) => (sid === null ? ok(100, "搜索歌词") : outcome));
    // 先按搜索加载成功，然后精确 ID 才到
    const t = track("歌A");
    env.session.ensure(t, true, env.cb);
    await flush();
    const tWithId = { ...t, song_id: 555 };
    env.session.ensure(tWithId, true, env.cb);
    await flush();
    for (let i = 0; i < 5; i++) env.session.ensure(tWithId, true, env.cb);
    env.fireTimers();
    await flush();
    assert.deepEqual(env.events, ["reset", "loaded:100"], `outcome=${JSON.stringify(outcome)}`);
    assert.equal(env.calls.length, 2);
  }
});

test("网络失败按指数退避重试：3s → 6s → 12s，等待期间不重复请求", async () => {
  let netDown = true;
  const env = setup(() => (netDown ? fail("net") : ok(9)));
  const t = track("歌A");
  env.session.ensure(t, true, env.cb);
  await flush();
  assert.deepEqual(env.timers.map((x) => x.ms), [3000]);

  // 等待期间每秒的 ensure 都不应再发请求
  for (let i = 0; i < 20; i++) env.session.ensure(t, true, env.cb);
  await flush();
  assert.equal(env.calls.length, 1);

  env.fireTimers(); // 3s 到点，重试
  await flush();
  assert.deepEqual(env.timers.map((x) => x.ms), [6000]);
  env.fireTimers(); // 6s 到点，重试
  await flush();
  assert.deepEqual(env.timers.map((x) => x.ms), [12000]);
  assert.equal(env.calls.length, 3);
  assert.deepEqual(env.events, ["reset"], "失败期间不应触发 loaded");

  netDown = false;
  env.fireTimers(); // 12s 到点，这次成功
  await flush();
  assert.deepEqual(env.events, ["reset", "loaded:9"]);
  assert.equal(env.timers.length, 0, "成功后不应再留定时器");
});

test("退避等待中切歌：取消旧定时器，新歌立即请求", async () => {
  const env = setup((t) => (t === "歌A" ? fail("net") : ok(2)));
  env.session.ensure(track("歌A"), true, env.cb);
  await flush();
  assert.equal(env.timers.length, 1);
  env.session.ensure(track("歌B"), true, env.cb);
  await flush();
  assert.deepEqual(env.events, ["reset", "reset", "loaded:2"]);
  assert.deepEqual(
    env.calls.map((c) => c.title),
    ["歌A", "歌B"]
  );
});

test("切歌时在途请求作废：旧歌的慢结果不会覆盖新歌", async () => {
  let resolveA: (r: LoadResult) => void = () => {};
  const env = setup((t) => {
    if (t === "歌A") return new Promise<LoadResult>((res) => (resolveA = res));
    return ok(2, "新歌歌词");
  });
  const loaded: number[] = [];
  const cb = { onReset: () => {}, onLoaded: (l: LoadedLyrics) => loaded.push(l.songId) };
  env.session.ensure(track("歌A"), true, cb);
  env.session.ensure(track("歌B"), true, cb);
  await flush();
  resolveA(ok(1, "旧歌歌词迟到了"));
  await flush();
  assert.deepEqual(loaded, [2]);
});

test("在途请求期间重复 ensure 不会并发重复请求", async () => {
  let release: (r: LoadResult) => void = () => {};
  const env = setup(() => new Promise<LoadResult>((res) => (release = res)));
  const t = track("歌A");
  for (let i = 0; i < 10; i++) env.session.ensure(t, true, env.cb);
  await flush();
  assert.equal(env.calls.length, 1);
  release(ok(1));
  await flush();
  assert.deepEqual(env.events, ["reset", "loaded:1"]);
});

test("纯音乐（请求成功但无歌词）算已加载：带出时长/封面且不再重试", async () => {
  const env = setup((_t, sid) => {
    const r = ok(sid ?? 5);
    Object.assign(r.lyrics!, { lines: [], instrumental: true, durationMs: 180000, coverB64: "data:x" });
    return r;
  });
  const t = { ...track("纯音乐"), song_id: 5 };
  env.session.ensure(t, true, env.cb);
  await flush();
  assert.deepEqual(env.events, ["reset", "loaded:5"]);
  env.session.ensure(t, true, env.cb);
  env.fireTimers();
  await flush();
  assert.equal(env.calls.length, 1);
});

test("dispose 后在途结果不再回调", async () => {
  let release: (r: LoadResult) => void = () => {};
  const env = setup(() => new Promise<LoadResult>((res) => (release = res)));
  env.session.ensure(track("歌A"), true, env.cb);
  env.session.dispose();
  release(ok(1));
  await flush();
  assert.deepEqual(env.events, ["reset"]);
});
