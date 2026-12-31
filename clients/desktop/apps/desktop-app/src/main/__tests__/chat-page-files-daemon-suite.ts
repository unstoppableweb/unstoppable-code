import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type * as DispatchTagScope from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import type * as PageFilesModule from '../../../../core-daemon/src/chat-host-page-files';
import type * as DaemonPortsModule from '../../../../core-daemon/src/chat-host-ports';
import type * as StoredAttachmentsModule from '../../../../core-daemon/src/chat-host-stored-attachments';
import {
  currentPageFiles,
  keepPageFiles,
} from '../../../../core-daemon/src/chat-host-page-files';
import {
  createChatTurnRecordTexts,
  readChatTurnRecords,
} from '../../../../core-daemon/src/chat-host-turn-records';

type DaemonModules = typeof DispatchTagScope &
  typeof PageFilesModule &
  typeof DaemonPortsModule &
  typeof StoredAttachmentsModule;
type GetState = ChatStateV2Repository['getState'];
type ReadMessage = ChatStateV2Repository['readStoredParentMessage'];
type StoredMessage = Awaited<ReturnType<ReadMessage>>;
type State = Awaited<ReturnType<GetState>>;

const SCOPE = { projectId: 'app-advisor', worktreeId: 'entry-1' };
const RECORD = { files: [], capturedAt: 1 };
const PAGE: Parameters<typeof keepPageFiles>[3] = {
  transcriptRevision: 7,
  messages: [
    {
      id: 'user-1',
      role: 'user',
      timestamp: 1,
      attachmentPaths: ['/data/photo.png'],
      blocks: [{ type: 'text', text: 'look' }],
    },
    {
      id: 'answer-1',
      role: 'assistant',
      timestamp: 2,
      blocks: [{ type: 'text', text: 'ok' }],
    },
  ],
};

function repositoryAt(revision: { now: number }): {
  readonly getState: jest.Mock<ReturnType<GetState>, Parameters<GetState>>;
} {
  return {
    getState: jest.fn<ReturnType<GetState>, Parameters<GetState>>(() =>
      Promise.resolve({
        tabsFile: {
          tabs: [
            {
              id: 'chat-1',
              transcript: { transcriptRevision: revision.now },
              turnDiffs: { 'user-1': RECORD },
            },
          ],
        },
      } as unknown as State),
    ),
  };
}

async function loadDaemon(): Promise<DaemonModules> {
  let modules: DaemonModules | undefined;
  await jest.isolateModulesAsync(async () => {
    modules = {
      ...(await import('@canopy/core-runtime/runtime/dispatch-tag-scope')),
      ...(await import('../../../../core-daemon/src/chat-host-page-files')),
      ...(await import('../../../../core-daemon/src/chat-host-ports')),
      ...(await import('../../../../core-daemon/src/chat-host-stored-attachments')),
    };
  });
  if (!modules) throw new Error('core-daemon was not loaded');
  return modules;
}

