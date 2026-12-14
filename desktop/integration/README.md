# 桌面文件管理器集成

本模块只把用户选择的文件交给桌面待发队列，不读取正文、不自动选择设备或发送。首版仅文件，最多32项；目录没有注册右键入口，也不递归。没有账户流程。服务/菜单文字为 **发送到其他设备**。

## 主程序接入

`src-tauri/src/shell.rs` 只依赖 Rust std：

```rust
// 首次启动：args包含argv[0]。
let launch = shell::parse_launch_args(std::env::args_os(), &std::env::current_dir()?)?;
// 把launch.paths交给同一个原生待发队列；空列表仅显示现有窗口。

// 单实例插件必须先于其他插件注册：
// tauri_plugin_single_instance::init(|app, args, cwd| { ... })
// args.into_iter().map(OsString::from)，cwd转换为Path；不要创建第二个窗口。

// macOS app.run处理RunEvent::Opened{urls}：
// 仅接受url.to_file_path()成功的本地file URL，统一调用
// shell::normalize_open_paths(paths, cwd)，再进入同一个待发队列。
```

主队列在前端监听前就要存在；不能只发一个可能被尚未加载的webview漏掉的事件。新请求可唤起、取消最小化并聚焦`main`，已有队列按主程序规则合并。文件存在、类型、300 MB上限及完整批次反馈由主队列检查；不能静默过滤掉不支持项。

