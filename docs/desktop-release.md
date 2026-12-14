# 桌面构建与发布

当前先提供测试安装包。局域网传输不依赖网站或账户；联网仅用于用户主动检查和下载更新。

## 本地开发和Mac包

```sh
bun install --frozen-lockfile
bun run desktop:dev
bun run desktop:build -- --bundles app,dmg
```

Mac需要Xcode Command Line Tools。Windows使用Visual Studio C++/Windows SDK、WebView2及`desktop/scripts/build-windows.ps1`。仓库使用Rust1.100.0与Bun1.4.5；桌面有独立Cargo.lock，网页服务端不构建GUI依赖。

更新签名私钥通过`TAURI_SIGNING_PRIVATE_KEY`（私钥内容或本机文件路径）及`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`传入CLI，禁止写入源码、安装资源或日志。公钥固定内置；当前项目私钥保存在忽略且权限受限的`.local/desktop-signing/`，Windows CI使用本仓库加密secret。更换信任根需要迁移设计，不能用新私钥直接发布给旧公钥客户端。

## 更新源

- 元数据：`https://transfer.yxswy.com/desktop/latest.json`
- 包：`https://transfer.yxswy.com/desktop/downloads/`下版本化文件；目录不公开索引。
- 静态目录`/opt/quick-transfer/desktop/`，Nginx配置见`deploy/desktop-location.conf`，不重启网页Rust服务或变更房间状态。
- 升级流程：检查较新版本和说明→下载→Minisign与受签版本校验→安装→重启；只允许HTTPS、固定发布域名且新版禁止请求重定向。
- 更新期间先检查文件/请求/传输是否已处理，下载后再检查；安装时停止LAN并拒绝普通退出。失败保留重试并恢复LAN服务。
- Mac重启清除原文件参数并释放单实例锁；Windows passive安装使用专属tag，在NSIS资源/右键注册完成后启动主程序，不重放旧清单或旧文件参数。

`make-update.ts`从实际平台包和CLI生成的`.sig`产生metadata及摘要，检查签名格式/版本声明；签名的密码学验证由客户端及真实升级验收负责。按平台准备：

```text
quick-transfer_VERSION_macos-aarch64.app.tar.gz
quick-transfer_VERSION_macos-aarch64.app.tar.gz.sig
quick-transfer_VERSION_macos-aarch64.dmg
quick-transfer_VERSION_windows-x64-setup.exe
quick-transfer_VERSION_windows-x64-setup.exe.sig
```

先上传并核对全部目标包的SHA-256，再将完整metadata临时文件原子重命名为`latest.json`。不覆盖已发布版本的包，不使metadata提前引用缺失的文件。当前只声称已真实提供和验证的平台，见`desktop-verification.md`。

## Windows与生产分支

`main`不含workflow YAML。仅`prod`的`.github/workflows/windows-desktop.yml`由push prod触发，执行COM DLL、桌面测试/严格Clippy、真实NSIS及升级签名，上传平台产物和SHA清单；它不自动部署网页或更新源。主分支只保留可执行的本地构建脚本，工作流定义统一查看[prod中的真实文件](https://github.com/yxswy57/quick-transfer/blob/prod/.github/workflows/windows-desktop.yml)。将main正常合入prod时保留生产工作流，不强制重置、不将workflow合回main。

CI编译与安装包生成不能代替Windows Explorer单选/多选、真实系统接收、卸载和旧版升新版验收。Windows11入口当前位于传统菜单的“显示更多选项”，不是现代顶层右键菜单。

## 系统签名

Minisign用于防篡改更新，不表示系统信任发布者。当前无Developer ID/公证或Windows Authenticode；Mac包仅ad hoc签名。系统可能阻止打开测试包；不把绕过系统保护作为应用内正常流程。正式公开分发仍需补齐签名、公证及真实双设备验收。

## Mac本地网络授权

应用声明`NSLocalNetworkUsageDescription`。0.2.3在主窗首次获得前台焦点时按[Apple TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)尝试触发系统正常授权提示：只对系统广播接口的link-local IPv6随机地址建立UDP peer，不发送文件或其他数据、不更改系统权限。没有保证弹窗或授权成功，用户拒绝时继续显示设备发现恢复提示。该FFI位于桌面边界，LAN协议crate仍禁止unsafe。

UDP发送/接收错误分开记录及恢复，读取持续失败会退避并可取消。本地`app_data_dir/lan-discovery.json`只保留最新版本、平台与受限I/O错误分类/系统码，不含房间、设备名/IP、文件或密钥，不自动上传；空列表仅表示未观察到I/O失败，不能证明发现通畅。
