#!/bin/sh
set -e
Xvfb "$DISPLAY" -screen 0 "${WIDTH}x${HEIGHT}x24" -nolisten tcp &
until xdpyinfo >/dev/null 2>&1; do sleep 0.1; done
openbox &
x11vnc -display "$DISPLAY" -forever -shared -nopw -localhost -quiet &
websockify --web /usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &
while true; do
  firefox-esr --new-instance --width "$WIDTH" --height "$HEIGHT" "$START_URL" || true
  sleep 1
done
