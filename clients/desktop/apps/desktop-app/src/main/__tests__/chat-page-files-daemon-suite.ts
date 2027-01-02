import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  currentPageFiles,
  keepPageFiles,
} from '../../../../core-daemon/src/chat-host-page-files';
import {
  createChatTurnRecordTexts,
  readChatTurnRecords,
} from '../../../../core-daemon/src/chat-host-turn-records';

type GetState = ChatStateV2Repository['getState'];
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
