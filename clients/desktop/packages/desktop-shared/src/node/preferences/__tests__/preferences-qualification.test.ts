import {
  SAME_AS_DEFAULT_TASK_MODEL,
  type ModelPreferenceFallback,
  type ModelSourceHydration,
  type PreferencesModelFacts,
  type PreferencesModelStatus,
} from '@canopy/protocol/preferences';
import { modelPreferenceFallbacks } from '@canopy/core-runtime/node/preferences/domain';
import {
  DEFAULT_SUMMARY_FALLBACK_MODEL,
  DEFAULT_SUMMARY_MODEL,
  getProviderForModel,
  initClaudeModels,
  initCodexModels,
  initOllamaModels,
  resolveKnownModel,
} from '../../../types';
import { DEFAULT_PREFERENCES } from '../defaults';
import * as NormalizationEnvironment from '../normalization-environment';
import { createCatalogPreferencesModelFacts } from '../catalog-model-facts';
import {
  normalizeProviderDefaults,
  normalizeRuntimeLimits,
  normalizeUserSelectedModel,
} from '../model-normalizers';
import {
  normalizeWindowBounds,
  normalizeAppAdvisorDialogBounds,
  normalizeChatTabPluginSelections,
  normalizeInAppNotifications,
  normalizeNativeProviderAccounts,
  normalizeDataSharingOptInHints,
  normalizeDataSharingOptInHistory,
  normalizeChatDetailPreference,
  normalizeAccountProxyConnection,
} from '../record-normalizers';
import { normalizePreferences } from '../normalize-preferences';
import { mergePreferenceUpdate } from '../merge-preference-update';
import { SUGGESTION_IDS } from '@canopy/protocol/suggestions';

