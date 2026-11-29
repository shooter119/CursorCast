import { RelayApiClient, type TransportMode } from './api';
import { bytesToBase64Url, deriveKeys } from './crypto';
import { type IotdaConfig, normalizeEndpoint } from './mqtt';
import { buildPairingUrl, decodePairingHash } from './pairing';
import { renderQrToCanvas } from './qr';
import {
  hasActiveTextSelection,
  isInteractiveTarget,
  isWithinTapThreshold,
  safeFocusTextarea,
} from './focus';
import {
  type BadgeTone,
  type SuffixMode,
  formatStatusError,
  runSendFlow,
  transformDraftText,
} from './send';

interface Preferences {
  stripPunctuation: boolean;
  enterToSend: boolean;
  suffix: SuffixMode;
  wakeLockWanted: boolean;
}

const STORAGE_KEY_MASTER = 'cc_master_key_v1';
const STORAGE_KEY_TRANSPORT = 'cc_transport_v1';
const STORAGE_KEY_IOTDA = 'cc_iotda_cfg_v1';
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
  private readonly btnModeChip: HTMLButtonElement;
  private readonly deliveryBadge: HTMLElement;
  private readonly btnClearDraft: HTMLButtonElement;
  private readonly btnQuickAutoEnter: HTMLButtonElement;
  private readonly quickAutoEnterState: HTMLElement;
  private readonly btnSend: HTMLButtonElement;
  private readonly btnSettingWakeLock: HTMLButtonElement;
  private readonly btnSettingStripPunct: HTMLButtonElement;
  private readonly btnSettingEnterSend: HTMLButtonElement;
  private readonly suffixButtons: NodeListOf<HTMLButtonElement>;
  private readonly modalBackdrop: HTMLElement;
  private readonly modalSettings: HTMLElement;
  private readonly modalPair: HTMLElement;
  private readonly modalHistory: HTMLElement;
  private readonly modalQr: HTMLElement;
  private readonly qrContainer: HTMLElement;
  private readonly qrCanvas: HTMLCanvasElement;
  private readonly qrHint: HTMLElement;
  private readonly qrUnpaired: HTMLElement;
  private readonly qrFeedback: HTMLElement;
  private readonly btnQrCopy: HTMLButtonElement;
  private readonly pairInput: HTMLInputElement;
  private readonly pairError: HTMLElement;
  private readonly pairModeDesc: HTMLElement;
  private readonly pairIotdaFields: HTMLElement;
  private readonly pairEndpointInput: HTMLInputElement;
  private readonly pairDeviceIdInput: HTMLInputElement;
  private readonly pairDeviceSecretInput: HTMLInputElement;
  private readonly transportButtons: NodeListOf<HTMLButtonElement>;
  private readonly historyList: HTMLElement;

  private selectedTransport: TransportMode = 'iotda';
  private currentQrUrl: string | null = null;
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
    this.btnModeChip = document.getElementById('btn-mode-chip') as HTMLButtonElement;
    this.deliveryBadge = document.getElementById('delivery-badge')!;
    this.btnClearDraft = document.getElementById('btn-clear-draft') as HTMLButtonElement;
    this.btnQuickAutoEnter = document.getElementById('btn-quick-autoenter') as HTMLButtonElement;
    this.quickAutoEnterState = document.getElementById('quick-autoenter-state')!;
    this.btnSend = document.getElementById('btn-send') as HTMLButtonElement;
    this.btnSettingWakeLock = document.getElementById('setting-wakelock') as HTMLButtonElement;
    this.btnSettingStripPunct = document.getElementById('setting-strip-punct') as HTMLButtonElement;
    this.btnSettingEnterSend = document.getElementById('setting-enter-send') as HTMLButtonElement;
    this.suffixButtons = document.querySelectorAll<HTMLButtonElement>('.segment-btn[data-suffix]');
    this.modalBackdrop = document.getElementById('modal-backdrop')!;
    this.modalSettings = document.getElementById('modal-settings')!;
    this.modalPair = document.getElementById('modal-pair')!;
    this.modalHistory = document.getElementById('modal-history')!;
    this.modalQr = document.getElementById('modal-qr')!;
    this.qrContainer = document.getElementById('qr-container')!;
    this.qrCanvas = document.getElementById('qr-canvas') as HTMLCanvasElement;
    this.qrHint = document.getElementById('qr-hint')!;
    this.qrUnpaired = document.getElementById('qr-unpaired')!;
    this.qrFeedback = document.getElementById('qr-feedback')!;
    this.btnQrCopy = document.getElementById('btn-qr-copy') as HTMLButtonElement;
    this.pairInput = document.getElementById('pair-key-input') as HTMLInputElement;
    this.pairError = document.getElementById('pair-error')!;
    this.pairModeDesc = document.getElementById('pair-mode-desc')!;
    this.pairIotdaFields = document.getElementById('pair-iotda-fields')!;
    this.pairEndpointInput = document.getElementById('pair-iotda-endpoint') as HTMLInputElement;
    this.pairDeviceIdInput = document.getElementById('pair-iotda-device-id') as HTMLInputElement;
    this.pairDeviceSecretInput = document.getElementById(
      'pair-iotda-device-secret'
    ) as HTMLInputElement;
    this.transportButtons = document.querySelectorAll<HTMLButtonElement>(
      '.segment-btn[data-transport]'
    );
    this.historyList = document.getElementById('history-list')!;

    this.prefs = this.loadPrefs();
    this.history = this.loadHistory();
  }

  public async init(): Promise<void> {
    this.api.setStatusPushHandler((state) => {
      if (state === 'online') {
        this.updatePcStatus('online', '在线');
      } else if (state === 'locked') {
        this.updatePcStatus('locked', '锁屏');
      } else {
        this.updatePcStatus('offline', '离线');
      }
    });
    this.bindEvents();
    this.renderPrefs();
    this.syncDraftUi();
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

  private syncDraftUi(): void {
    const hasContent = this.textarea.value.length > 0;
    this.btnClearDraft.classList.toggle('hidden', !hasContent);
    this.textarea.classList.toggle('has-content', hasContent);
  }

  private loadStoredIotdaConfig(): IotdaConfig | null {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_IOTDA);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<IotdaConfig>;
      if (parsed.endpoint && parsed.deviceId && parsed.deviceSecret) {
        return {
          endpoint: parsed.endpoint,
          deviceId: parsed.deviceId,
          deviceSecret: parsed.deviceSecret,
          upTopic: parsed.upTopic,
          downTopic: parsed.downTopic,
        };
      }
    } catch {
      // ignore corrupted storage
    }
    return null;
  }

  private async bootstrapPairing(): Promise<void> {
    // 1. Check URL Hash (#cfg=<base64url(json)> for IoTDA or #k=<M> for Relay)
    const hash = window.location.hash;
    if (hash && (hash.includes('cfg=') || hash.includes('k='))) {
      // Immediately scrub hash from browser address bar & history
      window.history.replaceState(null, '', window.location.pathname + window.location.search);

      try {
        const decoded = decodePairingHash(hash);
        if (decoded?.mode === 'iotda') {
          const derived = await deriveKeys(decoded.masterKey);
          localStorage.setItem(STORAGE_KEY_MASTER, decoded.masterKey);
          localStorage.setItem(STORAGE_KEY_TRANSPORT, 'iotda');
          localStorage.setItem(STORAGE_KEY_IOTDA, JSON.stringify(decoded.iotda));
          this.api.setKeys(derived);
          this.api.configureIotdaMode(decoded.iotda);
          this.showBadge('配对成功', 'success');
          return;
        }
        if (decoded?.mode === 'relay') {
          const derived = await deriveKeys(decoded.masterKey);
          localStorage.setItem(STORAGE_KEY_MASTER, decoded.masterKey);
          localStorage.setItem(STORAGE_KEY_TRANSPORT, 'relay');
          this.api.setKeys(derived);
          this.api.configureRelayMode();
          this.showBadge('配对成功', 'success');
          return;
        }
      } catch (err) {
        this.showBadge(err instanceof Error ? err.message : '配对链接无效', 'error');
      }
    }

    // 2. Load from localStorage
    const savedKey = localStorage.getItem(STORAGE_KEY_MASTER);
    const savedMode = localStorage.getItem(STORAGE_KEY_TRANSPORT) as TransportMode | null;
    const savedIotda = this.loadStoredIotdaConfig();

    if (savedKey) {
      try {
        const derived = await deriveKeys(savedKey);
        if (savedMode === 'iotda' || (!savedMode && savedIotda)) {
          if (savedIotda) {
            this.api.setKeys(derived);
            this.api.configureIotdaMode(savedIotda);
            return;
          }
        } else {
          this.api.setKeys(derived);
          this.api.configureRelayMode();
          return;
        }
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
      this.syncDraftUi();
      if (this.pendingSendAfterCompose) {
        this.clearComposeFallback();
        this.pendingSendAfterCompose = false;
        // Let the committed text settle in textarea.value before reading
        setTimeout(() => void this.executeSend(), 0);
      }
    });

    this.textarea.addEventListener('input', () => {
      this.syncDraftUi();
    });

    // Enter-to-send handling
    this.textarea.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey && this.prefs.enterToSend && !this.isComposing) {
        ev.preventDefault();
        this.triggerSend();
      }
    });

    // Primary Send button (keep keyboard open)
    this.bindKeepKeyboardButton(this.btnSend, () => {
      this.triggerSend();
    });

    // Quick Auto-Enter toggle capsule (keep keyboard open)
    this.bindKeepKeyboardButton(this.btnQuickAutoEnter, () => {
      this.prefs.suffix = this.prefs.suffix === 'enter' ? 'none' : 'enter';
      this.savePrefs();
      this.renderPrefs();
    });

    // Remote PC keys (strictly isolated from local draft, keep keyboard open)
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

    // Floating Local draft clear button (keep keyboard open)
    this.bindKeepKeyboardButton(this.btnClearDraft, () => {
      this.textarea.value = '';
      this.syncDraftUi();
      this.textarea.focus();
      this.showBadge('草稿已清空', 'success');
    });

    // Settings modal controls (normal click inside modal)
    this.suffixButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.suffix as SuffixMode;
        this.prefs.suffix = mode;
        this.savePrefs();
        this.renderPrefs();
      });
    });

    this.btnSettingStripPunct.addEventListener('click', () => {
      this.prefs.stripPunctuation = !this.prefs.stripPunctuation;
      this.savePrefs();
      this.renderPrefs();
    });

    this.btnSettingEnterSend.addEventListener('click', () => {
      this.prefs.enterToSend = !this.prefs.enterToSend;
      this.savePrefs();
      this.renderPrefs();
    });

    this.btnSettingWakeLock.addEventListener('click', () => {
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

    // Topbar & modal navigation
    this.btnModeChip.addEventListener('click', () => this.openSettingsModal());
    document.getElementById('btn-settings')!.addEventListener('click', () => this.openSettingsModal());
    document.getElementById('btn-settings-close')!.addEventListener('click', () => this.closeModals());
    document.getElementById('btn-open-qr')!.addEventListener('click', () => this.openQrModal());
    document.getElementById('btn-open-pair')!.addEventListener('click', () => this.openPairModal());

    document.getElementById('btn-qr-close')!.addEventListener('click', () => this.closeModals());
    document.getElementById('btn-qr-done')!.addEventListener('click', () => this.closeModals());
    this.btnQrCopy.addEventListener('click', () => void this.handleCopyPairingUrl());

    document.getElementById('btn-history')!.addEventListener('click', () => this.openHistoryModal());
    document.getElementById('btn-history-close')!.addEventListener('click', () => this.closeModals());

    document.getElementById('btn-pair-cancel')!.addEventListener('click', () => this.closeModals());
    document.getElementById('btn-pair-save')!.addEventListener('click', () => void this.handleSavePairKey());
    document.getElementById('btn-gen-key')!.addEventListener('click', () => {
      const bytes = new Uint8Array(32);
      globalThis.crypto.getRandomValues(bytes);
      this.pairInput.type = 'text';
      this.pairInput.value = bytesToBase64Url(bytes);
      this.pairError.textContent = '已生成随机主密钥，请同步填到 Windows 端 cursorcast.json';
    });
    this.transportButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.transport === 'relay' ? 'relay' : 'iotda';
        this.setPairTransportUi(mode);
      });
    });
    document.getElementById('btn-pair-clear')!.addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEY_MASTER);
      localStorage.removeItem(STORAGE_KEY_TRANSPORT);
      localStorage.removeItem(STORAGE_KEY_IOTDA);
      this.api.configureRelayMode();
      this.api.setKeys(null);
      this.pairInput.value = '';
      this.pairEndpointInput.value = '';
      this.pairDeviceIdInput.value = '';
      this.pairDeviceSecretInput.value = '';
      this.pairError.textContent = '已清除本地配对配置';
      this.updatePcStatus('offline', '未配对');
    });

    this.modalBackdrop.addEventListener('click', (ev) => {
      if (ev.target === this.modalBackdrop) {
        this.closeModals();
      }
    });
  }

  private renderPrefs(): void {
    const autoEnterOn = this.prefs.suffix === 'enter';

    // Topbar mode chip
    this.btnModeChip.classList.toggle('hidden', !autoEnterOn);

    // Bottom quick auto-enter toggle & dynamic primary send button
    this.btnQuickAutoEnter.classList.toggle('active', autoEnterOn);
    this.btnQuickAutoEnter.setAttribute('aria-pressed', String(autoEnterOn));
    this.quickAutoEnterState.textContent = autoEnterOn ? '开 ↵' : '关';
    this.btnSend.textContent = autoEnterOn ? '投字并回车 ↵' : '投字上屏';

    // Settings modal switches & segmented control
    this.btnSettingStripPunct.classList.toggle('active', this.prefs.stripPunctuation);
    this.btnSettingStripPunct.setAttribute('aria-checked', String(this.prefs.stripPunctuation));

    this.btnSettingEnterSend.classList.toggle('active', this.prefs.enterToSend);
    this.btnSettingEnterSend.setAttribute('aria-checked', String(this.prefs.enterToSend));

    this.btnSettingWakeLock.classList.toggle('active', this.prefs.wakeLockWanted);
    this.btnSettingWakeLock.setAttribute('aria-checked', String(this.prefs.wakeLockWanted));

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
    return transformDraftText(raw, this.prefs);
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

    const shouldAutoEnter = fromDraft && this.prefs.suffix === 'enter';

    this.isSending = true;
    this.showBadge('发送中…', 'success');
    let delivered = false;

    try {
      const outcome = await runSendFlow(
        {
          rawSnapshot,
          finalText,
          fromDraft,
          autoEnter: shouldAutoEnter,
        },
        {
          sendEncrypted: (payload) => this.api.sendEncrypted(payload),
          onTextInjected: (snapshot, sentText, isFromDraft) => {
            // Head snapshot stripping: ONLY remove the exact sent prefix, preserving new dictation!
            if (isFromDraft && this.textarea.value.startsWith(snapshot)) {
              this.textarea.value = this.textarea.value.slice(snapshot.length);
              this.syncDraftUi();
            }
            this.pushHistory(sentText);
          },
          onPulse: (ok) => this.triggerPulse(ok),
          onBadge: (text, tone) => this.showBadge(text, tone),
          onPcStateHint: (state, label) => this.updatePcStatus(state, label),
        }
      );
      delivered = outcome.delivered;
    } catch (err) {
      this.triggerPulse(false);
      this.showBadge(err instanceof Error ? err.message : '网络异常', 'error');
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
        const ms = res.latency_ms !== undefined ? ` · ${res.latency_ms}ms` : '';
        this.showBadge(`已${label}${ms}`, 'success');
      } else {
        this.triggerPulse(false);
        this.showBadge(formatStatusError(res), 'error');
      }
    } catch (err) {
      this.triggerPulse(false);
      this.showBadge(err instanceof Error ? err.message : '发送失败', 'error');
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

  private showBadge(text: string, tone: BadgeTone): void {
    this.deliveryBadge.textContent = text;
    this.deliveryBadge.classList.toggle('warn', tone === 'warn');
    this.deliveryBadge.classList.toggle('error', tone === 'error');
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
        this.updatePcStatus('online', '在线');
      } else if (st.pc_state === 'locked') {
        this.updatePcStatus('locked', '锁屏');
      } else {
        this.updatePcStatus('offline', '离线');
      }
    } catch {
      this.updatePcStatus('offline', '异常');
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

  private openSettingsModal(): void {
    this.modalBackdrop.classList.remove('hidden');
    this.modalSettings.classList.remove('hidden');
    this.modalPair.classList.add('hidden');
    this.modalHistory.classList.add('hidden');
    this.modalQr.classList.add('hidden');
  }

  private openQrModal(): void {
    this.currentQrUrl = null;
    this.qrFeedback.textContent = '';
    this.qrFeedback.classList.remove('error');

    const savedKey = localStorage.getItem(STORAGE_KEY_MASTER)?.trim() ?? '';
    const savedMode = localStorage.getItem(STORAGE_KEY_TRANSPORT) as TransportMode | null;
    const savedIotda = this.loadStoredIotdaConfig();
    const isIotda = savedMode === 'iotda' || (!savedMode && Boolean(savedIotda));
    const isPaired = Boolean(savedKey) && (!isIotda || Boolean(savedIotda));

    if (!isPaired) {
      this.qrContainer.classList.add('hidden');
      this.qrHint.classList.add('hidden');
      this.btnQrCopy.classList.add('hidden');
      this.qrUnpaired.classList.remove('hidden');
    } else {
      try {
        const baseUrl = window.location.origin + window.location.pathname;
        const url = buildPairingUrl(baseUrl, isIotda ? 'iotda' : 'relay', savedKey, savedIotda);
        renderQrToCanvas(this.qrCanvas, url, { ecLevel: 'M', quietZone: 4, pixelSize: 4 });
        this.currentQrUrl = url;
        this.qrContainer.classList.remove('hidden');
        this.qrHint.classList.remove('hidden');
        this.btnQrCopy.classList.remove('hidden');
        this.qrUnpaired.classList.add('hidden');
      } catch (err) {
        this.qrContainer.classList.add('hidden');
        this.qrHint.classList.add('hidden');
        this.btnQrCopy.classList.add('hidden');
        this.qrUnpaired.classList.add('hidden');
        this.qrFeedback.textContent = err instanceof Error ? err.message : '二维码生成失败';
        this.qrFeedback.classList.add('error');
      }
    }

    this.modalBackdrop.classList.remove('hidden');
    this.modalQr.classList.remove('hidden');
    this.modalSettings.classList.add('hidden');
    this.modalPair.classList.add('hidden');
    this.modalHistory.classList.add('hidden');
  }

  private async handleCopyPairingUrl(): Promise<void> {
    if (!this.currentQrUrl) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(this.currentQrUrl);
      } else {
        const temp = document.createElement('textarea');
        temp.value = this.currentQrUrl;
        temp.style.position = 'fixed';
        temp.style.opacity = '0';
        document.body.appendChild(temp);
        temp.select();
        document.execCommand('copy');
        document.body.removeChild(temp);
      }
      this.qrFeedback.classList.remove('error');
      this.qrFeedback.textContent = '已复制配对链接，请妥善保管并在私密渠道发送';
    } catch {
      this.qrFeedback.classList.add('error');
      this.qrFeedback.textContent = '复制失败，请直接用新手机扫码';
    }
  }

  private setPairTransportUi(mode: TransportMode): void {
    this.selectedTransport = mode;
    this.transportButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.transport === mode);
    });
    const isIotda = mode === 'iotda';
    this.pairIotdaFields.classList.toggle('hidden', !isIotda);
    this.pairModeDesc.textContent = isIotda
      ? '走华为云 IoTDA 标准 443 端口 WSS 通道（免费、免备案、无需 VPS），所有文本仍由主密钥 M 端到端加密。'
      : '使用自建 cursorcast-server 中继时，只需填入由 --init 生成的 256-bit Base64URL 主密钥 M。';
  }

  private openPairModal(): void {
    this.pairError.textContent = '';
    this.pairInput.type = 'password';
    this.pairInput.value = localStorage.getItem(STORAGE_KEY_MASTER) ?? '';
    const savedIotda = this.loadStoredIotdaConfig();
    this.pairEndpointInput.value = savedIotda?.endpoint ?? '';
    this.pairDeviceIdInput.value = savedIotda?.deviceId ?? '';
    this.pairDeviceSecretInput.value = savedIotda?.deviceSecret ?? '';

    const savedMode = localStorage.getItem(STORAGE_KEY_TRANSPORT) as TransportMode | null;
    const defaultMode: TransportMode = savedMode ?? (savedIotda ? 'iotda' : 'iotda');
    this.setPairTransportUi(defaultMode);

    this.modalBackdrop.classList.remove('hidden');
    this.modalPair.classList.remove('hidden');
    this.modalSettings.classList.add('hidden');
    this.modalHistory.classList.add('hidden');
    this.modalQr.classList.add('hidden');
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
        resendBtn.className = 'history-resend-btn';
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
    this.modalSettings.classList.add('hidden');
    this.modalPair.classList.add('hidden');
    this.modalQr.classList.add('hidden');
  }

  private closeModals(): void {
    this.modalBackdrop.classList.add('hidden');
    this.modalSettings.classList.add('hidden');
    this.modalPair.classList.add('hidden');
    this.modalHistory.classList.add('hidden');
    this.modalQr.classList.add('hidden');
  }

  private async handleSavePairKey(): Promise<void> {
    const val = this.pairInput.value.trim();
    if (!val) {
      this.pairError.textContent = '请输入或点击“随机生成”主密钥 M';
      return;
    }

    if (this.selectedTransport === 'iotda') {
      const endpoint = normalizeEndpoint(this.pairEndpointInput.value);
      const deviceId = this.pairDeviceIdInput.value.trim();
      const deviceSecret = this.pairDeviceSecretInput.value.trim();
      if (!endpoint || !deviceId || !deviceSecret) {
        this.pairError.textContent = '请完整填写华为云接入域名、手机端设备 ID 与设备密钥';
        return;
      }
      try {
        const derived = await deriveKeys(val);
        const iotdaCfg: IotdaConfig = { endpoint, deviceId, deviceSecret };
        localStorage.setItem(STORAGE_KEY_MASTER, val);
        localStorage.setItem(STORAGE_KEY_TRANSPORT, 'iotda');
        localStorage.setItem(STORAGE_KEY_IOTDA, JSON.stringify(iotdaCfg));
        this.api.setKeys(derived);
        this.api.configureIotdaMode(iotdaCfg);
        this.closeModals();
        this.showBadge('已保存，连接华为云中…', 'success');
        void this.refreshStatus();
        this.tryAutoFocus();
      } catch (err) {
        this.pairError.textContent = err instanceof Error ? err.message : '配置或主密钥格式无效';
      }
      return;
    }

    try {
      const derived = await deriveKeys(val);
      localStorage.setItem(STORAGE_KEY_MASTER, val);
      localStorage.setItem(STORAGE_KEY_TRANSPORT, 'relay');
      this.api.setKeys(derived);
      this.api.configureRelayMode();
      this.closeModals();
      this.showBadge('配对成功', 'success');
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
