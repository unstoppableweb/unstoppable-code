/** @jest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Transforms } from 'slate';
import { SlateEditor } from '../SlateEditor';
import {
  buildEditorValueFromMessage,
  createChatEditor,
  serializeEditorValue,
} from '../slate-utils';
import {
  commitPendingInsertion,
  setPendingInsertion,
} from '../pending-insertion';
import type { ChatEditor } from '../../types';

/*
 * A dictation take's words show at the caret while it records, in their own
 * style and outside the draft, and land in the draft only when the take is
 * kept, with a space against a word on either side.
 */

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
if (typeof globalThis.structuredClone !== 'function') {
  Reflect.set(globalThis, 'structuredClone', (value: unknown): unknown => {
    const copy: unknown = JSON.parse(JSON.stringify(value));
    return copy;
  });
}

interface Mounted {
  readonly editor: ChatEditor;
  readonly host: HTMLDivElement;
  readonly root: Root;
}

function mount(text: string): Mounted {
  const editor = createChatEditor();
  const value = buildEditorValueFromMessage(text, []);
  editor.children = value;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(
      <SlateEditor
        editor={editor}
        value={value}
        placeholder="Start talking…"
        onChange={(): void => undefined}
      />,
    );
  });
  return { editor, host, root };
}

function pending(host: HTMLElement): HTMLElement | null {
  return host.querySelector('[data-testid="composer-pending-insertion"]');
}

/** The text a person sees, without Slate's zero-width placeholders. */
function visibleText(host: HTMLElement): string {
  return (host.textContent ?? '').replace(/﻿/g, '');
}

describe('pending text at the caret (dictation)', () => {
  it('shows the words at the caret outside the draft, then keeps them with spacing', () => {
    const { editor, host, root } = mount('This is a sentence');
    act(() => {
      Transforms.select(editor, { path: [0, 0], offset: 'This is'.length });
    });
    act(() => setPendingInsertion(editor, 'Testing 1, 2, 3.'));
    expect(pending(host)?.getAttribute('contenteditable')).toBe('false');
    expect(visibleText(host)).toBe('This is Testing 1, 2, 3. a sentence');
    expect(serializeEditorValue(editor.children).text).toBe(
      'This is a sentence',
    );

    act(() => commitPendingInsertion(editor, 'Testing 1, 2, 3.'));
    expect(serializeEditorValue(editor.children).text).toBe(
      'This is Testing 1, 2, 3. a sentence',
    );
    expect(pending(host)).toBeNull();
    act(() => root.unmount());
  });

  it('keeps the words on the first line of an empty draft, and clears them', () => {
    const { editor, host, root } = mount('');
    act(() => setPendingInsertion(editor, 'hello'));
    // The placeholder gives way to the words; the editable keeps its name.
    expect(
      host.querySelector('[data-slate-editor]')?.getAttribute('aria-label'),
    ).toBe('Start talking…');
    const words = pending(host);
    const lineBreak = host.querySelector('br');
    expect(words?.textContent).toBe('hello');
    expect(lineBreak).not.toBeNull();
    // Before Slate's line break, so the words stay on the first line.
    expect(
      words && lineBreak
        ? words.compareDocumentPosition(lineBreak) &
            Node.DOCUMENT_POSITION_FOLLOWING
        : 0,
    ).toBeTruthy();
    act(() => setPendingInsertion(editor, ''));
    expect(pending(host)).toBeNull();
    expect(serializeEditorValue(editor.children).text).toBe('');
    act(() => root.unmount());
  });

  it('lands at the end of a draft the person never focused', () => {
    const { editor, host, root } = mount('Fix the bug');
    act(() => setPendingInsertion(editor, 'in upload'));
    expect(visibleText(host)).toBe('Fix the bug in upload');
    act(() => commitPendingInsertion(editor, 'in upload'));
    expect(serializeEditorValue(editor.children).text).toBe(
      'Fix the bug in upload',
    );
    act(() => root.unmount());
  });
});
