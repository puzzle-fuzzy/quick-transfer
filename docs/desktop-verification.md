# 桌面验证记录

更新：2026-12-14。当前测试版本 **0.2.3**，范围为Tauri 2、免登录局域网、单文件/多选文件和系统右键发送。文件夹、账户跨网络发送及手机应用未纳入本轮。首装、升级、系统签名与设备验收分别记录。

## Mac arm64

| 项目 | 实际结果 |
| --- | --- |
| 首装产物 | 真实release App及DMG；ad hoc签名验证通过；安装到`~/Applications/快传.app` |
| 原生窗口 | 900×640及640×480，键盘选文件/取消、冷热多文件打开、特殊字符、单实例、关闭隐藏与恢复通过 |
| Finder右键 | 实际“发送到其他设备（快传）”服务多选成功；使用独立workflow目录，旧工具未覆盖；开关、卸载服务与跨重启状态通过 |
| 本地网络权限 | 0.2.2捕获真实`send / host_unreachable / 65`；0.2.3在前台触发标准系统授权。仅允许快传后，纯多播自动发现恢复、错误自动消失，无定向发现探针 |
| 正常收发 | 已安装GUI与独立原生peer走私有IP/mTLS，双向部分选择、零字节、中文、仅未选项重发、同名不覆盖均通过；落盘逐项SHA-256一致 |
| 取消与超时 | GUI取消等待接收的请求，双方取消、该文件未落盘、既有成功项保留；一次实际120秒批准超时后明确失败，再发送成功；流式半传取消/退出由核心测试验证 |
| 退出 | 有待发时原生确认可取消后再试，确认真正退出；服务切换无多余成功弹窗。最后正常退出重开，权限与名称保留、队列/请求/历史清空、无遗留系统通知 |
| 真实升级 | 正式HTTPS静态更新源：0.2.0→0.2.1→0.2.2→0.2.3，检查、下载、签名及受签版本校验、替换和重启通过；新进程/Info.plist/窗口版本一致，安装后MachO与目标bundle完全一致 |
| 失败反馈 | 元数据缺失时检查失败反馈；发现UDP错误时显示恢复提示及实际可用的系统权限设置入口 |

原生收发是**同一Mac上安装App与独立进程**的真实验收。真实Windows与Mac两台电脑的网络、网卡、防火墙和系统右键链路尚待验证。

正常授权后代表性落盘样本：

| 内容 | 字节 | SHA-256 |
| --- | --- | --- |
| 中文文件，GUI发送 | 34 | `711272fdc5799da7159dbde167b6e90532636d2ff02b17466f74a2a5bb5ab45a` |
| 零字节，双向发送 | 0 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |

本机证据在忽略的`.artifacts/desktop/native-lan/acceptance-observations.json`、`native-0.2.1/lifecycle-report.json`和`upgrade/`。仅合成文件用于验收；写入系统下载目录的样本按明确路径、字节和摘要精确清理，既存文件保留，所有自有peer/observer已停止。

## Windows x64

[构建49207269129](https://github.com/yxswy57/quick-transfer/actions/runs/49207269129)通过：真实MSVC COM DLL、23项LAN测试（17单元+1完整双进程场景+5真实HTTPS安全测试）、7项桌面测试、严格Clippy、NSIS安装器及受版本签名全部完成。双进程覆盖UDP多播、mTLS、部分批准、中文/空文件、SHA、不覆盖、拒收、取消及重启身份稳定。半上传测试以真实接收进度同步，不依赖仍打开的Windows文件目录长度；原清理、内容和终态断言保留。

CI3产物经本机独立校验：ZIP摘要与GitHub artifact digest一致，manifest版本0.2.3/源码提交`be804c11f0489d53f47635dee9d51deba1ae69f3`/目标匹配，EXE与x64 COM DLL结构正确；Minisign包字节及global受签版本校验成功，篡改包或版本comment均拒绝。无AuthentiCode签名。[构建49211876704](https://github.com/yxswy57/quick-transfer/actions/runs/49211876704)进一步实际安装0.2.3，全部通过：包先验签，HKCU右键verb/CLSID、版本化DLL、主程序x64架构及ProductVersion一致，交互CI会话中实际原生主窗句柄及“快传”窗口标题可确认。自有空进程结束后执行自己的卸载器，右键注册、安装文件及ARP卸载项都消失；新建AppData的验收清理另列，不冒充卸载器自动清除用户数据。Explorer冷/热实际多选与真实旧版界面内升级仍待验收。

首次公开的Windows候选来自CI4，源码`b49c43995eec91f04d913d6a2611907d59e199a6`，4,345,934字节，SHA-256 `9659ea08a5e6496ff3f357e1caff291ec35b83f190e427ab2e6c58477b42eb2b`。下载产物与实际安装包摘要一致，Minisign及受签版本0.2.3独立核验成功，篡改字节或版本comment拒绝；无AuthentiCode。机器报告在本机忽略的`.artifacts/desktop/windows-ci-49211876704/`。

正式HTTPS更新清单当前同时含`darwin-aarch64`与`windows-x86_64`的0.2.3，首装DMG、EXE及更新包已核对并可公开下载。Mac DMG为6,522,900字节，SHA-256 `85df81ab8ea237e068cc437f592e23870cea6f71327984c8f50024af6bca9bfa`；升级tar为6,722,905字节，SHA-256 `748c5c5c4cc66d19b99bb8cdb8cc794bf2afc25a85850aa242175eceed99936b`。公开摘要见[checksums.json](https://transfer.yxswy.com/desktop/checksums.json)。

上述Mac首装发生在当前开发电脑，Windows首装为带构建工具的GitHub-hosted隔离环境；无开发工具的干净系统验收仍待补齐。

Windows11入口位于传统菜单/“显示更多选项”，未实现需额外包身份的现代顶层菜单。当前可测试目标为Windows x64与Mac Apple芯片，未发布Windows ARM64或Mac Intel包。

## 自动化与网页回归

- 根`bun run verify`通过：136项网页测试/626断言、54项Rust测试（原30+LAN24）、网页类型/构建、格式、严格Clippy。
- 11组浏览器E2E通过，含精确300,000,000字节中转与16MiB直连、部分接收、单项重试、刷新与成员/空房生命周期。网页当前生产仍为0.1.1/53780fceae5d，本轮未替换其Rust服务。
- 桌面Mac当前10项单元/回归、前端类型/生产构建、严格Clippy通过；含历史编号复用隔离、部分成功取消队列、退出确认、shell边界及Mac权限地址构造。权限helper测试不实际触发系统授权，授权由上述真实App验收确认。
- 核心真实HTTPS安全测试覆盖错误证书/令牌/未选文件、摘要不符、路径/Windows设备名/大小/数量限制、半上传退出、部分成功取消、反向复用活动/近期历史编号。

## 签名与尚缺的条件

用户已确认暂缺公开分发签名，先交付可测试包。当前Mac为ad hoc，无Developer ID及公证；Windows无AuthentiCode。项目独立Minisign可信更新校验已经实现，不能替代操作系统的发布者信任。正式分发资格及真实旧版升新版按平台独立验收，Windows实际升级尚待完成。

私钥仅存权限受限的忽略目录`.local/desktop-signing/`及本仓库加密secret，未进入源码或产物。`main`无workflow YAML；工作流仅`prod`、仅push prod触发。核心采用自有协议，不宣称LocalSend互通；IPv6-only、休眠恢复、跨网络与真实双电脑验收仍未完成。
