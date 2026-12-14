#!/bin/zsh
set -euo pipefail

# The shipped workflow needs no Python, Node, account, or automation permission.
readonly service_name='发送到其他设备.workflow'
readonly installed_name='快传-发送到其他设备.workflow'
readonly service_id='com.yxswy.quick-transfer.send-files-service'
readonly source_dir="${0:A:h}/$service_name"
services_dir="$HOME/Library/Services"
refresh=1
while (( $# )); do
  case "$1" in
    --services-dir) (( $# >= 2 )) || exit 64; services_dir="$2"; shift 2 ;;
    --no-refresh) refresh=0; shift ;;
    *) print -u2 -- '不支持的服务安装参数。'; exit 64 ;;
  esac
done
[[ "$services_dir" == /* && ! -L "$services_dir" ]] || { print -u2 -- '服务目录无效。'; exit 65; }
readonly target="$services_dir/$installed_name"
[[ -f "$source_dir/Contents/Info.plist" ]] || exit 66
[[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$source_dir/Contents/Info.plist")" == "$service_id" ]] || exit 65
if [[ -e "$target" || -L "$target" ]]; then
  [[ -d "$target" && ! -L "$target" && -f "$target/Contents/Info.plist" ]] || { print -u2 -- '同名服务不是本应用所有，未修改。'; exit 65; }
  [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$target/Contents/Info.plist")" == "$service_id" ]] || { print -u2 -- '同名服务不是本应用所有，未修改。'; exit 65; }
  if /usr/bin/cmp -s "$source_dir/Contents/Info.plist" "$target/Contents/Info.plist" && /usr/bin/cmp -s "$source_dir/Contents/document.wflow" "$target/Contents/document.wflow"; then exit 0; fi
fi
/bin/mkdir -p "$services_dir"
staging="$(/usr/bin/mktemp -d "$services_dir/.quick-transfer-service.XXXXXXXX")"
function cleanup() {
  if [[ ! -e "$target" && -d "$staging/previous.workflow" ]]; then /bin/mv "$staging/previous.workflow" "$target"; fi
  /bin/rm -rf -- "$staging"
}
trap cleanup EXIT
/usr/bin/ditto "$source_dir" "$staging/$service_name"
if [[ -e "$target" ]]; then /bin/mv "$target" "$staging/previous.workflow"; fi
/bin/mv "$staging/$service_name" "$target"
if (( refresh )) && [[ "$services_dir" == "$HOME/Library/Services" && -x /System/Library/CoreServices/pbs ]]; then
  /System/Library/CoreServices/pbs -update >/dev/null 2>&1 || true
fi
