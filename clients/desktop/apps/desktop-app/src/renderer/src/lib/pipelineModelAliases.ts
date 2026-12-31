import { parsePipelineAgentAliasRoute } from '@canopy/pipeline-interop/agent-alias-model';
import { parseAgentRouteModelId } from '@canopy/protocol/agents';

import type {
  PipelineAgentModelAliasPreference,
  PipelineInlineModelAliasPreference,
  PipelineModelAlias,
  PipelineModelAliasDefaults,
  PipelineModelAliasPreference,
} from '@canopy/execution-engine/types/pipeline';

export { derivePipelinePreferenceLocator } from './pipelinePluginCollections';

export type ConcreteModelAliasPreference =
  | PipelineInlineModelAliasPreference
  | PipelineAgentModelAliasPreference;

export function aliasDefaultsToPreference(
  defaults: PipelineModelAliasDefaults | undefined,
): ConcreteModelAliasPreference | undefined {
  if (!defaults) return undefined;
  if ('agent_id' in defaults) {
    return {
      mode: 'agent',
      agent_id: defaults.agent_id,
      ...(defaults.base !== undefined ? { base: defaults.base } : {}),
    };
  }
  return {
    mode: 'inline',
    base: defaults.base,
    ...(defaults.instructions !== undefined
      ? { instructions: defaults.instructions }
      : {}),
    ...(defaults.plugin_collection_id !== undefined
      ? { plugin_collection_id: defaults.plugin_collection_id }
      : {}),
  };
}

export type ModelAliasEffectiveSource = 'draft' | 'stored' | 'default' | 'none';

export interface ModelAliasEffectiveState {
  preference: ConcreteModelAliasPreference | null;
  source: ModelAliasEffectiveSource;
  required: boolean;
  customized: boolean;
}

function asConcrete(
  pref: PipelineModelAliasPreference | undefined,
): ConcreteModelAliasPreference | null {
  if (!pref) return null;
  if (pref.mode === 'inline' || pref.mode === 'agent') {
    return pref;
  }
  return null;
}

export function resolveEffectiveAliasPreference(
  alias: PipelineModelAlias,
  storedPref: PipelineModelAliasPreference | undefined,
  draftPref: PipelineModelAliasPreference | undefined,
): ModelAliasEffectiveState {
  const defaultPref = aliasDefaultsToPreference(alias.defaults) ?? null;

  if (draftPref) {
    if (draftPref.mode === 'reset') {
      return defaultPref
        ? {
            preference: defaultPref,
            source: 'default',
            required: false,
            customized: false,
          }
        : {
            preference: null,
            source: 'none',
            required: true,
            customized: false,
          };
    }
    const draftConcrete = asConcrete(draftPref);
    if (draftConcrete) {
      return {
        preference: draftConcrete,
        source: 'draft',
        required: false,
        customized: true,
      };
    }
  }

  const storedConcrete = asConcrete(storedPref);
  if (storedConcrete) {
    return {
      preference: storedConcrete,
      source: 'stored',
      required: false,
      customized: true,
    };
  }

  if (defaultPref) {
    return {
      preference: defaultPref,
      source: 'default',
      required: false,
      customized: false,
    };
  }

  return {
    preference: null,
    source: 'none',
    required: true,
    customized: false,
  };
}

export interface ModelAliasValidationContext {
  pluginCollectionIds: ReadonlySet<string>;
  availableAgentIds: ReadonlySet<string>;
  isAgentRouteAvailable?: (route: string) => boolean;
}

export const AGENT_ALIAS_MODEL_SELECTION_ERROR =
  "Choose a model or use the preset's model.";

export function validateEffectiveAliasPreference(
  effective: ModelAliasEffectiveState,
  ctx: ModelAliasValidationContext,
): string | undefined {
  const pref = effective.preference;
  if (!pref) {
    return 'Choose a model or model preset for this alias.';
  }
  if (pref.mode === 'inline') {
    if (!pref.base || pref.base.trim() === '') {
      return 'Base model is required.';
    }
    if (
      pref.plugin_collection_id !== undefined &&
      pref.plugin_collection_id !== '' &&
      !ctx.pluginCollectionIds.has(pref.plugin_collection_id)
    ) {
      return 'Choose an existing plugin collection.';
    }
    return undefined;
  }
  if (!pref.agent_id || pref.agent_id.trim() === '') {
    return 'Model preset is required.';
  }
  const agentId =
    parseAgentRouteModelId(pref.agent_id)?.agentId ?? pref.agent_id;
  if (!ctx.availableAgentIds.has(agentId)) {
    return 'Model preset is not available locally.';
  }
  const parsed = parsePipelineAgentAliasRoute(pref);
  if (!parsed.ok) return AGENT_ALIAS_MODEL_SELECTION_ERROR;
  const route = parsed.route;
  if (ctx.isAgentRouteAvailable && !ctx.isAgentRouteAvailable(route))
    return "This preset's model is not available locally.";
  return undefined;
}

export function areAliasPreferencesBlocked(
  aliases: PipelineModelAlias[],
  draftPreferences: Record<string, PipelineModelAliasPreference>,
  ctx: ModelAliasValidationContext,
): boolean {
  return aliases.some((alias) => {
    const effective = resolveEffectiveAliasPreference(
      alias,
      undefined,
      draftPreferences[alias.id],
    );
    return validateEffectiveAliasPreference(effective, ctx) !== undefined;
  });
}
