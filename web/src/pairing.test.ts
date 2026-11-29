import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_IOTDA_DOWN_TOPIC,
  buildPairingUrl,
  decodePairingHash,
  defaultIotdaUpTopic,
  encodeIotdaPairingHash,
} from './pairing.ts';

function toBase64Url(str: string): string {
  return Buffer.from(str, 'utf8').toString('base64url');
}

function fromBase64Url(b64u: string): string {
  return Buffer.from(b64u, 'base64url').toString('utf8');
}

describe('pairing codec', () => {
  const sampleKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const sampleCfg = {
    endpoint: 'wss://abc12345.st1.iotda-device.cn-north-4.myhuaweicloud.com:443/mqtt',
    deviceId: '66aa11bb22cc33dd44ee55ff_mobile01',
    deviceSecret: 'MySuperSecretDevicePassword2026!',
  };

  it('produces compact JSON omitting default topics and significantly shorter than legacy format', () => {
    const hash = encodeIotdaPairingHash(sampleKey, {
      ...sampleCfg,
      upTopic: defaultIotdaUpTopic(sampleCfg.deviceId),
      downTopic: DEFAULT_IOTDA_DOWN_TOPIC,
    });
    assert.ok(hash.startsWith('#cfg='));

    const compactJsonStr = fromBase64Url(hash.slice('#cfg='.length));
    const compactObj = JSON.parse(compactJsonStr) as Record<string, string>;
    assert.deepEqual(Object.keys(compactObj).sort(), ['d', 'e', 'k', 's']);
    assert.equal(compactObj.e, 'abc12345.st1.iotda-device.cn-north-4.myhuaweicloud.com');
    assert.equal(compactObj.u, undefined);
    assert.equal(compactObj.t, undefined);

    const legacyJsonStr = JSON.stringify({
      k: sampleKey,
      endpoint: 'abc12345.st1.iotda-device.cn-north-4.myhuaweicloud.com',
      deviceId: sampleCfg.deviceId,
      deviceSecret: sampleCfg.deviceSecret,
      upTopic: defaultIotdaUpTopic(sampleCfg.deviceId),
      downTopic: DEFAULT_IOTDA_DOWN_TOPIC,
    });
    assert.ok(
      compactJsonStr.length < legacyJsonStr.length - 80,
      `Expected compact JSON (${compactJsonStr.length}) to be significantly shorter than legacy (${legacyJsonStr.length})`
    );
  });

  it('preserves custom upTopic and downTopic in compact payload and round-trips cleanly', () => {
    const hash = encodeIotdaPairingHash(sampleKey, {
      ...sampleCfg,
      upTopic: 'custom/up/topic',
      downTopic: 'custom/down/topic',
    });
    const decoded = decodePairingHash(hash);
    assert.ok(decoded);
    assert.equal(decoded.mode, 'iotda');
    if (decoded.mode === 'iotda') {
      assert.equal(decoded.masterKey, sampleKey);
      assert.equal(decoded.iotda.endpoint, 'abc12345.st1.iotda-device.cn-north-4.myhuaweicloud.com');
      assert.equal(decoded.iotda.deviceId, sampleCfg.deviceId);
      assert.equal(decoded.iotda.deviceSecret, sampleCfg.deviceSecret);
      assert.equal(decoded.iotda.upTopic, 'custom/up/topic');
      assert.equal(decoded.iotda.downTopic, 'custom/down/topic');
    }
  });

  it('decodes legacy long-key #cfg= payloads for backward compatibility', () => {
    const legacyJson = JSON.stringify({
      k: sampleKey,
      endpoint: 'https://legacy.iotda.myhuaweicloud.com/',
      deviceId: 'dev_legacy',
      deviceSecret: 'sec_legacy',
      upTopic: 'legacy/up',
      downTopic: 'legacy/down',
    });
    const decoded = decodePairingHash(`#cfg=${toBase64Url(legacyJson)}`);
    assert.ok(decoded);
    assert.equal(decoded.mode, 'iotda');
    if (decoded.mode === 'iotda') {
      assert.equal(decoded.masterKey, sampleKey);
      assert.equal(decoded.iotda.endpoint, 'legacy.iotda.myhuaweicloud.com');
      assert.equal(decoded.iotda.deviceId, 'dev_legacy');
      assert.equal(decoded.iotda.deviceSecret, 'sec_legacy');
      assert.equal(decoded.iotda.upTopic, 'legacy/up');
      assert.equal(decoded.iotda.downTopic, 'legacy/down');
    }
  });

  it('builds pairing URLs without duplicating hash and supports relay #k= mode', () => {
    const iotdaUrl = buildPairingUrl(
      'https://example.github.io/cursorcast/#old=123',
      'iotda',
      sampleKey,
      sampleCfg
    );
    assert.equal(iotdaUrl.split('#').length, 2);
    assert.ok(iotdaUrl.startsWith('https://example.github.io/cursorcast/#cfg='));

    const relayUrl = buildPairingUrl(
      'https://relay.example.com/app/#stale',
      'relay',
      sampleKey
    );
    assert.equal(relayUrl, `https://relay.example.com/app/#k=${sampleKey}`);

    const decodedRelay = decodePairingHash(`#k=${sampleKey}`);
    assert.deepEqual(decodedRelay, { mode: 'relay', masterKey: sampleKey });
  });

  it('returns null for empty or unrelated hashes and throws on malformed #cfg=', () => {
    assert.equal(decodePairingHash(''), null);
    assert.equal(decodePairingHash('#section-1'), null);
    assert.throws(() => decodePairingHash('#cfg=!!!not-base64!!!'));
    assert.throws(() => decodePairingHash(`#cfg=${toBase64Url(JSON.stringify({ k: 'only-key' }))}`));
  });
});
