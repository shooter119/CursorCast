import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BLANK_TAP_MAX_MOVE_PX,
  hasActiveTextSelection,
  isInteractiveTarget,
  isWithinTapThreshold,
  safeFocusTextarea,
} from './focus.ts';

test('safeFocusTextarea focuses with preventScroll and optionally moves caret to end', () => {
  const calls: Array<{ type: string; args: unknown[] }> = [];
  const fakeTextarea = {
    value: '你好世界',
    focus(opts?: FocusOptions) {
      calls.push({ type: 'focus', args: [opts] });
    },
    setSelectionRange(start: number, end: number) {
      calls.push({ type: 'setSelectionRange', args: [start, end] });
    },
  };

  const focused = safeFocusTextarea(fakeTextarea, {
    moveCaretToEnd: true,
    activeElement: null,
  });

  assert.equal(focused, true);
  assert.deepEqual(calls, [
    { type: 'focus', args: [{ preventScroll: true }] },
    { type: 'setSelectionRange', args: [4, 4] },
  ]);
});

test('safeFocusTextarea falls back to focus() when FocusOptions throws on old WebKit', () => {
  let fallbackCalled = false;
  const fakeTextarea = {
    value: 'abc',
    focus(opts?: FocusOptions) {
      if (opts !== undefined) {
        throw new TypeError('FocusOptions not supported');
      }
      fallbackCalled = true;
    },
    setSelectionRange() {
      throw new Error('should not be called when moveCaretToEnd is false');
    },
  };

  const focused = safeFocusTextarea(fakeTextarea, {
    moveCaretToEnd: false,
    activeElement: null,
  });

  assert.equal(focused, true);
  assert.equal(fallbackCalled, true);
});

test('safeFocusTextarea does not disturb already focused textarea or caret position', () => {
  let touched = false;
  const fakeTextarea = {
    value: 'hello world',
    focus() {
      touched = true;
    },
    setSelectionRange() {
      touched = true;
    },
  };

  const focused = safeFocusTextarea(fakeTextarea, {
    moveCaretToEnd: true,
    activeElement: fakeTextarea,
  });

  assert.equal(focused, false);
  assert.equal(touched, false);
});

test('isInteractiveTarget excludes interactive controls and accepts blank container targets', () => {
  const interactiveEl = {
    closest: (selector: string) => (selector.includes('button') ? {} : null),
  };
  const blankEl = {
    closest: () => null,
  };
  const textNodeInsideButton = {
    parentElement: interactiveEl,
  };
  const textNodeInsideBlank = {
    parentElement: blankEl,
  };

  assert.equal(isInteractiveTarget(interactiveEl), true);
  assert.equal(isInteractiveTarget(textNodeInsideButton), true);
  assert.equal(isInteractiveTarget(blankEl), false);
  assert.equal(isInteractiveTarget(textNodeInsideBlank), false);
  assert.equal(isInteractiveTarget(null), true);
});

test('isWithinTapThreshold distinguishes taps from scroll drags (> 10px)', () => {
  assert.equal(BLANK_TAP_MAX_MOVE_PX, 10);
  assert.equal(isWithinTapThreshold(100, 100, 100, 100), true);
  assert.equal(isWithinTapThreshold(100, 100, 106, 108), true); // distance = 10
  assert.equal(isWithinTapThreshold(100, 100, 107, 108), false); // distance > 10
  assert.equal(isWithinTapThreshold(100, 100, 100, 111), false);
});

test('hasActiveTextSelection detects non-empty text selection', () => {
  assert.equal(hasActiveTextSelection(() => null), false);
  assert.equal(hasActiveTextSelection(() => ({ toString: () => '' })), false);
  assert.equal(hasActiveTextSelection(() => ({ toString: () => '选中的文字' })), true);
});
