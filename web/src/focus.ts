export const INTERACTIVE_TARGET_SELECTOR = [
  'button',
  'a',
  'input',
  'textarea',
  'select',
  'label',
  '[role="button"]',
  '[role="switch"]',
  '[contenteditable="true"]',
  '.modal-backdrop',
  '.modal-card',
  '.history-item',
].join(', ');

export const BLANK_TAP_MAX_MOVE_PX = 10;

export interface FocusableTextarea {
  value: string;
  focus(options?: FocusOptions): void;
  setSelectionRange(start: number, end: number): void;
}

interface ClosestCapable {
  closest(selector: string): unknown;
}

function resolveElement(target: unknown): ClosestCapable | null {
  if (!target || typeof target !== 'object') {
    return null;
  }
  const candidate = target as { closest?: unknown; parentElement?: unknown };
  if (typeof candidate.closest === 'function') {
    return candidate as ClosestCapable;
  }
  if (
    candidate.parentElement &&
    typeof candidate.parentElement === 'object' &&
    typeof (candidate.parentElement as { closest?: unknown }).closest === 'function'
  ) {
    return candidate.parentElement as ClosestCapable;
  }
  return null;
}

export function isInteractiveTarget(target: unknown): boolean {
  const el = resolveElement(target);
  if (!el) {
    return true;
  }
  return el.closest(INTERACTIVE_TARGET_SELECTOR) !== null;
}

export function isWithinTapThreshold(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  maxMovePx: number = BLANK_TAP_MAX_MOVE_PX
): boolean {
  return Math.hypot(endX - startX, endY - startY) <= maxMovePx;
}

export function hasActiveTextSelection(
  getSelectionFn: () => { toString(): string } | null = () =>
    typeof window !== 'undefined' && typeof window.getSelection === 'function'
      ? window.getSelection()
      : null
): boolean {
  try {
    const sel = getSelectionFn();
    return Boolean(sel && sel.toString().length > 0);
  } catch {
    return false;
  }
}

/**
 * Safely focuses the composer textarea synchronously within the caller's stack
 * (required by iOS Safari to open the soft keyboard on user gestures).
 * Returns true if focus was invoked, false if already focused.
 */
export function safeFocusTextarea(
  textarea: FocusableTextarea,
  options: { moveCaretToEnd: boolean; activeElement?: unknown }
): boolean {
  if (options.activeElement === textarea) {
    return false;
  }

  try {
    textarea.focus({ preventScroll: true });
  } catch {
    // Fallback for older WebKit implementations that reject FocusOptions
    textarea.focus();
  }

  if (options.moveCaretToEnd) {
    const end = textarea.value.length;
    try {
      textarea.setSelectionRange(end, end);
    } catch {
      // Ignore environments where setSelectionRange is unavailable
    }
  }

  return true;
}
