# CursorCast（投字）加密与通信协议规范（v1）

本文档定义 CursorCast（投字）三端（移动端 PWA、Go 云端密文中继、Windows 桌面端）之间的密钥派生、请求鉴权、端到端加密、HTTP 接口、防重放机制、错误码以及跨语言一致性测试向量。

---

## 1. 安全边界与零知识原则

1. **主密钥隔离**：256-bit 主密钥 `M` 仅保存在手机端浏览器（`localStorage`）与 Windows 端本地配置（`cursorcast.json`）。服务端仅持有派生后的鉴权密钥 `K_auth` 与暗门路径前缀 `P`，**绝不持久化、打印或接触 `M` 与 `K_enc`**。
2. **暗门路径隐匿**：服务端仅响应 `/<P>/...` 路径；任何不匹配 `<P>` 的请求一律返回空响应体 `404 Not Found`，且不输出任何自定义响应头或指纹信息。
3. **端到端加密**：所有业务明文（口述文本、远端按键指令）在手机端使用 `AES-256-GCM` 加密后传输，中继仅透传密文并在内存中最多保留 **8 秒**（TTL 到期自动销毁），不落盘、不记录明文日志。
4. **单向无感数据流**：Windows 端仅接收密文并回传极简状态码（`injected`、`blocked_locked` 等），严禁回传窗口标题、进程名、剪贴板内容或任何内网信息。

---

## 2. 密钥派生（HKDF-SHA256 / RFC 5869）

- **主密钥 `M`**：32 字节（256-bit）密码学安全随机字节，文本表示采用 **Base64URL 无填充**（43 字符）。
- **盐值 `salt`**：UTF-8 字节串 `"cursorcast-v1"`
- **派生密钥**（长度均为 32 字节）：
  - 鉴权密钥 `K_auth = HKDF-SHA256(IKM=M, salt="cursorcast-v1", info="relay-hmac-auth", L=32)`
  - 加密密钥 `K_enc  = HKDF-SHA256(IKM=M, salt="cursorcast-v1", info="e2ee-aes-256-gcm", L=32)`

服务端配置文件 `server.json` 中仅存储：
- `secret_prefix`：16 字节随机 hex（32 位小写十六进制字符，作为 `<P>`）
- `auth_key`：`K_auth` 的 Base64URL（无填充）编码

---

## 3. 请求鉴权与防重放（HMAC-SHA256）

所有 `/<P>/api/v1/*` 请求必须携带以下 4 个 HTTP 请求头：

| Header | 说明 |
| --- | --- |
| `X-CC-Role` | 角色标识：`mobile` 或 `desktop` |
| `X-CC-Timestamp` | 当前 Unix 秒级时间戳（ASCII 十进制，服务端校验 `\|now - ts\| <= 60s`） |
| `X-CC-Nonce` | 随机唯一串（推荐 16 字节 hex，长度 16–64 可打印 ASCII；服务端内存去重 TTL 120s） |
| `X-CC-Signature` | 64 位小写 hex：`HMAC-SHA256(K_auth, canonical_string)` |

### 规范签名串（`canonical_string`）

```text
METHOD + "\n" + PATH + "\n" + TIMESTAMP + "\n" + NONCE + "\n" + SHA256_HEX(RAW_BODY)
```

