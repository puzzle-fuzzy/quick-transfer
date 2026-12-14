#!/bin/zsh
set -euo pipefail
readonly service_name='快传-发送到其他设备.workflow'
readonly service_id='com.yxswy.quick-transfer.send-files-service'
services_dir="$HOME/Library/Services"
refresh=1
while (( $# )); do
  case "$1" in
    --services-dir) (( $# >= 2 )) || exit 64; services_dir="$2"; shift 2 ;;
    --no-refresh) refresh=0; shift ;;
    *) print -u2 -- '不支持的服务卸载参数。'; exit 64 ;;
  esac
done
[[ "$services_dir" == /* && ! -L "$services_dir" ]] || exit 65
readonly target="$services_dir/$service_name"
[[ -e "$target" || -L "$target" ]] || exit 0
[[ -d "$target" && ! -L "$target" && -f "$target/Contents/Info.plist" ]] || { print -u2 -- '同名服务不是本应用所有，未删除。'; exit 65; }
[[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$target/Contents/Info.plist")" == "$service_id" ]] || { print -u2 -- '同名服务不是本应用所有，未删除。'; exit 65; }
/bin/rm -rf -- "$target"
if (( refresh )) && [[ "$services_dir" == "$HOME/Library/Services" && -x /System/Library/CoreServices/pbs ]]; then
  /System/Library/CoreServices/pbs -update >/dev/null 2>&1 || true
fi
