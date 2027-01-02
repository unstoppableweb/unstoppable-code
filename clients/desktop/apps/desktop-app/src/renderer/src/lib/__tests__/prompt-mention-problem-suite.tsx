import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { IpcOperationFailure } from '@canopy/desktop-shared/ipc/app-error-rejection';
import {
  buildEditorValueFromMessage,
  serializeEditorValue,
} from '@canopy/ui-rich/editor';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import {
  usePromptMentionProblem,
  type PromptMentionProblemState,
} from '../../components/chat/usePromptMentionProblem';
import * as homeModelPreflight from '../../components/home/homeModelPreflight';
import { dispatchHomeSend } from '../../components/home/homeSend';
import { useHomeComposerStore } from '../../stores/homeComposerStore';
import { expandPromptMentions } from '../promptMentionExpansion';

interface Draft {
  text: string;
  fileReferences: SerializedFileReference[];
}

const PROJECT = 'prompt-mention-project';
const BROKEN = '/prompts/broken.md';
const READABLE = '/prompts/readable.md';
const REMOVE_OR_REPICK =
  "Couldn't load the prompt you mentioned. Remove it or choose it again, then send your message.";
let failure: IpcOperationFailure | undefined;
const readPrompt = jest.fn<
  Promise<{ content: string }>,
  [{ projectId: string; absolutePath: string }]
>();

function draft(before: string, paths: readonly string[], after = ''): Draft {
  let text = before;
  const fileReferences = paths.map((absolutePath) => {
    const displayPath = absolutePath.slice('/prompts/'.length);
    const textStart = text.length;
    text += `${displayPath} `;
    return { displayPath, absolutePath, kind: 'prompt', textStart };
  });
  return { text: text + after, fileReferences };
}

function registerChatCases(): void {
  describe('chat message box', () => {
    let root: Root;
    let container: HTMLDivElement;
    let box: {
      tabId: string;
      problem: PromptMentionProblemState;
      fileReferences: SerializedFileReference[];
      setValue: (value: ReturnType<typeof buildEditorValueFromMessage>) => void;
    };

    function ChatBox({
      tabId,
      initial,
    }: {
      tabId: string;
      initial: Draft;
    }): string | null {
      const [value, setValue] = useState(() =>
        buildEditorValueFromMessage(initial.text, initial.fileReferences),
      );
      const { fileReferences } = serializeEditorValue(value);
      const problem = usePromptMentionProblem(tabId, fileReferences);
      box = { tabId, problem, fileReferences, setValue };
      return problem.message;
    }

    const shown = (): string | null => container.textContent;
    const open = (tabId: string, initial: Draft): void =>
      act(() => root.render(<ChatBox tabId={tabId} initial={initial} />));
    const edit = (next: Draft): void =>
      act(() => {
        const value = buildEditorValueFromMessage(
          next.text,
          next.fileReferences,
        );
        box.problem.noteDraftChange(
          box.tabId,
          () => serializeEditorValue(value).fileReferences,
        );
        box.setValue(value);
      });
    const send = (sent: Draft): Promise<void> =>
      act(async () => {
        await expect(
          expandPromptMentions(PROJECT, sent.text, box.fileReferences).catch(
            box.problem.report,
          ),
        ).rejects.toThrow('unreadable');
      });

    beforeEach(() => {
      container = document.createElement('div');
      root = createRoot(container);
    });
    afterEach(() => act(() => root.unmount()));

    it('names the problem and keeps it while text changes around the unreadable mention', async () => {
      const first = draft('Use ', [BROKEN]);
      open('tab-a', first);
      await send(first);
      expect(shown()).toBe(REMOVE_OR_REPICK);
      edit(draft('Please use ', [BROKEN], 'today'));
      expect(shown()).toBe(REMOVE_OR_REPICK);
    });

    it('stays with its own chat tab', async () => {
      const first = draft('Use ', [BROKEN]);
      open('tab-a', first);
      await send(first);
      open('tab-b', first);
      expect(shown()).toBe('');
      edit(draft('Another chat', []));
      expect(shown()).toBe('');
      open('tab-a', first);
      expect(shown()).toBe('');
      edit(first);
      expect(shown()).toBe(REMOVE_OR_REPICK);
    });
  });
}

function registerHomeCases(): void {
  describe('New task message box', () => {
    const state = (): ReturnType<typeof useHomeComposerStore.getState> =>
      useHomeComposerStore.getState();
    const compose = (initial: Draft): void => {
      state().reset();
      useHomeComposerStore.setState({
        workspaceId: PROJECT,
        branchTarget: { kind: 'worktree', worktreeId: 'wt-1' },
        model: 'sonnet',
      });
      state().setDraft(initial);
    };

    beforeEach(() => {
      jest
        .spyOn(homeModelPreflight, 'preflightHomeModel')
        .mockResolvedValue({ ok: true });
    });
    afterEach(() => state().reset());

    it('names the problem and keeps it while text changes around the unreadable mention', async () => {
      compose(draft('Use ', [BROKEN]));
      await expect(dispatchHomeSend()).resolves.toBe(false);
      expect(state().sendError?.error).toBe(REMOVE_OR_REPICK);
      state().setDraft(draft('Please use ', [BROKEN], 'today'));
      expect(state().sendError?.error).toBe(REMOVE_OR_REPICK);
      expect(state().isSending).toBe(false);
    });
  });
}

export function registerPromptMentionProblemGolden(): void {
  describe('a mentioned prompt that cannot be read (CAN-9912)', () => {
    const api: unknown = Reflect.get(window, 'api');
    const appErrors: unknown = Reflect.get(window, 'appErrors');

    beforeEach(() => {
      failure = undefined;
      readPrompt.mockReset();
      readPrompt.mockImplementation(({ absolutePath }) =>
        absolutePath === READABLE
          ? Promise.resolve({ content: 'Prompt text' })
          : Promise.reject(new Error('unreadable')),
      );
      Object.assign(window, {
        api: { workspaceItems: { readPromptByPath: readPrompt } },
        appErrors: { resolveOperationFailure: (): typeof failure => failure },
      });
    });
    afterEach(() => {
      jest.restoreAllMocks();
      Object.assign(window, { api, appErrors });
    });

    registerChatCases();
    registerHomeCases();
  });
}
