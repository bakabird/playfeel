#!/bin/sh
cd -- "$(dirname -- "$0")" || exit 1
if [ ! -t 0 ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
  for term in x-terminal-emulator gnome-terminal konsole xterm; do
    command -v "$term" >/dev/null 2>&1 || continue
    case "$term" in
      gnome-terminal) exec "$term" -- sh "$PWD/scripts/entry.sh" desktop ;;
      *) exec "$term" -e sh "$PWD/scripts/entry.sh" desktop ;;
    esac
  done
fi
exec sh ./scripts/entry.sh desktop
