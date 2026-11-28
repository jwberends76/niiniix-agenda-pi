#!/usr/bin/env bash
set -euo pipefail

mkdir -p /data/chromium
chown -R pwuser:pwuser /data

Xvfb :99 -screen 0 1366x900x24 -ac +extension GLX +render -noreset &
sleep 1
x11vnc -display :99 -forever -shared -nopw -rfbport 5900 -quiet &
websockify --web=/usr/share/novnc 8099 127.0.0.1:5900 &

exec gosu pwuser:pwuser node /app/index.js
