import { DEFAULT_PREFERENCES } from '@canopy/core-runtime/node/preferences/domain';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { DEFAULT_CLAUDE_MODEL } from '@canopy/protocol/chat-models';
import { createDaemonHelperHost } from '../../../../../core-daemon/src/agent-helper-runs';
import {
  chooseLaunchModel,
  type DaemonTurnStoredProvider,
} from '../../../../../core-daemon/src/chat-turn-model-default';
import {
  answerDaemonModelDefault,
  type DaemonModelDefaultDeps,
} from '../daemon-model-default';
import {
  CUSTODY_KEY_CANARY,
  useDaemonCustody,
  type DaemonCustodyHost,
  type DaemonCustodyOptions,
} from './daemon-custody-fixture';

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
    providerForModel: () => undefined,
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

const anyRequest = (
  provider?:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'opencode'
    | 'antigravity'
    | 'ollama',
): Parameters<typeof answerDaemonModelDefault>[0] => ({
  kind: 'owner.model.default' as const,
  workspaceId: 'ws-1',
  anyProvider: true as const,
  ...(provider && { provider }),
});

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

  describe('owner.model.default for any stored provider, or none (CAN-9909 row 274)', () => {
    it("a Cursor chat: forced to Cursor, as main's send, and moved to the Claude model its lane gives", async () => {
      const substituted = jest.fn(() => 'claude' as const);
      const d = deps({ laneSubstitutedProvider: substituted });
      await expect(
        answerDaemonModelDefault(anyRequest('cursor'), d),
      ).resolves.toEqual({
        status: 'model.default',
        selection: { model: 'gpt-main-default', provider: 'claude' },
      });
      expect(d.require).toHaveBeenCalledWith(
        PREFERENCES,
        'worktree',
        { workspaceId: 'ws-1' },
        'cursor',
        false,
      );
      expect(substituted).toHaveBeenCalledWith({
        explicitModel: undefined,
        requestedProviderType: 'cursor',
        selectedModel: 'gpt-main-default',
      });
    });

    it('an Antigravity chat stays on Antigravity', async () => {
      await expect(
        answerDaemonModelDefault(anyRequest('antigravity'), deps()),
      ).resolves.toEqual({
        status: 'model.default',
        selection: { model: 'gpt-main-default', provider: 'antigravity' },
      });
    });

    it("no stored provider: the scope's own default provider decides, and the model's provider runs it", async () => {
      const d = deps({ providerForModel: () => 'codex' });
      await expect(answerDaemonModelDefault(anyRequest(), d)).resolves.toEqual({
        status: 'model.default',
        selection: { model: 'gpt-main-default', provider: 'codex' },
      });
      expect(d.require).toHaveBeenCalledWith(
        PREFERENCES,
        'worktree',
        { workspaceId: 'ws-1' },
        undefined,
        false,
      );
    });

    it.each<
      [string, ReturnType<typeof anyRequest>, Partial<DaemonModelDefaultDeps>]
    >([
      ['an Ollama chat (no worker harness)', anyRequest('ollama'), {}],
      ['no stored provider and a model of no known provider', anyRequest(), {}],
      [
        'a blocked default: every lane candidate is blocked (NoDispatchableModelError)',
        anyRequest('cursor'),
        {
          requireLaneAwareDefaultSelection: (): Promise<never> =>
            Promise.reject(new NoDispatchable('blocked')),
        },
      ],
    ])('answers no default for %s', async (_case, req, overrides) => {
      await expect(
        answerDaemonModelDefault(req, deps(overrides)),
      ).resolves.toEqual({ status: 'model.default', selection: null });
    });

    it('the same lane answer: a revision 5 request gets no default on another harness, a revision 7 one names it', async () => {
      const lane = { laneSubstitutedProvider: (): 'opencode' => 'opencode' };
      await expect(
        answerDaemonModelDefault(request('ws-1', 'claude'), deps(lane)),
      ).resolves.toEqual({ status: 'model.default', selection: null });
      await expect(
        answerDaemonModelDefault(anyRequest('claude'), deps(lane)),
      ).resolves.toEqual({
        status: 'model.default',
        selection: { model: 'gpt-main-default', provider: 'opencode' },
      });
    });
  });
}

