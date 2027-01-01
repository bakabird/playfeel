#!/bin/sh
cd -- "$(dirname -- "$0")/.." || exit 1
task=$1
shift
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"

playfeel_node_ready() {
  command -v npm >/dev/null 2>&1 && node -e 'process.exit(parseInt(process.versions.node, 10) >= 24 ? 0 : 1)' >/dev/null 2>&1
}

playfeel_find_node() {
  playfeel_node_ready && return 0
  for dir in "$HOME/.volta/bin" "${NVM_DIR:-$HOME/.nvm}"/versions/node/v*/bin /opt/homebrew/opt/node@24/bin /usr/local/opt/node@24/bin; do
    [ -x "$dir/node" ] && [ -x "$dir/npm" ] || continue
    PATH="$dir:$PATH" playfeel_node_ready || continue
    export PATH="$dir:$PATH"
    return 0
  done
  return 1
}

if ! playfeel_find_node; then
  printf '%s\n' '请安装 Node.js 24 或更高版本和 npm，然后重新打开游感。' 'https://nodejs.org/en/download' >&2
  result=1
elif [ "$task" = desktop ]; then
  npm run --silent launch -- --desktop
  result=$?
else
  exec npm run --silent "$task" -- "$@"
fi
if [ "$task" = desktop ] && [ "$result" -ne 0 ] && [ -t 0 ]; then
  printf '%s' '启动失败。按回车键关闭窗口。' >&2
  read -r answer
fi
exit "$result"