Tauri [单实例插件](https://v2.tauri.app/plugin/single-instance/)提供二次进程的参数与工作目录，但本身不负责显示窗口或队列。[macOS RunEvent::Opened](https://docs.rs/tauri/latest/x86_64-apple-darwin/tauri/enum.RunEvent.html)提供文件URL；不需要把本地路径拼进Web URL或添加自定义URL协议。CLI插件可解析普通参数，本模块使用`args_os`以保留原生路径，未引入CLI插件依赖。

## Windows Explorer

`windows/explorer-command.cpp`实现原生`IExplorerCommand`：一次`Invoke`读取整个`IShellItemArray`，校验1–32个真实文件；一份私有清单、一次`CreateProcessW`。不使用`cmd`、PowerShell、`%1`循环、逐文件进程或命令行拼接用户所选路径。Win11入口位于传统菜单/“显示更多选项”，未实现需要打包身份的现代顶层Share菜单。

在Windows + Visual Studio C++/Windows SDK环境先构建与Explorer相同架构的DLL：

```powershell
powershell -NoProfile -File desktop/integration/windows/build.ps1 -Architecture x64
# ARM64系统用-Architecture ARM64；应用与Explorer架构必须明确匹配。
```

产物为`windows/dist/x64/quick-transfer-shell.dll`或`arm64/...`；缺少DLL时NSIS构建直接失败，不使用占位DLL。可选`-SignCertificateThumbprint`为DLL签名；发布主程序/安装器签名由主发布流程管理。

主`tauri.conf.json`（相对于src-tauri）需包含：

```json
{
  "identifier": "com.yxswy.quick-transfer",
  "mainBinaryName": "quick-transfer-desktop",
  "bundle": {
    "windows": {
      "nsis": {
        "installMode": "currentUser",
        "installerHooks": "../integration/windows/nsis-hooks.nsh"
      }
    }
  }
}
```

hook按当前用户HKCU安装/卸载本应用CLSID和`*\\shell\\QuickTransfer.SendFiles`，不动全局文件关联。DLL按应用版本命名，避免覆盖Explorer仍加载的旧DLL；卸载只清除此应用所有的版本化DLL，必要时等重启删除。若另一安装已接管同一CLSID，旧安装卸载不会反注册新安装。[Tauri NSIS hooks](https://v2.tauri.app/distribute/windows-installer/#extending-the-installer)支持安装资源完成后的POSTINSTALL及卸载前清理；hook文件路径在顶层捕获，避免宏展开后相对目录变化。

### 一键更新后无旧文件参数重放

主updater使用passive安装模式、`installer_arg("/QUICKTRANSFERUPDATE")`和`restart_after_install(false)`，不要再传`/R`。POSTINSTALL在菜单/资源均就绪后，仅检测到该tag时启动一次`"$INSTDIR\\quick-transfer-desktop.exe"`，不带任何旧argv、`/ARGS`或manifest。首装不带tag，只沿用正常finish页的用户启动选择。GUI模式带tag会有finish页再次启动机会，因此tag只用于受控passive更新。需在Windows真实旧版→新版中验证。

### 私有清单v1

- 路径由Windows `FOLDERID_LocalAppData`确定：`quick-transfer\\shell-drop\\<32hex GUID>.qtfdrop`。
- C++用当前用户SID和SYSTEM组成protected DACL，目录及清单不继承宽松父ACL；拒绝重解析点。
- 内容：8字节ASCII `QTFDROP1`；`u32LE`数量；每项`u32LE` UTF-16单元数及对应UTF-16LE路径。不含文件正文。最多32项、每路径32768单元、总清单≤2 MiB，拒绝尾随数据和NUL。
- UTF-16保留Windows原生文件名，不经ANSI/UTF-8有损转换；只有清单地址进入启动参数。
- Rust只接受固定私有drop目录的直系regular、非symlink/reparse文件；不允许调用方自定目录或任意JSON路径。完整验证后Windows按已打开的handle标记删除，避免路径被替换后误删其他文件。目录外、损坏清单不会删除。

[Microsoft多选模型](https://learn.microsoft.com/en-us/windows/win32/shell/how-to-employ-the-verb-selection-model)区分逐文档窗口和Player聚合；本实现直接拿Shell选择数组，并声明Player，避免把静态`%1`配置误当成完整多选。

## macOS Finder服务/快速操作

资源为真实Automator `.workflow`，Finder选文件后通过`Services/服务`或Quick Actions菜单调用。脚本逐项检查普通文件和32项上限，然后只执行：

```zsh
/usr/bin/open -b com.yxswy.quick-transfer -- "$@"
```

`"$@"`按原参数传递空格、中文、引号、换行等文件名；不拼shell命令。不用`open -n`制造新实例，也不用仅冷启动有效的`--args`传文件；接收走主程序Opened事件。

主bundle需把`macos/Info.plist`合并为macOS infoPlist（文档类型为Alternate，不夺取默认文件打开方式），并把整个`integration/macos`目录作为资源映射到`integration/macos`。首次启动用可信资源目录调用`install_macos_service`；提供明确卸载操作调用`uninstall_macos_service`。它们同步执行固定脚本，可由后台任务调用以免阻挡UI。

安装目标仅当前用户`~/Library/Services/快传-发送到其他设备.workflow`，菜单项为“发送到其他设备（快传）”。目录名和菜单名带应用名，避免覆盖其他应用已经安装的同名工作流或让用户误选；本机真实0.2.0验收发现原通用目录已属于另一应用，因此改为此独立目录。相同版本幂等，替换时临时目录原子移动；发现不属于本应用的同名服务会拒绝覆盖。卸载核对固定Bundle ID，仅删自己服务。脚本生产运行只用系统zsh/ditto/PlistBuddy，不依赖Python或开发工具。系统可能需要在键盘快捷键→服务中启用此项，不能将“脚本已复制”称作Finder菜单验收成功。

可手动执行（会改变当前用户服务，须在安装测试授权内）：

```zsh
zsh /path/to/integration/macos/install-service.zsh
zsh /path/to/integration/macos/uninstall-service.zsh
```

本实现没有FinderSync/Share扩展。[Apple说明FinderSync面向同步目录](https://developer.apple.com/library/archive/documentation/General/Conceptual/ExtensibilityPG/Finder.html)，不是通用Finder改造点；真正Share/FinderSync扩展还涉及独立target、包身份/签名与分发。当前只有Apple Development证书，Developer ID签名/公证仍由发布流程单列，不能声称正式签名分发已完成。

LocalSend仅作为行为参考：[Windows原生启动参数](https://github.com/localsend/localsend/blob/main/app/windows/runner/main.cpp)、[macOS openFiles/open URLs](https://github.com/localsend/localsend/blob/main/app/macos/Runner/AppDelegate.swift)、[文档类型及NSServices](https://github.com/localsend/localsend/blob/main/app/macos/Runner/Info.plist)。未复制其Flutter、账户或传输实现。

## 当前验证与待完成项

已在本机通过：Rust模块5项测试（多项/特殊字符、不截断、格式与边界、目录外不删、symlink不跟随）；plist/zsh语法；`zsh desktop/integration/macos/test-services.zsh`的私有测试Services目录安装、幂等、卸载、同名异主服务保护；NSIS hook在隔离语法fixture中编译。未修改Windows注册表。

已获授权的真实Mac验收：安装的0.2.0原生.app冷启动接收两份合成文件、热调用追加零字节文件；中文、空格、单引号、`&`、`$`及emoji名称保持完整，同一窗口。新源脚本已安装独立服务目录，Finder真实“发送到其他设备（快传）”菜单双选成功送入完整两文件队列；另一应用的旧同名服务保留。实际900×640及640×480窗口、Cmd+O系统选择器取消、红叉隐藏/重开、Cmd+H隐藏/重开均已检查。0.2.0退出菜单没有正常显示确认，已交主程序修复；不能据此声称生命周期验收全部通过。样本与窗口截图仅存忽略的`.artifacts/desktop/native-0.2.0`。

修复后的0.2.1真实安装包已复验：主窗原生退出确认可取消后重试，确认后进程退出，重新启动空队列且无服务安装冲突；勾选菜单停用会移除自己的服务并保留marker，跨重启不自动重装，重新启用恢复服务并删除marker，无成功弹窗。另一应用工作流的Info.plist及document.wflow摘要前后相同。证据仅存忽略的`.artifacts/desktop/native-0.2.1`。

Windows真实CI [49203949280](https://github.com/yxswy57/quick-transfer/actions/runs/49203949280)已用MSVC 19.52构建COM DLL并通过7项desktop测试；严格Clippy因macOS专用`ServiceIo`在Windows未使用而中止，源代码已将该分支限定macOS，待下一轮CI确认。该轮未到NSIS，也未产生可下载安装包。

仍需：下一轮Windows严格检查及NSIS构建、真实安装/单选与多选/卸载、安装器签名、真实passive旧版升级后零旧argv启动；正式Mac Developer ID与公证。NSIS语法fixture不是Windows DLL或安装器运行验证，不会放入实际dist目录。

## Windows本地及prod构建入口

`desktop/scripts/build-windows.ps1`在Windows上依次构建原生COM DLL、执行desktop Rust格式检查、根workspace的`quick-transfer-lan`真实测试与严格Clippy、desktop单测/Clippy，再用锁定的本地Tauri CLI构建NSIS。LAN测试包括其mTLS、双进程及取消路径；仅作为desktop依赖编译不能代替这些测试。CI多播限制及真实Windows设备发现仍按实际结果单列，不把CI当实机。脚本依赖Bun 1.4.5、Rust 1.100.0、Visual Studio C++/Windows SDK及CMake；不在Mac上把语法检查当Windows构建通过。

```powershell
# 先在当前进程环境提供项目专用updater私钥及密码，勿写入命令或Git。
# 脚本只传给Tauri，不读取、显示或上传密钥。
powershell -NoProfile -File desktop/scripts/build-windows.ps1 -Architecture x64 -RequireSigning
```

签名必需模式会确认NSIS的updater `.sig`存在，并生成只含版本、源码提交、目标、文件大小和SHA-256的`build-manifest.json`。可选Authenticode证书拇指纹只用于COM DLL签名；完整主程序/安装器的Authenticode仍由Tauri发布配置管理。updater签名不等于Windows发行者签名，也不代替旧版升新版实机安装验证。

真实工作流仅在[prod的windows-desktop.yml](https://github.com/yxswy57/quick-transfer/blob/prod/.github/workflows/windows-desktop.yml)维护，main不保留工作流或其定义副本。唯一入口固定`on: { push: { branches: [prod] } }`，无PR、main、标签、手动或定时入口。仓库为`yxswy57/quick-transfer`，updater签名通过`TAURI_SIGNING_PRIVATE_KEY`与`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`仓库secrets提供；构建与artifact上传不等于发布更新源。

`-TestInstall`默认关闭，只由prod明确启用`test-windows-install.ps1`。该脚本仅接受GitHub托管Windows临时用户，先检查无本应用既有注册、进程、数据或同名快捷方式，验证清单摘要与公开key签名及绑定版本，再安装到独立`RUNNER_TEMP`目录。它核对HKCU verb/CLSID、版本化DLL、主程序PE及ProductVersion；仅处理自己零文件参数新启动、路径及启动时间都精确匹配的PID，运行自己的卸载器并验证注册及安装文件消失。测试新增AppData的有界清理单独记录，不算卸载器清理成果，不终止其他WebView进程。

`install-verification.json`记录主窗句柄及交互session事实；无可验证原生窗口时明确为`process_only_native_UI_not_verified`，不能当GUI验收。该测试不代表Explorer真实选择，也不把同版本安装/卸载冒充旧版升新版。每次构建开始删除自己目标目录的旧报告，避免缓存复用。首次运行结果仍待实际CI证明；本机只验证已下载产物，未执行Windows安装，也未读取签名私钥。
