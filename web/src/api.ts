import { DerivedKeys, encryptPayload, randomHex, signRequest } from './crypto';
import { IotdaConfig, IotdaMqttClient, unwrapIotdaPayload } from './mqtt';

export type PcState = 'online' | 'locked' | 'offline';
export type TransportMode = 'iotda' | 'relay';

export interface StatusResponse {
  pc_state: PcState;
  queue_depth: number;
  server_time: number;
}

export interface SendMessageResult {
  httpStatus: number;
  msg_id?: string;
  status: string;
  detail?: string;
  error?: string;
  latency_ms?: number;
}

export type PayloadObject =
  | { type: 'text'; text: string; sent_at: number }
  | { type: 'key'; key: 'enter' | 'backspace' | 'undo'; sent_at: number };

const textEncoder = new TextEncoder();
const IOTDA_ACK_TIMEOUT_MS = 3500;
const IOTDA_PRESENCE_TTL_MS = 32000;

function resolveApiPath(endpoint: string): string {
  // Resolve relative to current page directory (e.g. /<secret_prefix>/ -> /<secret_prefix>/api/v1/...)
  const url = new URL(`./api/v1/${endpoint}`, window.location.href);
  return url.pathname;
}

interface PendingAck {
  resolve: (res: SendMessageResult) => void;
  timer: number;
  startedAt: number;
}

export class RelayApiClient {
  private keys: DerivedKeys | null = null;
  private seqCounter: number;

  private mode: TransportMode = 'relay';
  private iotdaConfig: IotdaConfig | null = null;
  private mqttClient: IotdaMqttClient | null = null;
  private pendingAcks = new Map<string, PendingAck>();
  private lastPcState: PcState = 'offline';
  private lastPcSeenAt = 0;
  private onStatusPush: ((state: PcState) => void) | null = null;

  constructor() {
    const savedSeq = Number(localStorage.getItem('cc_seq') || '0');
    this.seqCounter = Number.isFinite(savedSeq) && savedSeq > 0 ? savedSeq : 0;
  }

  public setStatusPushHandler(handler: (state: PcState) => void): void {
    this.onStatusPush = handler;
  }

  public getMode(): TransportMode {
    return this.mode;
  }

  public setKeys(keys: DerivedKeys | null): void {
    this.keys = keys;
  }

  public hasKeys(): boolean {
    if (!this.keys) return false;
    if (this.mode === 'iotda') {
      return this.iotdaConfig !== null;
    }
    return true;
  }

  public configureRelayMode(): void {
    this.stopMqtt();
    this.mode = 'relay';
    this.iotdaConfig = null;
  }

  public configureIotdaMode(cfg: IotdaConfig): void {
    this.stopMqtt();
    this.mode = 'iotda';
    this.iotdaConfig = cfg;
    this.lastPcState = 'offline';
    this.lastPcSeenAt = 0;

    this.mqttClient = new IotdaMqttClient(cfg, {
      onConnected: () => {
        // Immediately ping PC so status dot updates within < 1s
        this.sendIotdaPing();
      },
      onDisconnected: () => {
        this.lastPcState = 'offline';
        this.lastPcSeenAt = 0;
        this.onStatusPush?.('offline');
      },
      onMessage: (_topic, payloadText) => {
        this.handleIotdaDownMessage(payloadText);
      },
    });
    this.mqttClient.start();
  }

  private stopMqtt(): void {
    if (this.mqttClient) {
      this.mqttClient.stop();
      this.mqttClient = null;
    }
    for (const [msgId, pending] of this.pendingAcks.entries()) {
      window.clearTimeout(pending.timer);
      pending.resolve({
        httpStatus: 503,
        msg_id: msgId,
        status: 'pc_offline',
        error: '连接已重置',
      });
    }
    this.pendingAcks.clear();
  }

  private sendIotdaPing(): void {
    if (!this.mqttClient || !this.mqttClient.isConnected()) return;
    try {
      this.mqttClient.publishUp(
        JSON.stringify({
          kind: 'ping',
          ts: Math.floor(Date.now() / 1000),
        })
      );
    } catch {
      // ignore transient publish errors
    }
  }

  private handleIotdaDownMessage(payloadText: string): void {
    const obj = unwrapIotdaPayload(payloadText);
    if (!obj) return;

    const kind = typeof obj.kind === 'string' ? obj.kind : '';
    const msgId = typeof obj.msg_id === 'string' ? obj.msg_id : '';
    const pcState = typeof obj.pc_state === 'string' ? obj.pc_state : '';

    if (kind === 'status' || (pcState && !msgId)) {
      if (pcState === 'online' || pcState === 'locked' || pcState === 'offline') {
        this.lastPcState = pcState;
        this.lastPcSeenAt = pcState === 'offline' ? 0 : Date.now();
        this.onStatusPush?.(pcState);
      }
      return;
    }

    if (kind === 'ack' || msgId) {
      this.lastPcSeenAt = Date.now();
      const status = typeof obj.status === 'string' ? obj.status : 'ok';
      const detail = typeof obj.detail === 'string' ? obj.detail : '';
      if (status === 'blocked_locked') {
        this.lastPcState = 'locked';
        this.onStatusPush?.('locked');
      } else if (status === 'injected') {
        this.lastPcState = 'online';
        this.onStatusPush?.('online');
      }

      const pending = this.pendingAcks.get(msgId);
      if (pending) {
        this.pendingAcks.delete(msgId);
        window.clearTimeout(pending.timer);
        pending.resolve({
          httpStatus: 200,
          msg_id: msgId,
          status,
          detail,
          latency_ms: Math.max(1, Date.now() - pending.startedAt),
        });
      }
    }
  }