describe('preference helper qualification (CAN-4471)', () => {
  let ollamaEnabled = false;

  beforeEach(() => {
    ollamaEnabled = false;
    initClaudeModels([
      { id: 'opus[1m]', label: 'Opus' },
      { id: 'sonnet', label: 'Sonnet' },
    ]);
    initCodexModels([{ id: 'gpt-6.1-sol', label: 'Codex default' }]);
    initOllamaModels([
      {
        id: 'ollama-qwen3-coder',
        rawModelId: 'qwen3-coder',
        label: 'qwen3-coder',
        show: { capabilities: ['completion', 'tools'] },
      },
    ]);
    NormalizationEnvironment.installPreferencesNormalizationEnvironment(
      createCatalogPreferencesModelFacts({
        status: (model) =>
          resolveKnownModel(model) ? 'available' : 'unavailable',
        ollamaEnabled: () => ollamaEnabled,
        shortcutPlatform: () => 'darwin',
      }),
    );
  });

  it('throws until a host installs an environment', () => {
    jest.isolateModules(() => {
      const environment = jest.requireActual<typeof NormalizationEnvironment>(
        '../normalization-environment',
      );
      expect(() => environment.preferencesNormalizationEnvironment()).toThrow(
        new Error(
          'Preferences normalization has no host environment; call installPreferencesNormalizationEnvironment first.',
        ),
      );
    });
  });

  it('a later install replaces the earlier one', () => {
    jest.isolateModules(() => {
      const environment = jest.requireActual<typeof NormalizationEnvironment>(
        '../normalization-environment',
      );
      environment.installPreferencesNormalizationEnvironment(
        createCatalogPreferencesModelFacts({
          status: () => 'unavailable',
          ollamaEnabled: () => false,
          shortcutPlatform: () => 'darwin',
        }),
      );
      environment.installPreferencesNormalizationEnvironment(
        createCatalogPreferencesModelFacts({
          status: () => 'unavailable',
          ollamaEnabled: () => false,
          shortcutPlatform: () => 'win32',
        }),
      );
      expect(
        environment.preferencesNormalizationEnvironment().shortcutPlatform(),
      ).toBe('win32');
    });
  });

  it('keeps saved model choices and effort when the catalog is unavailable', () => {
    initClaudeModels([]);
    initCodexModels([]);
    initOllamaModels([]);
    const saved = {
      claude: { model: 'sonnet', thinkingLevel: 'max' },
      codex: { model: 'gpt-6-astra', thinkingLevel: 'ultra' },
      ollama: { model: 'ollama-offline-model', thinkingLevel: 'high' },
      aiCredits: { model: 'org-gateway/offline-model', thinkingLevel: 'high' },
    };
    const normalized = normalizeProviderDefaults(
      { defaultChatProvider: 'ollama', defaultChatModelByProvider: saved },
      'persisted',
    );
    expect(normalized.defaultChatProvider).toBe('ollama');
    expect(normalized.defaultChatModelByProvider).toEqual(saved);
  });

  it('uses current Ollama support when projecting runtime provider defaults', () => {
    const saved = {
      defaultChatProvider: 'ollama',
      defaultChatModelByProvider: {
        claude: { model: 'sonnet', thinkingLevel: 'high' },
        codex: { model: 'gpt-6.1-sol', thinkingLevel: 'high' },
        ollama: { model: 'ollama-qwen3-coder', thinkingLevel: 'high' },
        aiCredits: null,
      },
    };
    const disabled = normalizeProviderDefaults(saved, 'runtime');
    expect(disabled.defaultChatProvider).toBe('claude');
    expect(disabled.defaultChatModelByProvider.ollama).toBeNull();
    ollamaEnabled = true;
    const enabled = normalizeProviderDefaults(saved, 'runtime');
    expect(enabled.defaultChatProvider).toBe('ollama');
    expect(enabled.defaultChatModelByProvider.ollama).toEqual({
      model: 'ollama-qwen3-coder',
      thinkingLevel: 'high',
    });
  });

  it('preserves unavailable user choices only for persisted or explicit retention', () => {
    const defaults = { stored: 'haiku', providerAware: (): string => 'sonnet' };
    expect(
      normalizeUserSelectedModel(
        'ollama-offline-model',
        true,
        defaults,
        'persisted',
      ),
    ).toEqual({ model: 'ollama-offline-model', setByUser: true });
    expect(
      normalizeUserSelectedModel(
        'ollama-offline-model',
        true,
        defaults,
        'runtime',
        {
          keepUnavailableChoice: true,
        },
      ),
    ).toEqual({ model: 'ollama-offline-model', setByUser: true });
    expect(
      normalizeUserSelectedModel(
        'ollama-offline-model',
        true,
        defaults,
        'runtime',
      ),
    ).toEqual({ model: 'sonnet', setByUser: false });
    expect(
      normalizeUserSelectedModel('opus[1m]', false, defaults, 'runtime'),
    ).toEqual({ model: 'sonnet', setByUser: false });
  });

  it('keeps runtime limit bounds, nullable caps and valid pressure ordering', () => {
    expect(
      normalizeRuntimeLimits({
        scriptTimeoutMinutes: 90,
        auditRetentionDays: 0,
        maxActiveChatTurns: null,
        maxActivePipelineExecutions: 200,
        memoryPressureWarningThresholdBytes: 5 * 1024 * 1024 * 1024,
        memoryPressureCriticalThresholdBytes: 4 * 1024 * 1024 * 1024,
      }),
    ).toMatchObject({
      scriptTimeoutMinutes: 30,
      auditRetentionDays: 1,
      maxActiveChatTurns: null,
      maxActivePipelineExecutions: 100,
      memoryPressureWarningThresholdBytes: 2 * 1024 * 1024 * 1024,
      memoryPressureCriticalThresholdBytes: 4 * 1024 * 1024 * 1024,
    });
  });

  it('preserves window coordinates and the separate window size floors', () => {
    const bounds = { x: -500, y: -200, width: 800, height: 500 };
    expect(normalizeWindowBounds(bounds)).toEqual(bounds);
    expect(normalizeWindowBounds({ ...bounds, width: 799 })).toBeNull();
    expect(normalizeWindowBounds({ ...bounds, height: Infinity })).toBeNull();
    const advisor = { x: 10, y: 20, width: 360, height: 360 };
    expect(normalizeAppAdvisorDialogBounds(advisor)).toEqual(advisor);
    expect(
      normalizeAppAdvisorDialogBounds({ ...advisor, width: 359 }),
    ).toBeNull();
  });

  it('normalizes saved selections, legacy collections and HTTP auth targets', () => {
    const target = {
      kind: 'standalone',
      serverId: 'server',
      configId: 'config',
    };
    expect(
      normalizeChatTabPluginSelections({
        collectionIds: ['current', 'shared'],
        bundleIds: ['shared', 'legacy'],
        skillRefs: [
          { sourceId: ' source ', skillName: ' skill ' },
          { sourceId: 'source', skillName: 'skill' },
          { sourceId: '', skillName: 'invalid' },
        ],
        mcpHttpAuthPreferences: [
          { target, handler: 'canopy' },
          { target, handler: 'provider' },
          { target, handler: 'invalid' },
        ],
      }),
    ).toEqual({
      collectionIds: ['current', 'shared', 'legacy'],
      skillRefs: [{ sourceId: 'source', skillName: 'skill' }],
      pluginRefs: [],
      mcpServerRefs: [],
      mcpHttpAuthPreferences: [{ target, handler: 'provider' }],
    });
  });

  it('retains explicit notification corners and migrates the legacy toggle', () => {
    expect(
      normalizeInAppNotifications(undefined, {
        showInAppChatActivityToasts: false,
      }),
    ).toMatchObject({ enabled: false });
    expect(
      normalizeInAppNotifications({ placement: 'bottom-right' }, undefined),
    ).not.toHaveProperty('placement');
    expect(
      normalizeInAppNotifications(
        { placement: 'bottom-right', placementChosen: true },
        undefined,
      ),
    ).toMatchObject({ placement: 'bottom-right', placementChosen: true });
  });

  it('keeps native account metadata and canonical opt-in timestamps', () => {
    expect(
      normalizeNativeProviderAccounts({
        claude: {
          accountKey: ' account ',
          changedAt: 10,
          subscriptionRestoredAt: -1,
        },
        codex: { accountKey: '' },
      }),
    ).toEqual({ claude: { accountKey: 'account', changedAt: 10 } });
    expect(
      normalizeDataSharingOptInHints({
        statistics: { dismissedAt: '2026-01-01T01:00:00+01:00' },
        'feed-activity': { dismissedAt: 'invalid' },
        unknown: { dismissedAt: '2026-01-01' },
      }),
    ).toEqual({ statistics: { dismissedAt: '2026-01-01T00:00:00.000Z' } });
    expect(
      normalizeDataSharingOptInHistory([
        { enabledAt: '2026-02-01', sharing: {} },
        { enabledAt: 'invalid', sharing: {} },
        { enabledAt: '2026-01-01', sharing: {} },
      ]),
    ).toEqual([
      {
        enabledAt: '2026-01-01T00:00:00.000Z',
        sharing: {
          transcripts: 'off',
          plans: 'off',
          metadata: 'off',
          summaries: 'off',
        },
      },
      {
        enabledAt: '2026-02-01T00:00:00.000Z',
        sharing: {
          transcripts: 'off',
          plans: 'off',
          metadata: 'off',
          summaries: 'off',
        },
      },
    ]);
  });

  it('keeps saved chat detail ahead of the retired switches', () => {
    expect(normalizeChatDetailPreference(undefined)).toBe('recent');
    expect(
      normalizeChatDetailPreference({ chatGroupToolCallsEnabled: true }),
    ).toBe('compact');
    expect(
      normalizeChatDetailPreference({
        chatLiveStepWindowEnabled: true,
        chatGroupToolCallsEnabled: true,
      }),
    ).toBe('recent');
    expect(
      normalizeChatDetailPreference({
        chatDetail: 'detailed',
        chatGroupToolCallsEnabled: true,
      }),
    ).toBe('detailed');
  });

  it('validates and normalizes the persisted account proxy connection', () => {
    const connection = {
      id: 'proxy-1234',
      kind: 'server',
      url: 'example.com/v1/',
    };
    expect(normalizeAccountProxyConnection(connection)).toEqual({
      id: 'proxy-1234',
      kind: 'server',
      url: 'https://example.com',
    });
    expect(
      normalizeAccountProxyConnection({
        ...connection,
        url: 'http://example.com',
      }),
    ).toBeNull();
    expect(
      normalizeAccountProxyConnection({ ...connection, kind: 'invalid' }),
    ).toBeNull();
  });

  it('turns the account proxy on by default and keeps a turned-off proxy off', () => {
    const connection = {
      id: 'proxy-1234',
      kind: 'local' as const,
      url: 'http://127.0.0.1:8317',
    };
    const enabled = (data: Record<string, unknown> | undefined): boolean =>
      normalizePreferences(data, 'persisted').accountProxyEnabled === true;
    // Fresh, and every profile the retired Labs opt-in stored as off before
    // it connected anything.
    expect(enabled(undefined)).toBe(true);
    expect(enabled({ accountProxyEnabled: false })).toBe(true);
    expect(
      enabled({
        accountProxyEnabled: true,
        accountProxyConnection: connection,
      }),
    ).toBe(true);
    // Connected, then turned off: stays off with its connection kept.
    const off = normalizePreferences(
      { accountProxyEnabled: false, accountProxyConnection: connection },
      'persisted',
    );
    expect(off.accountProxyEnabled).toBe(false);
    expect(off.accountProxyConnection?.id).toBe('proxy-1234');

    // The Settings switch marks its choice, which then holds with or
    // without a connection, including while one is replaced or removed.
    const context = {
      loadError: null,
      migrationTimestamp: (): string => '2026-01-01T00:00:00.000Z',
    };
    const on = normalizePreferences(
      { accountProxyConnection: connection },
      'persisted',
    );
    const turnedOff = mergePreferenceUpdate(
      on,
      { accountProxyEnabled: false, accountProxyEnabledSetByUser: true },
      context,
    );
    expect(turnedOff.accountProxyEnabled).toBe(false);
    const cleared = mergePreferenceUpdate(
      turnedOff,
      { accountProxyConnection: null },
      context,
    );
    expect(cleared.accountProxyEnabled).toBe(false);
    expect(
      mergePreferenceUpdate(
        cleared,
        { accountProxyEnabled: true, accountProxyEnabledSetByUser: true },
        context,
      ).accountProxyEnabled,
    ).toBe(true);
    // Turned off with no connection yet, as the switch saves while setup
    // replaces one: still off.
    expect(
      enabled({
        accountProxyEnabled: false,
        accountProxyEnabledSetByUser: true,
      }),
    ).toBe(false);
  });

  it('keeps corrupt onboarding records distinct from never-initialized records', () => {
    const fresh = normalizePreferences(undefined, 'persisted');
    expect(fresh.planModeHint).toEqual({ version: 1, generation: 0 });
    expect(fresh.githubStarPrompt).toBeDefined();
    const corrupt = normalizePreferences(
      { planModeHint: { version: 2 }, githubStarPrompt: { version: 2 } },
      'persisted',
    );
    expect(corrupt).not.toHaveProperty('planModeHint');
    expect(corrupt).not.toHaveProperty('githubStarPrompt');
    expect(() =>
      mergePreferenceUpdate(
        corrupt,
        {},
        { loadError: null, migrationTimestamp: (): string => '' },
      ),
    ).toThrow(
      'Plan mode hint preferences could not be read; preferences were not changed.',
    );
  });

  it('blocks onboarding patches when the merge context has a load error', () => {
    const existing = normalizePreferences(undefined, 'persisted');
    const context = {
      loadError: {
        timestamp: '2026-01-01T00:00:00.000Z',
        reason: 'parse' as const,
        message: 'Invalid saved preferences',
        filePath: '/unused/preferences.json',
      },
      migrationTimestamp: (): string => '2026-01-01T00:00:00.000Z',
    };
    expect(() =>
      mergePreferenceUpdate(
        existing,
        { planModeHint: existing.planModeHint },
        context,
      ),
    ).toThrow(
      'Preferences could not be read; the plan mode hint was not changed.',
    );
    expect(() =>
      mergePreferenceUpdate(
        existing,
        { githubStarPrompt: existing.githubStarPrompt },
        context,
      ),
    ).toThrow(
      'Preferences could not be read; the GitHub star prompt was not changed.',
    );
  });

  it('calls the notification migration timestamp lazily and retains the first answer', () => {
    const existing = normalizePreferences(
      { osNotifications: { enabled: false } },
      'persisted',
    );
    const migrationTimestamp = jest.fn(() => '2026-01-01T00:00:00.000Z');
    const context = { loadError: null, migrationTimestamp };
    mergePreferenceUpdate(existing, {}, context);
    expect(migrationTimestamp).not.toHaveBeenCalled();
    const enabled = mergePreferenceUpdate(
      existing,
      {
        osNotifications: { ...existing.osNotifications, enabled: true },
      },
      context,
    );
    expect(enabled.osNotificationOfferAnsweredAt).toBe(
      '2026-01-01T00:00:00.000Z',
    );
    expect(migrationTimestamp).toHaveBeenCalledTimes(1);
    const retained = mergePreferenceUpdate(
      enabled,
      {
        osNotifications: { ...enabled.osNotifications, enabled: false },
        osNotificationOfferAnsweredAt: '2026-02-01T00:00:00.000Z',
      },
      context,
    );
    expect(retained.osNotificationOfferAnsweredAt).toBe(
      '2026-01-01T00:00:00.000Z',
    );
    expect(migrationTimestamp).toHaveBeenCalledTimes(1);
  });

  it('retains saved models on unrelated patches and validates new handoff selections', () => {
    // The chat title model is set through Settings › Models' small tasks
    // model (2026-11-23), which projects onto `summaryModel`.
    const existing = normalizePreferences(
      {
        taskModels: {
          smallTasks: 'org-gateway/offline-model',
          codeReview: null,
          gitWriting: null,
          memory: null,
          orchestrator: null,
        },
      },
      'persisted',
    );
    const context = {
      loadError: null,
      migrationTimestamp: (): string => '2026-01-01T00:00:00.000Z',
    };
    expect(mergePreferenceUpdate(existing, {}, context)).toMatchObject({
      summaryModel: 'org-gateway/offline-model',
      summaryModelSetByUser: true,
    });
    expect(() =>
      mergePreferenceUpdate(
        existing,
        {
          handoffSummaryModel: 'org-gateway/other-offline-model',
        },
        context,
      ),
    ).toThrow('Choose an available conversation handoff model in Settings.');
  });

  it('timestamps suggestion dismissals inside the merge instead of trusting the patch', () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const existing = normalizePreferences(undefined, 'persisted');
      const id = SUGGESTION_IDS[0];
      const next = mergePreferenceUpdate(
        existing,
        {
          suggestions: {
            ...existing.suggestions,
            dismissed: {
              ...existing.suggestions.dismissed,
              [id]: '2025-01-01T00:00:00.000Z',
            },
          },
        },
        {
          loadError: null,
          migrationTimestamp: (): string => '2026-01-01T00:00:00.000Z',
        },
      );
      expect(next.suggestions.dismissed[id]).toBe('2026-01-01T00:00:00.000Z');
    } finally {
      jest.useRealTimers();
    }
  });

  it('derives the onboarding analytics decline in main, only in the consent-accepting commit', () => {
    const context = {
      loadError: null,
      migrationTimestamp: (): string => '2026-01-01T00:00:00.000Z',
    };
    const fresh = normalizePreferences(undefined, 'persisted');
    expect(fresh.usageAnalyticsDeclinedAtOnboarding).toBe(false);
    const consent = {
      legalConsentAcceptedAt: '2026-11-24T00:00:00.000Z',
      legalConsentTosVersion: '1',
      dataChoicesConfirmedAt: '2026-11-24T00:00:00.000Z',
    };
    // Accepting with Usage analytics turned off marks the decline.
    const declined = mergePreferenceUpdate(
      fresh,
      {
        ...consent,
        usageData: { ...fresh.usageData, productAnalytics: false },
      },
      context,
    );
    expect(declined.usageAnalyticsDeclinedAtOnboarding).toBe(true);
    expect(declined.dataChoicesConfirmedAt).toBe(
      consent.dataChoicesConfirmedAt,
    );
    // Accepting with it left on does not, whatever the caller sends.
    expect(
      mergePreferenceUpdate(
        fresh,
        { ...consent, usageAnalyticsDeclinedAtOnboarding: true },
        context,
      ).usageAnalyticsDeclinedAtOnboarding,
    ).toBe(false);
    // Already off before the gate (an earlier Settings opt-out restored after
    // a recovery): accepting keeps it an ordinary opt-out.
    const alreadyOff = normalizePreferences(
      { usageData: { ...fresh.usageData, productAnalytics: false } },
      'persisted',
    );
    expect(
      mergePreferenceUpdate(
        alreadyOff,
        { ...consent, usageData: alreadyOff.usageData },
        context,
      ).usageAnalyticsDeclinedAtOnboarding,
    ).toBe(false);
    // A later commit cannot set it either: only the accepting commit derives.
    const accepted = mergePreferenceUpdate(fresh, consent, context);
    expect(
      mergePreferenceUpdate(
        accepted,
        {
          usageData: { ...accepted.usageData, productAnalytics: false },
          usageAnalyticsDeclinedAtOnboarding: true,
        },
        context,
      ).usageAnalyticsDeclinedAtOnboarding,
    ).toBe(false);
    // A caller cannot clear it, but turning analytics on does.
    expect(
      mergePreferenceUpdate(
        declined,
        { usageAnalyticsDeclinedAtOnboarding: false },
        context,
      ).usageAnalyticsDeclinedAtOnboarding,
    ).toBe(true);
    const optedIn = mergePreferenceUpdate(
      declined,
      { usageData: { ...declined.usageData, productAnalytics: true } },
      context,
    );
    expect(optedIn.usageAnalyticsDeclinedAtOnboarding).toBe(false);
    // Normalization drops a stored flag that analytics on contradicts.
    expect(
      normalizePreferences(
        { usageAnalyticsDeclinedAtOnboarding: true },
        'persisted',
      ).usageAnalyticsDeclinedAtOnboarding,
    ).toBe(false);
  });

  it('merges organization sharing notices per key and keeps an empty map', () => {
    const context = {
      loadError: null,
      migrationTimestamp: (): string => '2026-01-01T00:00:00.000Z',
    };
    const fresh = normalizePreferences(undefined, 'persisted');
    expect(fresh).not.toHaveProperty('orgSharingNoticesSeen');
    const seeded = mergePreferenceUpdate(
      fresh,
      { orgSharingNoticesSeen: {} },
      context,
    );
    expect(seeded.orgSharingNoticesSeen).toEqual({});
    expect(
      normalizePreferences({ orgSharingNoticesSeen: {} }, 'persisted')
        .orgSharingNoticesSeen,
    ).toEqual({});
    const first = mergePreferenceUpdate(
      seeded,
      { orgSharingNoticesSeen: { 'org-a': 'metadata' } },
      context,
    );
    // A stale window writing another organization keeps the first entry.
    const second = mergePreferenceUpdate(
      first,
      { orgSharingNoticesSeen: { 'org-b': 'plans,transcripts' } },
      context,
    );
    expect(second.orgSharingNoticesSeen).toEqual({
      'org-a': 'metadata',
      'org-b': 'plans,transcripts',
    });
    // An incoming key replaces that organization's signature.
    expect(
      mergePreferenceUpdate(
        second,
        { orgSharingNoticesSeen: { 'org-a': 'metadata,plans' } },
        context,
      ).orgSharingNoticesSeen,
    ).toEqual({ 'org-a': 'metadata,plans', 'org-b': 'plans,transcripts' });
    // An unrelated save keeps the map.
    expect(
      mergePreferenceUpdate(second, {}, context).orgSharingNoticesSeen,
    ).toEqual(second.orgSharingNoticesSeen);
  });

  // One default model for new chats (Settings, Models, #10559) replaces the
  // code default and the standalone (Cowork) default of earlier releases. The
  // chat-scope default, which a saved schedule that names no model resolves
  // from, follows the code default, except for a local (Ollama) Cowork
  // default beside a hosted code default: that one becomes the one default.
  describe('the one default of a profile that stored two', () => {
    const local = { model: 'ollama-qwen3-coder', thinkingLevel: 'low' };
    const codeLocal = { model: 'ollama-llama3', thinkingLevel: 'off' };
    const cowork = {
      claude: { model: 'sonnet', thinkingLevel: 'low' },
      codex: { model: 'gpt-6.1-sol', thinkingLevel: 'medium' },
      aiCredits: null,
    };
    const code = {
      claude: { model: 'opus[1m]', thinkingLevel: 'high' },
      codex: { model: 'gpt-6.1-sol', thinkingLevel: 'high' },
      aiCredits: null,
    };
    const stored = (
      coworkProvider: string,
      codeProvider: string,
      codeOllama: typeof local | null,
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      defaultChatProvider: coworkProvider,
      defaultChatModelByProvider: { ...cowork, ollama: local },
      defaultWorktreeProvider: codeProvider,
      defaultWorktreeModelByProvider: { ...code, ollama: codeOllama },
      ...extra,
    });

    it.each([
      [
        'a local Cowork default beside a hosted code default',
        stored('ollama', 'claude', null),
        'ollama',
        local,
      ],
      [
        'the same, over a local model the code map held',
        stored('ollama', 'claude', codeLocal),
        'ollama',
        local,
      ],
      ['both hosted', stored('claude', 'claude', null), 'claude', code.claude],
      [
        'both local',
        stored('ollama', 'ollama', codeLocal),
        'ollama',
        codeLocal,
      ],
      [
        'a local code default beside a hosted Cowork default',
        stored('claude', 'ollama', codeLocal),
        'ollama',
        codeLocal,
      ],
      [
        'a profile that already stores the Models choices',
        stored('ollama', 'claude', null, {
          taskModels: { smallTasks: null },
        }),
        'claude',
        code.claude,
      ],
    ])('%s', (_name, profile, provider, selection) => {
      const prefs = normalizePreferences(profile, 'persisted');
      expect(prefs.defaultWorktreeProvider).toBe(provider);
      expect(prefs.defaultChatProvider).toBe(provider);
      expect(prefs.defaultChatModelByProvider).toEqual(
        prefs.defaultWorktreeModelByProvider,
      );
      expect(
        prefs.defaultChatModelByProvider[prefs.defaultChatProvider],
      ).toEqual(selection);
      // The code default's hosted picks stay in the map either way.
      expect(prefs.defaultWorktreeModelByProvider).toMatchObject(code);
      // Written with the first save, and never decided again.
      const saved = mergePreferenceUpdate(
        prefs,
        { fileAutoSave: true },
        {
          loadError: null,
          migrationTimestamp: () => '2026-01-01T00:00:00.000Z',
        },
      );
      expect(saved.defaultChatProvider).toBe(provider);
      expect(
        saved.defaultChatModelByProvider[saved.defaultChatProvider],
      ).toEqual(selection);
      expect(normalizePreferences(saved, 'persisted')).toMatchObject({
        defaultWorktreeProvider: provider,
        defaultWorktreeModelByProvider: saved.defaultWorktreeModelByProvider,
        taskModels: saved.taskModels,
      });
    });

    it('keeps a hosted default the person picks afterwards', () => {
      const context = {
        loadError: null,
        migrationTimestamp: (): string => '2026-01-01T00:00:00.000Z',
      };
      const migrated = mergePreferenceUpdate(
        normalizePreferences(stored('ollama', 'claude', null), 'persisted'),
        { fileAutoSave: true },
        context,
      );
      expect(migrated.defaultWorktreeProvider).toBe('ollama');
      const picked = mergePreferenceUpdate(
        migrated,
        {
          defaultWorktreeProvider: 'claude',
          defaultWorktreeModelByProvider:
            migrated.defaultWorktreeModelByProvider,
          defaultChatProvider: 'claude',
          defaultChatModelByProvider: migrated.defaultWorktreeModelByProvider,
        },
        context,
      );
      for (const prefs of [picked, normalizePreferences(picked, 'persisted')]) {
        expect(prefs.defaultWorktreeProvider).toBe('claude');
        expect(prefs.defaultChatProvider).toBe('claude');
        expect(prefs.defaultChatModelByProvider.claude).toEqual(code.claude);
        // The local model stays in the map for when they choose it again.
        expect(prefs.defaultChatModelByProvider.ollama).toEqual(local);
      }
    });
  });

  describe('model facts of the core doing the normalizing', () => {
    const context = {
      loadError: null,
      migrationTimestamp: (): string => '2026-01-01T00:00:00.000Z',
    };
    const catalogFacts = (
      status: (model: string) => PreferencesModelStatus,
    ): PreferencesModelFacts =>
      createCatalogPreferencesModelFacts({
        status,
        ollamaEnabled: () => false,
        shortcutPlatform: () => 'darwin',
      });
    const install = (facts: PreferencesModelFacts): void => {
      NormalizationEnvironment.installPreferencesNormalizationEnvironment(
        facts,
      );
    };
    const offlineSonnet = (model: string): PreferencesModelStatus =>
      resolveKnownModel(model) === 'sonnet' || !resolveKnownModel(model)
        ? 'unavailable'
        : 'available';

    it('replaces an unavailable model in the runtime view and keeps it in the persisted view', () => {
      install(catalogFacts(offlineSonnet));
      // The per-task model keys are chosen through Settings › Models
      // (2026-11-23): `taskModels` projects onto them, and onto the two
      // "set by user" flags.
      const stored = {
        taskModels: {
          smallTasks: 'sonnet',
          codeReview: 'sonnet',
          gitWriting: null,
          memory: 'sonnet',
          orchestrator: null,
        },
      };
      const saved = {
        codeReviewModel: 'sonnet',
        localMemoryModel: 'sonnet',
        localMemoryModelSetByUser: true,
        summaryModel: 'sonnet',
        summaryModelSetByUser: true,
      };
      expect(normalizePreferences(stored, 'persisted')).toMatchObject({
        ...stored,
        ...saved,
      });
      expect(normalizePreferences(stored, 'runtime')).toMatchObject({
        codeReviewModel: DEFAULT_PREFERENCES.codeReviewModel,
        // Memory keeps an unavailable choice; its runs refuse it.
        localMemoryModel: 'sonnet',
        localMemoryModelSetByUser: true,
        summaryModelSetByUser: false,
      });
      // The catalog still registers it: availability is the facts' answer.
      expect(resolveKnownModel('sonnet')).toBe('sonnet');
    });

    // A changed hosted model the core cannot run is replaced at the save. A
    // changed local (Ollama) one is kept as sent (#10559): replacing it would
    // store the hosted fallback as the one default, which a scheduled prompt
    // that names no model takes without showing it.
    it('keeps a changed local default the facts call unavailable, on both scopes', () => {
      install(
        catalogFacts((model) =>
          resolveKnownModel(model) ? 'available' : 'unavailable',
        ),
      );
      const existing = normalizePreferences(undefined, 'persisted');
      expect(existing.defaultWorktreeProvider).toBe('claude');
      const local = {
        model: 'ollama-removed-model',
        thinkingLevel: 'low' as const,
      };
      const byProvider = {
        ...existing.defaultWorktreeModelByProvider,
        ollama: local,
      };
      // As the Models page saves the one default, and as an older client
      // saves the code default alone.
      for (const patch of [
        {
          defaultWorktreeProvider: 'ollama',
          defaultWorktreeModelByProvider: byProvider,
          defaultChatProvider: 'ollama',
          defaultChatModelByProvider: byProvider,
        },
        {
          defaultWorktreeProvider: 'ollama',
          defaultWorktreeModelByProvider: byProvider,
        },
      ] as const) {
        const saved = mergePreferenceUpdate(existing, patch, context);
        expect(saved).toMatchObject({
          defaultWorktreeProvider: 'ollama',
          defaultWorktreeModelByProvider: { ollama: local },
          defaultChatProvider: 'ollama',
          defaultChatModelByProvider: { ollama: local },
        });
        // It stays through a later save that changes another provider's model.
        expect(
          mergePreferenceUpdate(
            saved,
            {
              defaultWorktreeModelByProvider: {
                ...saved.defaultWorktreeModelByProvider,
                claude: { model: 'sonnet', thinkingLevel: 'high' as const },
              },
            },
            context,
          ),
        ).toMatchObject({
          defaultWorktreeProvider: 'ollama',
          defaultChatProvider: 'ollama',
          defaultChatModelByProvider: {
            ollama: local,
            claude: { model: 'sonnet' },
          },
        });
      }
      // A hosted model the core cannot run still takes the default.
      expect(
        mergePreferenceUpdate(
          existing,
          {
            defaultWorktreeModelByProvider: {
              ...existing.defaultWorktreeModelByProvider,
              claude: {
                model: 'claude-retired-model',
                thinkingLevel: 'high' as const,
              },
            },
          },
          context,
        ).defaultWorktreeModelByProvider.claude.model,
      ).toBe(DEFAULT_PREFERENCES.defaultWorktreeModelByProvider.claude.model);
    });

    it('refuses a changed handoff model the facts call unavailable', () => {
      install(catalogFacts(offlineSonnet));
      const existing = normalizePreferences(undefined, 'persisted');
      expect(() =>
        mergePreferenceUpdate(
          existing,
          { handoffSummaryModel: 'sonnet' },
          context,
        ),
      ).toThrow(
        new Error(
          'Choose an available conversation handoff model in Settings.',
        ),
      );
      expect(
        mergePreferenceUpdate(
          existing,
          { handoffSummaryModel: 'opus[1m]' },
          context,
        ).handoffSummaryModel,
      ).toBe('opus[1m]');
    });

    it('resolves the summary default to its fallback on a core without Codex', () => {
      initCodexModels([{ id: DEFAULT_SUMMARY_MODEL, label: 'Codex summary' }]);
      const runtimeSummary = (): string =>
        normalizePreferences(undefined, 'runtime').summaryModel;
      install(catalogFacts(() => 'available'));
      expect(runtimeSummary()).toBe(DEFAULT_SUMMARY_MODEL);
      install({
        ...catalogFacts(() => 'available'),
        resolveKnownModel: (model) => {
          const known = resolveKnownModel(model);
          return known && getProviderForModel(known) === 'codex'
            ? undefined
            : known;
        },
      });
      expect(runtimeSummary()).toBe(DEFAULT_SUMMARY_FALLBACK_MODEL);
      expect(normalizePreferences(undefined, 'persisted').summaryModel).toBe(
        DEFAULT_SUMMARY_MODEL,
      );
    });

    // Automatic follows the core's providers for the Memory and chat title
    // models (Settings, Models, #10559). The same model named by a person, as
    // an older client's Memory or chat title row and the Memory settings
    // operation send it, is therefore a choice and not a repeat.
    it('pins a model named with its chosen marker, also when it equals what Automatic stores', () => {
      install(catalogFacts(() => 'available'));
      const existing = normalizePreferences(undefined, 'persisted');
      expect(existing).toMatchObject({
        taskModels: { smallTasks: null, memory: null },
        localMemoryModelSetByUser: false,
        summaryModelSetByUser: false,
      });
      // A save that repeats the stored keys, markers included, chooses nothing.
      expect(
        mergePreferenceUpdate(existing, { ...existing }, context).taskModels,
      ).toEqual(existing.taskModels);
      // Nor does a marker without its model.
      expect(
        mergePreferenceUpdate(
          existing,
          { localMemoryModelSetByUser: true, summaryModelSetByUser: true },
          context,
        ).taskModels,
      ).toEqual(existing.taskModels);
      const chosen = mergePreferenceUpdate(
        existing,
        {
          localMemoryModel: existing.localMemoryModel,
          localMemoryModelSetByUser: true,
          localMemoryThinkingLevel: existing.localMemoryThinkingLevel,
        },
        context,
      );
      expect(chosen).toMatchObject({
        taskModels: { smallTasks: null, memory: existing.localMemoryModel },
        localMemoryModel: existing.localMemoryModel,
        localMemoryModelSetByUser: true,
      });
      // The chat title row chooses Small tasks, the row it was merged into.
      expect(
        mergePreferenceUpdate(
          existing,
          { summaryModel: existing.summaryModel, summaryModelSetByUser: true },
          context,
        ),
      ).toMatchObject({
        taskModels: { smallTasks: existing.summaryModel, memory: null },
        summaryModelSetByUser: true,
        handoffSummaryModel: existing.summaryModel,
      });
      // The Models tab's own row decides over keys the same save repeats.
      expect(
        mergePreferenceUpdate(
          existing,
          {
            taskModels: existing.taskModels,
            localMemoryModel: existing.localMemoryModel,
            localMemoryModelSetByUser: true,
          },
          context,
        ).taskModels.memory,
      ).toBeNull();
      // On a core without Codex, Automatic takes the other provider's model;
      // the chosen model stays, and memory runs refuse it.
      install({
        ...catalogFacts(() => 'available'),
        resolveKnownModel: (model) => {
          const known = resolveKnownModel(model);
          return known && getProviderForModel(known) === 'codex'
            ? undefined
            : known;
        },
      });
      expect(
        normalizePreferences(existing, 'runtime').localMemoryModel,
      ).not.toBe(existing.localMemoryModel);
      expect(normalizePreferences(chosen, 'runtime')).toMatchObject({
        localMemoryModel: existing.localMemoryModel,
        localMemoryModelSetByUser: true,
      });
    });

    it('keeps a changed model key as sent when the facts answer unknown', () => {
      const sent = 'org-gateway/new-model';
      const patch = {
        codeReviewModel: sent,
        handoffSummaryModel: sent,
        summaryModel: sent,
      };
      install(catalogFacts(() => 'unknown'));
      const existing = normalizePreferences(undefined, 'persisted');
      expect(mergePreferenceUpdate(existing, patch, context)).toMatchObject({
        ...patch,
        summaryModelSetByUser: true,
      });
      // The same save against facts that call it unavailable, as today.
      install(catalogFacts(() => 'unavailable'));
      const withoutHandoff = {
        codeReviewModel: sent,
        summaryModel: sent,
      };
      expect(
        mergePreferenceUpdate(existing, withoutHandoff, context),
      ).toMatchObject({
        codeReviewModel: DEFAULT_PREFERENCES.codeReviewModel,
        summaryModelSetByUser: false,
      });
      expect(() => mergePreferenceUpdate(existing, patch, context)).toThrow(
        'Choose an available conversation handoff model in Settings.',
      );
    });

    it('asks the facts about the canonical id, and never keeps an id it cannot store', () => {
      const canonical = 'org-gateway/new-model';
      install({
        ...catalogFacts((model) =>
          model === canonical ? 'unknown' : 'unavailable',
        ),
        resolveModelAlias: (model) =>
          model === 'handoff-alias' ? canonical : model,
      });
      const existing = normalizePreferences(undefined, 'persisted');
      expect(
        mergePreferenceUpdate(
          existing,
          { handoffSummaryModel: 'handoff-alias' },
          context,
        ).handoffSummaryModel,
      ).toBe(canonical);
      install(catalogFacts(() => 'unknown'));
      expect(() =>
        mergePreferenceUpdate(
          existing,
          { handoffSummaryModel: ' padded ' },
          context,
        ),
      ).toThrow('Choose an available conversation handoff model in Settings.');
    });

    it('keeps a changed provider default as sent when the facts answer unknown', () => {
      const discovered = {
        model: 'ollama-discovered',
        thinkingLevel: 'high' as const,
      };
      const gatewayModel = 'org-gateway/new-model';
      install(catalogFacts(() => 'unknown'));
      const existing = normalizePreferences(undefined, 'persisted');
      // One default for new chats on every surface (Settings › Models,
      // 2026-11-23): a provider default is saved through the worktree keys,
      // and the chat keys are its projection.
      const patch = {
        defaultWorktreeModelByProvider: {
          ...existing.defaultWorktreeModelByProvider,
          claude: { model: gatewayModel, thinkingLevel: 'high' as const },
          ollama: discovered,
        },
      };
      const kept = mergePreferenceUpdate(existing, patch, context);
      expect(kept.defaultWorktreeModelByProvider.ollama).toEqual(discovered);
      expect(kept.defaultWorktreeModelByProvider.claude.model).toBe(
        gatewayModel,
      );
      expect(kept.defaultChatModelByProvider.ollama).toEqual(discovered);
      expect(kept.defaultChatModelByProvider.claude.model).toBe(gatewayModel);
      // The same save against facts that call them unavailable, as today.
      install(catalogFacts(() => 'unavailable'));
      const replaced = mergePreferenceUpdate(existing, patch, context);
      expect(replaced.defaultWorktreeModelByProvider.ollama).toBeNull();
      expect(replaced.defaultWorktreeModelByProvider.claude).toEqual(
        existing.defaultWorktreeModelByProvider.claude,
      );
      expect(replaced.defaultChatModelByProvider.ollama).toBeNull();
      expect(replaced.defaultChatModelByProvider.claude).toEqual(
        existing.defaultWorktreeModelByProvider.claude,
      );
    });
  });

  describe('the saved model choices this computer is replacing (CAN-8110)', () => {
    const QWEN = 'ollama-qwen3-coder';
    const UNKNOWN = 'claude-opus-9';
    const LOADED: ModelSourceHydration = {
      modelRegistry: true,
      gatewayCatalog: true,
      ollama: true,
      agentModels: true,
    };
    const AUTOMATIC = {
      smallTasks: null,
      codeReview: null,
      gitWriting: null,
      memory: null,
      orchestrator: null,
    };
    const fallbacksOf = (
      saved: Record<string, unknown>,
      hydration: ModelSourceHydration = LOADED,
    ): ModelPreferenceFallback[] => {
      // As main serves them: the runtime view projects the stored one.
      const stored = normalizePreferences(saved, 'persisted');
      return modelPreferenceFallbacks(
        stored,
        normalizePreferences(stored, 'runtime'),
        NormalizationEnvironment.preferencesNormalizationEnvironment(),
        hydration,
      );
    };
    const withDefaults = (
      provider: string,
      byProvider: Record<string, unknown>,
    ): Record<string, unknown> => ({
      taskModels: AUTOMATIC,
      defaultWorktreeProvider: provider,
      defaultWorktreeModelByProvider: {
        claude: { model: 'opus[1m]', thinkingLevel: 'high' },
        codex: { model: 'gpt-6.1-sol', thinkingLevel: 'high' },
        ollama: null,
        ...byProvider,
      },
    });

    it('lists an unknown model under its row, unavailable only once every source that could add it has loaded', () => {
      const saved = { taskModels: { ...AUTOMATIC, codeReview: UNKNOWN } };
      expect(fallbacksOf(saved)).toEqual([
        {
          key: 'codeReviewModel',
          row: 'codeReview',
          storedModel: UNKNOWN,
          inUseModel: DEFAULT_PREFERENCES.codeReviewModel,
          status: 'unavailable',
        },
      ]);
      // The gateway catalog also delivers Claude and Codex models.
      for (const hydration of [
        { ...LOADED, gatewayCatalog: false },
        { ...LOADED, modelRegistry: false },
      ]) {
        expect(fallbacksOf(saved, hydration)).toEqual([
          expect.objectContaining({
            key: 'codeReviewModel',
            status: 'checking',
          }),
        ]);
      }
      // A row that sets several keys lists each; handoff summaries keep
      // their saved model and are never listed (CAN-8112).
      const smallTasks = fallbacksOf({
        taskModels: { ...AUTOMATIC, smallTasks: UNKNOWN, gitWriting: UNKNOWN },
      });
      expect(smallTasks.map(({ key, row }) => [key, row])).toEqual([
        ['summaryModel', 'smallTasks'],
        ['worktreeSummaryModel', 'smallTasks'],
        ['planDiagramModel', 'smallTasks'],
        ['cronGenerationModel', 'smallTasks'],
        ['ifCommandGenerationModel', 'smallTasks'],
        ['branchNamingModel', 'gitWriting'],
        ['prGenerationModel', 'gitWriting'],
        ['commitGenerationModel', 'gitWriting'],
        ['splitPrPlannerModel', 'gitWriting'],
      ]);
      expect(
        fallbacksOf({ pipelineAdvisorModel: UNKNOWN, taskModels: AUTOMATIC }),
      ).toEqual([
        expect.objectContaining({
          key: 'pipelineAdvisorModel',
          row: 'workflowMonitor',
          inUseModel: DEFAULT_PREFERENCES.pipelineAdvisorModel,
        }),
      ]);
    });

    it('calls a registered model its provider cannot run unavailable while the gateway catalog loads', () => {
      const saved = withDefaults('claude', {
        claude: { model: 'gpt-6.1-sol', thinkingLevel: 'high' },
      });
      expect(fallbacksOf(saved, { ...LOADED, gatewayCatalog: false })).toEqual([
        {
          key: 'defaultWorktreeModelByProvider.claude',
          row: 'defaultModel',
          storedModel: 'gpt-6.1-sol',
          inUseModel:
            DEFAULT_PREFERENCES.defaultWorktreeModelByProvider.claude.model,
          status: 'unavailable',
        },
      ]);
      // The AI Credits slot waits for the gateway catalog alone.
      const credits = withDefaults('claude', {
        aiCredits: { model: 'org-gateway/retired', thinkingLevel: 'high' },
      });
      const creditsEntry = {
        key: 'defaultWorktreeModelByProvider.aiCredits',
        row: 'defaultModel',
        storedModel: 'org-gateway/retired',
        inUseModel: null,
      };
      expect(
        fallbacksOf(credits, { ...LOADED, gatewayCatalog: false }),
      ).toEqual([{ ...creditsEntry, status: 'checking' }]);
      expect(fallbacksOf(credits, { ...LOADED, modelRegistry: false })).toEqual(
        [{ ...creditsEntry, status: 'unavailable' }],
      );
    });

    it('lists each task a "Same as default" row sets, beside the default it follows', () => {
      const saved = {
        ...withDefaults('claude', {
          claude: { model: UNKNOWN, thinkingLevel: 'high' },
        }),
        taskModels: {
          ...AUTOMATIC,
          codeReview: SAME_AS_DEFAULT_TASK_MODEL,
          orchestrator: SAME_AS_DEFAULT_TASK_MODEL,
        },
      };
      expect(fallbacksOf(saved)).toEqual([
        {
          key: 'defaultWorktreeModelByProvider.claude',
          row: 'defaultModel',
          storedModel: UNKNOWN,
          inUseModel:
            DEFAULT_PREFERENCES.defaultWorktreeModelByProvider.claude.model,
          status: 'unavailable',
        },
        // Unseeded, the Default Bot model is the Orchestrator's (CAN-7405).
        {
          key: 'defaultBotModelByProvider',
          row: 'defaultBot',
          storedModel: UNKNOWN,
          inUseModel: DEFAULT_PREFERENCES.appAdvisorModel,
          status: 'unavailable',
        },
        {
          key: 'codeReviewModel',
          row: 'codeReview',
          storedModel: UNKNOWN,
          inUseModel: DEFAULT_PREFERENCES.codeReviewModel,
          status: 'unavailable',
        },
        {
          key: 'appAdvisorModel',
          row: 'orchestrator',
          storedModel: UNKNOWN,
          inUseModel: DEFAULT_PREFERENCES.appAdvisorModel,
          status: 'unavailable',
        },
      ]);
    });

    it('lists a saved Default Bot model the in-use view replaces, and not the Orchestrator model it no longer follows (CAN-7405)', () => {
      const saved = {
        taskModels: { ...AUTOMATIC, orchestrator: 'sonnet' },
        defaultBotProvider: 'claude',
        defaultBotModelByProvider: {
          claude: { model: UNKNOWN, thinkingLevel: 'low' },
          codex: { model: 'gpt-6.1-sol', thinkingLevel: 'high' },
          aiCredits: null,
        },
      };
      expect(fallbacksOf(saved)).toEqual([
        expect.objectContaining({
          key: 'defaultBotModelByProvider',
          row: 'defaultBot',
          storedModel: UNKNOWN,
          status: 'unavailable',
        }),
      ]);
      expect(fallbacksOf(saved)[0]?.inUseModel).not.toBe(UNKNOWN);
    });

    it('lists an undiscovered Ollama default as nulled, and the provider switch beside it', () => {
      ollamaEnabled = true;
      initOllamaModels([]);
      const slot = withDefaults('claude', {
        ollama: { model: QWEN, thinkingLevel: 'high' },
      });
      const nulled = {
        key: 'defaultWorktreeModelByProvider.ollama',
        row: 'defaultModel',
        storedModel: QWEN,
        inUseModel: null,
      };
      expect(fallbacksOf(slot, { ...LOADED, ollama: false })).toEqual([
        { ...nulled, status: 'checking' },
      ]);
      expect(fallbacksOf(slot)).toEqual([{ ...nulled, status: 'unavailable' }]);

      const switched = withDefaults('ollama', {
        ollama: { model: QWEN, thinkingLevel: 'high' },
      });
      expect(normalizePreferences(switched, 'persisted')).toMatchObject({
        defaultWorktreeProvider: 'ollama',
      });
      expect(fallbacksOf(switched)).toEqual([
        {
          key: 'defaultWorktreeProvider',
          row: 'defaultModel',
          storedModel: QWEN,
          inUseModel: 'opus[1m]',
          status: 'unavailable',
        },
        { ...nulled, status: 'unavailable' },
      ]);

      // A build without Ollama never discovers one: no need to wait.
      ollamaEnabled = false;
      expect(
        fallbacksOf(switched, { ...LOADED, ollama: false }).map(
          ({ status }) => status,
        ),
      ).toEqual(['unavailable', 'unavailable']);

      // Discovered: nothing is replaced.
      ollamaEnabled = true;
      initOllamaModels([
        {
          id: QWEN,
          rawModelId: 'qwen3-coder',
          label: 'qwen3-coder',
          show: { capabilities: ['completion', 'tools'] },
        },
      ]);
      expect(fallbacksOf(switched)).toEqual([]);
    });

    it('lists only choices a person made, not built-in defaults the in-use view swaps', () => {
      // Automatic chat titles follow a provider-aware default, and the
      // built-in Codex default is not registered here: both differ in use.
      const automatic = { taskModels: AUTOMATIC };
      const runtime = normalizePreferences(automatic, 'runtime');
      expect(runtime.summaryModel).not.toBe(DEFAULT_PREFERENCES.summaryModel);
      expect(resolveKnownModel(DEFAULT_PREFERENCES.pipelineAdvisorModel)).toBe(
        undefined,
      );
      expect(fallbacksOf(automatic)).toEqual([]);
      // The same built-in model, chosen: listed, since it is replaced.
      expect(
        fallbacksOf({
          taskModels: {
            ...AUTOMATIC,
            smallTasks: DEFAULT_PREFERENCES.summaryModel,
          },
        }),
      ).toContainEqual({
        key: 'summaryModel',
        row: 'smallTasks',
        storedModel: DEFAULT_PREFERENCES.summaryModel,
        inUseModel: runtime.summaryModel,
        status: 'unavailable',
      });
      // Memory keeps a chosen model it cannot run, and skips with a reason.
      expect(
        fallbacksOf({ taskModels: { ...AUTOMATIC, memory: UNKNOWN } }),
      ).toEqual([]);
      // Chosen and runnable: nothing to list.
      expect(
        fallbacksOf({ taskModels: { ...AUTOMATIC, codeReview: 'sonnet' } }),
      ).toEqual([]);
    });
  });
});
