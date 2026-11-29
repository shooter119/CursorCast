import { RelayApiClient, SendMessageResult } from './api';
import { deriveKeys } from './crypto';
import {
  hasActiveTextSelection,
  isInteractiveTarget,
  isWithinTapThreshold,
  safeFocusTextarea,
} from './focus';

type SuffixMode = 'none' | 'space' | 'enter';

interface Preferences {
  stripPunctuation: boolean;
  enterToSend: boolean;
  suffix: SuffixMode;
  wakeLockWanted: boolean;
}

const STORAGE_KEY_MASTER = 'cc_master_key_v1';
const STORAGE_KEY_PREFS = 'cc_prefs_v1';
const STORAGE_KEY_HISTORY = 'cc_history_v1';
const MAX_HISTORY = 10;
const UNDO_THROTTLE_MS = 300;
const COMPOSITION_FALLBACK_MS = 400;

export class ComposerController {
  private readonly api: RelayApiClient;
  private readonly appEl: HTMLElement;
  private readonly textarea: HTMLTextAreaElement;
  private readonly pcDot: HTMLElement;
  private readonly pcStatusText: HTMLElement;
  private readonly deliveryBadge: HTMLElement;
  private readonly btnWakeLock: HTMLButtonElement;
  private readonly btnStripPunct: HTMLButtonElement;
  private readonly btnEnterSend: HTMLButtonElement;
  private readonly suffixButtons: NodeListOf<HTMLButtonElement>;
  private readonly modalBackdrop: HTMLElement;
  private readonly modalPair: HTMLElement;
  private readonly modalHistory: HTMLElement;
  private readonly pairInput: HTMLInputElement;
  private readonly pairError: HTMLElement;
  private readonly historyList: HTMLElement;

  private prefs: Preferences;
  private history: string[] = [];
  private isComposing = false;
  private pendingSendAfterCompose = false;
  private isSending = false;
  private pendingSendAfterCurrent = false;
  private composeFallbackTimer: number | null = null;
  private lastUndoAt = 0;
  private wakeLockSentinel: WakeLockSentinel | null = null;
  private statusPollTimer: number | null = null;
  private pulseTimer: number | null = null;

  constructor(api: RelayApiClient) {
    this.api = api;
    this.appEl = document.getElementById('app')!;
    this.textarea = document.getElementById('input-box') as HTMLTextAreaElement;
    this.pcDot = document.getElementById('pc-dot')!;
    this.pcStatusText = document.getElementById('pc-status-text')!;
    this.deliveryBadge = document.getElementById('delivery-badge')!;
    this.btnWakeLock = document.getElementById('btn-wakelock') as HTMLButtonElement;
    this.btnStripPunct = document.getElementById('toggle-strip-punct') as HTMLButtonElement;
    this.btnEnterSend = document.getElementById('toggle-enter-send') as HTMLButtonElement;
    this.suffixButtons = document.querySelectorAll<HTMLButtonElement>('.pill-opt[data-suffix]');
    this.modalBackdrop = document.getElementById('modal-backdrop')!;
    this.modalPair = document.getElementById('modal-pair')!;
    this.modalHistory = document.getElementById('modal-history')!;
    this.pairInput = document.getElementById('pair-key-input') as HTMLInputElement;
    this.pairError = document.getElementById('pair-error')!;
    this.historyList = document.getElementById('history-list')!;

    this.prefs = this.loadPrefs();
    this.history = this.loadHistory();
  }

  public async init(): Promise<void> {
    this.bindEvents();
    this.renderPrefs();
    await this.bootstrapPairing();
    this.startStatusPolling();
    if (this.prefs.wakeLockWanted) {
      void this.acquireWakeLock();
    }
    this.tryAutoFocus();
  }

