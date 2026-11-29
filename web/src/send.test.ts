import test from 'node:test';
import assert from 'node:assert/strict';
import type { PayloadObject, SendMessageResult } from './api.ts';
import { runSendFlow, transformDraftText, type BadgeTone } from './send.ts';

test('transformDraftText does not append newline when suffix is enter', () => {
  assert.equal(
    transformDraftText('你好世界。', { stripPunctuation: false, suffix: 'enter' }),
    '你好世界。'
  );
  assert.equal(
    transformDraftText('你好世界。', { stripPunctuation: true, suffix: 'enter' }),
    '你好世界'
  );
  assert.equal(
    transformDraftText('hello?!', { stripPunctuation: true, suffix: 'space' }),
    'hello '
  );
  assert.equal(
    transformDraftText('hello.', { stripPunctuation: false, suffix: 'none' }),
    'hello.'
  );
});

test('runSendFlow sends only text when autoEnter is false', async () => {
  const payloads: PayloadObject[] = [];
  const events: string[] = [];
  let lastBadge: { text: string; tone: BadgeTone } | null = null;

  const outcome = await runSendFlow(
    {
      rawSnapshot: '测试一下',
      finalText: '测试一下',
      fromDraft: true,
      autoEnter: false,
    },
    {
      async sendEncrypted(payload) {
        payloads.push(payload);
        return { httpStatus: 200, status: 'injected', latency_ms: 42 };
      },
      onTextInjected(raw, final, fromDraft) {
        events.push(`injected:${raw}:${final}:${fromDraft}`);
      },
      onPulse(ok) {
        events.push(`pulse:${ok}`);
      },
      onBadge(text, tone) {
        lastBadge = { text, tone };
      },
      onPcStateHint() {
        events.push('pc_hint');
      },
      now: () => 1700000000000,
    }
  );

  assert.deepEqual(outcome, { delivered: true, enterSent: false, enterSucceeded: false });
  assert.equal(payloads.length, 1);
  assert.deepEqual(payloads[0], { type: 'text', text: '测试一下', sent_at: 1700000000000 });
  assert.deepEqual(events, ['injected:测试一下:测试一下:true', 'pulse:true']);
  assert.deepEqual(lastBadge, { text: '✓ 4字 · 42ms', tone: 'success' });
});

test('runSendFlow strips draft immediately then dispatches physical enter when autoEnter is true', async () => {
  const sequence: string[] = [];
  const payloads: PayloadObject[] = [];
  let lastBadge: { text: string; tone: BadgeTone } | null = null;

  const outcome = await runSendFlow(
    {
      rawSnapshot: '发一条消息。',
      finalText: '发一条消息',
      fromDraft: true,
      autoEnter: true,
    },
    {
      async sendEncrypted(payload): Promise<SendMessageResult> {
        payloads.push(payload);
        sequence.push(`send:${payload.type}`);
        if (payload.type === 'text') {
          return { httpStatus: 200, status: 'injected', latency_ms: 60 };
        }
        return { httpStatus: 200, status: 'injected', latency_ms: 35 };
      },
      onTextInjected() {
        sequence.push('strip_draft_and_history');
      },
      onPulse(ok) {
        sequence.push(`pulse:${ok}`);
      },
      onBadge(text, tone) {
        lastBadge = { text, tone };
      },
      onPcStateHint() {
        sequence.push('pc_hint');
      },
      now: () => 1700000000001,
    }
  );

  assert.deepEqual(outcome, { delivered: true, enterSent: true, enterSucceeded: true });
  assert.deepEqual(sequence, [
    'send:text',
    'strip_draft_and_history',
    'send:key',
    'pulse:true',
  ]);
  assert.deepEqual(payloads, [
    { type: 'text', text: '发一条消息', sent_at: 1700000000001 },
    { type: 'key', key: 'enter', sent_at: 1700000000001 },
  ]);
  assert.deepEqual(lastBadge, { text: '已上屏并回车 · 5字 · 95ms', tone: 'success' });
});

test('runSendFlow keeps draft cleared and shows gentle warning when auto-enter is blocked', async () => {
  let stripped = false;
  let pulseCalled = false;
  let lastBadge: { text: string; tone: BadgeTone } | null = null;

  const outcome = await runSendFlow(
    {
      rawSnapshot: '你好',
      finalText: '你好',
      fromDraft: true,
      autoEnter: true,
    },
    {
      async sendEncrypted(payload): Promise<SendMessageResult> {
        if (payload.type === 'text') {
          return { httpStatus: 200, status: 'injected', latency_ms: 50 };
        }
        return { httpStatus: 200, status: 'blocked_foreground' };
      },
      onTextInjected() {
        stripped = true;
      },
      onPulse() {
        pulseCalled = true;
      },
      onBadge(text, tone) {
        lastBadge = { text, tone };
      },
      onPcStateHint() {},
    }
  );

  assert.deepEqual(outcome, { delivered: true, enterSent: true, enterSucceeded: false });
  assert.equal(stripped, true);
  assert.equal(pulseCalled, false);
  assert.deepEqual(lastBadge, {
    text: '已上屏（回车未触发：前台非输入区）',
    tone: 'warn',
  });
});

test('runSendFlow handles network error on auto-enter gracefully without throwing', async () => {
  let stripped = false;
  let lastBadge: { text: string; tone: BadgeTone } | null = null;

  const outcome = await runSendFlow(
    {
      rawSnapshot: '你好',
      finalText: '你好',
      fromDraft: true,
      autoEnter: true,
    },
    {
      async sendEncrypted(payload): Promise<SendMessageResult> {
        if (payload.type === 'text') {
          return { httpStatus: 200, status: 'injected', latency_ms: 40 };
        }
        throw new Error('Failed to fetch');
      },
      onTextInjected() {
        stripped = true;
      },
      onPulse() {},
      onBadge(text, tone) {
        lastBadge = { text, tone };
      },
      onPcStateHint() {},
    }
  );

  assert.deepEqual(outcome, { delivered: true, enterSent: true, enterSucceeded: false });
  assert.equal(stripped, true);
  assert.deepEqual(lastBadge, {
    text: '已上屏（回车未触发：Failed to fetch）',
    tone: 'warn',
  });
});

test('runSendFlow does not send enter when text delivery fails', async () => {
  const payloads: PayloadObject[] = [];
  let stripped = false;
  let pcHint = '';
  let lastBadge: { text: string; tone: BadgeTone } | null = null;

  const outcome = await runSendFlow(
    {
      rawSnapshot: '你好',
      finalText: '你好',
      fromDraft: true,
      autoEnter: true,
    },
    {
      async sendEncrypted(payload): Promise<SendMessageResult> {
        payloads.push(payload);
        return { httpStatus: 200, status: 'pc_offline' };
      },
      onTextInjected() {
        stripped = true;
      },
      onPulse() {},
      onBadge(text, tone) {
        lastBadge = { text, tone };
      },
      onPcStateHint(state, label) {
        pcHint = `${state}:${label}`;
      },
    }
  );

  assert.deepEqual(outcome, { delivered: false, enterSent: false, enterSucceeded: false });
  assert.equal(payloads.length, 1);
  assert.equal(stripped, false);
  assert.equal(pcHint, 'offline:离线');
  assert.deepEqual(lastBadge, { text: 'PC 不在线', tone: 'error' });
});
