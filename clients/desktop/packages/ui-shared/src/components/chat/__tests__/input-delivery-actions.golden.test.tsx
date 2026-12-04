/** @jest-environment jsdom */
import { act } from 'react';
import type {
  ChatInputDeliveryAction,
  ChatInputDeliveryView,
} from '@canopy/protocol/remote-control/shell';
import { createDomHarness, type DomHarness } from '../../__tests__/domHarness';
import { InputDeliveryList } from '../InputDeliveryList';
import { REPLAY_BLOCK_CLASS } from '../../../lib/replay-privacy';

/*
 * A delivery row offers only the actions its surface may take (CAN-8532).
 * The web view and this computer's own window pass no filter and keep every
 * action; a paired computer's chat passes the ones that computer accepts
 * from another, and Queue, Cancel and Dismiss stay there.
 */

const PAIRED: ReadonlySet<ChatInputDeliveryAction> = new Set([
  'resend',
  'resend-original',
  'edit',
  'save-draft',
  'save',
  'close-editor',
]);

function row(fields: Partial<ChatInputDeliveryView>): ChatInputDeliveryView {
  return {
    id: 'row-1',
    revision: 2,
    state: 'cancelled',
    text: 'Original message',
    attachmentCount: 0,
    canWithdraw: false,
    ...fields,
  };
}

let harness: DomHarness;
let onAction: jest.Mock<
  Promise<void>,
  [ChatInputDeliveryView, ChatInputDeliveryAction, string?]
>;

beforeEach(() => {
  jest.useFakeTimers();
  harness = createDomHarness();
  onAction = jest.fn<
    Promise<void>,
    [ChatInputDeliveryView, ChatInputDeliveryAction, string?]
  >(() => Promise.resolve());
});

afterEach(() => {
  harness.cleanup();
  jest.useRealTimers();
});

function editorElement(): HTMLTextAreaElement {
  const editor = harness.byTestId('input-delivery-editor');
  if (!(editor instanceof HTMLTextAreaElement))
    throw new Error('The delivery editor is not a text area');
  return editor;
}

function shown(): string[] {
  return [
    'input-delivery-resend',
    'input-delivery-queue',
    'input-delivery-edit',
    'input-delivery-cancel',
    'input-delivery-dismiss',
  ].filter((id) => harness.queryTestId(id) !== null);
}

