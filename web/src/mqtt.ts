const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export interface IotdaConfig {
  endpoint: string;
  deviceId: string;
  deviceSecret: string;
  upTopic?: string;
  downTopic?: string;
}

export interface IotdaCredentials {
  url: string;
  clientId: string;
  username: string;
  password: string;
  timestamp: string;
}

export function normalizeEndpoint(raw: string): string {
  return raw
    .trim()
    .replace(/^wss?:\/\//i, '')
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:443$/, '');
}

export function resolveIotdaTopics(cfg: IotdaConfig): { upTopic: string; downTopic: string } {
  const deviceId = cfg.deviceId.trim();
  const upTopic = cfg.upTopic?.trim() || `$oc/devices/${deviceId}/sys/messages/up`;
  const downTopic = cfg.downTopic?.trim() || 'cc/to_mobile';
  return { upTopic, downTopic };
}

/**
 * Formats a UTC Date as Huawei Cloud IoTDA 10-digit timestamp: YYYYMMDDHH.
 */
export function formatIotdaTimestamp(date: Date = new Date()): string {
  const y = String(date.getUTCFullYear()).padStart(4, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const h = String(date.getUTCHours()).padStart(2, '0');
  return `${y}${m}${d}${h}`;
}

/**
 * Computes Huawei Cloud IoTDA MQTT over WSS credentials.
 * Password = hex(HMAC-SHA256(key = timestamp_utf8, data = deviceSecret_utf8))
 * ClientId = {deviceId}_0_0_{timestamp} (signType=0: no strict clock drift rejection)
 */
export async function buildIotdaCredentials(
  cfg: IotdaConfig,
  date: Date = new Date()
): Promise<IotdaCredentials> {
  const endpoint = normalizeEndpoint(cfg.endpoint);
  const deviceId = cfg.deviceId.trim();
  const deviceSecret = cfg.deviceSecret.trim();
  if (!endpoint || !deviceId || !deviceSecret) {
    throw new Error('华为云 IoTDA 配置不完整（需填写接入域名、设备 ID 与设备密钥）');
  }

  const timestamp = formatIotdaTimestamp(date);
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(timestamp) as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await globalThis.crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(deviceSecret) as BufferSource
  );
  const password = bytesToHex(new Uint8Array(sigBuf));

  return {
    url: `wss://${endpoint}:443/mqtt`,
    clientId: `${deviceId}_0_0_${timestamp}`,
    username: deviceId,
    password,
    timestamp,
  };
}

/**
 * Unwraps Huawei Cloud IoTDA rule-engine M2M forwarding envelopes.
 * Depending on rule SQL, forwarded messages may arrive as:
 *   1) Raw JSON: {"kind":"ack","msg_id":"...","status":"injected"}
 *   2) Wrapped in {"content": {...}} or {"content": "{...}"}
 *   3) Wrapped in {"payload": {...}} or {"notify_data":{"body":{"content":...}}}
 */
export function unwrapIotdaPayload(rawText: string): Record<string, unknown> | null {
  let current: unknown;
  try {
    current = JSON.parse(rawText);
  } catch {
    return null;
  }

  for (let depth = 0; depth < 5; depth++) {
    if (typeof current === 'string') {
      try {
        current = JSON.parse(current);
        continue;
      } catch {
        return null;
      }
    }
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return null;
    }
    const obj = current as Record<string, unknown>;
    if (
      typeof obj.kind === 'string' ||
      typeof obj.msg_id === 'string' ||
      typeof obj.pc_state === 'string'
    ) {
      return obj;
    }
    if ('content' in obj && obj.content !== undefined && obj.content !== null) {
      current = obj.content;
      continue;
    }
    if ('payload' in obj && obj.payload !== undefined && obj.payload !== null) {
      current = obj.payload;
      continue;
    }
    if (
      'notify_data' in obj &&
      obj.notify_data &&
      typeof obj.notify_data === 'object' &&
      !Array.isArray(obj.notify_data)
    ) {
      const body = (obj.notify_data as Record<string, unknown>).body;
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        const bodyObj = body as Record<string, unknown>;
        if ('content' in bodyObj && bodyObj.content !== undefined) {
          current = bodyObj.content;
          continue;
        }
      }
    }
    return obj;
  }
  return null;
}

