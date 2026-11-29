#!/bin/sh
set -e
trap 'kill 0; exit 0' INT TERM
rm -f "/tmp/.X11-unix/X${DISPLAY#:}" "/tmp/.X${DISPLAY#:}-lock"
Xvfb "$DISPLAY" -screen 0 "${WIDTH}x${HEIGHT}x24" -nolisten tcp &
until xdpyinfo >/dev/null 2>&1; do sleep 0.1; done
openbox &
if [ -n "$VNC_PASSWORD" ]; then auth="-passwd $VNC_PASSWORD"; else auth="-nopw"; fi
# shellcheck disable=SC2086
x11vnc -display "$DISPLAY" -forever -shared $auth -localhost -quiet &
websockify --web /usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &
while true; do
  firefox-esr --new-instance --width "$WIDTH" --height "$HEIGHT" "$START_URL" || true
  sleep 1
done
