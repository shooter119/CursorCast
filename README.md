# CursorCast（投字）

跨公网个人远程语音/文本上屏工具：由 **境内云端无状态密文中继 (`cursorcast-server`)** + **移动端 PWA 输入面板 (`投字`)** + **Windows 免安装原生系统托盘客户端 (`CursorCast.exe`)** 三部分组成。

---

## 核心特性与安全设计

- **端到端加密（E2EE）**：手机端与 Windows 端共享 256-bit 主密钥 `M`，通过 RFC 5869 `HKDF-SHA256` 派生 `K_auth`（中继请求 HMAC 鉴权）与 `K_enc`（`AES-256-GCM` 密文加密，绑定 `msg_id:seq` 作为 AAD）。
- **零知识中继**：服务端 `server.json` 仅存 `K_auth` 与 16 字节随机暗门路径前缀 `<P>`，**绝不持久化、打印或接触主密钥 `M` 与业务明文**；内存密文队列上限 16 条，严格 **8 秒 TTL** 自动销毁；非暗门路径一律静默返回空 `404`。
- **移动端无感口述体验**：
  - 零重型框架（Vite + TypeScript + 原生 DOM/CSS），无网页音频，送达后通过 150ms 翠绿边框脉冲 + 顶栏耗时提示 + Android 15ms 轻震反馈。
  - `visualViewport` 锁定上半屏可视区，全按钮非被动 `pointerdown`/`touchstart` 阻止默认失焦，软键盘常驻不收起。
  - 发送等待回执期间不禁用输入框，收到 `injected` 回执后执行**头部快照剥离**，保留等待期间继续口述的新内容。
  - 完整处理 IME `compositionstart`/`compositionend` 组合态、自动剥离句末标点、尾部追加（无/空格/回车）、Wake Lock 屏幕常亮、本地最近 10 条历史重发，以及隔离的远端电脑控制键（回车 / 退格 / 撤回 `Ctrl+Z` 300ms 防连点）。
- **Windows 免安装纯净托盘客户端**：
  - `.NET Framework 4.8` 单一 `CursorCast.exe`（零第三方 DLL、无加壳、无 `SetWindowsHookEx` 全局钩子、`asInvoker` 标准用户权限、零焦点抢占）。
  - 双模注入：主通道 `SendInput(KEYEVENTF_UNICODE)` 64 字符分批注入（UTF-16 代理对 Emoji 原子不拆批）；多行/超长文本兜底走剪贴板事务（等待修饰键释放 → 仅备份纯文本且保护非文本剪贴板 → 写入 `ExcludeClipboardContentFromMonitorProcessing` + `CanIncludeInClipboardHistory=0` → `Ctrl+V` → 200ms 还原纯文本）。
  - 锁屏实时阻断（`OpenInputDesktop` + `SessionSwitch`）、前台防误伤保护（桌面/任务栏/资源管理器非编辑态阻断远端控制键）、UIPI 管理员窗口拦截托盘提示。

---

## 目录结构

```text
├── docs/protocol.md          # 加密协议、报文结构、错误码与跨语言测试向量
├── web/                      # 移动端 PWA（Vite + TypeScript + 原生 DOM/CSS）
├── server/                   # Go 1.23+ 纯标准库无状态密文中继（embed.FS 内嵌前端）
├── client-win/               # C# .NET Framework 4.8 Windows 托盘客户端（零第三方 DLL）
├── deploy/                   # Nginx 反代模板、systemd 服务与配置示例
└── Makefile                  # 一键测试与全平台交叉编译
```

---

## 构建与测试

```bash
# 运行三端全套测试（Web 加密向量 + Go -race 全套单测 + C# 跨语言向量）
make test

# 一键构建全部产物（输出至 bin/）
make all
```

构建产物位于 `bin/`：
- `bin/cursorcast-server`：本机版中继服务端
- `bin/cursorcast-server-linux-amd64`：Linux amd64 静态交叉编译服务端（已内嵌 PWA 前端）
- `bin/CursorCast.exe`：Windows 免安装单一可执行文件（.NET Framework 4.8）

---

## 首次配对与部署指南

CursorCast 支持两种中继模式（均保留端到端 `AES-256-GCM` 加密）：

- **模式 A（推荐 · 0 费用免 VPS）**：使用 **华为云 IoTDA 免费版（标准 443 端口 MQTT over WSS）** + **腾讯云 EdgeOne Pages / 阿里云 ESA Pages** 托管前端 PWA，免域名、免备案、Windows 端不开任何本地端口。详细步骤见 **[docs/iotda-setup.md](docs/iotda-setup.md)**。
  ```bash
  make pages && make win   # 生成 dist-pages/ 静态站点与 bin/CursorCast.exe
  ```
- **模式 B（自建 VPS 中继）**：按以下 1～4 步部署 `cursorcast-server`：

### 1. 服务端初始化（一次性生成密钥）

将 `cursorcast-server-linux-amd64` 上传至服务器 `/opt/cursorcast/cursorcast-server` 后执行：

```bash
/opt/cursorcast/cursorcast-server --init --out /opt/cursorcast/server.json --domain input.meiyou.xyz
```

命令会在本地写入仅含 `K_auth` 与暗门路径 `<P>` 的 `server.json`，并在终端**一次性**打印：
1. **手机端首次配对链接**：`https://input.meiyou.xyz/<P>/#k=<M>`
2. **Windows 端配置模板**：`cursorcast.json`

### 2. 配置 Nginx 与 systemd

- 参考 [deploy/nginx-cursorcast.conf](deploy/nginx-cursorcast.conf) 配置 HTTPS 反代（务必保留 `proxy_buffering off; proxy_cache off; proxy_read_timeout 30s;` 与 `proxy_set_header X-Real-IP $remote_addr;`）。
- **安全边界提示**：`server.json` 中的 `trust_proxy_headers: true` 仅在 `listen_addr` 绑定 `127.0.0.1` 且前置受控 Nginx 覆盖 `X-Real-IP` 时启用；若不经反代直接暴露端口，必须将其设为 `false`。
- 参考 [deploy/cursorcast-server.service](deploy/cursorcast-server.service) 启用 systemd 守护进程。

### 3. 手机端配对

在手机浏览器（Safari / Chrome）中打开配对链接 `https://input.meiyou.xyz/<P>/#k=<M>`：
- 页面会自动解析 `#k=<M>` 并持久化到 `localStorage`，同时立即调用 `history.replaceState` 抹除地址栏中的 `#k=`。
- 点击「添加到主屏幕」即可作为独立全屏 PWA（`投字`）使用。

### 4. Windows 端运行

将 `CursorCast.exe` 与步骤 1 输出的 `cursorcast.json` 放在同一目录，双击运行即可静默驻留系统托盘（右键可查看状态、暂停/恢复接收、打开配置目录或退出）。

---

## 协议文档

详细加密规格与跨语言测试向量见 [docs/protocol.md](docs/protocol.md)。
