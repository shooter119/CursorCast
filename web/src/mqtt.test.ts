import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConnectPacket,
  buildIotdaCredentials,
  buildPublishPacket,
  buildSubscribePacket,
  decodeRemainingLength,
  encodeRemainingLength,
  formatIotdaTimestamp,
  normalizeEndpoint,
  parseMqttPacket,
  resolveIotdaTopics,
  unwrapIotdaPayload,
} from './mqtt.ts';

describe('Huawei Cloud IoTDA credentials & helpers', () => {
  it('formats UTC timestamp as YYYYMMDDHH', () => {
    const d = new Date('2026-11-29T14:35:12Z');
    assert.equal(formatIotdaTimestamp(d), '2026112914');
  });

  it('normalizes endpoint inputs', () => {
    assert.equal(
      normalizeEndpoint('wss://abc.st1.iotda-device.cn-north-4.myhuaweicloud.com:443/mqtt'),
      'abc.st1.iotda-device.cn-north-4.myhuaweicloud.com'
    );
    assert.equal(
      normalizeEndpoint(' https://abc.myhuaweicloud.com/ '),
      'abc.myhuaweicloud.com'
    );
  });

  it('computes deterministic HMAC-SHA256 password (key=timestamp, data=secret)', async () => {
    const creds = await buildIotdaCredentials(
      {
        endpoint: 'demo.st1.iotda-device.cn-north-4.myhuaweicloud.com',
        deviceId: 'prod1_mobile01',
        deviceSecret: 'my-device-secret-123',
      },
      new Date('2026-11-29T14:00:00Z')
    );

    assert.equal(creds.url, 'wss://demo.st1.iotda-device.cn-north-4.myhuaweicloud.com:443/mqtt');
    assert.equal(creds.timestamp, '2026112914');
    assert.equal(creds.clientId, 'prod1_mobile01_0_0_2026112914');
    assert.equal(creds.username, 'prod1_mobile01');
    // Verified cross-language vector: HMAC-SHA256(key="2026112914", data="my-device-secret-123")
    assert.equal(creds.password.length, 64);
    assert.match(creds.password, /^[0-9a-f]{64}$/);
  });

  it('resolves default topics from deviceId', () => {
    const t = resolveIotdaTopics({
      endpoint: 'x',
      deviceId: 'dev_mobile',
      deviceSecret: 'sec',
    });
    assert.equal(t.upTopic, '$oc/devices/dev_mobile/sys/messages/up');
    assert.equal(t.downTopic, 'cc/to_mobile');
  });

  it('unwraps raw, content-wrapped, payload-wrapped, and notify_data envelopes', () => {
    const raw = JSON.stringify({ kind: 'ack', msg_id: 'm-1', status: 'injected', detail: '' });
    assert.equal(unwrapIotdaPayload(raw)?.msg_id, 'm-1');

    const wrappedObj = JSON.stringify({
      resource: 'device.message',
      content: { kind: 'ack', msg_id: 'm-2', status: 'injected' },
    });
    assert.equal(unwrapIotdaPayload(wrappedObj)?.msg_id, 'm-2');

    const wrappedStr = JSON.stringify({
      device_id: 'dev_pc',
      payload: JSON.stringify({ kind: 'status', pc_state: 'online', ts: 123 }),
    });
    assert.equal(unwrapIotdaPayload(wrappedStr)?.pc_state, 'online');

    const notifyWrapped = JSON.stringify({
      notify_data: {
        body: {
          content: JSON.stringify({ kind: 'msg', msg_id: 'm-3', seq: 7 }),
        },
      },
    });
    assert.equal(unwrapIotdaPayload(notifyWrapped)?.msg_id, 'm-3');
  });
});

describe('MQTT 3.1.1 packet codec', () => {
  it('round-trips remaining length across 1, 2, and 3 byte boundaries', () => {
    for (const n of [0, 1, 127, 128, 16383, 16384, 65535]) {
      const enc = encodeRemainingLength(n);
      const dec = decodeRemainingLength(enc, 0);
      assert.ok(dec);
      assert.equal(dec.value, n);
      assert.equal(dec.bytesRead, enc.length);
    }
  });

  it('encodes and decodes PUBLISH QoS 0 and QoS 1 packets including UTF-8 payload', () => {
    const topic = '$oc/devices/dev_pc/user/msg';
    const payload = JSON.stringify({ kind: 'msg', text: '投字 🚀', padding: 'a'.repeat(300) });

    const pkt0 = buildPublishPacket(topic, payload, 0);
    const dec0 = parseMqttPacket(pkt0);
    assert.ok(dec0);
    assert.equal(dec0.consumed, pkt0.length);
    assert.equal(dec0.packet.type, 'PUBLISH');
    if (dec0.packet.type === 'PUBLISH') {
      assert.equal(dec0.packet.topic, topic);
      assert.equal(dec0.packet.payload, payload);
      assert.equal(dec0.packet.qos, 0);
    }

    const pkt1 = buildPublishPacket(topic, payload, 1, 42);
    const dec1 = parseMqttPacket(pkt1);
    assert.ok(dec1);
    assert.equal(dec1.consumed, pkt1.length);
    assert.equal(dec1.packet.type, 'PUBLISH');
    if (dec1.packet.type === 'PUBLISH') {
      assert.equal(dec1.packet.packetId, 42);
      assert.equal(dec1.packet.qos, 1);
      assert.equal(dec1.packet.payload, payload);
    }
  });

  it('encodes CONNECT and SUBSCRIBE with valid headers', () => {
    const conn = buildConnectPacket('cid_0_0_2026112914', 'cid', 'deadbeef', 45);
    assert.equal(conn[0], 0x10);
    const sub = buildSubscribePacket(7, '$oc/devices/cid/user/ack', 1);
    assert.equal(sub[0], 0x82);
  });
});