export function describeDaemonOwnModelDefault(): void {
  const describePosix = process.platform === 'win32' ? describe.skip : describe;
  describePosix(
    "core-daemon's own default model, with no app (CAN-10760)",
    () => {
      const custody = useDaemonCustody();
      const choose = (
        modelDefault: DaemonCustodyHost['daemon']['modelDefault'],
        storedProvider: DaemonTurnStoredProvider | null,
      ): ReturnType<typeof chooseLaunchModel> =>
        chooseLaunchModel({
          workspaceId: 'ws-1',
          tab: storedProvider === null ? {} : { providerType: storedProvider },
          intent: {
            model: {
              selectedModelId: null,
              thinkingLevel: null,
              speed: null,
              contextWindow: null,
            },
          },
          retry: false,
          routeTrusted: false,
          modelDefault,
        });

      it.each<[string, 'claude' | null]>([
        ['a Claude chat', 'claude'],
        ['a chat that names no agent', null],
      ])(
        'gives %s the first-run Claude model when nothing was ever saved',
        async (_case, storedProvider) => {
          const { daemon } = custody();
          await expect(
            choose(daemon.modelDefault, storedProvider),
          ).resolves.toEqual({
            ok: true,
            model: DEFAULT_CLAUDE_MODEL,
            route: { provider: 'claude', moved: false },
          });
        },
      );

      it('gives a chat that names no agent the saved Claude model', async () => {
        const { daemon } = custody({
          preferences: {
            defaultWorktreeModelByProvider: {
              ...DEFAULT_PREFERENCES.defaultWorktreeModelByProvider,
              claude: { model: 'haiku', thinkingLevel: 'high' },
            },
          },
        });
        await expect(choose(daemon.modelDefault, null)).resolves.toMatchObject({
          ok: true,
          model: 'haiku',
          route: { provider: 'claude' },
        });
      });

      it.each<[string, DaemonTurnStoredProvider | null, DaemonCustodyOptions]>([
        ['a Codex chat', 'codex', {}],
        ['a Cursor chat', 'cursor', {}],
        [
          'a chat that names no agent, with Codex as the default',
          null,
          { preferences: { defaultWorktreeProvider: 'codex' } },
        ],
        [
          'a chat that names no agent, with Claude signed out',
          null,
          { status: { authenticated: false } },
        ],
        [
          'a chat that names no agent, with a provider key set',
          null,
          { environment: { ANTHROPIC_API_KEY: CUSTODY_KEY_CANARY } },
        ],
        [
          'a chat that names no agent, with AI Credits on',
          null,
          { preferences: { aiCreditsRoutingMode: 'on' } },
        ],
        [
          'a chat that names no agent, in work of an organization',
          null,
          { owner: { kind: 'organization', organizationId: 'org-1' } },
        ],
        [
          'a chat that names no agent, with unreadable preferences',
          null,
          { preferences: 'unreadable' },
        ],
      ])('gives no default for %s', async (_case, storedProvider, options) => {
        const { daemon } = custody(options);
        await expect(
          choose(daemon.modelDefault, storedProvider),
        ).resolves.toEqual({ ok: false, reason: 'model' });
      });

      it('answers nothing for itself while the app holds the logins', async () => {
        const daemon = createDaemonHelperHost({
          operations: {} as never,
          systemOwnerId: 'local-desktop',
        });
        try {
          await expect(choose(daemon.modelDefault, null)).resolves.toEqual({
            ok: false,
            reason: 'provider',
          });
        } finally {
          await daemon.close();
        }
      });
    },
  );
}
