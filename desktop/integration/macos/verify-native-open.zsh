#!/bin/zsh
set -euo pipefail
umask 077
app=''
prepare_only=0
while (( $# )); do
  case "$1" in
    --app) (( $# >= 2 )) || exit 64; app="$2"; shift 2 ;;
    --prepare-only) prepare_only=1; shift ;;
    *) print -u2 -- '用法：zsh verify-native-open.zsh --app /绝对路径/快传.app [--prepare-only]'; exit 64 ;;
  esac
done
if (( ! prepare_only )); then
  [[ "$app" == /* && -d "$app/Contents" && ! -L "$app" ]] || exit 65
  [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist")" == 'com.yxswy.quick-transfer' ]] || exit 65
fi
fixture="$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/quick-transfer-native-open.XXXXXXXX")"
first="$fixture/中文 空格 & [1].txt"
second="$fixture/引号' 与\$字面量-🐈.bin"
print -r -- 'Synthetic native file-open acceptance; no user data.' > "$first"
printf '\000\001\002\377' > "$second"
print -r -- "合成文件目录：$fixture"
print -r -- '预期：同一原生窗口完整列出这两份文件，保持待发且不自动发送。'
print -r -- '再在Finder中选择这两份文件，服务→发送到其他设备，核对热启动单窗口与完整多选。'
print -r -- '本脚本不安装服务、不控制Finder、不停止任何进程；验证完可只删除上述合成目录。'
if (( ! prepare_only )); then
  /usr/bin/open -a "$app" -- "$first" "$second"
fi