// ============================================================================
// Minimal zero-dependency MQTT 3.1.1 Packet Codec
// ============================================================================

export function encodeRemainingLength(length: number): Uint8Array {
  if (length < 0 || length > 268435455) {
    throw new Error(`Invalid MQTT remaining length: ${length}`);
  }
  const bytes: number[] = [];
  let x = length;
  do {
    let encodedByte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) {
      encodedByte |= 0x80;
    }
    bytes.push(encodedByte);
  } while (x > 0);
  return new Uint8Array(bytes);
}

export function decodeRemainingLength(
  buf: Uint8Array,
  offset: number
): { value: number; bytesRead: number } | null {
  let multiplier = 1;
  let value = 0;
  let bytesRead = 0;
  while (true) {
    if (offset + bytesRead >= buf.length) {
      return null;
    }
    const encodedByte = buf[offset + bytesRead];
    bytesRead += 1;
    value += (encodedByte & 0x7f) * multiplier;
    if ((encodedByte & 0x80) === 0) {
      return { value, bytesRead };
    }
    multiplier *= 128;
    if (bytesRead >= 4) {
      throw new Error('Malformed MQTT remaining length');
    }
  }
}

function encodeUtf8Field(str: string): Uint8Array {
  const bytes = encoder.encode(str);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function buildPacket(headerByte: number, body: Uint8Array): Uint8Array {
  const remLen = encodeRemainingLength(body.length);
  return concatBytes([new Uint8Array([headerByte]), remLen, body]);
}

export function buildConnectPacket(
  clientId: string,
  username: string,
  password: string,
  keepAliveSec = 45
): Uint8Array {
  // Protocol Name "MQTT" (len 4), Protocol Level 4 (3.1.1),
  // Connect Flags: CleanSession(0x02) | Username(0x80) | Password(0x40) = 0xC2
  const variableHeader = new Uint8Array([
    0x00,
    0x04,
    0x4d,
    0x51,
    0x54,
    0x54,
    0x04,
    0xc2,
    (keepAliveSec >> 8) & 0xff,
    keepAliveSec & 0xff,
  ]);
  const payload = concatBytes([
    encodeUtf8Field(clientId),
    encodeUtf8Field(username),
    encodeUtf8Field(password),
  ]);
  return buildPacket(0x10, concatBytes([variableHeader, payload]));
}

export function buildSubscribePacket(packetId: number, topic: string, qos: 0 | 1 = 1): Uint8Array {
  const pid = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const topicField = encodeUtf8Field(topic);
  const qosByte = new Uint8Array([qos]);
  return buildPacket(0x82, concatBytes([pid, topicField, qosByte]));
}

export function buildPublishPacket(
  topic: string,
  payloadText: string,
  qos: 0 | 1 = 0,
  packetId = 0
): Uint8Array {
  const headerByte = qos === 1 ? 0x32 : 0x30;
  const topicField = encodeUtf8Field(topic);
  const payloadBytes = encoder.encode(payloadText);
  const parts: Uint8Array[] = [topicField];
  if (qos === 1) {
    parts.push(new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]));
  }
  parts.push(payloadBytes);
  return buildPacket(headerByte, concatBytes(parts));
}

export function buildPubAckPacket(packetId: number): Uint8Array {
  return new Uint8Array([0x40, 0x02, (packetId >> 8) & 0xff, packetId & 0xff]);
}

export function buildPingReqPacket(): Uint8Array {
  return new Uint8Array([0xc0, 0x00]);
}

