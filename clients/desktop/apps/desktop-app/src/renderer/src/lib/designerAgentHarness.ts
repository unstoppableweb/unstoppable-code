import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import {
  CLAUDE_MODELS,
  CODEX_ACCOUNT_MODELS,
  CODEX_MODELS,
  getExecutionHarnessForModel,
  resolveModelAlias,
} from '@canopy/desktop-shared/types';
import { resolvePipelineModelAliasLenient } from '@canopy/pipeline-interop';
import { cloudModelAliasOf } from '@canopy/pipeline-interop/cloud-preflight';
import type { AskAnAgentHarness } from '@canopy/ui-app/workflows';

export function designerAgentAliases(
  pipeline: Pick<Pipeline, 'model_aliases'>,
): Pick<Pipeline, 'model_aliases'> {
  const aliases: unknown = pipeline.model_aliases;
  if (!Array.isArray(aliases)) return { model_aliases: [] };
  return {
    model_aliases: aliases.filter(
      (alias): alias is NonNullable<Pipeline['model_aliases']>[number] => {
        if (typeof alias !== 'object' || alias === null) return false;
        if (typeof Reflect.get(alias, 'id') !== 'string') return false;
        const defaults: unknown = Reflect.get(alias, 'defaults');
        if (defaults === undefined) return true;
        if (
          typeof defaults !== 'object' ||
          defaults === null ||
          Array.isArray(defaults)
        )
          return false;
        return [
          'base',
          'agent_id',
          'plugin_collection_id',
          'instructions',
        ].every((key) => {
          const value: unknown = Reflect.get(defaults, key);
          return value === undefined || typeof value === 'string';
        });
      },
    ),
  };
}

function expandBuiltInAlias(model: string): string {
  if (!model.startsWith('$')) return model;
  const expanded: unknown = resolvePipelineModelAliasLenient(model);
  return typeof expanded === 'string' ? expanded : model;
}

export function designerAgentModelId(
  pipeline: Pick<Pipeline, 'model_aliases'>,
  model: string,
): string | null {
  const trimmed = model.trim();
  if (trimmed.includes('${{')) return null;
  const expanded = expandBuiltInAlias(trimmed);
  const alias = cloudModelAliasOf(designerAgentAliases(pipeline), expanded);
  if (alias === null) return null;
  const base = alias === undefined ? expanded : alias.base;
  return base.startsWith('$') ? null : base;
}

export function designerAgentHarness(
  pipeline: Pick<Pipeline, 'model_aliases'>,
  model: string | number | boolean | undefined,
): AskAnAgentHarness {
  if (model === undefined) return 'claude';
  if (typeof model !== 'string') return 'unknown';
  const trimmed = model.trim();
  if (trimmed === '') return 'claude';
  const safe = designerAgentAliases(pipeline);
  if (
    cloudModelAliasOf(safe, trimmed) !== undefined ||
    cloudModelAliasOf(safe, expandBuiltInAlias(trimmed)) !== undefined
  )
    return 'unknown';
  const id = designerAgentModelId(pipeline, trimmed);
  if (id === null) return 'unknown';
  const harness: unknown = getExecutionHarnessForModel(id);
  if (harness === 'claude' || harness === 'codex') return harness;
  return typeof harness === 'string' ? 'other' : 'unknown';
}

export function designerAgentModelListed(
  pipeline: Pick<Pipeline, 'model_aliases'>,
  model: string,
): boolean {
  const id = designerAgentModelId(pipeline, model.trim());
  if (id === null) return false;
  const resolved = resolveModelAlias(id);
  return (
    CLAUDE_MODELS.includes(resolved) ||
    CODEX_MODELS.includes(resolved) ||
    CODEX_ACCOUNT_MODELS.includes(resolved)
  );
}

export const ROUTER_CODEX_NONE_PRESET =
  'This split’s permission_preset is none, which Codex models can’t run with. Pick another model, or change the preset in YAML.';

export function routerModelProblem(
  pipeline: Pick<Pipeline, 'model_aliases'>,
  routerInputs: Readonly<Record<string, unknown>> | undefined,
  model: string,
): string | null {
  const inputs = routerInputs ?? {};
  if (!Object.prototype.hasOwnProperty.call(inputs, 'permission_preset'))
    return null;
  const preset = inputs.permission_preset;
  if (
    (typeof preset !== 'string' &&
      typeof preset !== 'number' &&
      typeof preset !== 'boolean') ||
    String(preset).trim() !== 'none'
  )
    return null;
  return designerAgentHarness(pipeline, model) === 'codex'
    ? ROUTER_CODEX_NONE_PRESET
    : null;
}
