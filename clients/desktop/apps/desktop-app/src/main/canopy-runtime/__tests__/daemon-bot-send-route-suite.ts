import { rename, rm, symlink, writeFile } from 'node:fs/promises';
import * as paths from 'node:path';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  BOT,
  botRoot,
  bots,
  CREATED_AT,
  DEFAULT_BOT,
  ENTRY,
  WORKTREE,
} from './daemon-chat-host-fixture';
import { endMock } from './end-mock';

const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};

export function registerDaemonBotSendRouteSuite(): void {
  describe("the folder a Bot chat's turn runs in (CAN-9911)", () => {
    interface Sender {
      readonly root: string;
      readonly homeOf: (projectId: string) => string;
      readonly send: (
        projectId: string,
        worktreeId: string,
      ) => Promise<unknown>;
      readonly intents: unknown[];
    }
    const withSender = async (
      run: (sender: Sender) => Promise<void>,
    ): Promise<void> => {
      const root = await botRoot();
      const { createFilesystemScopeResolver, readNativeRootIdentity } =
        await import('@canopy/core-runtime/node');
      const resolver = await createFilesystemScopeResolver({
        canonicalDataRoot: root,
        authorityId: 'daemon',
        targetId: 'in_process_worker',
        coworkManagedDirName: '.canopy',
        paths,
        rootIdentity: readNativeRootIdentity,
      });
      const intents: unknown[] = [];
      const dataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = root;
      jest.doMock('../../bots/gate', () => ({
        ...jest.requireActual<object>('../../bots/gate'),
        isBotsExperimentEnabled: (): boolean => true,
      }));
      jest.doMock('../daemon-scope-resolver', () => ({
        getDaemonScopeResolver: (): Promise<typeof resolver> =>
          Promise.resolve(resolver),
      }));
      jest.doMock('../daemon-chat-hosted-turn-settings', () => ({
        ...jest.requireActual<object>('../daemon-chat-hosted-turn-settings'),
        readHostedTurnSettings: (): Promise<{ status: 'missing' }> =>
          Promise.resolve({ status: 'missing' }),
      }));
      try {
        await jest.isolateModulesAsync(async () => {
          const route = await import('../daemon-chat-send-launch');
          const { findWorkerRoot } = await import('../../agent-runs/turn-runs');
          const { resolveWorktreeCwd } =
            await import('../../lib/resolve-worktree');
          await run({
            root,
            intents,
            homeOf: (id) => join(root, 'app-workspaces', id, 'home'),
            send: (projectId, worktreeId) =>
              route.routeChatSendToDaemon(
                {
                  projectId,
                  worktreeId,
                  chatId: 'chat',
                  userMessageId: 'message-1',
                  text: 'hello',
                  initiationSource: 'user',
                  deferredToolsAllowed: false,
                },
                {
                  caller: () => WINDOW,
                  send: ({ launchIntent }) => {
                    intents.push(launchIntent);
                    return Promise.reject(
                      new CanopyOperationError({
                        kind: 'failed_precondition',
                        message: 'Sent.',
                        retry: { kind: 'never' },
                      }),
                    );
                  },
                  findWorkerRoot,
                  resolveCwd: resolveWorktreeCwd,
                  approvalRevision: () => 0,
                  route: () => 'daemon',
                  platform: () => 'linux',
                },
              ),
          });
        });
      } finally {
        endMock('../../bots/gate');
        endMock('../daemon-scope-resolver');
        endMock('../daemon-chat-hosted-turn-settings');
        if (dataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = dataDir;
        await rm(root, { recursive: true, force: true });
      }
    };

    it.each([
      ['a custom Bot', BOT, ENTRY],
      ['the default Bot', DEFAULT_BOT, 'home'],
    ])(
      'is its own home for %s, named without its path',
      async (_who, projectId, worktreeId) => {
        await withSender(async ({ root, send, intents }) => {
          await send(projectId, worktreeId).catch(() => undefined);
          expect(intents).toEqual([
            expect.objectContaining({
              cwdRootId: `app-managed:bot-home:${projectId}`,
            }),
          ]);
          expect(JSON.stringify(intents)).not.toContain(root);
        });
      },
      60_000,
    );

    it.each<[string, string, string, (sender: Sender) => Promise<void>]>([
      [
        'an archived Bot',
        BOT,
        ENTRY,
        ({ root }): Promise<void> =>
          writeFile(
            join(root, 'bots.json'),
            JSON.stringify(
              bots({ archive: { state: 'archived', since: CREATED_AT } }),
            ),
          ),
      ],
      [
        "a scope that isn't the Bot's",
        BOT,
        WORKTREE,
        (): Promise<void> => Promise.resolve(),
      ],
      [
        "a home that leads to another Bot's",
        DEFAULT_BOT,
        ENTRY,
        async ({ homeOf }): Promise<void> => {
          await rm(homeOf(DEFAULT_BOT), { recursive: true });
          await symlink(homeOf(BOT), homeOf(DEFAULT_BOT), 'junction');
        },
      ],
      [
        "a folder that leads outside the Bots' folder",
        DEFAULT_BOT,
        ENTRY,
        async ({ root }): Promise<void> => {
          const folder = join(root, 'app-workspaces', DEFAULT_BOT);
          await rename(folder, join(root, 'outside'));
          await symlink(join(root, 'outside'), folder, 'junction');
        },
      ],
    ])(
      'refuses %s before anything is sent',
      async (_what, projectId, worktreeId, arrange) => {
        await withSender(async (sender) => {
          await arrange(sender);
          await expect(
            sender.send(projectId, worktreeId),
          ).rejects.toMatchObject({
            payload: { details: { reason: 'cwd_unbound' } },
          });
          expect(sender.intents).toEqual([]);
        });
      },
      60_000,
    );
  });
}
