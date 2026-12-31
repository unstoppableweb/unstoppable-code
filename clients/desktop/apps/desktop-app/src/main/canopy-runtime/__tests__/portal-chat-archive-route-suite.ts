import { rm } from 'node:fs/promises';
import { CoreChatLifecycleResultSchema } from '@canopy/protocol/canopy-core';
import {
  getChatStateCommandPort,
  setChatStateCommandPort,
} from '../../ipc/chat-state';
import * as workspaceRegistry from '../../lib/workspace-registry';
import * as daemonPipelineOwner from '../../pipelines/daemon-pipeline-owner';
import { dispatchHostedChatCommandOnDesktop } from '../../remote-control/host/hosted-chat-desktop';
import { createDesktopRuntime } from '../desktop-runtime';
import { setDesktopCanopyRuntime } from '../desktop-runtime-access';
import { answerPairedCreateOwnerRequest } from '../paired-create-owner-responder';
import {
  dataRootWith,
  projectFiles,
  startDaemonChatHost,
  type DaemonChatHost,
} from './daemon-chat-host-fixture';

const AT = '2026-12-21T00:00:00.000Z';
const SCOPE = {
  projectId: 'repo-9910-portal',
  worktreeId: '00000000-0000-4000-8000-000000000305',
};

export function registerPortalChatArchiveRouteSuite(): void {
  describe('a Portal agent archives a chat on core-daemon (CAN-9910, row 305)', () => {
    it('archives the chat once for a command sent twice, and never once its pairing ends', async () => {
      const dataRoot = await dataRootWith(
        projectFiles(SCOPE.projectId, SCOPE.worktreeId),
      );
      let onQuestion = (): void => undefined;
      const start = (): Promise<DaemonChatHost> =>
        startDaemonChatHost(dataRoot, async () => {
          const { createDaemonPairedCreateHooks } =
            await import('../../../../../core-daemon/src/chat-host-paired-create');
          return {
            archive: {
              prepareClose: (): Promise<Map<string, unknown>> =>
                Promise.resolve(new Map<string, unknown>()),
              revokeClosedChatSecrets: (): Promise<void> => Promise.resolve(),
            },
            pairedCreateHooks: createDaemonPairedCreateHooks({
              owner: {
                ownerSubscribed: () => true,
                broker: {
                  servesOwner: () => true,
                  raiseOwner: ({ request }: { request: never }) => {
                    onQuestion();
                    return answerPairedCreateOwnerRequest({ request });
                  },
                },
              } as never,
            }),
          };
        });
      let daemon = await start();
      const unused = (): Promise<never> =>
        Promise.reject(new Error('Not part of this suite.'));
      jest
        .spyOn(daemonPipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
        .mockResolvedValue();
      jest.spyOn(workspaceRegistry, 'isCoworkWorkspace').mockReturnValue(false);
      const runtime = createDesktopRuntime({
        chatStateReadRoute: {
          route: () => 'daemon',
          daemon: {
            snapshot: unused,
            list: unused,
            transcriptPage: unused,
            transcriptBlocksPage: unused,
          },
        },
        chatLifecycleRoute: {
          route: () => 'daemon',
          platform: () => 'linux',
          workspaceType: () => 'single-repo',
          daemon: {
            write: async ({ operation, params }, attempt) => {
              attempt.markReached();
              attempt.markDispatched();
              return CoreChatLifecycleResultSchema.parse(
                await daemon.call(operation, params),
              );
            },
          },
        },
      });
      const port = runtime.daemonChatStatePort;
      if (!port) throw new Error('Expected the daemon chat state port');
      const previousPort = getChatStateCommandPort();
      setDesktopCanopyRuntime(runtime);
      setChatStateCommandPort(port);
      let paired = true;
      const archive = (commandId: string): Promise<unknown> =>
        dispatchHostedChatCommandOnDesktop(
          {
            schemaVersion: 1,
            commandId,
            ...SCOPE,
            command: { type: 'chat.archive_tab', tabId: 'chat-1' },
          },
          {
            sender: {
              kind: 'external_agent',
              connectionId: '00000000-0000-8000-8000-000000000305',
              clientName: 'Portal agent',
              verified: true,
              userId: '7',
            },
            rootDeviceId: 'hosted-root',
            sessionDeviceId: 'hosted-session',
            canCommit: () => paired,
          },
        );
      const stored = async (): Promise<string[][]> => {
        const { tabsFile, archivesFile } =
          await daemon.repository.getState(SCOPE);
        return [
          tabsFile.tabs.map(({ id }) => id),
          archivesFile.archived.map((each) => each.tab.id),
        ];
      };
      const untouched = [['chat-1', 'chat-2'], []];
      try {
        await daemon.repository.transact(
          SCOPE,
          ['chat-1', 'chat-2'].map((id) => ({
            type: 'tab.created' as const,
            tab: { id, title: id, createdAt: AT, messages: [] },
          })),
          { source: 'automation', mutationId: 'two-chats' },
        );
        for (const lostAt of [0, 1, 2, 3]) {
          let questions = 0;
          paired = lostAt !== 0;
          onQuestion = (): void => {
            questions += 1;
            if (questions === lostAt) paired = false;
          };
          await expect(
            archive(`revoked-${String(lostAt)}`),
          ).resolves.toMatchObject({ outcome: 'rejected' });
          expect(questions).toBe(lostAt);
        }
        paired = true;
        onQuestion = (): void => undefined;
        expect(await stored()).toEqual(untouched);
        await expect(archive('archive')).resolves.toMatchObject({
          outcome: 'applied',
        });
        await expect(archive('archive')).resolves.toMatchObject({
          outcome: 'already_applied',
        });
        await daemon.stop();
        daemon = await start();
        expect(await stored()).toEqual([['chat-2'], ['chat-1']]);
      } finally {
        setChatStateCommandPort(previousPort);
        setDesktopCanopyRuntime(null);
        await runtime.shutdown();
        jest.restoreAllMocks();
        await daemon.stop();
        await rm(dataRoot, { recursive: true, force: true });
      }
    }, 120_000);
  });
}