  private nextSeq(): number {
    this.seqCounter += 1;
    localStorage.setItem('cc_seq', String(this.seqCounter));
    return this.seqCounter;
  }

  private async signedFetch(
    method: 'GET' | 'POST',
    endpoint: string,
    bodyStr: string
  ): Promise<Response> {
    if (!this.keys) {
      throw new Error('未配对主密钥');
    }
    const path = resolveApiPath(endpoint);
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = randomHex(16);
    const bodyBytes = textEncoder.encode(bodyStr);
    const sig = await signRequest(this.keys.hmacKey, method, path, ts, nonce, bodyBytes);

    const headers: Record<string, string> = {
      'X-CC-Role': 'mobile',
      'X-CC-Timestamp': ts,
      'X-CC-Nonce': nonce,
      'X-CC-Signature': sig,
    };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
    }

    return fetch(path, {
      method,
      headers,
      body: method === 'POST' ? bodyStr : undefined,
      cache: 'no-store',
    });
  }

  public async getStatus(): Promise<StatusResponse> {
    if (this.mode === 'iotda') {
      if (!this.mqttClient || !this.mqttClient.isConnected()) {
        return {
          pc_state: 'offline',
          queue_depth: 0,
          server_time: Math.floor(Date.now() / 1000),
        };
      }
      const alive = this.lastPcSeenAt > 0 && Date.now() - this.lastPcSeenAt <= IOTDA_PRESENCE_TTL_MS;
      if (!alive) {
        // Trigger a fresh ping when presence looks stale
        this.sendIotdaPing();
      }
      return {
        pc_state: alive ? this.lastPcState : 'offline',
        queue_depth: this.pendingAcks.size,
        server_time: Math.floor(Date.now() / 1000),
      };
    }

    const resp = await this.signedFetch('GET', 'status', '');
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return (await resp.json()) as StatusResponse;
  }

  public async sendEncrypted(payload: PayloadObject): Promise<SendMessageResult> {
    if (!this.keys) {
      throw new Error('未配对主密钥');
    }
    const msgId = `m-${Date.now()}-${randomHex(4)}`;
    const seq = this.nextSeq();
    const plaintext = JSON.stringify(payload);
    const { iv, ciphertext } = await encryptPayload(this.keys.aesKey, msgId, seq, plaintext);

    if (this.mode === 'iotda') {
      if (!this.mqttClient || !this.mqttClient.isConnected()) {
        return {
          httpStatus: 503,
          msg_id: msgId,
          status: 'pc_offline',
          error: '未连接到华为云 IoTDA',
        };
      }
      const wireBody = JSON.stringify({
        kind: 'msg',
        msg_id: msgId,
        seq,
        iv,
        ciphertext,
      });

      const startedAt = Date.now();
      return await new Promise<SendMessageResult>((resolve) => {
        const timer = window.setTimeout(() => {
          this.pendingAcks.delete(msgId);
          resolve({
            httpStatus: 202,
            msg_id: msgId,
            status: 'queued_timeout',
            detail: '等待桌面端回执超时',
          });
        }, IOTDA_ACK_TIMEOUT_MS);

        this.pendingAcks.set(msgId, { resolve, timer, startedAt });
        try {
          this.mqttClient!.publishUp(wireBody);
        } catch (err) {
          this.pendingAcks.delete(msgId);
          window.clearTimeout(timer);
          resolve({
            httpStatus: 503,
            msg_id: msgId,
            status: 'pc_offline',
            error: err instanceof Error ? err.message : '发送失败',
          });
        }
      });
    }

    const bodyStr = JSON.stringify({ msg_id: msgId, seq, iv, ciphertext });
    const resp = await this.signedFetch('POST', 'messages', bodyStr);
    let data: Partial<SendMessageResult> = {};
    try {
      data = (await resp.json()) as Partial<SendMessageResult>;
    } catch {
      // ignore non-json error bodies
    }

    return {
      httpStatus: resp.status,
      msg_id: data.msg_id ?? msgId,
      status: data.status ?? (resp.ok ? 'ok' : `http_${resp.status}`),
      detail: data.detail,
      error: data.error,
      latency_ms: data.latency_ms,
    };
  }
}
