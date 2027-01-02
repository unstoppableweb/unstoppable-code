import {
  CHAT,
  REPO,
  WINDOW,
  daemonChatHooks,
  posix,
  withDaemonChats,
  type DaemonChats,
} from './daemon-chat-harness';

const RUN_AT = '2099-01-01T09:00:00.000Z';

const reload = (
  { runtime }: DaemonChats,
  caller = { ...WINDOW, grants: ['core.chat.read' as const] },
): ReturnType<DaemonChats['runtime']['queryChatStateForLegacyIpc']> =>
  runtime.queryChatStateForLegacyIpc(
    { scope: { workspaceId: REPO.projectId, worktreeId: REPO.worktreeId } },
    { caller },
  );

export function registerDaemonChatDraftCopilotRouteSuite(): void {
  posix('the staged time of a scheduled message on core-daemon', () => {
    daemonChatHooks();
    it('keeps a staged send time for this window alone, and never brings it back once its message is scheduled', async () => {
      await withDaemonChats(async (chats) => {
        const { dispatch, loseAnswers, seed, tab } = chats;
        await seed();
        const stage = (): ReturnType<DaemonChats['dispatch']> =>
          dispatch(REPO, 'stage', {
            type: 'chat.set_scheduled_send_draft',
            chatId: CHAT,
            draft: { runAt: RUN_AT },
          });
        loseAnswers(1);
        await expect(stage()).rejects.toThrow();
        const { legacyResult, canonicalResult } = await reload(chats);
        expect(legacyResult.tabsFile.tabs[0]?.scheduledSendDraft).toEqual({
          runAt: RUN_AT,
        });
        expect(JSON.stringify(canonicalResult)).not.toContain(RUN_AT);
        await dispatch(REPO, 'scheduled', {
          type: 'chat.set_scheduled_send_draft',
          chatId: CHAT,
          draft: null,
          clearPendingRevertAttachment: true,
        });
        await expect(stage()).resolves.toMatchObject({
          outcome: 'already_applied',
        });
        expect(await tab()).not.toHaveProperty('scheduledSendDraft');
        expect((await tab())?.messages).toEqual([]);
      });
    });
  });
}
