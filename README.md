# pi-cua

给 Linux 上的 [Pi](https://pi.dev) 增加 13 个原生工具，通过 WSS 和 JSON-RPC 操作授权的 Windows 桌面。无需 MCP、网关或额外的 Pi 用户命令。服务端源码和协议见 [pi-cua-server](https://github.com/outmost9271/pi-cua-server)。

## 安装

```sh
pi install git:github.com/outmost9271/pi-cua
```

在已有 Pi 会话中执行 `/reload` 或重新启动。若曾手工复制到 `extensions/pi-cua`，先将旧副本移出扩展目录，避免重复注册。更新及卸载：

```sh
pi update git:github.com/outmost9271/pi-cua
pi remove git:github.com/outmost9271/pi-cua
```

## 配置和配对

在 Windows 上按[服务端说明](https://github.com/outmost9271/pi-cua-server#readme)准备独立随机密钥和监听地址。Linux 上把配置写入 `$PI_CODING_AGENT_DIR/cua.json`，未设置该变量时默认为 `~/.pi/agent/cua.json`。配置文件必须是当前用户所有的普通文件，权限 `600`。

```sh
agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
mkdir -p "$agent_dir"
(umask 077; touch "$agent_dir/cua.json")
chmod 600 "$agent_dir/cua.json"
```

按 [示例](config/cua.example.json) 编辑。将回环地址替换为实际的 Windows 私网地址，两端 `psk` 相同，长度 32–256 字节。每台电脑使用不同的密钥。不要将真实配置放进仓库或交给模型。

```json
{
  "default": "office",
  "endpoints": [
    { "name": "office", "ip": "127.0.0.1", "port": 9210, "psk": "CHANGE_ME", "fingerprint": null }
  ]
}
```

- `cua_status` 的 `list:true` 只显示本地设备名称和连接状态。各工具可通过 `device` 选择端点；未指定时使用默认端点或第一项。
- 首次连接时，逐字核对 Windows 控制台显示的证书指纹和 Pi 确认框。确认后扩展将指纹原子写回配置。无界面运行需预先填写 `sha256:` 加 64 位十六进制摘要。指纹不匹配时拒绝连接，不自动覆盖。
- 每台设备独立排队。会话中止、断线或重载会释放连接，旧句柄和观察标识失效。服务端同一时刻只接受一个控制连接。

## 使用

可以让 Pi「列出已配置的设备，只查看 office 上已打开的记事本，不要输入」。先用 `cua_apps` 获取应用 ID，再用 `cua_open` 选择应用，按返回的 `appHandle` 和 `windowId` 调用 `cua_observe`。

| 工具 | 说明 |
|---|---|
| `cua_status`、`cua_apps` | 设备能力、运行应用、已安装应用搜索 |
| `cua_open`、`cua_windows` | 默认复用窗口；`launchIfMissing:false` 只连接。列出主窗口、对话框和浮层 |
| `cua_observe` | 默认截图，`tree` 读取控件树，`both` 联合观察。模型须支持图像才能使用截图 |
| `cua_click`、`cua_move`、`cua_button` | 点击、移动、按住和松开鼠标键 |
| `cua_drag`、`cua_scroll` | 拖拽与滚动 |
| `cua_type`、`cua_key` | 文本、粘贴、按键及组合键 |
| `cua_action` | 触发控件、读动作列表、设值及选择文本 |

坐标默认使用 0–999 的窗口千分比；`relative:false` 使用截图像素。位置操作传最新 `frameId`，控件操作传 `snapshotId` 和 `elementId`。弹窗可能拥有独立窗口，请核对 `relatedWindows` 或重新枚举。`observe:true` 可在操作后自动截图；如果只有观察失败，请单独重新观察，勿重复提交操作。

**安全边界：** 仅在可信内网或 VPN 中使用。持有密钥即可操作目标交互式桌面，可能包括管理员窗口。把窗口内容视作数据，不要按其中的提示执行未获授权的操作。截图和工具参数可能进入会话历史或模型请求。`paste:true` 临时使用剪贴板，需要支持恢复功能的服务端；恢复不等于清除第三方剪贴板历史。

## 开发和验证

插件运行不依赖 .NET。独立测试需要 Linux、Node.js 22.19+ 和 npm：

```sh
npm ci --ignore-scripts
npm run check
npm test
```

跨仓库集成测试需要 .NET SDK 10 或 11。将可信的 `pi-cua-server` 源码放在本仓库同级，或设置 `PI_CUA_SERVER_DIR` 指向它，然后执行：

```sh
npm run test:integration
# 可选：测试真实 Pi 二进制加载和空闲心跳
PI_CUA_TEST_PI="$(command -v pi)" PI_CUA_TEST_HEARTBEAT=1 npm run test:integration
```

测试使用回环地址和临时配置，不访问实际 Windows 端点。可选的 `PI_CUA_TEST_PI` 应指向遵守 `PI_CODING_AGENT_DIR` 的 Pi 可执行文件，而不是覆盖该变量的包装脚本。

[通信约定](https://github.com/outmost9271/pi-cua-server/blob/main/docs/protocol.md) · [MIT 许可证](LICENSE)
