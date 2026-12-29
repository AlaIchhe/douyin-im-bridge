#!/usr/bin/env bash
set -euo pipefail

mkdir -p /data/chrome-profile
rm -f /data/chrome-profile/SingletonLock /data/chrome-profile/SingletonCookie /data/chrome-profile/SingletonSocket
if [ ! -f /data/config.json ]; then
  cp /app/config.example.json /data/config.json
  echo "[entrypoint] initialized /data/config.json from config.example.json"
fi

export DISPLAY=:99
export XAUTHORITY=/tmp/.Xauthority
touch "$XAUTHORITY"
xauth add :99 . "$(mcookie)"

Xvfb :99 -screen 0 1280x800x24 -nolisten tcp -auth "$XAUTHORITY" &
for _ in $(seq 1 30); do
  xdpyinfo >/dev/null 2>&1 && break
  sleep 0.2
done

chromium \
  --no-sandbox \
  --disable-dev-shm-usage \
  --user-data-dir=/data/chrome-profile \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=33818 \
  --no-first-run \
  --no-default-browser-check \
  --window-size=1280,800 \
  --window-position=0,0 \
  --lang=zh-CN \
  --mute-audio \
  https://www.douyin.com/jingxuan &

for _ in $(seq 1 40); do
  curl -fsS http://127.0.0.1:33818/json/version >/dev/null 2>&1 && break
  sleep 0.25
done

if [ "${NOVNC_ENABLED:-true}" = "true" ]; then
  VNC_ARGS=(-display :99 -auth "$XAUTHORITY" -localhost -rfbport 5900 -forever -noxdamage -noclipboard -quiet)
  if [ -n "${NOVNC_PASSWORD:-}" ]; then
    printf '%s' "$NOVNC_PASSWORD" > /tmp/vnc.pass
    chmod 600 /tmp/vnc.pass
    VNC_ARGS+=(-passwdfile /tmp/vnc.pass)
  else
    VNC_ARGS+=(-nopw)
  fi
  x11vnc "${VNC_ARGS[@]}" &
  websockify --web=/usr/share/novnc "0.0.0.0:${NOVNC_PORT:-6080}" 127.0.0.1:5900 &
  echo "[entrypoint] noVNC ready on port ${NOVNC_PORT:-6080} (open /vnc.html to log in to Douyin once)"
fi

echo "[entrypoint] starting douyin-im-bridge..."
exec node /app/dist/cli.js start --config "${DOUYIN_BRIDGE_CONFIG:-/data/config.json}"
