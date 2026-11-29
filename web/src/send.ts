import type { PayloadObject, SendMessageResult } from './api';

export type SuffixMode = 'none' | 'space' | 'enter';

export interface TransformPrefs {
  stripPunctuation: boolean;
  suffix: SuffixMode;
}

/**
 * Transforms draft text before sending.
 * Note: When `suffix === 'enter'`, we intentionally DO NOT append `'\n'`.
 * Instead, the text is injected via the fast Unicode path, and a real physical
 * Enter key event is dispatched immediately afterwards.
 */
export function transformDraftText(raw: string, prefs: TransformPrefs): string {
  let text = raw;
  if (prefs.stripPunctuation) {
    text = text.replace(/[。？！?!.]+$/g, '');
  }
  if (prefs.suffix === 'space') {
    text += ' ';
  }
  return text;
}

export function formatStatusError(res: SendMessageResult): string {
  switch (res.status) {
    case 'pc_offline':
      return 'PC 不在线';
    case 'pc_locked':
    case 'blocked_locked':
      return 'PC 已锁屏';
    case 'blocked_foreground':
      return '前台非输入区已拦截';
    case 'blocked_uipi':
      return '管理员窗口受限(UIPI)';
    case 'paused':
      return '桌面端已暂停';
    case 'queue_full':
      return '队列已满';
    case 'queued_timeout':
      return '等待桌面回执超时';
    default:
      return res.detail || res.error || `状态: ${res.status}`;
  }
}

export function formatShortFailureReason(res: SendMessageResult): string {
  switch (res.status) {
    case 'pc_offline':
      return 'PC 不在线';
    case 'pc_locked':
    case 'blocked_locked':
      return 'PC 已锁屏';
    case 'blocked_foreground':
      return '前台非输入区';
    case 'blocked_uipi':
      return '管理员窗口受限';
    case 'paused':
      return '桌面端已暂停';
    case 'queue_full':
      return '队列已满';
    case 'queued_timeout':
      return '桌面回执超时';
    default:
      return res.detail || res.error || res.status;
  }
}

export type BadgeTone = 'success' | 'warn' | 'error';

export interface SendFlowDeps {
  sendEncrypted(payload: PayloadObject): Promise<SendMessageResult>;
  onTextInjected(rawSnapshot: string, finalText: string, fromDraft: boolean): void;
  onPulse(success: boolean): void;
  onBadge(text: string, tone: BadgeTone): void;
  onPcStateHint(state: 'offline' | 'locked', label: string): void;
  now?: () => number;
}

export interface SendFlowParams {
  rawSnapshot: string;
  finalText: string;
  fromDraft: boolean;
  autoEnter: boolean;
}

export interface SendFlowOutcome {
  delivered: boolean;
  enterSent: boolean;
  enterSucceeded: boolean;
}

/**
 * Executes the two-step send flow:
 * 1. Send encrypted text payload.
 * 2. If injected, immediately strip draft & record history via `onTextInjected`.
 * 3. If `autoEnter` is enabled, immediately dispatch a real physical `enter` key
 *    before the caller releases the `isSending` lock.
 */
export async function runSendFlow(
  params: SendFlowParams,
  deps: SendFlowDeps
): Promise<SendFlowOutcome> {
  const now = deps.now ?? Date.now;
  const textRes = await deps.sendEncrypted({
    type: 'text',
    text: params.finalText,
    sent_at: now(),
  });

  if (textRes.status !== 'injected') {
    deps.onPulse(false);
    deps.onBadge(formatStatusError(textRes), 'error');
    if (textRes.status === 'pc_offline') {
      deps.onPcStateHint('offline', '离线');
    } else if (textRes.status === 'pc_locked' || textRes.status === 'blocked_locked') {
      deps.onPcStateHint('locked', '锁屏');
    }
    return { delivered: false, enterSent: false, enterSucceeded: false };
  }

  // Step 1: Text succeeded — immediately strip draft head & push history
  deps.onTextInjected(params.rawSnapshot, params.finalText, params.fromDraft);

  const charCount = Array.from(params.finalText).length;

  if (!params.autoEnter) {
    deps.onPulse(true);
    const ms = textRes.latency_ms !== undefined ? ` · ${textRes.latency_ms}ms` : '';
    deps.onBadge(`✓ ${charCount}字${ms}`, 'success');
    return { delivered: true, enterSent: false, enterSucceeded: false };
  }

  // Step 2: Dispatch real physical Enter key while still holding the caller's send lock
  try {
    const enterRes = await deps.sendEncrypted({
      type: 'key',
      key: 'enter',
      sent_at: now(),
    });

    if (enterRes.status === 'injected') {
      deps.onPulse(true);
      const totalLatency =
        textRes.latency_ms !== undefined && enterRes.latency_ms !== undefined
          ? textRes.latency_ms + enterRes.latency_ms
          : (textRes.latency_ms ?? enterRes.latency_ms);
      const ms = totalLatency !== undefined ? ` · ${totalLatency}ms` : '';
      deps.onBadge(`已上屏并回车 · ${charCount}字${ms}`, 'success');
      return { delivered: true, enterSent: true, enterSucceeded: true };
    }

    if (enterRes.status === 'pc_offline') {
      deps.onPcStateHint('offline', '离线');
    } else if (enterRes.status === 'pc_locked' || enterRes.status === 'blocked_locked') {
      deps.onPcStateHint('locked', '锁屏');
    }
    deps.onBadge(`已上屏（回车未触发：${formatShortFailureReason(enterRes)}）`, 'warn');
    return { delivered: true, enterSent: true, enterSucceeded: false };
  } catch (err) {
    const reason = err instanceof Error && err.message ? err.message : '网络异常';
    deps.onBadge(`已上屏（回车未触发：${reason}）`, 'warn');
    return { delivered: true, enterSent: true, enterSucceeded: false };
  }
}
