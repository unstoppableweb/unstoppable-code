import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import { isManagedDelegationOffered } from '@canopy/core-runtime/storage';
import {
  delegatesThroughDaemon,
  managedDelegationEnabled,
} from '../../agents/delegation/gate';
import { createCoreManagedDelegationAdapter } from '../../canopy-runtime/core-managed-delegation-adapter';

const chat: AgentSessionOptions = {
  projectId: 'ws',
  worktreeId: 'wt',
  chatId: 'chat',
  cwd: '/work/wt',
  providerType: 'claude',
  managedDelegationMode: 'explicit-only',
  managedDelegationSurface: 'worktree-chat',
} as unknown as AgentSessionOptions;

export function registerDaemonDelegationSessionSuite(): void {
  describe('delegates run in core-daemon, never in main', () => {
    it('offers the delegate tools to a Claude chat and to no other agent', () => {
      expect(managedDelegationEnabled(chat)).toBe(true);
      expect(delegatesThroughDaemon(chat)).toBe(true);
      expect(isManagedDelegationOffered()).toBe(true);
      for (const change of [
        { providerType: 'codex' },
        { providerType: 'cursor' },
        { managedDelegationMode: 'off' },
        { managedDelegationSurface: undefined },
      ] as const)
        expect(managedDelegationEnabled({ ...chat, ...change })).toBe(false);
    });

    it("never forwards another caller's spawn to core-daemon", async () => {
      const spawn =
        createCoreManagedDelegationAdapter().instructions?.[
          'core.managedDelegation.spawn'
        ];
      const params = {
        scope: { workspaceId: 'ws', worktreeId: 'wt' },
        chatId: 'chat',
        modelId: 'gpt-6.1-sol',
        description: 'Inspect',
        prompt: 'Inspect the checkout.',
        _meta: { idempotencyKey: 'key' },
      };
      const context: CanopyHandlerContext = {
        requestId: 'request',
        caller: {
          principalId: 'remote-device:device-1',
          clientInstanceId: 'remote-bridge:7',
          authorityId: 'authority',
          interfaceKind: 'desktop',
          grants: [],
        },
        metadata: {},
        signal: new AbortController().signal,
      };
      await expect(
        Promise.resolve().then(() => spawn?.(params, context)),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          message: expect.stringContaining("an agent's own turn") as unknown,
        },
      });
    });
  });
}
