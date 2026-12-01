#!/usr/bin/env bash
# 再現の道具の入口。 アプリを「この Mac の中のシグナリングサーバー」 向けに組み、
# scenario を流す (引数なし = 全部、 `serve` = 人が見るための常駐)。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$(cd "$HERE/../.." && pwd)"

if [ ! -d "$HERE/node_modules/peer" ] || [ ! -d "$HERE/node_modules/puppeteer-core" ]; then
  echo "[repro] installing harness dependencies"
  npm --prefix "$HERE" install --no-audit --no-fund
fi

echo "[repro] building the app against the local signaling server"
# --mode repro: .env.production を読まない (TURN の発行先などを持ち込まない)。
# 宛先は 127.0.0.1 の中継 (9711) だけ。
( cd "$APP" && \
  VITE_PEERJS_HOST=127.0.0.1 VITE_PEERJS_PORT=9711 VITE_PEERJS_PATH=/ \
  VITE_PEERJS_SECURE=false VITE_PEERJS_DEBUG=2 VITE_NETWORK_TRANSPORT=peerjs \
  ./node_modules/.bin/vite build --mode repro --outDir "$HERE/.build/dist" --emptyOutDir >/dev/null )

cd "$HERE"
exec node harness.mjs "$@"