describe('delivery row actions by surface (CAN-8532)', () => {
  it('keeps every action when no filter is passed, as the web view and this computer do', () => {
    harness.render(<InputDeliveryList rows={[row({})]} onAction={onAction} />);
    expect(shown()).toEqual([
      'input-delivery-resend',
      'input-delivery-queue',
      'input-delivery-edit',
      'input-delivery-dismiss',
    ]);
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'pending', canWithdraw: true })]}
        onAction={onAction}
      />,
    );
    expect(shown()).toEqual([
      'input-delivery-queue',
      'input-delivery-edit',
      'input-delivery-cancel',
    ]);
  });

  it("offers a paired computer's chat only the actions that computer accepts", () => {
    harness.render(
      <InputDeliveryList
        rows={[row({})]}
        onAction={onAction}
        actions={PAIRED}
      />,
    );
    expect(shown()).toEqual(['input-delivery-resend', 'input-delivery-edit']);
    harness.click(harness.byTestId('input-delivery-resend'));
    expect(onAction).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'row-1' }),
      'resend',
      undefined,
    );
  });

  it("holds a row on its way to the provider: a paired computer's chat offers neither Edit nor Cancel", () => {
    // That computer withdraws a pending row only for itself, so a paired
    // chat's rows never report a withdrawable attempt.
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'pending', canWithdraw: false })]}
        onAction={onAction}
        actions={PAIRED}
      />,
    );
    expect(shown()).toEqual([]);
  });

  it("edits on a paired computer's chat with Save, Close and the draft autosave, never Queue", async () => {
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'editing', editResubmits: true })]}
        onAction={onAction}
        actions={PAIRED}
      />,
    );
    harness.button('Cancel edits and resend original');
    harness.button('Close');
    harness.button('Save and resend');
    const editor = editorElement();
    act(() => {
      Reflect.set(
        HTMLTextAreaElement.prototype,
        'value',
        'Edited there',
        editor,
      );
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      jest.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(onAction).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'row-1' }),
      'save-draft',
      'Edited there',
    );
  });

  it('drops the draft autosave when the surface may not save drafts', async () => {
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'editing' })]}
        onAction={onAction}
        actions={new Set<ChatInputDeliveryAction>(['save'])}
      />,
    );
    expect(harness.queryTestId('input-delivery-queue')).toBeNull();
    expect(() => harness.button('Close')).toThrow();
    const editor = editorElement();
    act(() => {
      Reflect.set(HTMLTextAreaElement.prototype, 'value', 'Edited', editor);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      jest.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(onAction).not.toHaveBeenCalled();
  });
  it("offers no action on a paired computer's row that computer changes only itself", () => {
    harness.render(
      <InputDeliveryList
        rows={[row({ hostOnly: true })]}
        onAction={onAction}
        actions={(shownRow) =>
          shownRow.hostOnly === true ? new Set() : PAIRED
        }
      />,
    );
    expect(shown()).toEqual([]);
    harness.render(
      <InputDeliveryList
        rows={[row({})]}
        onAction={onAction}
        actions={(shownRow) =>
          shownRow.hostOnly === true ? new Set() : PAIRED
        }
      />,
    );
    expect(shown()).toEqual(['input-delivery-resend', 'input-delivery-edit']);
  });

  it('gives a row opened for editing elsewhere neither focus nor a draft until Edit is pressed here', async () => {
    const typeAndWait = async (text: string): Promise<void> => {
      const editor = editorElement();
      act(() => {
        Reflect.set(HTMLTextAreaElement.prototype, 'value', text, editor);
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        jest.advanceTimersByTime(300);
        await Promise.resolve();
      });
    };
    // That computer opened its editor: nothing here took focus, and typing
    // into it sends no draft there.
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'editing', revision: 3 })]}
        onAction={onAction}
        actions={PAIRED}
        requireLocalEdit
      />,
    );
    expect(document.activeElement).not.toBe(editorElement());
    await typeAndWait('Typed for the composer');
    expect(onAction).not.toHaveBeenCalled();
    // Pressing Edit here opens it for this window: focus and drafts follow.
    harness.render(
      <InputDeliveryList
        rows={[row({ revision: 4 })]}
        onAction={onAction}
        actions={PAIRED}
        requireLocalEdit
      />,
    );
    await act(async () => {
      harness.click(harness.byTestId('input-delivery-edit'));
      await Promise.resolve();
    });
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'editing', revision: 5 })]}
        onAction={onAction}
        actions={PAIRED}
        requireLocalEdit
      />,
    );
    expect(document.activeElement).toBe(editorElement());
    await typeAndWait('Edited here');
    expect(onAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'row-1' }),
      'save-draft',
      'Edited here',
    );
  });
  it('gives nothing to a refused Edit: a later edit opened elsewhere still takes no focus or draft', async () => {
    onAction.mockRejectedValueOnce(new Error('The message changed.'));
    harness.render(
      <InputDeliveryList
        rows={[row({ revision: 3 })]}
        onAction={onAction}
        actions={PAIRED}
        requireLocalEdit
      />,
    );
    await act(async () => {
      harness.click(harness.byTestId('input-delivery-edit'));
      await Promise.resolve();
    });
    onAction.mockClear();
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'editing', revision: 4 })]}
        onAction={onAction}
        actions={PAIRED}
        requireLocalEdit
      />,
    );
    const editor = editorElement();
    expect(document.activeElement).not.toBe(editor);
    act(() => {
      Reflect.set(HTMLTextAreaElement.prototype, 'value', 'Typed', editor);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      jest.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(onAction).not.toHaveBeenCalled();
  });

  it("shows a row opened elsewhere that this surface can't save as read-only text", () => {
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'editing', hostOnly: true })]}
        onAction={onAction}
        actions={(shownRow) =>
          shownRow.hostOnly === true ? new Set() : PAIRED
        }
        requireLocalEdit
      />,
    );
    expect(editorElement().readOnly).toBe(true);
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'editing' })]}
        onAction={onAction}
        actions={PAIRED}
        requireLocalEdit
      />,
    );
    expect(editorElement().readOnly).toBe(false);
  });
  it.each([
    ['an update that leaves it closed', true],
    ['no update for five seconds', false],
  ])(
    'gives nothing to an Edit whose row stayed closed, with %s: a later edit opened elsewhere takes no focus or draft',
    async (_label, update) => {
      harness.render(
        <InputDeliveryList
          rows={[row({ revision: 3 })]}
          onAction={onAction}
          actions={PAIRED}
          requireLocalEdit
        />,
      );
      await act(async () => {
        harness.click(harness.byTestId('input-delivery-edit'));
        await Promise.resolve();
      });
      if (update)
        harness.render(
          <InputDeliveryList
            rows={[row({ revision: 4 })]}
            onAction={onAction}
            actions={PAIRED}
            requireLocalEdit
          />,
        );
      else
        await act(async () => {
          jest.advanceTimersByTime(5_000);
          await Promise.resolve();
        });
      onAction.mockClear();
      harness.render(
        <InputDeliveryList
          rows={[row({ state: 'editing', revision: 5 })]}
          onAction={onAction}
          actions={PAIRED}
          requireLocalEdit
        />,
      );
      const editor = editorElement();
      expect(document.activeElement).not.toBe(editor);
      act(() => {
        Reflect.set(HTMLTextAreaElement.prototype, 'value', 'Typed', editor);
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        jest.advanceTimersByTime(300);
        await Promise.resolve();
      });
      expect(onAction).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['fails', false],
    ['succeeds', true],
  ])(
    'gives a row opened elsewhere while an Edit is in flight focus and drafts only once the Edit %s here',
    async (_label, succeeds) => {
      let settle: (ok: boolean) => void = () => undefined;
      onAction.mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            settle = (ok): void =>
              ok ? resolve() : reject(new Error('The message changed.'));
          }),
      );
      harness.render(
        <InputDeliveryList
          rows={[row({ revision: 3 })]}
          onAction={onAction}
          actions={PAIRED}
          requireLocalEdit
        />,
      );
      act(() => {
        harness.click(harness.byTestId('input-delivery-edit'));
      });
      // That computer opens the row before this Edit answers.
      harness.render(
        <InputDeliveryList
          rows={[row({ state: 'editing', revision: 4 })]}
          onAction={onAction}
          actions={PAIRED}
          requireLocalEdit
        />,
      );
      expect(document.activeElement).not.toBe(editorElement());
      await act(async () => {
        settle(succeeds);
        await Promise.resolve();
        await Promise.resolve();
      });
      onAction.mockClear();
      const editor = editorElement();
      expect(document.activeElement === editor).toBe(succeeds);
      act(() => {
        Reflect.set(HTMLTextAreaElement.prototype, 'value', 'Typed', editor);
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        jest.advanceTimersByTime(300);
        await Promise.resolve();
      });
      expect(onAction.mock.calls.length > 0).toBe(succeeds);
    },
  );
  it("leaves focus where the user moved it when an Edit's reply lands after the row opened, on a list that follows its rows", async () => {
    let settle: () => void = () => undefined;
    onAction.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    const composer = document.createElement('input');
    document.body.appendChild(composer);
    try {
      harness.render(
        <InputDeliveryList rows={[row({ revision: 3 })]} onAction={onAction} />,
      );
      act(() => {
        harness.click(harness.byTestId('input-delivery-edit'));
      });
      harness.render(
        <InputDeliveryList
          rows={[row({ state: 'editing', revision: 4 })]}
          onAction={onAction}
        />,
      );
      act(() => composer.focus());
      await act(async () => {
        settle();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(composer);
      expect(onAction.mock.calls.map((call) => call[1])).toEqual(['edit']);
    } finally {
      composer.remove();
    }
  });
  it('keeps focus in a row another Edit opened when an Edit pressed here is refused, on a list that follows its rows', async () => {
    let refuse: () => void = () => undefined;
    onAction.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          refuse = (): void => reject(new Error('The message changed.'));
        }),
    );
    harness.render(
      <InputDeliveryList rows={[row({ revision: 3 })]} onAction={onAction} />,
    );
    act(() => {
      harness.click(harness.byTestId('input-delivery-edit'));
    });
    // Another Edit is accepted first and opens the row, which takes focus.
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'editing', revision: 4 })]}
        onAction={onAction}
      />,
    );
    expect(document.activeElement).toBe(editorElement());
    await act(async () => {
      refuse();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(editorElement());
  });
  it('takes no typing while a Save is in flight, so nothing typed after the press is lost', async () => {
    let finish: () => void = () => undefined;
    onAction.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'editing', revision: 3 })]}
        onAction={onAction}
      />,
    );
    expect(editorElement().readOnly).toBe(false);
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    act(() => {
      save?.click();
    });
    expect(onAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'row-1' }),
      'save',
      'Original message',
    );
    expect(editorElement().readOnly).toBe(true);
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    expect(editorElement().readOnly).toBe(false);
  });
  it("keeps a refusal's text out of session replay, on the row and once the row is gone", async () => {
    const PATH = '/Users/there/private/screenshot.png';
    onAction.mockRejectedValueOnce(new Error(`${PATH} is missing.`));
    harness.render(
      <InputDeliveryList rows={[row({ revision: 3 })]} onAction={onAction} />,
    );
    const resend = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Resend',
    );
    await act(async () => {
      resend?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    // The elements whose own text shows it.
    const shownWith = (text: string): HTMLElement[] => {
      const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
      );
      const found: HTMLElement[] = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode())
        if (node.textContent?.includes(text) && node.parentElement)
          found.push(node.parentElement);
      return found;
    };
    expect(shownWith(PATH).length).toBeGreaterThan(0);
    for (const element of shownWith(PATH))
      expect(element.closest(`.${REPLAY_BLOCK_CLASS}`)).not.toBeNull();
    harness.render(<InputDeliveryList rows={[]} onAction={onAction} />);
    expect(harness.byTestId('message-edit-notice').textContent).toContain(PATH);
    expect(shownWith(PATH).length).toBeGreaterThan(0);
    for (const element of shownWith(PATH))
      expect(element.closest(`.${REPLAY_BLOCK_CLASS}`)).not.toBeNull();
  });
  it("keeps a row's stored reason out of session replay while the row is open for editing", () => {
    const PATH = '/Users/there/private/screenshot.png';
    harness.render(
      <InputDeliveryList
        rows={[
          row({
            state: 'editing',
            revision: 3,
            reason: `${PATH} could not be read.`,
          }),
        ]}
        onAction={onAction}
      />,
    );
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
    );
    const shown: HTMLElement[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode())
      if (node.textContent?.includes(PATH) && node.parentElement)
        shown.push(node.parentElement);
    expect(shown.length).toBeGreaterThan(0);
    for (const element of shown)
      expect(element.closest(`.${REPLAY_BLOCK_CLASS}`)).not.toBeNull();
  });
});
