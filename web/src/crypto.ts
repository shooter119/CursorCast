const HKDF_SALT = 'cursorcast-v1';
const HKDF_INFO_AUTH = 'relay-hmac-auth';
const HKDF_INFO_ENC = 'e2ee-aes-256-gcm';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function getSubtle(): SubtleCrypto {
  const c = globalThis.crypto;
  if (!c || !c.subtle) {
    throw new Error('Web Crypto API unavailable (HTTPS required)');
  }
  return c.subtle;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(input: string): Uint8Array {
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

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function randomHex(byteLen: number): string {
  const buf = new Uint8Array(byteLen);
  globalThis.crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export interface DerivedKeys {
  kAuthRaw: Uint8Array;
  kEncRaw: Uint8Array;
  hmacKey: CryptoKey;
  aesKey: CryptoKey;
}

export async function deriveKeys(masterKeyB64U: string): Promise<DerivedKeys> {
  const masterBytes = base64UrlToBytes(masterKeyB64U);
  if (masterBytes.length !== 32) {
    throw new Error(`主密钥长度必须为 32 字节，当前为 ${masterBytes.length} 字节`);
  }

  const subtle = getSubtle();
  const baseKey = await subtle.importKey('raw', masterBytes as BufferSource, 'HKDF', false, ['deriveBits']);
  const salt = encoder.encode(HKDF_SALT);

  const authBits = await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(HKDF_INFO_AUTH) },
    baseKey,
    256
  );
  const encBits = await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(HKDF_INFO_ENC) },
    baseKey,
    256
  );

  const kAuthRaw = new Uint8Array(authBits);
  const kEncRaw = new Uint8Array(encBits);

  const hmacKey = await subtle.importKey(
    'raw',
    kAuthRaw as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const aesKey = await subtle.importKey(
    'raw',
    kEncRaw as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );

  return { kAuthRaw, kEncRaw, hmacKey, aesKey };
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await getSubtle().digest('SHA-256', data as BufferSource);
  return bytesToHex(new Uint8Array(digest));
}

export async function signRequest(
  hmacKey: CryptoKey,
  method: string,
  path: string,
  timestamp: string,
  nonce: string,
  bodyBytes: Uint8Array
): Promise<string> {
  const bodyHash = await sha256Hex(bodyBytes);
  const canonical = `${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`;
  const sigBuf = await getSubtle().sign('HMAC', hmacKey, encoder.encode(canonical));
  return bytesToHex(new Uint8Array(sigBuf));
}

export async function encryptPayload(
  aesKey: CryptoKey,
  msgId: string,
  seq: number,
  plaintext: string,
  explicitIv?: Uint8Array
): Promise<{ iv: string; ciphertext: string }> {
  const iv = explicitIv ?? globalThis.crypto.getRandomValues(new Uint8Array(12));
  if (iv.length !== 12) {
    throw new Error('AES-GCM IV must be 12 bytes');
  }
  const aad = encoder.encode(`${msgId}:${seq}`);
  const plainBytes = encoder.encode(plaintext);
  const ctBuf = await getSubtle().encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource, tagLength: 128 },
    aesKey,
    plainBytes as BufferSource
  );
  return {
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(new Uint8Array(ctBuf)),
  };
}

export async function decryptPayload(
  aesKey: CryptoKey,
  msgId: string,
  seq: number,
  ivB64U: string,
  ciphertextB64U: string
): Promise<string> {
  const iv = base64UrlToBytes(ivB64U);
  const ct = base64UrlToBytes(ciphertextB64U);
  const aad = encoder.encode(`${msgId}:${seq}`);
  const plainBuf = await getSubtle().decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource, tagLength: 128 },
    aesKey,
    ct as BufferSource
  );
  return decoder.decode(plainBuf);
}
