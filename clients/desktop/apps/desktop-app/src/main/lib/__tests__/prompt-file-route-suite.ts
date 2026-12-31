import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import { expandPromptMentionsWithReader } from '@canopy/desktop-shared/lib/prompt-mention-expansion';
import {
  createDaemonWorkspaceItemsRoute,
  type DaemonWorkspaceItemsClient,
  type DaemonWorkspaceItemsRoute,
} from '../../canopy-runtime/daemon-workspace-items-route';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import { getDataDir } from '../paths';

const READ = 'core.workspace.promptFile.read';

function routeOver(
  query: jest.Mock,
  options: {
    readonly latched?: boolean;
    readonly unreachable?: boolean;
    readonly offered?: boolean;
  } = {},
): DaemonWorkspaceItemsRoute {
  const client: DaemonWorkspaceItemsClient = {
    signal: new AbortController().signal,
    manifest: {
      has: jest.fn(
        (_kind: string, name: string) =>
          name !== READ || options.offered !== false,
      ),
      schemaRevisions: new Map(),
    },
    query,
    instruction: jest.fn(),
    openStream: jest.fn(),
  };
  return createDaemonWorkspaceItemsRoute({
    platform: () => 'linux',
    isLatched: () => options.latched === true,
    noteFallback: () => undefined,
    setConsumerEnabled: () => undefined,
    onLeaseActive: () => () => undefined,
    getFilesContext: () =>
      Promise.resolve({
        authorityId: 'daemon-auth',
        canonicalDataRoot: join('/', 'canonical', 'data'),
      }),
    getSession: () =>
      options.unreachable
        ? Promise.reject(
            markUnreachable(new Error('ECONNREFUSED'), 'connection_lost'),
          )
        : Promise.resolve({
            signal: new AbortController().signal,
            client,
            lease: { register: () => () => undefined },
          }),
  });
}

export function registerPromptFileRouteSuite(): void {
  describe('prompt mentions read through core-daemon (CAN-9912)', () => {
    const params = {
      workspaceId: 'single',
      path: '/elsewhere/.canopy/prompts/My Prompt.md',
    };

    it("sends a path in this app's data folder as core-daemon spells it, and any other path unchanged", async () => {
      const query = jest.fn().mockResolvedValue({ content: 'body' });
      const route = routeOver(query);
      await expect(
        route.readPromptFile({
          workspaceId: 'single',
          path: join(getDataDir(), 'workspaces/single/prompts/My Prompt.md'),
        }),
      ).resolves.toEqual({ content: 'body' });
      await route.readPromptFile(params);
      expect(query.mock.calls).toEqual([
        [
          READ,
          {
            workspaceId: 'single',
            path: join(
              '/',
              'canonical/data/workspaces/single/prompts/My Prompt.md',
            ),
          },
        ],
        [READ, params],
      ]);
    });

    it('fails with a temporary error when core-daemon is down or too old', async () => {
      const refused = jest.fn().mockRejectedValue(
        new CanopyClientError({
          kind: 'capability_unavailable',
          message: `${READ} is not available on this connection.`,
          retry: { kind: 'never' },
        }),
      );
      const unused = jest.fn();
      for (const route of [
        routeOver(unused, { latched: true }),
        routeOver(unused, { unreachable: true }),
        routeOver(refused, { offered: false }),
      ]) {
        const error: unknown = await route
          .readPromptFile(params)
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(CanopyOperationError);
        expect(error).toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
      }
      expect(unused).not.toHaveBeenCalled();
      expect(refused).toHaveBeenCalledTimes(1);
    });

    it("never expands a message without the prompt's text", async () => {
      const reference = {
        kind: 'prompt',
        displayPath: '@My Prompt',
        absolutePath: params.path,
      };
      await expect(
        expandPromptMentionsWithReader('Run @My Prompt', [reference], () =>
          Promise.reject(new Error('down')),
        ),
      ).rejects.toThrow('down');
      await expect(
        expandPromptMentionsWithReader('Run @My Prompt', [reference], () =>
          Promise.resolve('Do the work.\n'),
        ),
      ).resolves.toEqual({ text: 'Run Do the work.', fileReferences: [] });
    });
  });
}
