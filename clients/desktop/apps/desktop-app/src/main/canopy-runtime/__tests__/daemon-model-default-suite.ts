import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  answerDaemonModelDefault,
  type DaemonModelDefaultDeps,
} from '../daemon-model-default';

/*
 * Electron main's end of `owner.model.default` (CAN-6995 G2-b): the default a
 * daemon chat turn that names no model runs on is main's own model-less send
 * default (worktree-chat-turn.ts `laneDefault`), resolved by
 * `requireLaneAwareDefaultSelection` with the same arguments, and no default
 * is a typed `selection: null`, never a guess.
 */

class NoDispatchable extends Error {}

const PREFERENCES = { defaultWorktreeProvider: 'codex' } as PreferencesData;

function deps(
  overrides: Partial<DaemonModelDefaultDeps> = {},
): DaemonModelDefaultDeps & {
  readonly require: jest.Mock;
} {
  const require = jest.fn(() =>
    Promise.resolve({ model: 'gpt-main-default', thinkingLevel: 'medium' }),
  );
  return {
    require,
    readPreferences: () => Promise.resolve(PREFERENCES),
    isCoworkWorkspace: (workspaceId) => workspaceId === 'cowork-ws',
    requireLaneAwareDefaultSelection:
      require as unknown as DaemonModelDefaultDeps['requireLaneAwareDefaultSelection'],
    isNoDispatchableModel: (error) => error instanceof NoDispatchable,
    laneSubstitutedProvider: () => undefined,
    ...overrides,
  };
}

const request = (
  workspaceId = 'ws-1',
  provider: 'claude' | 'codex' = 'codex',
): {
  kind: 'owner.model.default';
  workspaceId: string;
  provider: 'claude' | 'codex';
} => ({ kind: 'owner.model.default' as const, workspaceId, provider });

export function describeDaemonModelDefault(): void {
  describe('owner.model.default: main resolves a daemon model-less turn (CAN-6995 G2-b)', () => {
    it("delegates to requireLaneAwareDefaultSelection exactly as main's own send does", async () => {
      const d = deps();
      await expect(answerDaemonModelDefault(request(), d)).resolves.toEqual({
        status: 'model.default',
        selection: { model: 'gpt-main-default', provider: 'codex' },
      });
      expect(d.require).toHaveBeenCalledWith(
        PREFERENCES,
        'worktree',
        { workspaceId: 'ws-1' },
        'codex',
        false,
      );
    });

    it('reads the chat lane for a Cowork workspace', async () => {
      const d = deps();
      await answerDaemonModelDefault(request('cowork-ws', 'claude'), d);
      expect(d.require).toHaveBeenCalledWith(
        PREFERENCES,
        'chat',
        { workspaceId: 'cowork-ws' },
        'claude',
        false,
      );
    });

    it('answers the provider a lane substitutes, so the daemon can refuse it', async () => {
      await expect(
        answerDaemonModelDefault(
          request(),
          deps({ laneSubstitutedProvider: () => 'claude' }),
        ),
      ).resolves.toEqual({
        status: 'model.default',
        selection: { model: 'gpt-main-default', provider: 'claude' },
      });
    });

    it.each<[string, Partial<DaemonModelDefaultDeps>]>([
      [
        'no dispatchable default (NoDispatchableModelError)',
        {
          requireLaneAwareDefaultSelection: (): Promise<never> =>
            Promise.reject(new NoDispatchable('none')),
        },
      ],
      [
        'unreadable preferences',
        {
          readPreferences: (): Promise<never> =>
            Promise.reject(new Error('unreadable')),
        },
      ],
      [
        'a lane outside Claude and Codex',
        { laneSubstitutedProvider: (): 'ollama' => 'ollama' },
      ],
    ])('answers no default for %s', async (_case, overrides) => {
      await expect(
        answerDaemonModelDefault(request(), deps(overrides)),
      ).resolves.toEqual({ status: 'model.default', selection: null });
    });

    it('lets any other failure reach the owner channel as a refusal', async () => {
      await expect(
        answerDaemonModelDefault(
          request(),
          deps({
            requireLaneAwareDefaultSelection: () =>
              Promise.reject(new Error('boom')),
          }),
        ),
      ).rejects.toThrow('boom');
    });
  });
}
