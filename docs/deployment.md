# 域名与部署

记录日期：2026-12-14（Asia/Shanghai）。正式网页：[transfer.yxswy.com](https://transfer.yxswy.com)。域名用途沿用上级 [统一登记表](../../PROJECT_CONVENTIONS.md)。

## 当前发布

| 项目 | 已验证状态 |
| --- | --- |
| 版本 | `0.1.1`，应用源码提交 `53780fceae5d8b9dd85f5aaf20cfc09326521e83` |
| 发布目录 | `/opt/quick-transfer/releases/20261213T180547Z-53780fceae5d`；目录时间标识为 UTC，对应北京时间 2026-12-14 02:05:47 |
| 平台与构建 | Linux x86_64，Rust 1.100.0，锁定依赖离线构建；Linux release 模式的 30 项测试通过 |
| 二进制 SHA-256 | `6fe38e74ed1243a7a39c2a034cec74b0e0a3dc2369b6dd01f41cf97d3bffa188` |
| DNS | 用户配置的 A 记录已核验为 `101.35.246.159` |
| HTTPS | 证书与主机名匹配，公网浏览器实测 TLS 1.3，HTTP 自动跳转 HTTPS |
| 证书续期 | `quick-transfer-renew.timer` 已启用，续期及部署 hook 演练成功；当前证书到期为北京时间 2027-03-13 23:26:22 |
| 后台服务 | `quick-transfer.service`，独立用户 `quick-transfer`，开机自启，启动与重启健康检查通过 |
| 监听与资源 | 仅 `127.0.0.1:8791`，内存上限 256 MiB、CPU 上限一逻辑核、文件描述符上限 1024；应用保留 128 房间 / 256 WebSocket / 16 MiB 密文排队预算 |
| 线上验收 | 小流量真实 WSS 中转、部分接收、仅重发未选项、下载摘要、OPFS 刷新恢复、成员保房及最后离开回收均通过 |

[release.json](https://transfer.yxswy.com/release.json) 提供当前应用版本与源码提交。后续仅修改文档或验收脚本时，仓库最新提交可以晚于应用源码提交。完整产物摘要位于发布目录的 `release-manifest.json`。

2026-12-14 按界面精简要求完成的网页辅助文案与排障反馈布局调整，仅在本地验证后同步 `main`，未因规范通知额外部署生产。线上仍为上表的 `0.1.1` / `53780fceae5d8b9dd85f5aaf20cfc09326521e83`；本地界面验收见 `verification.md`。

## 配置与文件

| 仓库文件 | 生产用途 |
| --- | --- |
| `deploy/production.env.example` | 安装为 `/etc/quick-transfer/production.env`，由 systemd 导入 |
| `deploy/quick-transfer.service` | 独立低权限服务及资源限制 |
| `deploy/nginx-http.conf` | 首次签发证书的临时 HTTP 挑战入口 |
| `deploy/nginx.conf` | `/etc/nginx/conf.d/transfer.yxswy.com.conf`，正式 HTTPS、同源 API 与 WSS 代理 |
| `deploy/quick-transfer-renew.service` / `.timer` | 仅检查本站证书，每日两次并随机错开一小时以内 |
| `deploy/80-quick-transfer-nginx.sh` | Certbot 续期回调，只响应本站证书，先检查 Nginx 再平滑重载 |

`QUICK_TRANSFER_ORIGIN` 精确设为 `https://transfer.yxswy.com`，`QUICK_TRANSFER_TRUSTED_PROXIES=127.0.0.1,::1` 仅信任同机代理。Nginx 必须覆盖 `X-Forwarded-For` 为 `$remote_addr`；应用严格解析单个裸 IP，不接受客户端转发链。公网已验证伪造头不会绕过此边界，其他子域的 Origin 仍被拒绝。

Rust 监听回环地址，由 Nginx 终止 TLS。网页、API、WebSocket 同源；升级头和长连接配置遵循 [Nginx WebSocket 代理说明](https://nginx.org/en/docs/http/websocket.html)。证书通过 [Certbot webroot](https://eff-certbot.readthedocs.io/en/stable/using.html#webroot) 签发，HTTP 挑战目录为 `/var/www/quick-transfer-acme`，不停止其他站点。

`QUICK_TRANSFER_WEB_DIR=web/dist` 相对于当前发布目录。程序不自动读取环境文件；systemd 的 `EnvironmentFile` 负责注入。生产环境文件为 root 所有、0600；`/opt/quick-transfer`、`releases` 和每级发布目录须为 0755，二进制为 0755，静态文件为 0644，确保低权限运行用户可遍历和读取。

## 发布与回退

1. 运行本地验证与网页构建；在 Linux 上用相同 Rust 工具链、`Cargo.lock` 构建 release 二进制并验证。大文件与用户数据不进入归档。
2. 将二进制、`web/dist` 与产物摘要放进新的独立发布目录，校验摘要和权限，先以运行用户确认新目录里的二进制可执行、网页文件可读。
3. 通过临时符号链接加原子重命名切换 `/opt/quick-transfer/current`，保留上一发布目录；可用 `runuser -u quick-transfer -- test -r /opt/quick-transfer/current/web/dist/index.html` 再次检查权限。核对 systemd 单元和环境后重启本站服务，验证本机健康、版本与公网入口。服务重启会使内存房间失效，更新时须考虑进行中的传输。
4. 需要回退时，将 `current` 原子切回已保留的上一发布并重启本站服务。当前保留 `0.1.0` 目录 `/opt/quick-transfer/releases/20261213T164235Z-cf74574ac855`；回退后同时核对进程 cwd / exe、健康、公开版本与二进制摘要。本站变更记录保存在 `/var/backups/quick-transfer/`，不覆盖其他项目配置。

本站常规 Nginx 访问日志关闭，必要错误日志为 `/var/log/nginx/quick-transfer-error.log`，进程日志由 journald 保存；应用不记录文件正文、房间码、完整凭据或密钥。首次部署前后，原有 12 份 Nginx 配置摘要一致。

## 验收与后续范围

2026-12-14 已将网页稳定性改进、使用帮助与本地排障入口部署为 `0.1.1`。网页及 Rust workspace / 锁文件的项目版本均为 `0.1.1`，Linux 二进制重新离线构建，30 项 release 测试通过。构建资源限制为 768 MiB / 一逻辑核，实际内存峰值约 386 MiB，未替换其他项目依赖。

源码归档 76 个文件逐字节匹配固定提交，网页 7 个文件的摘要与清单一致；新目录通过低权限运行用户读取检查。发布前两次间隔检查均无 8791 活跃连接，再原子切换并只重启本站；零连接不证明没有宽限身份，重启仍会使旧进程内房间失效。切换后实际进程 cwd / exe、版本、健康与摘要核对成功，Nginx / systemd / 环境文件摘要保持不变，旧发布保留用于回退。该轮备份为 `/var/backups/quick-transfer/20261213T180547Z-53780fceae5d/`。

本地完整 11 组浏览器回归与生产小流量验收记录见 `verification.md`。生产验收脚本默认拒跑，只操作自身创建的房间和合成文件；须在已获授权时同时提供目标版本与完整应用提交，防止验收到旧版或文档提交：

```sh
QUICK_TRANSFER_PRODUCTION_SMOKE=transfer.yxswy.com \
QUICK_TRANSFER_EXPECTED_RELEASE_VERSION=0.1.1 \
QUICK_TRANSFER_EXPECTED_RELEASE_COMMIT=53780fceae5d8b9dd85f5aaf20cfc09326521e83 \
bun web/e2e/production-smoke.ts
```

当前两端生产浏览器来自同一测试 Mac。实际观察到的直连不等于不同设备、不同公网网络的 NAT 穿透已经验收；强制 WSS 的文件确实经过线上服务器。手机真机和 300 MB 公网传输尚未验证。使用帮助与可预览的本地排障信息已提供，公开客服 / 问题提交目的地尚未指定，不伪造提交成功或自动上传。

## GitHub 同步状态

2026-12-14 用户完成登录后，实际核对 GitHub CLI 当前账号为 `yxswy57`、Git 协议为 HTTPS。仓库 [yxswy57/quick-transfer](https://github.com/yxswy57/quick-transfer) 最初创建为私有，随后按用户明确要求改为公开；当前可见性为 PUBLIC，可匿名访问。本机 `origin` 指向 `https://github.com/yxswy57/quick-transfer.git`，默认分支为 `main`，当前账号具有 ADMIN 权限。

首次正常推送保留了从初始化到 `69fc1392aa3582524cb6382db392dae50fdeeb15` 的全部 45 个提交，并建立本地 `main` 对 `origin/main` 的跟踪；本同步说明作为后续中文提交继续正常推送，不强推或重写历史。该次推送不重新部署线上应用，生产仍为 `0.1.1` / `53780fceae5d8b9dd85f5aaf20cfc09326521e83`。

首次同步时尚无 Actions 工作流或 `prod` 分支。此后已在 `prod` 配置 Windows 桌面构建工作流，唯一外部触发为 push 到 `prod`，不自动部署网页或更新源；`main` 不保留工作流。当前构建与发布方式见[桌面构建与发布](desktop-release.md)，具体协作规则见 `development-guide.md`。

当前快传继续免登录，未接入共享认证；以后出现账户需求时，以独立 `auth-service` 接入约定和实际验证为准，各项目保留自身数据权限，不向所有子域共享 Cookie、令牌或房间密钥。桌面工程已使用 Tauri 2 实现，首装产物、更新源及各平台真实升级的验收边界见下方桌面发布记录和[桌面验证](desktop-verification.md)。

## 桌面更新静态路径（2026-12-14）

已为本项目HTTPS vhost增加`/desktop/`只读静态目录`/opt/quick-transfer/desktop/`，保留原网页及WebSocket代理；变更前备份为`/opt/quick-transfer/nginx-before-desktop-20261214T030738Z.conf`，nginx -t及reload通过，网页health仍ok、Rust服务保持active。网页生产版本仍为0.1.1/53780fceae5d，未因桌面发布重启或替换。

Mac arm64 0.2.1测试App、DMG和受版本绑定的Minisign升级包已实际生成并提供到正式域名；从本机已安装0.2.0一键升级0.2.1通过。该包无Developer ID/公证，不等于正式系统签名；自动发现和各平台真实设备结果见[桌面验证](desktop-verification.md)，构建与发布见[桌面发布](desktop-release.md)。

桌面候选现已更新到0.2.3：Mac及Windows两平台的首装文件/升级签名与metadata均已核对并提供到正式HTTPS域名。Mac正常授权后原生双向收发、0.2.0→0.2.3真实分次升级通过；Windows CI4隔离安装/原生主窗/卸载通过。上传遵循先包摘要校验、再原子替换metadata，未覆盖已公开版本包。生产网页仍为0.1.1；详细平台与首装/升级/系统签名界限见`desktop-verification.md`。