export function buildDisconnectPacket(): Uint8Array {
  return new Uint8Array([0xe0, 0x00]);
}

export type ParsedMqttPacket =
  | { type: 'CONNACK'; returnCode: number }
  | { type: 'SUBACK'; packetId: number }
  | { type: 'PUBACK'; packetId: number }
  | { type: 'PINGRESP' }
  | { type: 'PUBLISH'; topic: string; payload: string; qos: number; packetId?: number }
  | { type: 'OTHER'; packetType: number };

export function parseMqttPacket(
  buf: Uint8Array
): { packet: ParsedMqttPacket; consumed: number } | null {
  if (buf.length < 2) return null;
  const rem = decodeRemainingLength(buf, 1);
  if (!rem) return null;
  const totalLen = 1 + rem.bytesRead + rem.value;
  if (buf.length < totalLen) return null;

  const header = buf[0];
  const packetType = (header >> 4) & 0x0f;
  const bodyStart = 1 + rem.bytesRead;
  const body = buf.subarray(bodyStart, totalLen);

  switch (packetType) {
    case 2: // CONNACK
      return {
        packet: { type: 'CONNACK', returnCode: body.length >= 2 ? body[1] : 255 },
        consumed: totalLen,
      };
    case 3: {
      // PUBLISH
      const qos = (header >> 1) & 0x03;
      if (body.length < 2) {
        return { packet: { type: 'OTHER', packetType }, consumed: totalLen };
      }
      const topicLen = (body[0] << 8) | body[1];
      let pos = 2 + topicLen;
      if (pos > body.length) {
        return { packet: { type: 'OTHER', packetType }, consumed: totalLen };
      }
      const topic = decoder.decode(body.subarray(2, pos));
      let packetId: number | undefined;
      if (qos > 0) {
        if (pos + 2 > body.length) {
          return { packet: { type: 'OTHER', packetType }, consumed: totalLen };
        }
        packetId = (body[pos] << 8) | body[pos + 1];
        pos += 2;
      }
      const payload = decoder.decode(body.subarray(pos));
      return {
        packet: { type: 'PUBLISH', topic, payload, qos, packetId },
        consumed: totalLen,
      };
    }
    case 4: // PUBACK
      return {
        packet: {
          type: 'PUBACK',
          packetId: body.length >= 2 ? (body[0] << 8) | body[1] : 0,
        },
        consumed: totalLen,
      };
    case 9: // SUBACK
      return {
        packet: {
          type: 'SUBACK',
          packetId: body.length >= 2 ? (body[0] << 8) | body[1] : 0,
        },
        consumed: totalLen,
      };
    case 13: // PINGRESP
      return { packet: { type: 'PINGRESP' }, consumed: totalLen };
    default:
      return { packet: { type: 'OTHER', packetType }, consumed: totalLen };
  }
}

// ============================================================================
// Browser WebSocket MQTT Client for Huawei Cloud IoTDA
// ============================================================================

export interface IotdaMqttCallbacks {
  onConnected(): void;
  onDisconnected(reason: string): void;
  onMessage(topic: string, payload: string): void;
}

export class IotdaMqttClient {
  private readonly cfg: IotdaConfig;
  private readonly callbacks: IotdaMqttCallbacks;
  private readonly upTopic: string;
  private readonly downTopic: string;

  private ws: WebSocket | null = null;
  private connected = false;
  private closedByUser = false;
  private packetIdSeq = 1;
  private rxBuf: Uint8Array = new Uint8Array(0);
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private backoffMs = 1000;

  constructor(cfg: IotdaConfig, callbacks: IotdaMqttCallbacks) {
    this.cfg = cfg;
    this.callbacks = callbacks;
    const topics = resolveIotdaTopics(cfg);
    this.upTopic = topics.upTopic;
    this.downTopic = topics.downTopic;
  }

