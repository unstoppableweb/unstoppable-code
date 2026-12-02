import {
  initClaudeModels,
  initCodexModels,
  resolveKnownModel,
} from '@canopy/desktop-shared/types';
import { installPreferencesNormalizationEnvironment } from '@canopy/desktop-shared/node/preferences/normalization-environment';
import { createCatalogPreferencesModelFacts } from '@canopy/desktop-shared/node/preferences/catalog-model-facts';
import {
  defaultBotChoicePatch,
  readDefaultBotModel,
  seedDefaultBotModelPreferences,
} from '@canopy/core-runtime/node/preferences/domain';
import { mergePreferenceUpdate } from '@canopy/core-runtime/node/preferences/domain/merge-preference-update';
import { normalizeDomainPreferences } from '@canopy/core-runtime/node/preferences/domain/normalize-preferences';
import type { DomainPreferencesData } from '@canopy/core-runtime/node/preferences/domain-preferences';

/**
 * CAN-7405 (BOTS-26 slice 3): persistence-contract golden for the saved
 * Default Bot model preference. It inherits the Orchestrator's model once and
 * never again: a later Orchestrator change leaves the saved choice alone, a
 * choice keeps every other entry, and an unknown model writes nothing. A break
 * silently overwrites or drops the model a person chose for their Bot chats.
 */

const CLAUDE = 'sonnet';
const CLAUDE_OTHER = 'opus[1m]';
const CODEX = 'gpt-6.1-sol';

const context = {
  loadError: null,
  migrationTimestamp: (): string => '2026-12-01T00:00:00.000Z',
};

function preferences(
  input: Record<string, unknown> = {},
): DomainPreferencesData {
  return normalizeDomainPreferences({ appAdvisorModel: CODEX, ...input });
}

function required<T>(value: T | null): T {
  if (value === null) throw new Error('Expected a patch.');
  return value;
}

function merge(
  existing: DomainPreferencesData,
  patch: Partial<DomainPreferencesData>,
): DomainPreferencesData {
  return mergePreferenceUpdate(existing, patch, context);
}

beforeEach(() => {
  initClaudeModels([
    { id: CLAUDE_OTHER, label: 'Opus' },
    { id: CLAUDE, label: 'Sonnet' },
  ]);
  initCodexModels([{ id: CODEX, label: 'Codex default' }]);
  installPreferencesNormalizationEnvironment(
    createCatalogPreferencesModelFacts({
      status: (model) =>
        resolveKnownModel(model) ? 'available' : 'unavailable',
      ollamaEnabled: () => false,
      shortcutPlatform: () => 'darwin',
    }),
  );
});

describe('Default Bot model (CAN-7405)', () => {
  it('seeds once from the Orchestrator model and never again', () => {
    const unseeded = preferences({ appAdvisorThinkingLevel: 'medium' });
    const seed = seedDefaultBotModelPreferences(unseeded);
    expect(seed?.defaultBotProvider).toBe('codex');
    expect(seed?.defaultBotModelByProvider?.codex).toEqual({
      model: CODEX,
      thinkingLevel: 'medium',
    });
    const seeded = merge(unseeded, seed ?? {});
    expect(seedDefaultBotModelPreferences(seeded)).toBeNull();
  });

  it("keeps the person's choice when the Orchestrator model changes later", () => {
    const unseeded = preferences();
    const seeded = merge(
      unseeded,
      required(seedDefaultBotModelPreferences(unseeded)),
    );
    const chosen = merge(
      seeded,
      required(
        defaultBotChoicePatch(seeded, {
          model: CLAUDE,
          thinkingLevel: 'low',
        }),
      ),
    );
    expect(readDefaultBotModel(chosen)).toEqual({
      model: CLAUDE,
      thinkingLevel: 'low',
    });
    const orchestratorChanged = merge(chosen, {
      taskModels: { ...chosen.taskModels, orchestrator: CLAUDE_OTHER },
    });
    expect(orchestratorChanged.appAdvisorModel).toBe(CLAUDE_OTHER);
    expect(orchestratorChanged.defaultBotProvider).toBe('claude');
    expect(orchestratorChanged.defaultBotModelByProvider).toEqual(
      chosen.defaultBotModelByProvider,
    );
    expect(readDefaultBotModel(orchestratorChanged)).toEqual({
      model: CLAUDE,
      thinkingLevel: 'low',
    });
  });

  it('reads the Orchestrator choice until seeded, and a first choice inherits it', () => {
    const unseeded = preferences({ appAdvisorThinkingLevel: 'medium' });
    expect(readDefaultBotModel(unseeded)).toEqual({
      model: CODEX,
      thinkingLevel: 'medium',
    });
    const patch = defaultBotChoicePatch(unseeded, {
      model: CLAUDE,
      thinkingLevel: 'high',
    });
    expect(patch?.defaultBotProvider).toBe('claude');
    // The Orchestrator's own entry is kept beside the new choice.
    expect(patch?.defaultBotModelByProvider?.codex).toEqual({
      model: CODEX,
      thinkingLevel: 'medium',
    });
    expect(patch?.defaultBotModelByProvider?.claude).toEqual({
      model: CLAUDE,
      thinkingLevel: 'high',
    });
    expect(patch?.defaultBotModelByProvider?.aiCredits).toBeNull();
    const saved = merge(unseeded, required(patch));
    // Once chosen, the seed has nothing left to do.
    expect(seedDefaultBotModelPreferences(saved)).toBeNull();
  });

  it('writes nothing for a model the catalog cannot name', () => {
    const seeded = preferences();
    expect(
      defaultBotChoicePatch(seeded, {
        model: 'not-a-model',
        thinkingLevel: 'high',
      }),
    ).toBeNull();
  });
});
