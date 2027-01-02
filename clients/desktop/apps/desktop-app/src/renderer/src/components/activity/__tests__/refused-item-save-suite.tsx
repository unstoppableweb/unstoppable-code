import { act, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  WorkspaceAttachmentItem,
  WorkspaceNoteItem,
} from '@canopy/desktop-shared/types';
import { classifyError } from '@canopy/protocol/app-errors';
import {
  ActivityCardActionContext,
  ActivityCardLayoutContext,
} from '@canopy/ui-shared/components';
import { ActivitySectionChromeContext } from '@/components/shared/panel-section';
import { ActionFailureBanner } from '@/components/shared/ActionFailureBanner';
import { useActionFailureStore } from '@/stores/actionFailureStore';
import { useWorkspaceItemsStore } from '@/stores/workspaceItemsStore';
import { AttachmentsSection } from '../AttachmentsSection';
import { WorkspaceMarkdownItemsSection } from '../WorkspaceMarkdownItemsSection';

const AT = '2026-12-30T09:00:00.000Z';
const PLAN: WorkspaceNoteItem = {
  id: 'plan',
  revision: 7,
  title: 'Plan',
  absolutePath: '/example/plan.md',
  createdAt: AT,
  updatedAt: AT,
};
const REFUSAL = "Couldn't change this because it belongs to another project.";
const REFUSED = classifyError(new Error(REFUSAL), 'input.not_accepted', {
  copy: { title: REFUSAL, description: 'Change it there.' },
});

