import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  claudeNativeMemoryOptions,
  codexNativeMemoryThreadConfig,
} from '@canopy/execution-engine/node/lib/native-memory';
import { readChatLearningPreferences } from '@canopy/core-runtime/node/memory/transcript-learning/gate';
import { resetResolvedCanopyDataDirForTests } from '@canopy/execution-engine/canopy-paths';
import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import { flushPendingUsage } from '../memory/local/usage';
import { getPreferencesFilePath } from '../lib/paths';

const MEMORY_ON = JSON.stringify({
  version: 1,
  preferences: { localMemoryEnabled: true },
});

export const SAVED_PREFERENCES = [
  [
    'both files are damaged',
    { first: '{"version":1,"pref', lastGood: '{' },
    false,
  ],
  ['the last good copy says on', { first: '{', lastGood: MEMORY_ON }, true],
  ['there are none', {}, true],
] as const;

export async function savePreferenceFiles({
  first,
  lastGood,
  saveRecord,
}: {
  readonly first?: string;
  readonly lastGood?: string;
  readonly saveRecord?: string;
}): Promise<void> {
  const filePath = getPreferencesFilePath();
  const folder = dirname(filePath);
  await mkdir(folder, { recursive: true });
  for (const [path, content] of [
    [filePath, first],
    [join(folder, 'preferences.last-good.json'), lastGood],
    [join(folder, 'preferences.generation.json'), saveRecord],
  ] as const) {
    await rm(path, { force: true });
    if (content !== undefined) await writeFile(path, content, 'utf8');
  }
}

