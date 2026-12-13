# 域名与部署

记录日期：2026-12-14（Asia/Shanghai）。正式网页：[transfer.yxswy.com](https://transfer.yxswy.com)。域名用途沿用上级 [统一登记表](../../PROJECT_CONVENTIONS.md)。

## 当前发布

| 项目 | 已验证状态 |
| --- | --- |
| 版本 | `0.1.0`，应用源码提交 `cf74574ac855421b4d9bf916bb17438c4e73f8dc` |
| 发布目录 | `/opt/quick-transfer/releases/20261213T164235Z-cf74574ac855`；目录时间标识为 UTC，对应北京时间 2026-12-14 00:42:35 |
| 平台与构建 | Linux x86_64，Rust 1.100.0，锁定依赖离线构建；Linux release 模式的 30 项测试通过 |
| 二进制 SHA-256 | `37e9bd0a2f9a238cc1d15e43d01b25076e0aa627cf11b9c89afae3aef7969b79` |
| DNS | 用户配置的 A 记录已核验为 `101.35.246.159` |
| HTTPS | 证书与主机名匹配，公网浏览器实测 TLS 1.3，HTTP 自动跳转 HTTPS |
| 证书续期 | `quick-transfer-renew.timer` 已启用，续期及部署 hook 演练成功；当前证书到期为北京时间 2027-03-13 23:26:22 |
| 后台服务 | `quick-transfer.service`，独立用户 `quick-transfer`，开机自启，启动与重启健康检查通过 |
| 监听与资源 | 仅 `127.0.0.1:8791`，内存上限 256 MiB、CPU 上限一逻辑核、文件描述符上限 1024；应用保留 128 房间 / 256 WebSocket / 16 MiB 密文排队预算 |
| 线上验收 | 小流量真实 WSS 中转、部分接收、仅重发未选项、下载摘要、OPFS 刷新恢复、成员保房及最后离开回收均通过 |

[release.json](https://transfer.yxswy.com/release.json) 提供当前应用版本与源码提交。后续仅修改文档或验收脚本时，仓库最新提交可以晚于应用源码提交。完整产物摘要位于发布目录的 `release-manifest.json`。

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
4. 需要回退时，将 `current` 原子切回已保留的上一发布并重启本站服务；本次是首发，没有旧应用版本。本站变更记录保存在 `/var/backups/quick-transfer/`，未覆盖其他项目配置。

本站常规 Nginx 访问日志关闭，必要错误日志为 `/var/log/nginx/quick-transfer-error.log`，进程日志由 journald 保存；应用不记录文件正文、房间码、完整凭据或密钥。首次部署前后，原有 12 份 Nginx 配置摘要一致。

## 验收与后续范围

2026-12-14 后续网页稳定性改进已在本地实现并提交，包含逐项移除待发文件、请求超时、心跳恢复、中断结果与存储回退。本轮未上传产物、切换发布目录或重启生产服务；线上仍为本文记录的 `0.1.0` / `cf74574ac855421b4d9bf916bb17438c4e73f8dc`。本地验证记录不作为新版本上线依据。

本地完整 11 组浏览器回归与生产小流量验收记录见 `verification.md`。生产验收脚本默认拒跑，须在已获授权时显式设置 `QUICK_TRANSFER_PRODUCTION_SMOKE=transfer.yxswy.com` 后运行 `bun web/e2e/production-smoke.ts`；它只操作自身创建的房间和合成文件。

当前两端生产浏览器来自同一测试 Mac。实际观察到的直连不等于不同设备、不同公网网络的 NAT 穿透已经验收；强制 WSS 的文件确实经过线上服务器。手机真机和 300 MB 公网传输尚未验证，对外反馈渠道也尚未确定。

当前快传继续免登录，未接入共享认证；以后出现账户需求时，以独立 `auth-service` 接入约定和实际验证为准，各项目保留自身数据权限，不向所有子域共享 Cookie、令牌或房间密钥。后续桌面端统一使用 Tauri 2，并须完成真实生产包的一键升级及按支持平台验证；当前没有桌面工程或更新产物。
