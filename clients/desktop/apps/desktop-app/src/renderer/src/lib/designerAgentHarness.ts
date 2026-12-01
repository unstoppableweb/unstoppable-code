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

/**
 * The pipeline's aliases as a list of entries with an id, whatever a hosted
 * or hand-written definition holds, so a malformed one never throws.
 */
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
        // `defaults`, when there, is an object whose fields the alias
        // lookup reads as text; anything else is treated as no alias.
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

/**
 * A model reference with its built-in `$` alias expanded first, as the
 * executor expands it. Only a `$` reference is looked up, and only a string
 * result counts, so an ID such as `constructor` stays itself.
 */
function expandBuiltInAlias(model: string): string {
  if (!model.startsWith('$')) return model;
  const expanded: unknown = resolvePipelineModelAliasLenient(model);
  return typeof expanded === 'string' ? expanded : model;
}

/**
 * The model an `agent-prompt` step's `model` input names, as the step runner
 * resolves it: a built-in `$` alias expanded, then a pipeline alias's base,
 * or the id itself. Null when the panel can't know it (CAN-7836 phase 03).
 */
export function designerAgentModelId(
  pipeline: Pick<Pipeline, 'model_aliases'>,
  model: string,
): string | null {
  const trimmed = model.trim();
  if (trimmed.includes('${{')) return null;
  const expanded = expandBuiltInAlias(trimmed);
  const alias = cloudModelAliasOf(designerAgentAliases(pipeline), expanded);
  // An alias with no model of its own, or an agent's, names none it knows.
  if (alias === null) return null;
  const base = alias === undefined ? expanded : alias.base;
  return base.startsWith('$') ? null : base;
}

/**
 * The harness an `agent-prompt` step runs on. A step with no model runs on
 * Claude, as the step runner runs it; an expression or a model the catalog
 * doesn't know is `unknown`, and the panel never guesses one.
 */
export function designerAgentHarness(
  pipeline: Pick<Pipeline, 'model_aliases'>,
  model: string | number | boolean | undefined,
): AskAnAgentHarness {
  if (model === undefined) return 'claude';
  if (typeof model !== 'string') return 'unknown';
  const trimmed = model.trim();
  if (trimmed === '') return 'claude';
  // A workflow's own alias, named directly or through a built-in `$` alias,
  // names a default model that run preferences can replace when it's
  // dispatched, so the harness isn't known until then.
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

/**
 * Whether the model is one the Claude or Codex catalog lists, so the model
 * picker shows it by its catalog name. Any other ID (OpenCode, Cursor,
 * Ollama, one the catalog doesn't know) is authored text the picker would
 * decode into its label.
 */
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

/** The executor's refusal of a Codex model with an authored `none` preset. */
export const ROUTER_CODEX_NONE_PRESET =
  'This split’s permission_preset is none, which Codex models can’t run with. Pick another model, or change the preset in YAML.';

/**
 * Why a split's router can't run `model`, as the step runner refuses it
 * (`maybeRunHostHelperModelTurn`): a Codex model with an authored
 * `permission_preset` of `none`, because Codex can't turn off its own
 * tools. A model whose harness isn't known here is the run's to check.
 */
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