export function registerDamagedPreferencesMemorySuite(): void {
  describe("Canopy's memory in Electron main when the saved preferences are damaged (CAN-9908)", () => {
    const PROJECT = 'damaged-prefs-project';
    const location = { projectId: PROJECT, worktreeId: 'wt-1' };
    const asked = {
      ...location,
      userText: 'Which notebook should I buy for the trip?',
    };
    const DISABLED = { payload: { code: 'core.memory.disabled' } };
    let root: string;
    let before: string | undefined;

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'damaged-prefs-')));
      before = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = root;
      resetResolvedCanopyDataDirForTests();
      const { resetPreferencesLoadErrorForTests } =
        await import('../lib/preferences-store');
      resetPreferencesLoadErrorForTests();
      const workspace = join(root, 'workspaces', PROJECT);
      await mkdir(workspace, { recursive: true });
      await writeFile(
        join(workspace, 'workspace.json'),
        JSON.stringify({ version: 1, type: 'single-repo', repos: [] }),
        'utf8',
      );
    });
    afterEach(async () => {
      await flushPendingUsage();
      jest.restoreAllMocks();
      const { resetPreferencesLoadErrorForTests } =
        await import('../lib/preferences-store');
      resetPreferencesLoadErrorForTests();
      if (before === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = before;
      resetResolvedCanopyDataDirForTests();
      await rm(root, { recursive: true, force: true });
    });

    const prepareChatMemory = async (): Promise<string | undefined> => {
      const { createDaemonTurnMemory } =
        await import('../../../../core-daemon/src/chat-turn-memory');
      const memory = createDaemonTurnMemory({
        dataRoot: root,
        readPreferences: async () => ({
          localMemoryEnabled: (await readChatLearningPreferences(root))
            .localMemoryEnabled,
          orgMemoryInjectionEnabled: false,
        }),
        memoryPolicy: () =>
          Promise.resolve({
            kind: 'scoped' as const,
            workspaceId: PROJECT,
            privateMemory: false,
          }),
        readQueryContext: () =>
          Promise.resolve({ messages: [], description: null }),
        onError: (error) => {
          throw error;
        },
      });
      const { block } = await memory.prepare({
        scope: {
          workspaceId: PROJECT,
          worktreeId: location.worktreeId,
          chatId: 'chat',
        },
        messageId: 'message',
        userText: asked.userText,
        initiationSource: 'user',
        startedAtMs: Date.now(),
      });
      return block;
    };

    const remember = async (
      scope: LocalMemoryScopeRequest,
      note: string,
    ): Promise<void> => {
      const { localMemoryStore } = await import('../memory/local/memory-store');
      const { dir } = localMemoryStore.resolve(scope);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'MEMORY.md'), `# Memory\n\n- ${note}\n`);
    };

    describe.each(SAVED_PREFERENCES)('when %s', (_state, files, on) => {
      beforeEach(() => savePreferenceFiles(files));

      it('puts saved memories into a chat only while memory is on', async () => {
        await remember({ scope: 'user' }, 'The person likes teal notebooks.');
        const memory = await prepareChatMemory();
        if (on) expect(memory).toContain('teal notebooks');
        else expect(memory).toBeUndefined();
      });

      it("puts a Bot's saved memories into its chat only while memory is on", async () => {
        const gate = await import('../bots/gate');
        jest.spyOn(gate, 'isBotsExperimentEnabled').mockReturnValue(true);
        await remember(
          { scope: 'bot', botId: 'app_advisor' },
          'The person ships on Fridays.',
        );
        const { prepareBotMemoryContext } =
          await import('../memory/local/prepare');
        const memory = await prepareBotMemoryContext({
          ...asked,
          projectId: 'app-advisor',
        });
        if (on) expect(memory?.renderedBlock).toContain('ships on Fridays');
        else expect(memory).toBeNull();
      });

      it('serves the memory tools main answers itself only while memory is on', async () => {
        const [
          { createCoreMemoryAdapter },
          { CHAT_LEARNING_SCHEDULER_CALLER },
        ] = await Promise.all([
          import('../canopy-runtime/core-memory-adapter'),
          import('../memory/local/transcript-learning-caller'),
        ]);
        const learn =
          createCoreMemoryAdapter().instructions?.['core.memory.chats.learn'];
        if (!learn) throw new Error('No chat learning.');
        const metadata = { idempotencyKey: 'learn-1' };
        await expect(
          learn(
            { memory: 'workspace', _meta: metadata },
            {
              caller: CHAT_LEARNING_SCHEDULER_CALLER,
              requestId: 'learn-1',
              signal: new AbortController().signal,
              metadata,
            },
          ),
        ).rejects.toMatchObject(
          on ? { payload: { kind: 'invalid_argument' } } : DISABLED,
        );
      });

      it('searches past chats in main only while memory is on', async () => {
        const { createCoreMemoryChatsAdapter } =
          await import('../canopy-runtime/core-memory-chats-adapter');
        const search =
          createCoreMemoryChatsAdapter().queries?.['core.memory.chats.search'];
        if (!search) throw new Error('No chat memory search.');
        await expect(
          search(
            {
              scope: {
                workspaceId: 'no-such-project',
                worktreeId: 'wt-1',
                chatId: 'chat-1',
              },
              query: 'notebook',
              limit: 5,
            },
            {
              caller: {
                principalId: 'another-caller',
                clientInstanceId: 'desktop-main',
                authorityId: 'local-desktop',
                interfaceKind: 'mcp',
                grants: ['core.memory.read'],
              },
              requestId: 'search-1',
              signal: new AbortController().signal,
              metadata: {},
            },
          ),
        ).rejects.toMatchObject(
          on
            ? { payload: { code: 'core.memory.policyUnavailable' } }
            : DISABLED,
        );
      });

      it('writes a profile from chat titles only while memory is on', async () => {
        const { refreshChatHistoryProfile } =
          await import('../memory/local/chat-history-profile-refresh');
        await expect(
          refreshChatHistoryProfile({ projects: [], chats: [] }),
        ).resolves.toEqual({ status: on ? 'no-titles' : 'disabled' });
      });

      it('tidies memory only while memory is on', async () => {
        const models = await import('../memory/local/helper-model');
        const resolveModel = jest
          .spyOn(models, 'resolveLocalMemoryRunModel')
          .mockResolvedValue({
            refusal: { result: 'failed', reason: 'no model in this test' },
          });
        const { resolveQueuedRunModel } =
          await import('../memory/local/manual-consolidation-trigger');
        await expect(resolveQueuedRunModel({ scope: 'user' })).resolves.toEqual(
          {
            refusal: on
              ? { result: 'failed', reason: 'no model in this test' }
              : { result: 'skipped', reason: 'local-memory-disabled' },
          },
        );
        expect(resolveModel).toHaveBeenCalledTimes(on ? 1 : 0);
      });

      it('tells the other agents about the memory tools only while memory is on', async () => {
        const [
          { canopyMemoryPromptNudge },
          { createDesktopAgentProviderHostPorts },
        ] = await Promise.all([
          import('../lib/canopy-memory-setting'),
          import('../agent-host-adapters/desktop-agent-providers-host'),
        ]);
        const { copilot, opencode } = createDesktopAgentProviderHostPorts();
        for (const prompt of [
          await canopyMemoryPromptNudge(true),
          await copilot.tools.buildLocalMemoryPromptNudge(true),
          await opencode.tools.buildLocalMemoryPromptNudge(true),
        ])
          if (on) expect(prompt).toContain('Always call SaveMemory');
          else expect(prompt).toBeUndefined();
      });

      it("keeps Claude's and Codex's own memory off", async () => {
        const { readLocalMemoryEnabledPreference } =
          await import('../lib/preferences-store');
        const answer = await readLocalMemoryEnabledPreference();
        expect(claudeNativeMemoryOptions(answer, undefined, {})).toEqual({
          settings: { autoMemoryEnabled: false },
        });
        expect(codexNativeMemoryThreadConfig(answer, {})).toEqual({
          'features.memories': false,
        });
      });
    });

    it.each([
      ['as new as the latest save', 4, '{"version":1,"generation":4}', true],
      ['older than the latest save', 4, '{"version":1,"generation":5}', false],
      ['numbered, without a save record', 4, undefined, false],
      ['from before saves were numbered', undefined, undefined, true],
      ['with a damaged save record', 4, '{"version":1,"gen', false],
    ] as const)(
      'with damaged preferences and a last good copy that says on, %s, answers like core-daemon',
      async (_copy, generation, saveRecord, on) => {
        await savePreferenceFiles({
          first: '{"version":1,"pref',
          lastGood: JSON.stringify({
            version: 1,
            generation,
            preferences: { localMemoryEnabled: true },
          }),
          saveRecord,
        });
        const { canopyMemoryEnabled } =
          await import('../lib/canopy-memory-setting');
        await expect(
          canopyMemoryEnabled({ localMemoryEnabled: true }),
        ).resolves.toBe(on);
        await expect(readChatLearningPreferences(root)).resolves.toMatchObject({
          localMemoryEnabled: on,
        });

        await remember({ scope: 'user' }, 'The person likes teal notebooks.');
        const memory = await prepareChatMemory();
        if (on) expect(memory).toContain('teal notebooks');
        else expect(memory).toBeUndefined();

        const store = await import('../lib/preferences-store');
        await expect(store.readLocalMemoryEnabledPreference()).resolves.toBe(
          true,
        );

        const [gate, { DEFAULT_PREFERENCES }, { chatLearningEnabled }] =
          await Promise.all([
            import('@canopy/core-runtime/node/memory/transcript-learning/gate'),
            import('@canopy/desktop-shared/node/preferences/defaults'),
            import('../memory/local/transcript-learning-recorder'),
          ]);
        jest.spyOn(gate, 'isChatLearningFlagEnabled').mockReturnValue(true);
        jest.spyOn(store, 'readPreferencesFile').mockResolvedValue({
          ...DEFAULT_PREFERENCES,
          localMemoryEnabled: true,
          localMemoryLearnFromChats: true,
        });
        await expect(chatLearningEnabled()).resolves.toBe(on);
      },
    );

    it('follows a saved "off" that can be read again before core-daemon has read it', async () => {
      const { registerHostAuthoritySource } =
        await import('../lib/preference-host-authority');
      const { refreshChatHistoryProfile } =
        await import('../memory/local/chat-history-profile-refresh');
      const store = await import('../lib/preferences-store');
      const { DEFAULT_PREFERENCES } =
        await import('@canopy/desktop-shared/node/preferences/defaults');
      jest.spyOn(store, 'readPreferencesFile').mockResolvedValue({
        ...DEFAULT_PREFERENCES,
        localMemoryEnabled: true,
      });
      await savePreferenceFiles({
        first: JSON.stringify({
          version: 1,
          preferences: { localMemoryEnabled: false },
        }),
      });
      const unregister = registerHostAuthoritySource(() => ({
        kind: 'unconfirmed',
        served: DEFAULT_PREFERENCES,
        acknowledged: [],
        pending: {
          revokedFlows: [],
          consentWithdrawn: false,
          declinedAtOnboarding: false,
        },
      }));
      try {
        await expect(
          refreshChatHistoryProfile({ projects: [], chats: [] }),
        ).resolves.toEqual({ status: 'disabled' });
      } finally {
        unregister();
      }
    });
  });
}
