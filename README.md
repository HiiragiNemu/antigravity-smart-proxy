# Antigravity Smart Proxy

> **Zero-TUN, update-proof auto-switching local proxy wrapper for Google Antigravity on Windows** — seamlessly routes Antigravity between **Clash Verge (or any Windows System Proxy)** and **WireGuard / Direct** without TUN mode, without restarting Antigravity, and without breaking after Antigravity auto-updates.

解决 **Google Antigravity** 在 Windows 下默认不走 Clash Verge / Mihomo / v2rayN 等系统代理的问题：

- **无需开启 TUN 模式**，也**不修改**任何 Antigravity 安装文件或 `.asar` 包，更**不污染全局系统环境变量**。
- **实时免重启切换**：平时用 WireGuard 时自动直连走 WireGuard；打开 Clash Verge 系统代理后 2 秒内自动切流到 Clash；关闭代理后平滑回退，全程无需重启 Antigravity。
- **防 Antigravity 自动更新失效**：自动接管桌面、开始菜单、任务栏快捷方式与 `antigravity://` 协议入口；以后每次 Antigravity 自动更新覆盖快捷方式或裸拉起 `Antigravity.exe --updated` 时，守护进程在数秒内自动修复并无缝切回代理壳。
- **开机静默自启 + 看门狗守护**：零黑框闪烁，`Start-SmartProxyHidden.vbs` 每 15 秒探活，进程意外退出自动拉起。
- **零第三方依赖**（纯 Node.js >= 20 + Windows 原生 PowerShell / WSH）且支持**一键无痕卸载还原**。

---

## 路由切换规则

本地智能代理仅监听回环地址 `http://127.0.0.1:17897`，按以下优先级实时决策：

| 场景 | 实际路由 |
| :--- | :--- |
| 访问本机回环（`127.0.0.1` / `localhost` / `::1`） | **永远直连**（不绕行代理） |
| Windows 系统代理已开启（如 Clash Verge / v2rayN / Mihomo）且端口存活 | **自动转发到系统代理**（自动读取注册表端口） |
| WireGuard 未开启，且默认代理端口（`127.0.0.1:7897`）存活 | **自动转发到 Clash** |
| WireGuard 隧道已开启，且系统代理关闭 | **直连（走 WireGuard）** |
| 上游代理连接中途异常或关闭 | **自动降级直连**，不死锁 |

---

## 快速安装（Windows）

### 前置条件
- 已安装 **Google Antigravity**（默认路径 `%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe`）
- 已安装 **Node.js >= 20**

### 1. 获取代码

- 方式 A：前往 [**Releases**](https://github.com/HiiragiNemu/antigravity-smart-proxy/releases) 下载压缩包并解压到一个固定目录（例如 `C:\Tools\antigravity-smart-proxy`，安装后请勿随意移动该目录）。
- 方式 B：直接克隆仓库：
  ```powershell
  git clone https://github.com/HiiragiNemu/antigravity-smart-proxy.git
  cd antigravity-smart-proxy
  ```

### 2. 一键安装（无需管理员权限，支持直接双击）

- **方式 A（最简单 · 直接双击）**：在解压后的文件夹里双击 **`Install.bat`** 即可完成全部配置！
- **方式 B（命令行）**：
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\Install-Wrapper.ps1
  ```

安装脚本会自动完成：
1. 在当前用户注册表 `HKCU\...\Run` 注册静默开机自启看门狗 `AntigravitySmartProxy`；
2. 备份并接管桌面、开始菜单、任务栏固定快捷方式以及 `antigravity://` 协议处理器（保留官方图标）；
3. 立即在后台启动 `127.0.0.1:17897` 智能代理与更新自愈守卫。

### 3. 重启一次 Antigravity

完全退出当前 Antigravity 后，重新从桌面或开始菜单打开即可生效。

---

## 查看实时状态

- **最简单**：直接双击 **`Check-Status.bat`**（自动显示当前是 `clash` 还是 `direct/WireGuard`、Antigravity 是否已接管以及实时出口地区 `loc/colo`）。
- **或命令行查看**：

```powershell
Invoke-RestMethod http://127.0.0.1:17897/__status -NoProxy
```

示例返回：

```json
{
  "ok": true,
  "listen": "127.0.0.1:17897",
  "mode": "clash",
  "upstream": { "host": "127.0.0.1", "port": 7897 },
  "reason": "system-proxy-enabled",
  "proxyEnable": true,
  "wireguardUp": false,
  "clashListening": true,
  "activeConnections": 14,
  "updateWatcherEnabled": true
}
```

---

## 可选环境变量

直接运行 `smart-proxy.mjs` 时支持以下环境变量（大多数用户保持默认即可，Windows 系统代理端口会自动识别）：

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `AGY_SMART_PROXY_PORT` | `17897` | 本地智能代理监听端口（严格绑定 `127.0.0.1`） |
| `AGY_CLASH_HOST` | `127.0.0.1` | 默认回退上游代理主机 |
| `AGY_CLASH_PORT` | `7897` | 系统代理未开启时的回退代理端口（Clash Verge Rev 默认 `7897`，Clash 经典版可设为 `7890`） |
| `AGY_WG_IFACE_PATTERN` | 空 | 可选自定义 VPN/WireGuard 网卡名正则（默认已自动识别 `wireguard` / `wg*` 及所有 `/32` 点对点隧道网卡） |
| `AGY_SMART_PROXY_FORCE_MODE` | 空 | 调试用：设为 `clash` 或 `direct` 可强制锁定模式 |

---

## 一键卸载与还原

直接双击 **`Uninstall.bat`**（或运行下面命令）即可停止看门狗与代理、移除开机自启，并将备份的原始快捷方式和 `antigravity://` 协议项完整还原：

```powershell
powershell -ExecutionPolicy Bypass -File .\Uninstall-Wrapper.ps1
```

---

## 本地测试

```bash
npm test
```

## 安全说明

- 代理严格绑定在 `127.0.0.1`，不对外网或局域网暴露任何端口，且自动拒绝自环与非回环上游代理地址。
- `HTTP_PROXY` / `HTTPS_PROXY` 仅通过 [Launch-Antigravity.vbs](./Launch-Antigravity.vbs) 注入到 Antigravity 单个进程树中，不修改 Windows 系统/用户环境变量，不影响系统内其他工具。
- 更新自愈机制记录守护启动前的已有 PID，不会误杀正在进行的 Antigravity 会话。

## License

[MIT](./LICENSE)
