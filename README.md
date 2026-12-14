# quick-transfer

免登录文件快传。网页通过8位房间码配对；桌面版在局域网自动发现设备。

## 桌面测试版 0.2.3

| 平台 | 安装包 |
| --- | --- |
| Mac · Apple芯片 | [下载DMG](https://transfer.yxswy.com/desktop/downloads/quick-transfer_0.2.3_macos-aarch64.dmg) |
| Windows · x64 | [下载安装器](https://transfer.yxswy.com/desktop/downloads/quick-transfer_0.2.3_windows-x64-setup.exe) |

双方安装并运行快传，允许系统请求的本地网络访问。在文件管理器右键选择“发送到其他设备”，选设备后由对方勾选并接收。Mac入口为服务“发送到其他设备（快传）”；Windows11位于“显示更多选项”。也可直接在窗口选择文件。每次最多32个文件，单文件最多300 MB，文件夹后续支持。

Mac已完成正常授权后的原生双向收发与真实旧版一键升级；Windows已在真实Windows CI完成安装、原生窗口启动与卸载验证。真实Mac与Windows双电脑右键链路、Windows界面内旧版升级仍待验收。当前缺少Developer ID/公证与Windows发布者签名，安装时可能有系统提示；项目更新包另有独立可信签名。

[验收记录](docs/desktop-verification.md) · [摘要清单](https://transfer.yxswy.com/desktop/checksums.json) · [构建与发布](docs/desktop-release.md)

## 网页版

打开[transfer.yxswy.com](https://transfer.yxswy.com)。发送方创建房间，接收方输入8位房间码或打开房间链接，连接就绪后选择并确认传输。

- 电脑与手机网页，多文件顺序传输，每批最多 32 个文件。
- 单文件上限 300,000,000 字节（300 MB），支持零字节文件。
- 接收方可勾选部分文件；逐文件显示结果，成功项保留，只重试未完成项。
- 优先 WebRTC 直连，无法建立直连时使用应用层加密的 WebSocket 中转。
- 传输时双方页面在线；接收方明确同意后才传输文件。
- 两端显示临时设备名称，刷新保留，成员更换后更新。
- 房间不设房主；离开只移除自己，还有成员就保留房间，最后一人主动离开时删除。
- 房间地址为 `/#/room/12345678`，支持复制链接。网址只包含房间号，身份凭据仍由标签页独立保留。
- 刷新自动恢复原房间，短断保留 120 秒；已接收的浏览器文件副本可恢复保存入口。
- Rust 负责房间、信令、资源边界与中转，网页使用 TypeScript / React。

公开源码仓库：[yxswy57/quick-transfer](https://github.com/yxswy57/quick-transfer)。

正式网页已部署到 [transfer.yxswy.com](https://transfer.yxswy.com)，当前版本 `0.1.1`。提供待发项移除、网络超时与连接恢复、受限存储回退、使用帮助及主动复制的排障信息。生产配置见 [deploy/production.env.example](deploy/production.env.example)，发布版本、服务管理和验收边界见 [域名与部署](docs/deployment.md)。

## 本地开发

工具链固定为 Rust 1.100.0（由 `rust-toolchain.toml` 选择），网页使用 Bun，依赖由 `Cargo.lock` 和 `bun.lock` 锁定。

```sh
bun install --frozen-lockfile
```

分别在两个终端运行：

```sh
bun run dev:server
```

```sh
bun run dev:web
```

打开 <http://127.0.0.1:5173>。可以使用两个独立浏览器窗口或浏览器资料测试；自动化验收使用完全独立的浏览器上下文。

## 构建后本地预览

```sh
bun run build:web
QUICK_TRANSFER_BIND=127.0.0.1:8790 QUICK_TRANSFER_ORIGIN=http://127.0.0.1:8790 cargo run -p quick-transfer-server
```

打开 <http://127.0.0.1:8790>，Rust 同时提供网页与 API。上面的环境变量写法适用于 macOS / Linux；其他系统按各自终端设置相同变量。

## 使用流程

1. 发送方选择文件并创建房间，将房间码或复制的房间链接告诉接收方。
2. 接收方输入房间码或打开链接，页面自动建立加密连接，无需点击校验码。
3. 发送方发送，接收方勾选需要的文件并确认后开始接收；未选文件不会发送内容。
4. 接收完成后逐个保存文件。页面只标记“已接收”或“已请求保存”，不能确认操作系统最终是否保存成功。
5. 刷新后回到原房间并自动重新建立加密连接。发送方需要重新选择源文件；未完成传输从头重发。
6. 单个文件失败时保留成功项，可以继续传其他文件，再逐项或批量重试未完成项。新批次可以与旧接收结果共存。
7. 取消只停止本次未完成传输；离开只移除自己；空房由服务端自动回收。清理已接收文件或离开前，确认需要的文件已保存。

## 配置

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `QUICK_TRANSFER_BIND` | `127.0.0.1:8787` | Rust 监听地址 |
| `QUICK_TRANSFER_ORIGIN` | `http://127.0.0.1:5173` | 允许的网页来源，非回环地址必须使用 HTTPS |
| `QUICK_TRANSFER_WEB_DIR` | `web/dist` | 构建后的网页目录 |
| `QUICK_TRANSFER_BACKEND` | `http://127.0.0.1:8787` | 仅供 Vite 开发代理选择 Rust 服务 |
| `QUICK_TRANSFER_TRUSTED_PROXIES` | 空 | 可信代理的精确 IP 列表，逗号分隔；仅这些 TCP 来源可以用单个 `X-Forwarded-For` IP 参与限流 |

## 验证

```sh
bun run verify
bun run test:e2e
bun run test:compat
bun run test:network
```

前者包含 TypeScript 检查、网页测试与构建、Rust 格式、严格 Clippy 和 Rust 测试。后者启动本机隔离服务与浏览器，验证真实传输及下载摘要；默认在 macOS 使用独立 Chrome 资料，其他环境可设置 `QUICK_TRANSFER_E2E_BROWSER=bundled` 并安装 Playwright 浏览器。

`test:compat` 使用已安装的 Playwright Chromium / Firefox / WebKit，在本机独立上下文交叉验证加密中转、部分接收、下载摘要与刷新；新环境先运行 `bun x playwright install chromium firefox webkit`。WebKit 普通持久资料的补充验证命令为 `QUICK_TRANSFER_COMPAT_FILTER=webkit QUICK_TRANSFER_COMPAT_WEBKIT_CONTEXT=persistent bun run test:compat`。`test:network` 在真实 Chromium 中注入 HTTP 无响应、WebSocket 回包黑洞与 RTC 中断，检查超时、原房间恢复和保留成功项后重试。

`bun web/e2e/support-smoke.ts` 验证帮助 / 隐私页、排障白名单、显式复制、拒绝及迟到结果、焦点返回和窄屏；只访问本机服务。排障信息不会自动上传，不包含房间号、凭据、文件名、大小或内容。

以上本地验收脚本拒绝远程来源，分别使用隔离端口；输出位于忽略的 `.artifacts/e2e/`、`.artifacts/compatibility/`、`.artifacts/network-smoke/`，不会进入 Git。它们不代表 Windows 系统、真实 Safari、手机真机或跨网络验收。

## 当前边界

- 房间恢复不等于文件断点续传：刷新会中断当前传输，源文件须重新选择，未完成文件须重发。已完成的 OPFS 接收副本可重建保存入口，内存回退副本不能跨刷新保留。
- 不提供离线取件、多人房间、目录发送和短文本。
- 手机布局与 Chromium 的移动尺寸检查不替代 iPhone / Android 真机验收，后台和锁屏持续传输未承诺。
- 接收端优先使用浏览器私有文件存储；不可用时采用内存回退，已保留内存副本与本次选择合计限制为 300 MB。不能把产品上限当成全部设备均可稳定接收的保证。
- 房间身份与文件元数据仅保存在当前标签页的 sessionStorage，以便刷新恢复；不使用跨标签页的 localStorage，不持久化文件加密密钥。主动离开时清除自己的身份。服务重启或房间过期后不能恢复已失效的房间。
- 用户主动离开或清理时释放本页接收文件。对方离开时本页已接收文件仍可保存。浏览器意外退出可能留下私有临时文件，超过一天的残留在下次打开时清理；服务器不持久保存文件内容。
- 默认按 TCP 对端 IP 限流；生产反代可显式配置可信代理，且须覆盖转发头为单个真实来源 IP，不接受客户端转发链。公开部署还需核验 HTTPS、资源预算、隐私与反馈渠道。
- 桌面版使用 Tauri 2，工程位于 `desktop/`；Mac arm64 与 Windows x64 的 0.2.3 测试安装包及可信签名更新源已提供。Mac 真实旧版升级已通过，Windows 界面内旧版升级及双电脑收发仍待验收，详见[桌面验证](docs/desktop-verification.md)。本项目未接入共享认证，当前免登录快传保持不变。

详细设计见 [架构与协议](docs/architecture.md)、[产品范围](docs/product-scope.md)、[开发约定](docs/development-guide.md)。

下一阶段优先验证 Windows 与 Mac 之间的网页传输，按连接稳定性、接收保存、真实设备验收推进；具体优先级与未完成项见 [下一步计划](docs/next-steps.md)。