- `METHOD`：大写 HTTP 方法（如 `POST`、`GET`）
- `PATH`：不含查询串的请求路径（如 `/<P>/api/v1/messages`）
- `TIMESTAMP`：与 `X-CC-Timestamp` 完全一致
- `NONCE`：与 `X-CC-Nonce` 完全一致
- `SHA256_HEX(RAW_BODY)`：原始 HTTP 请求体字节流的 SHA-256 小写十六进制摘要（空请求体为 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`）

### 角色权限矩阵

| 端点 | 允许角色 |
| --- | --- |
| `POST /<P>/api/v1/messages` | `mobile` |
| `GET  /<P>/api/v1/status` | `mobile` |
| `POST /<P>/api/v1/poll` | `desktop` |
| `POST /<P>/api/v1/ack` | `desktop` |

### IP 失败限流与拉黑

- 同源 IP（可配置信任反代头 `X-Real-IP` / `X-Forwarded-For`）在 5 分钟窗口内累计鉴权失败达到阈值（默认 10 次），服务端将该 IP 内存拉黑 15 分钟，拉黑期间静默返回 `429 Too Many Requests`（无详细信息）。
- **反代信任边界**：仅当服务端 `listen_addr` 严格绑定本机回环 `127.0.0.1` 且前置受控 Nginx 强制覆盖 `proxy_set_header X-Real-IP $remote_addr;` 时，才允许开启 `trust_proxy_headers: true`；若直接暴露公网端口必须设为 `false`，防止客户端伪造请求头绕过 IP 拉黑。
- **内存容量保护**：服务端 `nonces`、`ipFailures`、`ipBans` 均设置 10,000 条硬容量上限，超限时优先淘汰过期条目与最早记录，防止公网扫描引发内存无限增长。

---

## 4. 端到端密文格式（AES-256-GCM）

- **算法**：`AES-256-GCM`（128-bit Tag）
- **密钥**：32 字节 `K_enc`
- **IV（Nonce）**：12 字节随机值，JSON 字段 `iv` 使用 Base64URL 无填充编码
- **AAD（附加认证数据）**：UTF-8 字节串 `"{msg_id}:{seq}"`（防止中继篡改或替换消息元数据）
- **密文**：标准 `ciphertext || tag`（末尾附 16 字节 Auth Tag），JSON 字段 `ciphertext` 使用 Base64URL 无填充编码

### 明文 JSON 载荷

文本上屏消息：
```json
{
  "type": "text",
  "text": "你好世界",
  "sent_at": 1735689600123
}
```

远端按键消息（`key` 取值：`enter` / `backspace` / `undo`）：
```json
{
  "type": "key",
  "key": "enter",
  "sent_at": 1735689600123
}
```

---

## 5. HTTP API 报文与错误码

### 5.1 `POST /<P>/api/v1/messages`（手机端发送）

请求体：
```json
{
  "msg_id": "m-1735689600-a1b2c3",
  "seq": 42,
  "iv": "<base64url 12B>",
  "ciphertext": "<base64url ct||tag>"
}
```

响应：
- `200 OK`（桌面端在 3.5s 内返回回执）：
  ```json
  {
    "msg_id": "m-1735689600-a1b2c3",
    "status": "injected",
    "detail": "",
    "latency_ms": 48
  }
  ```
- `202 Accepted`（已入队但 3.5s 内未收到桌面回执）：`{"msg_id":"...","status":"queued_timeout","detail":"等待桌面端回执超时"}`
- `409 Conflict`（PC 离线）：`{"status":"pc_offline","error":"PC 客户端不在线"}`
- `423 Locked`（PC 已锁屏）：`{"status":"pc_locked","error":"PC 已锁屏，拒绝输入"}`
- `429 Too Many Requests`（队列已满，上限 16 条）：`{"status":"queue_full","error":"队列已满，请稍后重试"}`

### 5.2 `POST /<P>/api/v1/poll`（Windows 端长轮询）

请求体：
```json
{
  "state": "online",
  "timeout_sec": 20
}
```
- `state`：`online` 或 `locked`
- `timeout_sec`：挂起秒数，服务端钳制在 `[1, 20]`，默认 `20`
- 当 `state == "locked"` 时，服务端仅刷新锁屏状态并等待（不弹出队列消息），直接返回空列表
- 当 `state == "online"` 且队列非空时立即返回；队列为空时通过 Go Channel 阻塞等待，消息入队后 `<10ms` 瞬时唤醒

响应（`200 OK`）：
```json
{
  "messages": [
    {
      "msg_id": "m-1735689600-a1b2c3",
      "seq": 42,
      "iv": "<base64url 12B>",
      "ciphertext": "<base64url ct||tag>",
      "enqueued_at": 1735689600123
    }
  ]
}
```

### 5.3 `POST /<P>/api/v1/ack`（Windows 端回执）

请求体：
```json
{
  "msg_id": "m-1735689600-a1b2c3",
  "status": "injected",
  "detail": ""
}
```

`status` 枚举：
- `injected`：已成功注入目标光标
- `blocked_locked`：桌面已锁屏，拒绝注入
- `blocked_foreground`：前台为桌面/任务栏/资源管理器非编辑区，阻断远端控制键防误伤
- `blocked_uipi`：当前前台为管理员提权窗口（UIPI 拦截）
- `duplicate`：重复的 `msg_id` 或过期 `seq`，幂等跳过
- `decrypt_failed`：密文校验/解密失败
- `paused`：用户已在托盘暂停接收
- `error`：其他注入异常

### 5.4 `GET /<P>/api/v1/status`（手机端状态查询）

响应（`200 OK`）：
```json
{
  "pc_state": "online",
  "queue_depth": 0,
  "server_time": 1735689600
}
```

---

## 6. 跨语言加密一致性测试向量

Go (`server/internal/auth/hmac_test.go`)、Web (`web/src/crypto.test.ts`) 与 C# (`client-win/tests/`) 必须全部严格通过以下同一组测试向量：

```json
{
  "master_key_hex": "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  "master_key_b64u": "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
  "k_auth_hex": "cf082e447637202e258c0721e39a9cfdaeae18da33ee52983785c52c42c8bda7",
  "k_auth_b64u": "zwguRHY3IC4ljAch45qc_a6uGNoz7lKYN4XFLELIvac",
  "k_enc_hex": "6331136ff81427fa0d46972ef4e9a0329f8c5d3cfb9ab0abb553bc1199074dac",
  "k_enc_b64u": "YzETb_gUJ_oNRpcu9OmgMp-MXTz7mrCrtVO8EZkHTaw",
  "iv_hex": "a1b2c3d4e5f60718293a4b5c",
  "iv_b64u": "obLD1OX2BxgpOktc",
  "msg_id": "vec-msg-001",
  "seq": 42,
  "aad": "vec-msg-001:42",
  "plaintext": "{\"type\":\"text\",\"text\":\"Hello 投字 🚀\",\"sent_at\":1735689600123}",
  "ciphertext_with_tag_b64u": "jK9bqm8tBTupcFrDH0-ylZnFOxx1_v5yQqWGg13IZNVHdnE5pAQDlVGjfe4oXj8M2KmP4ddFyCW_9_Ju0SKVguNAVv6iduewMUanpoRuOMjZqw",
  "method": "POST",
  "path": "/0123456789abcdef0123456789abcdef/api/v1/messages",
  "timestamp": "1735689600",
  "nonce": "nonce-fixed-0001",
  "body": "{\"msg_id\":\"vec-msg-001\",\"seq\":42,\"iv\":\"obLD1OX2BxgpOktc\",\"ciphertext\":\"jK9bqm8tBTupcFrDH0-ylZnFOxx1_v5yQqWGg13IZNVHdnE5pAQDlVGjfe4oXj8M2KmP4ddFyCW_9_Ju0SKVguNAVv6iduewMUanpoRuOMjZqw\"}",
  "body_sha256_hex": "3ddd203fd1fbb6e00c5990418940fac360711c10ba5cb2480dc25c05c6092def",
  "signature_hex": "0b8b3cd7bea2919fb4716252948e20ca4b31d7bd2dcf69c1076074f81cb08565"
}
```