async function run(step: () => void): Promise<void> {
  await act(async () => {
    step();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function find<Found extends HTMLElement>(
  selector: string,
  kind: new () => Found,
  text?: string,
): Found {
  for (const element of document.querySelectorAll(selector))
    if (
      element instanceof kind &&
      (text === undefined || element.textContent === text)
    )
      return element;
  throw new Error(`${selector} ${text ?? ''} is not on the page`);
}

function Items({ kind }: { readonly kind: 'note' | 'prompt' }): JSX.Element {
  return (
    <WorkspaceMarkdownItemsSection
      projectId={`shown-${kind}`}
      worktreeId="home"
      kind={kind}
      title="Items"
      icon={<span />}
      noun={kind}
      mentionRepoName="Items"
      testIdPrefix="items"
    />
  );
}

function Card({ kind }: { readonly kind: 'note' | 'prompt' }): JSX.Element {
  return (
    <ActivityCardLayoutContext.Provider value>
      <ActivityCardActionContext.Provider value={{ runOnMount: false }}>
        <ActivitySectionChromeContext.Provider value="body-only">
          <Items kind={kind} />
          <ActionFailureBanner place={`activity:shown-${kind}/home`} />
        </ActivitySectionChromeContext.Provider>
      </ActivityCardActionContext.Provider>
    </ActivityCardLayoutContext.Provider>
  );
}

export function registerRefusedItemSaveSuite(): void {
  it.each<'note' | 'prompt'>(['note', 'prompt'])(
    'keeps the typed text and the reason when a %s is refused and the last one is gone',
    async (kind) => {
      const api = Object.getOwnPropertyDescriptor(window, 'api');
      let stored = [PLAN];
      const list = (): Promise<WorkspaceNoteItem[]> => Promise.resolve(stored);
      const read = (): Promise<unknown> =>
        Promise.resolve({
          meta: { ...PLAN, revision: 8 },
          content: 'As it was',
        });
      const save = jest.fn<Promise<never>, [unknown]>(() => {
        stored = [];
        return Promise.reject(REFUSED);
      });
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: {
          workspaceItems: {
            listNotes: list,
            listPrompts: list,
            readNote: read,
            readPrompt: read,
            saveNote: save,
            savePrompt: save,
          },
        },
      });
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await run(() => root.render(<Card kind={kind} />));
        await run(() =>
          find('[data-testid="items-item"] button', HTMLButtonElement).click(),
        );
        await run(() => find('button', HTMLButtonElement, 'Edit').click());
        const editor = find('textarea', HTMLTextAreaElement);
        expect(editor.value).toBe('As it was');
        await run(() => {
          Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype,
            'value',
          )?.set?.call(editor, 'What I typed');
          editor.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await run(() =>
          find('button[type="submit"]', HTMLButtonElement).click(),
        );

        expect(save).toHaveBeenCalledWith(
          expect.objectContaining({
            content: 'What I typed',
            expectedRevision: 8,
          }),
        );
        expect({
          text: find('textarea', HTMLTextAreaElement).value,
          reason: document.body.textContent?.includes(REFUSAL),
        }).toEqual({ text: 'What I typed', reason: true });
      } finally {
        await run(() => root.unmount());
        useWorkspaceItemsStore.setState({ notes: {}, prompts: {} });
        container.remove();
        if (api) Object.defineProperty(window, 'api', api);
        else Reflect.deleteProperty(window, 'api');
      }
    },
  );

  it.each<['note' | 'prompt', string, Error | undefined, string[]]>([
    ['note', 'no message', undefined, []],
    ['prompt', 'no message', undefined, []],
    ['note', 'the reason', REFUSED, [REFUSAL, 'Change it there.']],
    [
      'note',
      'no text of another error',
      new Error('EACCES: /example/plan.md'),
      ["Couldn't delete the note.", 'Try again.'],
    ],
  ])(
    'asks to delete the %s that the list showed, and then shows %s',
    async (kind, _what, failure, sentences) => {
      const api = Object.getOwnPropertyDescriptor(window, 'api');
      const list = (): Promise<WorkspaceNoteItem[]> => Promise.resolve([PLAN]);
      const remove = jest.fn<Promise<void>, [unknown]>(() =>
        failure ? Promise.reject(failure) : Promise.resolve(),
      );
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: {
          workspaceItems: {
            listNotes: list,
            listPrompts: list,
            [kind === 'note' ? 'deleteNote' : 'deletePrompt']: remove,
          },
        },
      });
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await run(() => root.render(<Card kind={kind} />));
        await run(() => {
          find(
            '[data-testid="items-item"] button',
            HTMLButtonElement,
          ).dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }),
          );
        });
        await run(() =>
          find('[role="menuitem"]', HTMLElement, `Delete ${kind}`).click(),
        );
        await run(() => find('button', HTMLButtonElement, 'Delete').click());
        expect(remove).toHaveBeenCalledWith(
          expect.objectContaining({
            projectId: `shown-${kind}`,
            [`${kind}Id`]: 'plan',
            expectedRevision: 7,
          }),
        );
        const message = '[data-testid="action-failure"]';
        const shown = document.querySelector(message)?.textContent ?? '';
        expect(shown === '').toBe(sentences.length === 0);
        for (const sentence of sentences) expect(shown).toContain(sentence);
        expect(document.body.textContent).not.toContain('EACCES');
      } finally {
        await run(() => root.unmount());
        useActionFailureStore.setState({ failures: {} });
        useWorkspaceItemsStore.setState({ notes: {}, prompts: {} });
        container.remove();
        if (api) Object.defineProperty(window, 'api', api);
        else Reflect.deleteProperty(window, 'api');
      }
    },
  );

  it.each<'note' | 'prompt'>(['note', 'prompt'])(
    'closes the question before a delete when the list has another text of the %s',
    async (kind) => {
      const api = Object.getOwnPropertyDescriptor(window, 'api');
      let shown = PLAN;
      const list = (): Promise<WorkspaceNoteItem[]> => Promise.resolve([shown]);
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: { workspaceItems: { listNotes: list, listPrompts: list } },
      });
      const asked = (): boolean =>
        [...document.querySelectorAll('button')].some(
          (button) => button.textContent === 'Delete?',
        );
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await run(() => root.render(<Items kind={kind} />));
        await run(() =>
          find(`[aria-label="Delete ${kind}"]`, HTMLButtonElement).click(),
        );
        expect(asked()).toBe(true);
        shown = { ...PLAN, revision: 9 };
        await run(() => {
          const { loadNotes, loadPrompts } = useWorkspaceItemsStore.getState();
          void (kind === 'note' ? loadNotes : loadPrompts)(`shown-${kind}`);
        });
        expect(asked()).toBe(false);
      } finally {
        await run(() => root.unmount());
        useWorkspaceItemsStore.setState({ notes: {}, prompts: {} });
        container.remove();
        if (api) Object.defineProperty(window, 'api', api);
        else Reflect.deleteProperty(window, 'api');
      }
    },
  );

  it('deletes a file with the path that the list showed', async () => {
    const api = Object.getOwnPropertyDescriptor(window, 'api');
    const shown: WorkspaceAttachmentItem = {
      filename: 'plan.pdf',
      absolutePath: '/example/shown/plan.pdf',
      sizeBytes: 1,
      createdAt: AT,
    };
    const remove = jest.fn<Promise<void>, [unknown]>(() => Promise.resolve());
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        workspaceItems: {
          listAttachments: (): Promise<WorkspaceAttachmentItem[]> =>
            Promise.resolve([shown]),
          deleteAttachment: remove,
        },
      },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await run(() =>
        root.render(
          <AttachmentsSection projectId="shown-file" worktreeId="home" />,
        ),
      );
      await run(() =>
        find(
          '[data-testid="workspace-attachments-delete"]',
          HTMLButtonElement,
        ).click(),
      );
      await run(() =>
        find(
          '[data-testid="workspace-attachments-delete-confirm"]',
          HTMLButtonElement,
        ).click(),
      );
      expect(remove).toHaveBeenCalledWith({
        projectId: 'shown-file',
        worktreeId: 'home',
        filename: 'plan.pdf',
        shownPath: '/example/shown/plan.pdf',
      });
    } finally {
      await run(() => root.unmount());
      useWorkspaceItemsStore.setState({ attachments: {} });
      container.remove();
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
    }
  });
}
