import { DEFAULT_PREFERENCES } from '@canopy/core-runtime/node/preferences/domain';
import { standIn } from '@canopy/core-runtime/platform/testing';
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

type HelperHostOptions = Parameters<typeof createDaemonHelperHost>[0];

class NoDispatchable extends Error {}

type Ask = Parameters<typeof answerDaemonModelDefault>[0];
const older = (
  provider: 'claude' | 'codex' = 'codex',
  workspaceId = 'ws-1',
): Ask => ({ kind: 'owner.model.default', workspaceId, provider });
const any = (provider?: Ask['provider']): Ask => ({
  kind: 'owner.model.default',
  workspaceId: 'ws-1',
  anyProvider: true,
  ...(provider && { provider }),
});

export function describeDaemonModelDefault(): void {
  describe('the model of a chat turn that names none, when the app is asked', () => {
    const preferences: PreferencesData = {
      ...DEFAULT_PREFERENCES,
      defaultWorktreeProvider: 'codex',
    };
    type Select = DaemonModelDefaultDeps['requireLaneAwareDefaultSelection'];
    const select = jest.fn<ReturnType<Select>, Parameters<Select>>(() =>
      Promise.resolve({ model: 'the-default', thinkingLevel: 'medium' }),
    );
    beforeEach(() => select.mockClear());
    const answer = (
      ask: Ask,
      overrides: Partial<DaemonModelDefaultDeps> = {},
    ): ReturnType<typeof answerDaemonModelDefault> =>
      answerDaemonModelDefault(ask, {
        readPreferences: () => Promise.resolve(preferences),
        isCoworkWorkspace: (workspaceId) => workspaceId === 'cowork-ws',
        requireLaneAwareDefaultSelection: select,
        isNoDispatchableModel: (error) => error instanceof NoDispatchable,
        laneSubstitutedProvider: () => undefined,
        providerForModel: () => undefined,
        ...overrides,
      });
    const lane = (
      provider: ReturnType<DaemonModelDefaultDeps['laneSubstitutedProvider']>,
    ): Partial<DaemonModelDefaultDeps> => ({
      laneSubstitutedProvider: jest.fn(() => provider),
    });
    const failsWith = (error: Error): Partial<DaemonModelDefaultDeps> => ({
      requireLaneAwareDefaultSelection: () => Promise.reject(error),
    });

    it.each<
      [string, Ask, Partial<DaemonModelDefaultDeps>, string, string | null]
    >([
      ['a Codex chat', older(), {}, 'worktree', 'codex'],
      [
        'a Claude chat in Cowork',
        older('claude', 'cowork-ws'),
        {},
        'chat',
        'claude',
      ],
      [
        'a Codex chat that a rule moves to Claude',
        older(),
        lane('claude'),
        'worktree',
        'claude',
      ],
      [
        'a Codex chat moved to Ollama',
        older(),
        lane('ollama'),
        'worktree',
        null,
      ],
      [
        'a Claude chat moved to OpenCode, asked by an older service',
        older('claude'),
        lane('opencode'),
        'worktree',
        null,
      ],
      [
        'a Claude chat moved to OpenCode',
        any('claude'),
        lane('opencode'),
        'worktree',
        'opencode',
      ],
      [
        'a Cursor chat moved to Claude',
        any('cursor'),
        lane('claude'),
        'worktree',
        'claude',
      ],
      [
        'an Antigravity chat',
        any('antigravity'),
        {},
        'worktree',
        'antigravity',
      ],
      [
        'a chat with no agent',
        any(),
        { providerForModel: (): 'codex' => 'codex' },
        'worktree',
        'codex',
      ],
      [
        'a chat with no agent and a model of an unknown one',
        any(),
        {},
        'worktree',
        null,
      ],
      ['an Ollama chat', any('ollama'), {}, 'worktree', null],
    ])(
      'is the one the app itself would send %s',
      async (_case, ask, overrides, scope, provider) => {
        await expect(answer(ask, overrides)).resolves.toEqual({
          status: 'model.default',
          selection: provider && { model: 'the-default', provider },
        });
        if (ask.provider !== 'ollama')
          expect(select).toHaveBeenCalledWith(
            preferences,
            scope,
            { workspaceId: ask.workspaceId },
            ask.provider,
            false,
          );
        if (overrides.laneSubstitutedProvider)
          expect(overrides.laneSubstitutedProvider).toHaveBeenCalledWith({
            explicitModel: undefined,
            requestedProviderType: ask.provider,
            selectedModel: 'the-default',
          });
      },
    );

    it('is none when every model is blocked or the preferences cannot be read, and any other failure is told', async () => {
      const none = { status: 'model.default', selection: null };
      for (const ask of [older(), any('cursor')])
        await expect(
          answer(ask, failsWith(new NoDispatchable('blocked'))),
        ).resolves.toEqual(none);
      await expect(
        answer(older(), {
          readPreferences: () => Promise.reject(new Error('unreadable')),
        }),
      ).resolves.toEqual(none);
      await expect(
        answer(older(), failsWith(new Error('boom'))),
      ).rejects.toThrow('boom');
    });
  });
}

export function describeDaemonOwnModelDefault(): void {
  const describePosix = process.platform === 'win32' ? describe.skip : describe;
  describePosix('the model of a chat turn that names none, with no app', () => {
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

    it.each<[string, 'claude' | null, DaemonCustodyOptions, string]>([
      ['a Claude chat', 'claude', {}, DEFAULT_CLAUDE_MODEL],
      ['a chat with no agent', null, {}, DEFAULT_CLAUDE_MODEL],
      [
        'a chat with no agent, after another model was saved,',
        null,
        {
          preferences: {
            defaultWorktreeModelByProvider: {
              ...DEFAULT_PREFERENCES.defaultWorktreeModelByProvider,
              claude: { model: 'haiku', thinkingLevel: 'high' },
            },
          },
        },
        'haiku',
      ],
    ])(
      'is that of Claude for %s',
      async (_case, storedProvider, options, model): Promise<void> => {
        const { daemon } = custody(options);
        await expect(
          choose(daemon.modelDefault, storedProvider),
        ).resolves.toEqual({
          ok: true,
          model,
          route: { provider: 'claude', moved: false },
        });
      },
    );

    it.each<[string, DaemonTurnStoredProvider | null, DaemonCustodyOptions]>([
      ['for a Codex chat', 'codex', {}],
      ['for a Cursor chat', 'cursor', {}],
      [
        'when Codex is the default agent',
        null,
        { preferences: { defaultWorktreeProvider: 'codex' } },
      ],
      ['when Claude is signed out', null, { status: { authenticated: false } }],
      [
        'when a provider key is set',
        null,
        { environment: { ANTHROPIC_API_KEY: CUSTODY_KEY_CANARY } },
      ],
      [
        'when AI Credits are on',
        null,
        { preferences: { aiCreditsRoutingMode: 'on' } },
      ],
      [
        'when an organization owns the work',
        null,
        { owner: { kind: 'organization', organizationId: 'org-1' } },
      ],
      [
        'when the preferences cannot be read',
        null,
        { preferences: 'unreadable' },
      ],
    ])('is none %s', async (_case, storedProvider, options) => {
      const { daemon } = custody(options);
      await expect(
        choose(daemon.modelDefault, storedProvider),
      ).resolves.toEqual({ ok: false, reason: 'model' });
    });

    it('is not chosen by the service while the app holds the logins', async () => {
      const daemon = createDaemonHelperHost({
        operations: standIn<HelperHostOptions['operations']>({}),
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
  });
}
