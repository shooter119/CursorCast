import type { TransportMode } from './api';
import type { IotdaConfig } from './mqtt';

export const DEFAULT_IOTDA_DOWN_TOPIC = 'cc/to_mobile';

export function defaultIotdaUpTopic(deviceId: string): string {
  return `$oc/devices/${deviceId.trim()}/sys/messages/up`;
}

function normalizeEndpoint(raw: string): string {
  return raw
    .trim()
    .replace(/^wss?:\/\//i, '')
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:443$/, '');
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.trim().replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export interface CompactIotdaPayload {
  k: string;
  e: string;
  d: string;
  s: string;
  u?: string;
  t?: string;
}

export type DecodedPairing =
  | { mode: 'iotda'; masterKey: string; iotda: IotdaConfig }
  | { mode: 'relay'; masterKey: string };

/**
 * Encodes Huawei Cloud IoTDA pairing credentials into a compact URL hash:
 * `#cfg=<base64url(json)>` with single-letter keys and default topics omitted.
 */
export function encodeIotdaPairingHash(masterKey: string, cfg: IotdaConfig): string {
  const k = masterKey.trim();
  const e = normalizeEndpoint(cfg.endpoint);
  const d = cfg.deviceId.trim();
  const s = cfg.deviceSecret.trim();

  if (!k || !e || !d || !s) {
    throw new Error('IoTDA 配对信息不完整（缺少主密钥、接入域名、设备 ID 或设备密钥）');
  }

  const payload: CompactIotdaPayload = { k, e, d, s };

  const upTopic = cfg.upTopic?.trim();
  if (upTopic && upTopic !== defaultIotdaUpTopic(d)) {
    payload.u = upTopic;
  }

  const downTopic = cfg.downTopic?.trim();
  if (downTopic && downTopic !== DEFAULT_IOTDA_DOWN_TOPIC) {
    payload.t = downTopic;
  }

  const jsonBytes = textEncoder.encode(JSON.stringify(payload));
  return `#cfg=${bytesToBase64Url(jsonBytes)}`;
}

/**
 * Builds a complete pairing URL from baseUrl, stripping any existing hash fragment.
 */
export function buildPairingUrl(
  baseUrl: string,
  mode: TransportMode,
  masterKey: string,
  iotdaCfg?: IotdaConfig | null
): string {
  const cleanBase = baseUrl.split('#')[0];
  const k = masterKey.trim();
  if (!k) {
    throw new Error('主密钥不能为空');
  }

  if (mode === 'iotda') {
    if (!iotdaCfg) {
      throw new Error('缺少华为云 IoTDA 配置');
    }
    return `${cleanBase}${encodeIotdaPairingHash(k, iotdaCfg)}`;
  }

  return `${cleanBase}#k=${encodeURIComponent(k)}`;
}

interface RawPairingJson {
  k?: unknown;
  e?: unknown;
  d?: unknown;
  s?: unknown;
  u?: unknown;
  t?: unknown;
  endpoint?: unknown;
  deviceId?: unknown;
  deviceSecret?: unknown;
  upTopic?: unknown;
  downTopic?: unknown;
}

function asNonEmptyString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

/**
 * Decodes a pairing URL hash (`#cfg=...` for IoTDA or `#k=...` for Relay).
 * Supports both compact keys (`e`/`d`/`s`/`u`/`t`) and legacy long keys
 * (`endpoint`/`deviceId`/`deviceSecret`/`upTopic`/`downTopic`).
 * Returns `null` if the hash does not contain pairing parameters.
 */
export function decodePairingHash(hash: string): DecodedPairing | null {
  const rawHash = hash.trim().replace(/^#/, '');
  if (!rawHash) {
    return null;
  }

  const params = new URLSearchParams(rawHash);
  const cfgB64 = params.get('cfg');
  if (cfgB64 !== null) {
    if (!cfgB64.trim()) {
      throw new Error('配对链接无效');
    }
    let parsed: RawPairingJson;
    try {
      const jsonStr = textDecoder.decode(base64UrlToBytes(cfgB64));
      parsed = JSON.parse(jsonStr) as RawPairingJson;
    } catch {
      throw new Error('配对链接解码失败');
    }

    if (!parsed || typeof parsed !== 'object') {
      throw new Error('配对链接格式无效');
    }

    const masterKey = asNonEmptyString(parsed.k);
    const endpoint = normalizeEndpoint(asNonEmptyString(parsed.e) || asNonEmptyString(parsed.endpoint));
    const deviceId = asNonEmptyString(parsed.d) || asNonEmptyString(parsed.deviceId);
    const deviceSecret = asNonEmptyString(parsed.s) || asNonEmptyString(parsed.deviceSecret);

    if (!masterKey || !endpoint || !deviceId || !deviceSecret) {
      throw new Error('配对链接缺少必要配置字段');
    }

    const upTopic = asNonEmptyString(parsed.u) || asNonEmptyString(parsed.upTopic) || undefined;
    const downTopic = asNonEmptyString(parsed.t) || asNonEmptyString(parsed.downTopic) || undefined;

    return {
      mode: 'iotda',
      masterKey,
      iotda: {
        endpoint,
        deviceId,
        deviceSecret,
        upTopic,
        downTopic,
      },
    };
  }

  const keyFromHash = params.get('k');
  if (keyFromHash !== null) {
    const masterKey = keyFromHash.trim();
    if (!masterKey) {
      throw new Error('配对密钥无效');
    }
    return {
      mode: 'relay',
      masterKey,
    };
  }

  return null;
}
