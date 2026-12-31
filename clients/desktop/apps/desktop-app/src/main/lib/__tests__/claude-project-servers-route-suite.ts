import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type {
  ClaudeModsState,
  ClaudeProjectServers,
  ClaudeProjectServersAnswer,
} from '@canopy/protocol/claude-mods';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import * as featureFlags from '../../feature-flags';
import * as admissionService from '../claude-mod-admission-service';
import {
  getClaudeModsInDaemon,
  updateClaudeModsInDaemon,
} from '../daemon-claude-mods-route';
import * as paths from '../paths';
import * as preferencesStore from '../preferences-store';

const CHAT = { projectId: 'ws-1', worktreeId: 'ws-1', chatId: 'chat-1' };
const ASKED: ClaudeProjectServers = {
  pluginId: 'tidy@market',
  folder: '/work',
  contentDigest: `sha256:${'a'.repeat(64)}`,
  servers: [{ name: 'docs', command: 'run-docs' }],
  runsHooks: false,
  available: true,
  answer: 'none',
};
const STATE: ClaudeModsState = {
  enabled: true,
  modsDisabled: false,
  authorityUnreadable: false,
};
const GET = 'core.catalog.claudeMods.projectServers.get';
const ANSWER = 'core.catalog.claudeMods.projectServers.answer';

export function registerClaudeProjectServersRouteSuite(): void {
  describe('CAN-9909: the question about project servers goes to core-daemon', () => {
    let offered: boolean;
    let flagOn: boolean;
    let reply: object;
    let sent: [string, unknown][];
    let callers: CanopyCallerDescriptor[];
    let refused: boolean;
    let synced: jest.SpyInstance;
    let reloaded: jest.SpyInstance;

    beforeEach(() => {
      offered = true;
      flagOn = true;
      reply = { ok: true };
      refused = false;
      sent = [];
      callers = [];
      const health = getElectronDaemonHealth();
      jest.spyOn(health, 'isLatched').mockReturnValue(false);
      jest
        .spyOn(health, 'setConsumerEnabled')
        .mockImplementation(() => undefined);
      jest.spyOn(featureFlags, 'getFeatureFlagService').mockReturnValue({
        isEnabled: () => flagOn,
      } as never);
      jest.spyOn(paths, 'isSameDataRoot').mockResolvedValue(true);
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          canonicalDataRoot: '/data',
        });
      const record = (operation: string, params: unknown): void => {
        sent.push([operation, params]);
      };
      const client = {
        signal: new AbortController().signal,
        manifest: {
          has: (_kind: string, operation: string): boolean =>
            offered || !operation.includes('projectServers'),
        },
        query: (operation: string, params: unknown): Promise<unknown> => {
          record(operation, params);
          return Promise.resolve(
            operation === GET ? { projectServers: [ASKED] } : STATE,
          );
        },
        instruction: (operation: string, params: unknown): Promise<unknown> => {
          record(operation, params);
          return Promise.resolve(reply);
        },
      };
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: (caller: CanopyCallerDescriptor): Promise<unknown> => {
          callers.push(caller);
          return Promise.resolve({ client });
        },
      } as never);
      jest
        .spyOn(preferencesStore, 'readPreferencesFile')
        .mockImplementation(() =>
          Promise.resolve({
            ...preferencesStore.DEFAULT_PREFERENCES,
            ...(refused && {
              claudeProjectServerRefusals: [
                {
                  pluginId: ASKED.pluginId,
                  folder: ASKED.folder,
                  contentDigest: ASKED.contentDigest,
                  refusedAt: '2026-12-28T00:00:00.000Z',
                },
              ],
            }),
          }),
        );
      synced = jest
        .spyOn(preferencesStore, 'syncPreferencesFromAuthority')
        .mockResolvedValue(undefined);
      reloaded = jest
        .spyOn(admissionService, 'reloadClaudeChatsForModChange')
        .mockResolvedValue(undefined);
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const yes: ClaudeProjectServersAnswer = {
      action: 'answer-project-servers',
      pluginId: ASKED.pluginId,
      contentDigest: ASKED.contentDigest,
      allowed: true,
      context: CHAT,
    };

    it('reads the question only when it is asked for, and none from an older core-daemon', async () => {
      await expect(getClaudeModsInDaemon({ context: CHAT })).resolves.toEqual(
        STATE,
      );
      expect(sent.map(([operation]) => operation)).not.toContain(GET);
      const asking = { context: CHAT, projectServers: true } as const;
      await expect(getClaudeModsInDaemon(asking)).resolves.toEqual({
        ...STATE,
        projectServers: [ASKED],
      });
      expect(sent.at(-1)).toEqual([
        GET,
        { admissionEnabled: true, context: CHAT },
      ]);
      offered = false;
      await expect(getClaudeModsInDaemon(asking)).resolves.toEqual(STATE);
    });

    it('sends the answer as it was given, with the digest that was shown, and reads the question again', async () => {
      await expect(updateClaudeModsInDaemon(yes)).resolves.toEqual({
        ok: true,
        state: { ...STATE, projectServers: [ASKED] },
      });
      expect(sent[0]).toEqual([
        ANSWER,
        {
          admissionEnabled: true,
          pluginId: ASKED.pluginId,
          contentDigest: ASKED.contentDigest,
          allowed: true,
          where: { context: CHAT },
        },
      ]);
      expect(callers[0]).toMatchObject({ principalId: 'local-desktop-user' });
      expect(synced).toHaveBeenCalledTimes(1);
      expect(reloaded).not.toHaveBeenCalled();
      sent = [];
      await updateClaudeModsInDaemon({
        action: yes.action,
        pluginId: yes.pluginId,
        contentDigest: yes.contentDigest,
        allowed: false,
        folder: '/work',
      });
      expect(sent[0]?.[1]).toMatchObject({
        allowed: false,
        where: { folder: '/work' },
      });
      expect(reloaded.mock.calls).toEqual([['all']]);
      refused = true;
      await updateClaudeModsInDaemon(yes);
      expect(reloaded.mock.calls).toEqual([['all'], ['all']]);
    });

    it('passes on a refusal and answers nothing with the feature off or an older core-daemon', async () => {
      reply = { ok: false, code: 'digest-changed' };
      await expect(updateClaudeModsInDaemon(yes)).resolves.toEqual(reply);
      expect(synced).not.toHaveBeenCalled();
      sent = [];
      offered = false;
      await expect(updateClaudeModsInDaemon(yes)).resolves.toEqual({
        ok: false,
        code: 'save-failed',
      });
      flagOn = false;
      await expect(updateClaudeModsInDaemon(yes)).resolves.toEqual({
        ok: false,
        code: 'flag-off',
      });
      expect(sent).toEqual([]);
    });
  });
}