  private loadPrefs(): Preferences {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_PREFS);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<Preferences>;
        return {
          stripPunctuation: Boolean(parsed.stripPunctuation),
          enterToSend: Boolean(parsed.enterToSend),
          suffix:
            parsed.suffix === 'space' || parsed.suffix === 'enter' ? parsed.suffix : 'none',
          wakeLockWanted: Boolean(parsed.wakeLockWanted),
        };
      }
    } catch {
      // ignore corrupted storage
    }
    return {
      stripPunctuation: false,
      enterToSend: false,
      suffix: 'none',
      wakeLockWanted: false,
    };
  }

  private savePrefs(): void {
    localStorage.setItem(STORAGE_KEY_PREFS, JSON.stringify(this.prefs));
  }

  private loadHistory(): string[] {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_HISTORY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          return arr.filter((x): x is string => typeof x === 'string').slice(0, MAX_HISTORY);
        }
      }
    } catch {
      // ignore
    }
    return [];
  }

  private pushHistory(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.history = [trimmed, ...this.history.filter((x) => x !== trimmed)].slice(0, MAX_HISTORY);
    localStorage.setItem(STORAGE_KEY_HISTORY, JSON.stringify(this.history));
  }

  private async bootstrapPairing(): Promise<void> {
    // 1. Check URL Hash #k=<M>
    const hash = window.location.hash;
    if (hash && hash.includes('k=')) {
      const params = new URLSearchParams(hash.replace(/^#/, ''));
      const keyFromHash = params.get('k');
      // Immediately scrub hash from browser address bar & history
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      if (keyFromHash) {
        try {
          const derived = await deriveKeys(keyFromHash);
          localStorage.setItem(STORAGE_KEY_MASTER, keyFromHash.trim());
          this.api.setKeys(derived);
          this.showBadge('配对成功', false);
          return;
        } catch (err) {
          this.showBadge(err instanceof Error ? err.message : '配对密钥无效', true);
        }
      }
    }

    // 2. Load from localStorage
    const saved = localStorage.getItem(STORAGE_KEY_MASTER);
    if (saved) {
      try {
        const derived = await deriveKeys(saved);
        this.api.setKeys(derived);
        return;
      } catch {
        localStorage.removeItem(STORAGE_KEY_MASTER);
      }
    }

    // 3. Prompt manual pairing
    this.openPairModal();
  }

  /**
   * Bind a button so tapping it NEVER dismisses the mobile soft keyboard,
   * while remaining reliably clickable on iOS Safari, Android Chrome, desktop mouse,
   * and assistive keyboard (Tab + Enter/Space).
   */
  private bindKeepKeyboardButton(el: HTMLElement, handler: () => void): void {
    let activeTouchId: number | null = null;
    let lastTouchHandledAt = 0;

    el.addEventListener(
      'touchstart',
      (ev: TouchEvent) => {
        ev.preventDefault();
        if (activeTouchId === null && ev.changedTouches.length > 0) {
          activeTouchId = ev.changedTouches[0].identifier;
          el.classList.add('pressed');
        }
      },
      { passive: false }
    );

    el.addEventListener('touchend', (ev: TouchEvent) => {
      if (activeTouchId === null) return;
      for (let i = 0; i < ev.changedTouches.length; i++) {
        const t = ev.changedTouches[i];
        if (t.identifier === activeTouchId) {
          activeTouchId = null;
          el.classList.remove('pressed');
          const rect = el.getBoundingClientRect();
          const inside =
            t.clientX >= rect.left &&
            t.clientX <= rect.right &&
            t.clientY >= rect.top &&
            t.clientY <= rect.bottom;
          if (inside) {
            lastTouchHandledAt = Date.now();
            handler();
          }
          break;
        }
      }
    });

    el.addEventListener('touchcancel', () => {
      activeTouchId = null;
      el.classList.remove('pressed');
    });

    el.addEventListener(
      'pointerdown',
      (ev: PointerEvent) => {
        if (ev.pointerType !== 'touch') {
          ev.preventDefault();
        }
      },
      { passive: false }
    );

    el.addEventListener('click', (ev: MouseEvent) => {
      if (Date.now() - lastTouchHandledAt < 500) {
        ev.preventDefault();
        return;
      }
      handler();
    });
  }

  private bindEvents(): void {
    // IME composition tracking
    this.textarea.addEventListener('compositionstart', () => {
      this.isComposing = true;
    });

    this.textarea.addEventListener('compositionend', () => {
      this.isComposing = false;
      if (this.pendingSendAfterCompose) {
        this.clearComposeFallback();
        this.pendingSendAfterCompose = false;
        // Let the committed text settle in textarea.value before reading
        setTimeout(() => void this.executeSend(), 0);
      }
    });

    // Enter-to-send handling
    this.textarea.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey && this.prefs.enterToSend && !this.isComposing) {
        ev.preventDefault();
        this.triggerSend();
      }
    });

    // Primary Send button
    this.bindKeepKeyboardButton(document.getElementById('btn-send')!, () => {
      this.triggerSend();
    });

    // Remote PC keys (strictly isolated from local draft)
    this.bindKeepKeyboardButton(document.getElementById('btn-remote-enter')!, () => {
      void this.sendRemoteKey('enter', '回车');
    });
    this.bindKeepKeyboardButton(document.getElementById('btn-remote-backspace')!, () => {
      void this.sendRemoteKey('backspace', '退格');
    });
    this.bindKeepKeyboardButton(document.getElementById('btn-remote-undo')!, () => {
      const now = Date.now();
      if (now - this.lastUndoAt < UNDO_THROTTLE_MS) {
        return;
      }
      this.lastUndoAt = now;
      void this.sendRemoteKey('undo', '撤回');
    });

    // Local draft clear
    this.bindKeepKeyboardButton(document.getElementById('btn-clear-draft')!, () => {
      this.textarea.value = '';
      this.textarea.focus();
      this.showBadge('草稿已清空', false);
    });

    // Option toggles (also keep keyboard up)
    this.bindKeepKeyboardButton(this.btnStripPunct, () => {
      this.prefs.stripPunctuation = !this.prefs.stripPunctuation;
      this.savePrefs();
      this.renderPrefs();
    });
    this.bindKeepKeyboardButton(this.btnEnterSend, () => {
      this.prefs.enterToSend = !this.prefs.enterToSend;
      this.savePrefs();
      this.renderPrefs();
    });
    this.suffixButtons.forEach((btn) => {
      this.bindKeepKeyboardButton(btn, () => {
        const mode = btn.dataset.suffix as SuffixMode;
        this.prefs.suffix = mode;
        this.savePrefs();
        this.renderPrefs();
      });
    });

    // Wake Lock toggle
    this.bindKeepKeyboardButton(this.btnWakeLock, () => {
      this.prefs.wakeLockWanted = !this.prefs.wakeLockWanted;
      this.savePrefs();
      if (this.prefs.wakeLockWanted) {
        void this.acquireWakeLock();
      } else {
        void this.releaseWakeLock();
      }
      this.renderPrefs();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void this.refreshStatus();
        if (this.prefs.wakeLockWanted) {
          void this.acquireWakeLock();
        }
        this.tryAutoFocus();
      }
    });

    window.addEventListener('pageshow', () => {
      this.tryAutoFocus();
    });

    window.addEventListener('focus', () => {
      this.tryAutoFocus();
    });

    this.bindBlankAreaTapToFocus();

    // History & Pairing modals (normal click since they open overlays)
    document.getElementById('btn-history')!.addEventListener('click', () => this.openHistoryModal());
    document.getElementById('btn-history-close')!.addEventListener('click', () => this.closeModals());
    document.getElementById('btn-pair')!.addEventListener('click', () => this.openPairModal());
    document.getElementById('btn-pair-cancel')!.addEventListener('click', () => this.closeModals());
    document.getElementById('btn-pair-save')!.addEventListener('click', () => void this.handleSavePairKey());
    document.getElementById('btn-pair-clear')!.addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEY_MASTER);
      this.api.setKeys(null);
      this.pairInput.value = '';
      this.pairError.textContent = '已清除本地主密钥';
      this.updatePcStatus('offline', '未配对');
    });
    this.modalBackdrop.addEventListener('click', (ev) => {
      if (ev.target === this.modalBackdrop) {
        this.closeModals();
      }
    });
  }

  private renderPrefs(): void {
    this.btnStripPunct.classList.toggle('active', this.prefs.stripPunctuation);
    this.btnEnterSend.classList.toggle('active', this.prefs.enterToSend);
    this.btnWakeLock.classList.toggle('active', this.prefs.wakeLockWanted);
    this.btnWakeLock.textContent = this.prefs.wakeLockWanted ? '常亮:开' : '常亮:关';
    this.suffixButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.suffix === this.prefs.suffix);
    });
  }

  private triggerSend(): void {
    if (this.isComposing) {
      this.pendingSendAfterCompose = true;
      this.clearComposeFallback();
      this.composeFallbackTimer = window.setTimeout(() => {
        if (this.pendingSendAfterCompose) {
          this.pendingSendAfterCompose = false;
          this.isComposing = false;
          void this.executeSend();
        }
      }, COMPOSITION_FALLBACK_MS);
      return;
    }
    void this.executeSend();
  }

  private clearComposeFallback(): void {
    if (this.composeFallbackTimer !== null) {
      clearTimeout(this.composeFallbackTimer);
      this.composeFallbackTimer = null;
    }
  }

  private transformText(raw: string): string {
    let text = raw;
    if (this.prefs.stripPunctuation) {
      text = text.replace(/[。？！?!.]+$/g, '');
    }
    if (this.prefs.suffix === 'space') {
      text += ' ';
    } else if (this.prefs.suffix === 'enter') {
      text += '\n';
    }
    return text;
  }

  private async executeSend(overrideText?: string): Promise<void> {
    if (!this.api.hasKeys()) {
      this.openPairModal();
      return;
    }

    const fromDraft = overrideText === undefined;
    if (this.isSending) {
      if (fromDraft) {
        this.pendingSendAfterCurrent = true;
      }
      return;
    }

    // Capture exact raw snapshot from textarea WITHOUT disabling or locking it
    const rawSnapshot = fromDraft ? this.textarea.value : overrideText;
    if (!rawSnapshot || rawSnapshot.trim().length === 0) {
      return;
    }

    const finalText = fromDraft ? this.transformText(rawSnapshot) : rawSnapshot;
    if (!finalText) {
      return;
    }

    this.isSending = true;
    this.showBadge('发送中…', false);
    let delivered = false;

    try {
      const res = await this.api.sendEncrypted({
        type: 'text',
        text: finalText,
        sent_at: Date.now(),
      });
      delivered = res.status === 'injected';
      this.handleDeliveryResult(res, rawSnapshot, finalText, fromDraft);
    } catch (err) {
      this.triggerPulse(false);
      this.showBadge(err instanceof Error ? err.message : '网络异常', true);
    } finally {
      this.isSending = false;
      const shouldFlushPending = this.pendingSendAfterCurrent;
      this.pendingSendAfterCurrent = false;
      if (
        shouldFlushPending &&
        delivered &&
        !this.isComposing &&
        this.textarea.value.trim().length > 0
      ) {
        setTimeout(() => void this.executeSend(), 0);
      }
    }
  }

  private async sendRemoteKey(key: 'enter' | 'backspace' | 'undo', label: string): Promise<void> {
    if (!this.api.hasKeys()) {
      this.openPairModal();
      return;
    }
    try {
      const res = await this.api.sendEncrypted({
        type: 'key',
        key,
        sent_at: Date.now(),
      });
      if (res.status === 'injected') {
        this.triggerPulse(true);
        const ms = res.latency_ms !== undefined ? ` ${res.latency_ms}ms` : '';
        this.showBadge(`已${label}${ms}`, false);
      } else {
        this.triggerPulse(false);
        this.showBadge(this.formatStatusError(res), true);
      }
    } catch (err) {
      this.triggerPulse(false);
      this.showBadge(err instanceof Error ? err.message : '发送失败', true);
    }
  }

  private handleDeliveryResult(
    res: SendMessageResult,
    rawSnapshot: string,
    finalText: string,
    fromDraft: boolean
  ): void {
    if (res.status === 'injected') {
      // Head snapshot stripping: ONLY remove the exact sent prefix, preserving new dictation!
      if (fromDraft && this.textarea.value.startsWith(rawSnapshot)) {
        this.textarea.value = this.textarea.value.slice(rawSnapshot.length);
      }
      this.pushHistory(finalText);
      this.triggerPulse(true);
      const charCount = Array.from(finalText).length;
      const ms = res.latency_ms !== undefined ? ` · ${res.latency_ms}ms` : '';
      this.showBadge(`已上屏 ${charCount}字${ms}`, false);
      return;
    }

    this.triggerPulse(false);
    this.showBadge(this.formatStatusError(res), true);
    if (res.status === 'pc_offline') {
      this.updatePcStatus('offline', 'PC 离线');
    } else if (res.status === 'pc_locked' || res.status === 'blocked_locked') {
      this.updatePcStatus('locked', 'PC 已锁屏');
    }
  }

  private formatStatusError(res: SendMessageResult): string {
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

  /**
   * Zero-audio delivery feedback:
   * 150ms emerald border highlight pulse + optional Android 15ms haptic vibration.
   */
  private triggerPulse(success: boolean): void {
    this.appEl.classList.remove('pulse-success', 'pulse-error');
    void this.appEl.offsetWidth; // force reflow
    this.appEl.classList.add(success ? 'pulse-success' : 'pulse-error');
    if (this.pulseTimer !== null) {
      clearTimeout(this.pulseTimer);
    }
    this.pulseTimer = window.setTimeout(() => {
      this.appEl.classList.remove('pulse-success', 'pulse-error');
    }, 150);

    if (success && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(15);
      } catch {
        // ignore unsupported vibrate
      }
    }
  }

  private showBadge(text: string, isError: boolean): void {
    this.deliveryBadge.textContent = text;
    this.deliveryBadge.classList.toggle('error', isError);
  }

  private updatePcStatus(state: 'online' | 'locked' | 'offline', label: string): void {
    this.pcDot.className = `status-dot ${state}`;
    this.pcStatusText.textContent = label;
  }

  private startStatusPolling(): void {
    void this.refreshStatus();
    if (this.statusPollTimer !== null) {
      clearInterval(this.statusPollTimer);
    }
    this.statusPollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void this.refreshStatus();
      }
    }, 5000);
  }

  private async refreshStatus(): Promise<void> {
    if (!this.api.hasKeys()) {
      this.updatePcStatus('offline', '未配对');
      return;
    }
    try {
      const st = await this.api.getStatus();
      if (st.pc_state === 'online') {
        this.updatePcStatus('online', 'PC 在线');
      } else if (st.pc_state === 'locked') {
        this.updatePcStatus('locked', 'PC 已锁屏');
      } else {
        this.updatePcStatus('offline', 'PC 离线');
      }
    } catch {
      this.updatePcStatus('offline', '连接异常');
    }
  }

  private async acquireWakeLock(): Promise<void> {
    if (!('wakeLock' in navigator) || !navigator.wakeLock) {
      return;
    }
    try {
      this.wakeLockSentinel = await navigator.wakeLock.request('screen');
      this.wakeLockSentinel.addEventListener('release', () => {
        this.wakeLockSentinel = null;
      });
    } catch {
      // Wake Lock may be rejected on battery saver or unsupported browsers
    }
  }

  private async releaseWakeLock(): Promise<void> {
    if (this.wakeLockSentinel) {
      try {
        await this.wakeLockSentinel.release();
      } catch {
        // ignore
      }
      this.wakeLockSentinel = null;
    }
  }

  private openPairModal(): void {
    this.pairError.textContent = '';
    this.pairInput.value = localStorage.getItem(STORAGE_KEY_MASTER) ?? '';
    this.modalBackdrop.classList.remove('hidden');
    this.modalPair.classList.remove('hidden');
    this.modalHistory.classList.add('hidden');
  }

  private openHistoryModal(): void {
    this.historyList.innerHTML = '';
    if (this.history.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = '暂无发送记录';
      this.historyList.appendChild(empty);
    } else {
      for (const item of this.history) {
        const row = document.createElement('div');
        row.className = 'history-item';

        const textSpan = document.createElement('span');
        textSpan.className = 'history-text';
        textSpan.textContent = item;

        const resendBtn = document.createElement('button');
        resendBtn.type = 'button';
        resendBtn.className = 'tool-btn';
        resendBtn.textContent = '重发';
        resendBtn.addEventListener('click', () => {
          this.closeModals();
          void this.executeSend(item);
        });

        row.appendChild(textSpan);
        row.appendChild(resendBtn);
        this.historyList.appendChild(row);
      }
    }

    this.modalBackdrop.classList.remove('hidden');
    this.modalHistory.classList.remove('hidden');
    this.modalPair.classList.add('hidden');
  }

  private closeModals(): void {
    this.modalBackdrop.classList.add('hidden');
    this.modalPair.classList.add('hidden');
    this.modalHistory.classList.add('hidden');
  }

  private async handleSavePairKey(): Promise<void> {
    const val = this.pairInput.value.trim();
    if (!val) {
      this.pairError.textContent = '请输入主密钥 M';
      return;
    }
    try {
      const derived = await deriveKeys(val);
      localStorage.setItem(STORAGE_KEY_MASTER, val);
      this.api.setKeys(derived);
      this.closeModals();
      this.showBadge('配对成功', false);
      void this.refreshStatus();
      this.tryAutoFocus();
    } catch (err) {
      this.pairError.textContent = err instanceof Error ? err.message : '主密钥格式无效';
    }
  }

  private isModalOpen(): boolean {
    return !this.modalBackdrop.classList.contains('hidden');
  }

  private isComposerVisible(): boolean {
    if (document.visibilityState !== 'visible') {
      return false;
    }
    if (this.appEl.hidden || this.textarea.hidden) {
      return false;
    }
    const style = window.getComputedStyle(this.textarea);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }

  private tryAutoFocus(): void {
    if (!this.api.hasKeys() || this.isModalOpen() || !this.isComposerVisible()) {
      return;
    }
    safeFocusTextarea(this.textarea, {
      moveCaretToEnd: false,
      activeElement: document.activeElement,
    });
  }

  private tryBlankTapFocus(target: EventTarget | null): void {
    if (!this.api.hasKeys() || this.isModalOpen() || !this.isComposerVisible()) {
      return;
    }
    if (isInteractiveTarget(target) || hasActiveTextSelection()) {
      return;
    }
    // Synchronously focus inside the user gesture stack so iOS Safari opens the soft keyboard.
    safeFocusTextarea(this.textarea, {
      moveCaretToEnd: true,
      activeElement: document.activeElement,
    });
  }

  /**
   * One-tap anywhere on blank space inside #app opens the soft keyboard when unfocused,
   * without interfering with interactive controls, bindKeepKeyboardButton, text selection,
   * or scroll/drag gestures (> 10px movement).
   */
  private bindBlankAreaTapToFocus(): void {
    let activeBlankTouch: {
      id: number;
      startX: number;
      startY: number;
      moved: boolean;
    } | null = null;
    let lastBlankTouchAt = 0;

    this.appEl.addEventListener(
      'touchstart',
      (ev: TouchEvent) => {
        if (ev.touches.length !== 1 || ev.changedTouches.length === 0) {
          activeBlankTouch = null;
          return;
        }
        if (isInteractiveTarget(ev.target)) {
          activeBlankTouch = null;
          return;
        }
        const t = ev.changedTouches[0];
        activeBlankTouch = {
          id: t.identifier,
          startX: t.clientX,
          startY: t.clientY,
          moved: false,
        };
      },
      { passive: true }
    );

    this.appEl.addEventListener(
      'touchmove',
      (ev: TouchEvent) => {
        if (!activeBlankTouch) return;
        for (let i = 0; i < ev.changedTouches.length; i++) {
          const t = ev.changedTouches[i];
          if (t.identifier === activeBlankTouch.id) {
            if (
              !isWithinTapThreshold(
                activeBlankTouch.startX,
                activeBlankTouch.startY,
                t.clientX,
                t.clientY
              )
            ) {
              activeBlankTouch.moved = true;
            }
            break;
          }
        }
      },
      { passive: true }
    );

    this.appEl.addEventListener(
      'touchcancel',
      () => {
        activeBlankTouch = null;
      },
      { passive: true }
    );

    this.appEl.addEventListener(
      'touchend',
      (ev: TouchEvent) => {
        if (!activeBlankTouch) return;
        const tracked = activeBlankTouch;
        for (let i = 0; i < ev.changedTouches.length; i++) {
          const t = ev.changedTouches[i];
          if (t.identifier === tracked.id) {
            activeBlankTouch = null;
            if (
              !tracked.moved &&
              isWithinTapThreshold(tracked.startX, tracked.startY, t.clientX, t.clientY)
            ) {
              lastBlankTouchAt = Date.now();
              this.tryBlankTapFocus(ev.target);
            }
            break;
          }
        }
      },
      { passive: true }
    );

    this.appEl.addEventListener('click', (ev: MouseEvent) => {
      if (Date.now() - lastBlankTouchAt < 500) {
        return;
      }
      this.tryBlankTapFocus(ev.target);
    });
  }
}
