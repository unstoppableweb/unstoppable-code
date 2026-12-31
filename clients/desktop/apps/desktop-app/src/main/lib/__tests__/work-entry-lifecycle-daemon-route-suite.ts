import { CanopyClientError } from '@canopy/core-client';
import {
  createWorkEntryOnDaemon,
  prepareWorkEntryRemovalOnDaemon,
} from '../../canopy-runtime/daemon-work-entry-route';
import { INTERFACE_RELAY_ALLOWLIST } from '../../canopy-runtime/renderer-relay/interface-allowlist.generated';
import {
  isAdminMethod,
  relayAllows,
} from '../../canopy-runtime/renderer-relay/surface-allowlist';
import {
  createDaemonWorktreeSettingsRoute,
  registerDaemonWorktreeSettingsRoute,
} from '../daemon-worktree-settings-route';

const WORKSPACE = 'cowork-relay-check';

export function registerWorkEntryLifecycleDaemonRouteSuite(): void {
  describe('Work Entry create and delete on core-daemon (CAN-9912)', () => {
    test('the operations the live route sends are never relayed to a renderer', async () => {
      const refusal = {
        kind: 'permission_denied',
        message: 'Refused by the test daemon.',
        retry: { kind: 'never' },
      } as const;
      const sent: string[] = [];
      const unregister = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: 'linux',
          session: () =>
            Promise.resolve({
              instruction: (operation: string): Promise<never> => {
                sent.push(operation);
                return Promise.reject(new CanopyClientError(refusal));
              },
              signal: new AbortController().signal,
              manifest: {
                has: (): boolean => true,
                schemaRevisions: new Map([
                  ['core.workEntry.create', 2],
                  ['core.workEntry.delete', 2],
                ]),
              },
            }),
          unreachableReason: () => null,
          readWorktreeRevision: () => Promise.resolve(null),
        }),
      );
      try {
        await expect(
          createWorkEntryOnDaemon(WORKSPACE, {
            projectId: WORKSPACE,
            title: 'Relay check',
          }),
        ).rejects.toMatchObject({ payload: refusal });
        const remove = await prepareWorkEntryRemovalOnDaemon(
          WORKSPACE,
          'entry-1',
          false,
        );
        await expect(remove('2026-12-24T00:00:00.000Z')).rejects.toMatchObject({
          payload: refusal,
        });
      } finally {
        unregister();
      }
      expect(sent).toEqual(['core.workEntry.create', 'core.workEntry.delete']);
      for (const operation of sent) {
        expect(isAdminMethod(operation)).toBe(true);
        for (const surface of ['main', 'app-advisor'] as const)
          expect(
            relayAllows(surface, 'instruction', operation, 'authority'),
          ).toBe(false);
        for (const mode of Object.values(INTERFACE_RELAY_ALLOWLIST))
          for (const kind of Object.values(mode))
            expect(kind).not.toContain(operation);
      }
    });
  });
}
