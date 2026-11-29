# 华为云 IoTDA 免费版（443 WSS）零 VPS 部署指南

本指南用于彻底取代自建 VPS 中继：
- **费用**：0 元（华为云 IoTDA 标准版免费单元 + 腾讯云 EdgeOne Pages / 阿里云 ESA Pages 免费托管）
- **免备案 / 免域名**：全部使用平台自带的合法 HTTPS / WSS 域名
- **企业网络友好**：Windows 端与手机端均**不开本地监听端口、不跑穿透工具**，仅对外发起标准 **TCP 443 端口**的 TLS/WSS 出站连接
- **端到端加密**：所有口述文本与远端按键指令仍由 256-bit 主密钥 `M` 在手机与电脑间 `AES-256-GCM` 端到端加密，华为云仅透传密文

---

## 第一步：开通华为云 IoTDA 免费单元并创建 2 个设备

1. 登录 [华为云设备接入 IoTDA 控制台](https://console.huaweicloud.com/iotdm/)，开通 **标准版免费单元（S0）**（国内区域任选，如华北-北京四 / 华东-上海一）。
2. 在实例「总览」→「接入信息」中，复制 **MQTT 接入域名（Endpoint）**，格式类似：
   ```text
   xxxxxxxx.st1.iotda-device.cn-north-4.myhuaweicloud.com
   ```
3. 左侧菜单「产品」→「创建产品」：
   - 产品名称：`CursorCast`
   - 协议类型：`MQTT`
   - 数据格式：`JSON`
4. 进入该产品详情 →「自定义 Topic」→ 添加两条自定义 Topic：
   - 发布权限（Pub）+ 订阅权限（Sub）：`$oc/devices/{device_id}/user/msg`
   - 发布权限（Pub）+ 订阅权限（Sub）：`$oc/devices/{device_id}/user/ack`
5. 左侧菜单「设备」→「所有设备」→「注册设备」，在 `CursorCast` 产品下分别注册 **2 个设备**（认证类型均选**密钥**）：
   - 设备 1（手机端）：设备标识码填 `mobile`，记下生成的 **`mobile_device_id`** 与 **`mobile_device_secret`**
   - 设备 2（Windows 端）：设备标识码填 `desktop`，记下生成的 **`desktop_device_id`** 与 **`desktop_device_secret`**

---

## 第二步：配置 2 条规则引擎（实现手机 ↔ 电脑毫秒级转发）

在 IoTDA 控制台左侧进入「规则」→「数据转发」→「创建规则」，新建以下 **2 条转发规则**：

### 规则 1：手机 → 电脑（转发密文上屏指令）
- **规则名称**：`cc_mobile_to_desktop`
- **数据来源**：选择「设备消息」/ 自定义 Topic（`$oc/devices/{mobile_device_id}/user/msg`）
- **SQL 过滤参考**（具体字段名以控制台向导生成为准）：
  ```sql
  SELECT * FROM "$oc/devices/{mobile_device_id}/user/msg"
  ```
- **转发目标**：选择「设备间通信 / 转发至其他设备」
  - 目标设备：选择 **Windows 端设备 (`desktop_device_id`)**
  - 目标 Topic：`$oc/devices/{desktop_device_id}/user/msg`
- 保存并**启动规则**。

### 规则 2：电脑 → 手机（转发上屏回执与在线/锁屏状态）
- **规则名称**：`cc_desktop_to_mobile`
- **数据来源**：选择「设备消息」/ 自定义 Topic（`$oc/devices/{desktop_device_id}/user/ack`）
- **SQL 过滤参考**：
  ```sql
  SELECT * FROM "$oc/devices/{desktop_device_id}/user/ack"
  ```
- **转发目标**：选择「设备间通信 / 转发至其他设备」
  - 目标设备：选择 **手机端设备 (`mobile_device_id`)**
  - 目标 Topic：`$oc/devices/{mobile_device_id}/user/ack`
- 保存并**启动规则**。

> 提示：CursorCast 的 Web 端和 Windows 端均内置了自动解包器，无论规则引擎转发的是原始 JSON 还是包裹在 `content` / `payload` / `notify_data.body.content` 中的 JSON，都可以自动识别。

---

## 第三步：部署移动端 PWA（0 元静态托管）

1. 在本地执行构建，生成纯静态 PWA 产物目录 `dist-pages/`：
   ```bash
   make pages
   ```
2. 将 `dist-pages/` 目录上传至以下任一免费静态托管平台（无需域名备案）：
   - **腾讯云 EdgeOne Pages 免费版**（支持直接拖拽/上传目录或关联 Git 仓库，自动分配 HTTPS 域名）
   - **阿里云 ESA Pages 免费版**（同理，自动分配 HTTPS 域名）
3. 在手机浏览器（Safari / Chrome）打开分配的 HTTPS 页面：
   - 首次打开会自动弹出「连接与配对」窗口，默认选中 **华为云 IoTDA**。
   - 填入：
     1. **华为云接入域名（Endpoint）**
     2. **手机端设备 ID (`mobile_device_id`)**
     3. **手机端设备密钥 (`mobile_device_secret`)**
     4. 点击主密钥框旁的 **「随机生成」** 按钮生成 256-bit 主密钥 `M`（复制保存下来，下一步填进电脑端）。
   - 点击 **「保存并连接」**，然后点击浏览器「添加到主屏幕」即可作为独立全屏 PWA 使用。

---

## 第四步：运行 Windows 客户端

1. 将编译好的 `bin/CursorCast.exe` 与 `cursorcast.json` 放在同一目录（参考 [deploy/cursorcast.example.json](../deploy/cursorcast.example.json)）：
   ```json
   {
     "transport": "iotda",
     "master_key": "粘贴刚才手机端生成的主密钥 M",
     "iotda": {
       "endpoint": "xxxxxxxx.st1.iotda-device.cn-north-4.myhuaweicloud.com",
       "device_id": "粘贴 Windows 端 desktop_device_id",
       "device_secret": "粘贴 Windows 端 desktop_device_secret"
     },
     "clipboard_fallback_length": 120,
     "protect_non_text_clip": true
   }
   ```
2. 双击运行 `CursorCast.exe`，托盘图标显示 **「在线」**，手机端顶栏圆点同步变绿后，即可开始语音/文本投字上屏！
