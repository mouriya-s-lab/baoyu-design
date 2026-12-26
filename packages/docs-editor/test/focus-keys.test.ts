import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EditorView } from 'prosemirror-view';
import { focusTextIfLost } from '../src/editor/focus-keys.ts';

function fakeView(options: {
  active?: object | null;
  body?: object;
  overlay?: string | null;
  editable?: boolean;
  isDestroyed?: boolean;
} = {}): { view: EditorView; focused(): number } {
  const body = options.body ?? { tag: 'body' };
  let calls = 0;
  const doc = {
    body,
    activeElement: options.active === undefined ? body : options.active,
    querySelector: (selector: string) => (options.overlay && selector.includes(options.overlay) ? {} : null),
  };
  const view = {
    dom: { ownerDocument: doc },
    editable: options.editable ?? true,
    isDestroyed: options.isDestroyed ?? false,
    focus: () => {
      calls += 1;
    },
  } as unknown as EditorView;
  return { view, focused: () => calls };
}

function flushAnimationFrame(run: () => void): void {
  const original = globalThis.requestAnimationFrame;
  const queued: FrameRequestCallback[] = [];
  globalThis.requestAnimationFrame = callback => {
    queued.push(callback);
    return queued.length;
  };
  try {
    run();
    for (const callback of queued) callback(0);
  } finally {
    globalThis.requestAnimationFrame = original;
  }
}

describe('focusTextIfLost', () => {
  it('returns focus to an editable view when focus fell to the document body', () => {
    const { view, focused } = fakeView();
    flushAnimationFrame(() => focusTextIfLost(view));
    assert.equal(focused(), 1);
  });

  it('does not steal focus when another element already has it', () => {
    const textarea = { tag: 'textarea' };
    const { view, focused } = fakeView({ active: textarea });
    flushAnimationFrame(() => focusTextIfLost(view));
    assert.equal(focused(), 0);
  });

  it('keeps hands off the keyboard while a dialog, alertdialog, or new comment box is open', () => {
    for (const overlay of ['[role="dialog"]', '[role="alertdialog"]', '[data-comment-card="new"]']) {
      const { view, focused } = fakeView({ overlay });
      flushAnimationFrame(() => focusTextIfLost(view));
      assert.equal(focused(), 0, `should not steal focus while ${overlay} is open`);
    }
  });

  it('does nothing when the view is destroyed or read-only', () => {
    const destroyed = fakeView({ isDestroyed: true });
    const readonly = fakeView({ editable: false });
    flushAnimationFrame(() => {
      focusTextIfLost(destroyed.view);
      focusTextIfLost(readonly.view);
    });
    assert.equal(destroyed.focused(), 0);
    assert.equal(readonly.focused(), 0);
  });
});