  public isConnected(): boolean {
    return this.connected && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public start(): void {
    this.closedByUser = false;
    void this.connectOnce();
  }

  public stop(): void {
    this.closedByUser = true;
    this.clearTimers();
    this.connected = false;
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(buildDisconnectPacket());
        }
        this.ws.close();
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
  }

  public publishUp(payloadText: string): void {
    if (!this.isConnected() || !this.ws) {
      throw new Error('未连接到华为云 IoTDA');
    }
    const wire = this.upTopic.endsWith('/sys/messages/up')
      ? JSON.stringify({ content: payloadText })
      : payloadText;
    const pid = this.nextPacketId();
    this.ws.send(buildPublishPacket(this.upTopic, wire, 1, pid));
  }

  private nextPacketId(): number {
    this.packetIdSeq = (this.packetIdSeq % 65535) + 1;
    return this.packetIdSeq;
  }

  private clearTimers(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.closedByUser) return;
    if (this.reconnectTimer !== null) return;
    this.callbacks.onDisconnected(reason);
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 15000);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce();
    }, delay);
  }

  private async connectOnce(): Promise<void> {
    if (this.closedByUser) return;
    this.clearTimers();
    this.connected = false;
    this.rxBuf = new Uint8Array(0);

    let creds: IotdaCredentials;
    try {
      creds = await buildIotdaCredentials(this.cfg);
    } catch (err) {
      this.scheduleReconnect(err instanceof Error ? err.message : '鉴权参数错误');
      return;
    }

    if (this.closedByUser) return;

    let ws: WebSocket;
    try {
      ws = new WebSocket(creds.url, 'mqtt');
      ws.binaryType = 'arraybuffer';
    } catch (err) {
      this.scheduleReconnect(err instanceof Error ? err.message : 'WebSocket 创建失败');
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws || this.closedByUser) return;
      try {
        ws.send(buildConnectPacket(creds.clientId, creds.username, creds.password, 45));
      } catch {
        ws.close();
      }
    });

    ws.addEventListener('message', (ev: MessageEvent) => {
      if (this.ws !== ws || this.closedByUser) return;
      if (ev.data instanceof ArrayBuffer) {
        this.handleIncomingBytes(new Uint8Array(ev.data));
      }
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      // close event will follow and trigger reconnect
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.connected = false;
      this.clearTimers();
      this.scheduleReconnect('连接已断开');
    });
  }

  private handleIncomingBytes(chunk: Uint8Array): void {
    this.rxBuf = concatBytes([this.rxBuf, chunk]);

    while (this.rxBuf.length >= 2) {
      let parsed: { packet: ParsedMqttPacket; consumed: number } | null;
      try {
        parsed = parseMqttPacket(this.rxBuf);
      } catch {
        this.ws?.close();
        return;
      }
      if (!parsed) break;
      this.rxBuf = this.rxBuf.subarray(parsed.consumed);
      this.handlePacket(parsed.packet);
    }
  }

  private handlePacket(pkt: ParsedMqttPacket): void {
    if (!this.ws) return;

    switch (pkt.type) {
      case 'CONNACK':
        if (pkt.returnCode === 0) {
          this.connected = true;
          this.backoffMs = 1000;
          const subPid = this.nextPacketId();
          this.ws.send(buildSubscribePacket(subPid, this.downTopic, 1));
          this.pingTimer = window.setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
              this.ws.send(buildPingReqPacket());
            }
          }, 30000);
          this.callbacks.onConnected();
        } else {
          this.ws.close();
        }
        break;

      case 'PUBLISH':
        if (pkt.qos === 1 && pkt.packetId !== undefined) {
          this.ws.send(buildPubAckPacket(pkt.packetId));
        }
        this.callbacks.onMessage(pkt.topic, pkt.payload);
        break;

      case 'SUBACK':
      case 'PUBACK':
      case 'PINGRESP':
      case 'OTHER':
        break;
    }
  }
}
