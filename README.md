# quick-transfer

两个网页之间的免登录文件快传。发送方创建房间，接收方输入 8 位房间码；核对两端校验码后，选择并确认传输。

- 电脑与手机网页，多文件顺序传输，每批最多 32 个文件。
- 单文件上限 300,000,000 字节（300 MB），支持零字节文件。
- 优先 WebRTC 直连，无法建立直连时使用应用层加密的 WebSocket 中转。
- 双方保持网页打开；接收方明确同意后才传输文件。
- Rust 负责房间、信令、资源边界与中转，网页使用 TypeScript / React。

项目路径为 `/Users/yxswy/Documents/yxswy57/quick-transfer`，`yxswy57` 是项目总目录。只有项目名称要求小写短横线，内部按技术栈规范命名。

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

1. 发送方选择文件并创建房间，将房间码告诉接收方。
2. 接收方输入房间码，双方核对页面上的 6 位校验码并确认一致。校验码与房间码不同。
3. 发送方发送，接收方确认文件列表后开始接收。
4. 接收完成后逐个保存文件。页面只标记“已接收”或“已请求保存”，不能确认操作系统最终是否保存成功。
5. 接收下一批或结束房间前，确认需要的文件已保存；清理需要接收方明确确认。

## 配置

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `QUICK_TRANSFER_BIND` | `127.0.0.1:8787` | Rust 监听地址 |
| `QUICK_TRANSFER_ORIGIN` | `http://127.0.0.1:5173` | 允许的网页来源，非回环地址必须使用 HTTPS |
| `QUICK_TRANSFER_WEB_DIR` | `web/dist` | 构建后的网页目录 |
| `QUICK_TRANSFER_BACKEND` | `http://127.0.0.1:8787` | 仅供 Vite 开发代理选择 Rust 服务 |

## 验证

```sh
bun run verify
bun run test:e2e
```

前者包含 TypeScript 检查、网页测试与构建、Rust 格式、严格 Clippy 和 Rust 测试。后者启动本机隔离服务与浏览器，验证真实传输及下载摘要；默认在 macOS 使用独立 Chrome 资料，其他环境可设置 `QUICK_TRANSFER_E2E_BROWSER=bundled` 并安装 Playwright 浏览器。

验收输出位于忽略的 `.artifacts/e2e/`，不会进入 Git。

## 当前边界

- 无离线取件、多人房间、目录发送、短文本和刷新后续传；连接中途失败需重新发送。
- 手机布局与 Chromium 的移动尺寸检查不替代 iPhone / Android 真机验收，后台和锁屏持续传输未承诺。
- 接收端优先使用浏览器私有文件存储；不可用时采用内存回退，该回退路径每批总量限制为 300 MB。不能把产品上限当成全部设备均可稳定接收的保证。
- 用户主动结束或清理时释放接收文件。浏览器意外退出可能留下私有临时文件，超过一天的残留在下次打开时清理；服务器不持久保存文件内容。
- 当前限流使用 TCP 对端 IP，未盲目信任转发头。公开反向代理部署前需确定可信代理和真实来源识别，以及正式域名、HTTPS、资源预算、隐私与反馈渠道。

详细设计见 [架构与协议](docs/architecture.md)、[产品范围](docs/product-scope.md)、[开发约定](docs/development-guide.md)。
