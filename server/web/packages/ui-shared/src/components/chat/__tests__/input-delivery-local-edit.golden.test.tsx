/** @jest-environment jsdom */
import { act } from 'react';
import type {
  ChatInputDeliveryAction,
  ChatInputDeliveryView,
} from '@canopy/protocol/remote-control/shell';
import { createDomHarness, type DomHarness } from '../../__tests__/domHarness';
import { InputDeliveryList } from '../InputDeliveryList';

/*
 * A delivery row the desktop opened for editing reaches web Remote Control in
 * the Editing state. The browser gives it neither focus nor a draft until its
 * own Edit is pressed (CAN-8779), so text typed for the composer never lands
 * in the desktop's row. This computer's own window keeps following its rows.
 */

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

async function typeAndWait(text: string): Promise<void> {
  const editor = editorElement();
  act(() => {
    Reflect.set(HTMLTextAreaElement.prototype, 'value', text, editor);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    jest.advanceTimersByTime(300);
    await Promise.resolve();
  });
}

describe('a delivery row opened for editing elsewhere (CAN-8779)', () => {
  it('takes neither focus nor a draft from the browser until Edit is pressed there', async () => {
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'editing', revision: 3 })]}
        onAction={onAction}
        requireLocalEdit
      />,
    );
    expect(document.activeElement).not.toBe(editorElement());
    await typeAndWait('Typed for the composer');
    expect(onAction).not.toHaveBeenCalled();

    // Edit pressed in the browser opens the row for it: focus and drafts
    // follow.
    harness.render(
      <InputDeliveryList
        rows={[row({ revision: 4 })]}
        onAction={onAction}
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
        requireLocalEdit
      />,
    );
    expect(document.activeElement).not.toBe(editorElement());
    await typeAndWait('Typed for the composer');
    expect(onAction).not.toHaveBeenCalled();
  });

  it("keeps this computer's own window following its rows into the editor", async () => {
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'editing', revision: 3 })]}
        onAction={onAction}
      />,
    );
    expect(document.activeElement).toBe(editorElement());
    await typeAndWait('Edited on this computer');
    expect(onAction).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'row-1' }),
      'save-draft',
      'Edited on this computer',
    );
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
    'gives a row the desktop opened while an Edit is in flight focus and drafts only once the Edit %s in the browser',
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
          requireLocalEdit
        />,
      );
      act(() => {
        harness.click(harness.byTestId('input-delivery-edit'));
      });
      harness.render(
        <InputDeliveryList
          rows={[row({ state: 'editing', revision: 4 })]}
          onAction={onAction}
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
      expect(document.activeElement === editorElement()).toBe(succeeds);
      await typeAndWait('Typed');
      expect(onAction.mock.calls.length > 0).toBe(succeeds);
    },
  );
  it("leaves focus where the user moved it when an Edit's reply lands after the row opened, on this computer's own list", async () => {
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
  it('keeps focus in an editor the user clicked into when an Edit pressed here is refused (CAN-8845)', async () => {
    let refuse: () => void = () => undefined;
    onAction.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          refuse = (): void => reject(new Error('The message changed.'));
        }),
    );
    harness.render(
      <InputDeliveryList
        rows={[row({ revision: 3 })]}
        onAction={onAction}
        requireLocalEdit
      />,
    );
    act(() => {
      harness.click(harness.byTestId('input-delivery-edit'));
    });
    // The other side opens the row while the Edit is pending; the user
    // clicks into its editor.
    harness.render(
      <InputDeliveryList
        rows={[row({ state: 'editing', revision: 4 })]}
        onAction={onAction}
        requireLocalEdit
      />,
    );
    expect(document.activeElement).not.toBe(editorElement());
    act(() => editorElement().focus());
    await act(async () => {
      refuse();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(editorElement());
  });
});
