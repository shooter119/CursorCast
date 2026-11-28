import { DerivedKeys, encryptPayload, randomHex, signRequest } from './crypto';

export type PcState = 'online' | 'locked' | 'offline';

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

function resolveApiPath(endpoint: string): string {
  // Resolve relative to current page directory (e.g. /<secret_prefix>/ -> /<secret_prefix>/api/v1/...)
  const url = new URL(`./api/v1/${endpoint}`, window.location.href);
  return url.pathname;
}

export class RelayApiClient {
  private keys: DerivedKeys | null = null;
  private seqCounter: number;

  constructor() {
    const savedSeq = Number(localStorage.getItem('cc_seq') || '0');
    this.seqCounter = Number.isFinite(savedSeq) && savedSeq > 0 ? savedSeq : 0;
  }

  public setKeys(keys: DerivedKeys | null): void {
    this.keys = keys;
  }

  public hasKeys(): boolean {
    return this.keys !== null;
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
