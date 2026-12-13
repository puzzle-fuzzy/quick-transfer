# LocalSend 设计参考

研究日期：2026-12-13。来源是 LocalSend 官方 GitHub 的当前源码和官方协议；源码存在不等于正式发行版本已经启用全部路径。

## 已核对的事实

- 官方仓库包含 [Rust WebSocket 信令服务](https://github.com/localsend/localsend/tree/5f952040f8c769db70fa915415248a3e95fdd71c/server)，[README](https://github.com/localsend/localsend/blob/5f952040f8c769db70fa915415248a3e95fdd71c/server/README.md)说明按客户端 IP 分组为 room。
- [ws_controller.rs](https://github.com/localsend/localsend/blob/5f952040f8c769db70fa915415248a3e95fdd71c/server/src/controller/ws_controller.rs)维护成员表，连接断开只移除该 peer，成员表为空才移除 room，并向其余成员发出 Left 通知。该实现没有房主字段。
- [协议 v2.2](https://github.com/localsend/protocol/blob/62bd3406ec80d62f2ed46269cdc06c4dcc391083/README.md)把准备传输、接收决定和实际字节传输分开；准备阶段可以接受部分文件，实际上传使用 sessionId 和逐文件授权。
- 同一协议的 prepare-download 允许携带已有 sessionId，明确用于浏览器刷新后的同会话请求。
- [Rust 接收会话](https://github.com/localsend/localsend/blob/5f952040f8c769db70fa915415248a3e95fdd71c/packages/core/src/http/server/common/session.rs)将待确认与活动会话分开，并维护逐文件状态；[v2.rs](https://github.com/localsend/localsend/blob/5f952040f8c769db70fa915415248a3e95fdd71c/packages/core/src/http/server/v2.rs)处理取消、失败、结束及会话释放。

## 对本项目的取舍

可借鉴成员独立离开、空房自动清理、准备与接收确认分离、逐文件状态和会话刷新恢复。房间号用于发现，不能替代成员身份或文件授权。

不照搬按 IP 分组：本项目面向房间码及公网，公网出口相同不代表互相信任，出口不同也不应妨碍配对。也不把原生 UDP 发现、自签名 HTTPS 或应用可监听 HTTP 的能力直接套到网页里。

用户已提出无房主与空房清理。本次实现将明确离开、临时断线、成员过期和整个房间关闭分开；保留双人上限，不借本次研究增加多人或直接重写为 LocalSend 协议。刷新时短暂没有 WebSocket 连接需要重连宽限，不能立即判定用户永久离开。
