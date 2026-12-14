#!/bin/zsh
set -euo pipefail
readonly integration="${0:A:h}"
readonly fixture="$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/quick-transfer-service-test.XXXXXXXX")"
trap '/bin/rm -rf -- "$fixture"' EXIT
readonly services="$fixture/Services"
readonly source="$integration/发送到其他设备.workflow"
readonly target="$services/快传-发送到其他设备.workflow"
readonly foreign="$services/发送到其他设备.workflow"
/bin/mkdir -p "$services"
/usr/bin/ditto "$source" "$foreign"
/usr/libexec/PlistBuddy -c 'Set :CFBundleIdentifier com.example.another-app' "$foreign/Contents/Info.plist"
readonly before="$(/usr/bin/shasum -a 256 "$foreign/Contents/Info.plist")"
/bin/zsh "$integration/install-service.zsh" --services-dir "$services" --no-refresh
/bin/zsh "$integration/install-service.zsh" --services-dir "$services" --no-refresh
[[ -f "$target/Contents/document.wflow" ]]
[[ "$(/usr/bin/shasum -a 256 "$foreign/Contents/Info.plist")" == "$before" ]]
/bin/zsh "$integration/uninstall-service.zsh" --services-dir "$services" --no-refresh
/bin/zsh "$integration/uninstall-service.zsh" --services-dir "$services" --no-refresh
[[ ! -e "$target" && -d "$foreign" ]]
/usr/bin/ditto "$foreign" "$target"
if /bin/zsh "$integration/install-service.zsh" --services-dir "$services" --no-refresh 2>/dev/null; then
  print -u2 -- '错误覆盖了其他应用的服务。'; exit 1
fi
if /bin/zsh "$integration/uninstall-service.zsh" --services-dir "$services" --no-refresh 2>/dev/null; then
  print -u2 -- '错误删除了其他应用的服务。'; exit 1
fi
[[ "$(/usr/bin/shasum -a 256 "$foreign/Contents/Info.plist")" == "$before" ]]
[[ -f "$target/Contents/Info.plist" ]]
print -r -- '服务隔离安装、幂等、卸载及异主保护通过；未修改真实Library/Services。'