export function registerChatPageFilesDaemonSuite(): void {
  describe('CAN-9913: the files of a chat page core-daemon just read', () => {
    const asked = new Set(['user-1']);

    it('answers from the page while the transcript has not changed', async () => {
      const revision = { now: 7 };
      const repository = repositoryAt(revision);
      keepPageFiles(repository, SCOPE, 'chat-1', PAGE);
      const files = await currentPageFiles(repository, SCOPE, 'chat-1', asked);
      expect(files?.get('user-1')).toEqual({
        attachmentPaths: ['/data/photo.png'],
        blocks: [],
      });
      expect(files?.has('answer-1')).toBe(false);
      expect(repository.getState).toHaveBeenCalledWith(
        SCOPE,
        { chatIds: [] },
        { initializeIfMissing: false },
      );
      revision.now = 8;
      await expect(
        currentPageFiles(repository, SCOPE, 'chat-1', asked),
      ).resolves.toBeUndefined();
    });

    it('answers nothing for another chat, an unknown message or an old page', async () => {
      const repository = repositoryAt({ now: 7 });
      keepPageFiles(repository, SCOPE, 'chat-1', PAGE);
      await expect(
        currentPageFiles(repository, SCOPE, 'chat-2', asked),
      ).resolves.toBeUndefined();
      await expect(
        currentPageFiles(repository, SCOPE, 'chat-1', new Set(['user-9'])),
      ).resolves.toBeUndefined();
      const clock = jest
        .spyOn(Date, 'now')
        .mockReturnValue(Date.now() + 30_001);
      try {
        await expect(
          currentPageFiles(repository, SCOPE, 'chat-1', asked),
        ).resolves.toBeUndefined();
      } finally {
        clock.mockRestore();
      }
      expect(repository.getState).not.toHaveBeenCalled();
    });

    it('keeps the four newest chats', async () => {
      const repository = repositoryAt({ now: 7 });
      for (const chatId of ['chat-0', 'chat-1', 'chat-2', 'chat-3', 'chat-4'])
        keepPageFiles(repository, SCOPE, chatId, PAGE);
      await expect(
        currentPageFiles(repository, SCOPE, 'chat-0', asked),
      ).resolves.toBeUndefined();
      expect(repository.getState).not.toHaveBeenCalled();
      await expect(
        currentPageFiles(repository, SCOPE, 'chat-1', asked),
      ).resolves.toBeDefined();
    });

    it('names the attached files of a page just read without reading its messages from storage', async () => {
      const daemon = await loadDaemon();
      const dataRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'page-files-')),
      );
      const releasePorts = daemon.installDaemonChatHostPorts({
        dataRoot,
        toolsNamespace: 'canopy',
      });
      try {
        const prompts = Array.from(
          { length: 9 },
          (_, index): NonNullable<StoredMessage> => ({
            id: `prompt-${index}`,
            role: 'user',
            timestamp: index,
            attachmentPaths: [`/data/prompt-${index}.png`],
            blocks: [{ type: 'text', text: 'look' }],
          }),
        );
        const repository = {
          ...repositoryAt({ now: 7 }),
          readStoredParentMessage: jest.fn<
            ReturnType<ReadMessage>,
            Parameters<ReadMessage>
          >((_scope, _chatId, messageId) =>
            Promise.resolve(prompts.find(({ id }) => id === messageId)),
          ),
          readTranscriptTail: jest.fn(() =>
            Promise.resolve({ value: undefined, messages: [] }),
          ),
        };
        const { handlers } = daemon.createDaemonChatStoredAttachmentsModule({
          getRepository: () => repository as unknown as ChatStateV2Repository,
          dataRoot,
        });
        daemon.keepPageFiles(repository, SCOPE, 'chat-1', {
          transcriptRevision: 7,
          messages: prompts,
        });
        const all = prompts.map(({ id }) => id);
        for (const messageIds of [all.slice(0, 1), all]) {
          const answer = await handlers.queries[
            'core.chat.storedAttachments.get'
          ](
            {
              scope: {
                workspaceId: SCOPE.projectId,
                worktreeId: SCOPE.worktreeId,
                chatId: 'chat-1',
              },
              messageIds,
            },
            {
              caller: {
                principalId: 'local-desktop-user',
                clientInstanceId: 'electron-main:chat-reads',
                interfaceKind: 'desktop',
                authorityId: 'local-desktop',
                grants: ['core.chat.read', 'core.chat.host'],
                dispatchTagPrincipal: daemon.DESKTOP_DISPATCH_TAG_PRINCIPAL,
              },
              requestId: 'page-files',
              metadata: {},
              signal: new AbortController().signal,
            },
          );
          expect(answer).toMatchObject({
            messages: messageIds.map((messageId) => ({
              messageId,
              attachments: [{ name: `${messageId}.png` }],
            })),
            unknownMessageIds: [],
          });
        }
        expect(repository.readStoredParentMessage).not.toHaveBeenCalled();
        expect(repository.readTranscriptTail).not.toHaveBeenCalled();
      } finally {
        releasePorts();
        await rm(dataRoot, { recursive: true, force: true });
      }
    }, 60_000);

    it('reads changed files without selecting the chat, so no message is read', async () => {
      const repository = repositoryAt({ now: 7 });
      const answer = await readChatTurnRecords(
        {
          scope: {
            workspaceId: SCOPE.projectId,
            worktreeId: SCOPE.worktreeId,
            chatId: 'chat-1',
          },
          offset: 0,
          limit: 65_536,
          turnRecords: { messageIds: ['user-1'] },
        },
        { grants: ['core.chat.host'] },
        () => Promise.resolve({ repository, scope: SCOPE }),
        createChatTurnRecordTexts(),
      );
      expect(JSON.parse(answer.text)).toEqual({ 'user-1': RECORD });
      expect(repository.getState).toHaveBeenCalledWith(
        SCOPE,
        { chatIds: [] },
        { initializeIfMissing: false },
      );
    });
  });
}
