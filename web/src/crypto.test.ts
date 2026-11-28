import test from 'node:test';
import assert from 'node:assert/strict';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  decryptPayload,
  deriveKeys,
  encryptPayload,
  signRequest,
} from './crypto.ts';

test('Cross-language crypto test vector (HKDF + AES-256-GCM + HMAC-SHA256)', async () => {
  const keys = await deriveKeys('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8');

  assert.equal(
    bytesToHex(keys.kAuthRaw),
    'cf082e447637202e258c0721e39a9cfdaeae18da33ee52983785c52c42c8bda7'
  );
  assert.equal(bytesToBase64Url(keys.kAuthRaw), 'zwguRHY3IC4ljAch45qc_a6uGNoz7lKYN4XFLELIvac');

  assert.equal(
    bytesToHex(keys.kEncRaw),
    '6331136ff81427fa0d46972ef4e9a0329f8c5d3cfb9ab0abb553bc1199074dac'
  );
  assert.equal(bytesToBase64Url(keys.kEncRaw), 'YzETb_gUJ_oNRpcu9OmgMp-MXTz7mrCrtVO8EZkHTaw');

  const iv = base64UrlToBytes('obLD1OX2BxgpOktc');
  const plaintext = '{"type":"text","text":"Hello 投字 🚀","sent_at":1735689600123}';
  const encrypted = await encryptPayload(keys.aesKey, 'vec-msg-001', 42, plaintext, iv);
  assert.equal(encrypted.iv, 'obLD1OX2BxgpOktc');
  assert.equal(
    encrypted.ciphertext,
    'jK9bqm8tBTupcFrDH0-ylZnFOxx1_v5yQqWGg13IZNVHdnE5pAQDlVGjfe4oXj8M2KmP4ddFyCW_9_Ju0SKVguNAVv6iduewMUanpoRuOMjZqw'
  );

  const decrypted = await decryptPayload(
    keys.aesKey,
    'vec-msg-001',
    42,
    encrypted.iv,
    encrypted.ciphertext
  );
  assert.equal(decrypted, plaintext);

  // Tampered AAD must fail
  await assert.rejects(() =>
    decryptPayload(keys.aesKey, 'vec-msg-001', 43, encrypted.iv, encrypted.ciphertext)
  );

  const body = JSON.stringify({
    msg_id: 'vec-msg-001',
    seq: 42,
    iv: encrypted.iv,
    ciphertext: encrypted.ciphertext,
  });
  const sig = await signRequest(
    keys.hmacKey,
    'POST',
    '/0123456789abcdef0123456789abcdef/api/v1/messages',
    '1735689600',
    'nonce-fixed-0001',
    new TextEncoder().encode(body)
  );
  assert.equal(sig, '0b8b3cd7bea2919fb4716252948e20ca4b31d7bd2dcf69c1076074f81cb08565');
});
