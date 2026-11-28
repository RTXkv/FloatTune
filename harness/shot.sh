#!/usr/bin/env bash
# 给界面验证页批量截图。用法：
#   1. 先在项目根目录启动开发服务器：  npx vite
#   2. node harness/fetch.mjs            （首次需要，准备真实歌词数据）
#   3. bash harness/shot.sh              （截图输出到 harness/shots/，不入库）
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/harness/shots"
EDGE="${EDGE:-/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe}"
URL="http://localhost:1420/harness/index.html"
mkdir -p "$OUT"
rm -f "$OUT"/*.png
# 浏览器配置目录放系统临时目录，不能放项目里：开发服务器会监听整个项目根目录，
# 撞上被浏览器锁住的缓存文件（EBUSY）会直接崩溃
PROF_ROOT="$(cygpath -m "${TEMP:-/tmp}")/floatune-harness"
mkdir -p "$PROF_ROOT"

# 名称|查询串|内容宽|内容高|放大倍数（浏览器窗口最小宽 500，窄的窗口由验证页用 iframe 摆放）
SCENARIOS=(
  "card_karaoke_ja|win=card&song=ja&style=karaoke|250|236|2"
  "card_karaoke_de|win=card&song=de&style=karaoke|250|236|2"
  "card_karaoke_en|win=card&song=en&style=karaoke|250|236|2"
  "card_single_de|win=card&song=de&style=single|250|236|2"
  "card_scroll_ja|win=card&song=ja&style=scroll|250|236|2"
  "card_off|win=card&song=ja&style=off|250|236|2"
  "card_always_en|win=card&song=en&style=karaoke&trans=always|250|236|2"
  "strip_karaoke_ja|win=strip&song=ja&style=karaoke|620|56|2"
  "strip_single_de|win=strip&song=de&style=single|620|56|2"
  "strip_multi_de|win=strip&song=de&style=multi|620|56|2"
  "strip_scroll_ja|win=strip&song=ja&style=scroll|620|56|2"
  "settings|win=settings|440|640|1"
  # 运行中途的状态变化：switch= 切换歌词样式，track2= 切歌
  "card_sw_off_karaoke|win=card&song=ja&style=off&switch=karaoke|250|236|2"
  "card_sw_karaoke_scroll|win=card&song=de&style=karaoke&switch=scroll|250|236|2"
  "card_sw_scroll_single|win=card&song=ja&style=scroll&switch=single|250|236|2"
  "card_track_inst|win=card&song=ja&style=karaoke&track2=inst|250|236|2"
  "card_track_change|win=card&song=de&style=single&track2=ja|250|236|2"
  "strip_sw_multi_karaoke|win=strip&song=ja&style=multi&switch=karaoke|620|56|2"
  "strip_sw_karaoke_multi|win=strip&song=ja&style=karaoke&switch=multi|620|56|2"
  "strip_sw_scroll_single|win=strip&song=de&style=scroll&switch=single|620|56|2"
  "strip_sw_single_scroll|win=strip&song=de&style=single&switch=scroll|620|56|2"
  "strip_track_change|win=strip&song=de&style=single&track2=ja|620|56|2"
)

for s in "${SCENARIOS[@]}"; do
  IFS='|' read -r name query w h scale <<<"$s"
  # 每张图独立的配置目录：共用目录时新进程会把请求交给尚未退出的旧进程
  "$EDGE" --headless=new --disable-gpu --hide-scrollbars --no-first-run \
    --user-data-dir="$PROF_ROOT/prof-$name" --force-device-scale-factor=1 \
    --window-size=$((w * scale + 8)),$((h * scale + 8)) --virtual-time-budget=6000 \
    --screenshot="$OUT/$name.png" "$URL?$query&noanim=1&scale=$scale" >/dev/null 2>&1
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$OUT/$name.png" ] && break; sleep 1; done
  echo "$name: $(stat -c %s "$OUT/$name.png" 2>/dev/null || echo MISSING) bytes"
  rm -rf "$PROF_ROOT/prof-$name"
done
