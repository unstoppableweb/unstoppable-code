import type { Pipeline, Step } from '@canopy/execution-engine/types/pipeline';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { SEND_AGENT_MESSAGE_AUTHORITY_INPUTS } from '@canopy/execution-engine/pipelines/host-send-agent-message';
import {
  isUnmatchedBuiltinAction,
  unmatchedBuiltinActionMessage,
} from '@canopy/pipeline-interop/builtin-action-name';
import { toEnvKey } from '@canopy/pipeline-interop/pipeline-inputs';
import type { AgentWorkflowRestriction } from './agent-automation-policy';
import {
  builtinActionPath,
  shellStepKey,
  trustedShellSteps,
} from './agent-pipeline-trusted-steps';

export const AGENT_PIPELINE_RUN_STEP_POLICY_ERROR =
  'Agent-authored pipeline definitions cannot add or change shell run steps, or anything that runs before them. Use an existing trusted action through uses, or configure shell pipelines manually in the pipeline editor.';

export const AGENT_PIPELINE_SESSION_AUTHORITY_POLICY_ERROR =
  "Agent-authored pipelines cannot change an existing chat's model, plan mode, approval mode, or plugins.";

export const AGENT_PIPELINE_NEW_CHAT_PLUGINS_POLICY_ERROR =
  "Agents can't give a workflow's new chats plugins. Ask the person to add them.";

const AGENT_PIPELINE_INLINE_CHILD_POLICY_ERROR =
  'Agent-authored inline child pipeline definitions must contain valid pipeline YAML.';
const AGENT_PIPELINE_MAX_INLINE_DEPTH = 8;
const RUNNER_MAX_NESTED_STEP_DEPTH = 10;
const AGENT_PIPELINE_INLINE_DEPTH_POLICY_ERROR = `Agent-authored inline child pipelines cannot exceed ${AGENT_PIPELINE_MAX_INLINE_DEPTH} nesting levels.`;

function isSetInput(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  return value !== undefined && value !== null;
}

function hasPluginReference(entries: unknown[]): boolean {
  return entries.some(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      'kind' in entry &&
      entry.kind === 'plugin',
  );
}

function mayReferencePlugins(value: unknown): boolean {
  if (Array.isArray(value)) return hasPluginReference(value);
  if (typeof value !== 'string' || !value.trim()) return false;
  if (value.includes('${{')) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return false;
  }
  return Array.isArray(parsed) && hasPluginReference(parsed);
}

function changesChatAuthority(
  inputs: Record<string, unknown> | undefined,
): boolean {
  if (!inputs || !isSetInput(inputs.chat_id)) return false;
  return (
    SEND_AGENT_MESSAGE_AUTHORITY_INPUTS.some((name) =>
      isSetInput(inputs[name]),
    ) || mayReferencePlugins(inputs.text_references)
  );
}

function isExpression(value: unknown): boolean {
  return (typeof value === 'string' ? value : JSON.stringify(value)).includes(
    '${{',
  );
}

const FULL_ACCESS_INPUTS: ReadonlyMap<string, string> = new Map([
  [toEnvKey('approval_mode'), 'full-access'],
  [toEnvKey('permission_preset'), 'dangerous_all'],
]);

const FULL_ACCESS_DEFAULT_ACTIONS: ReadonlySet<string> = new Set([
  'coder',
  'qa-fixer',
]);

function stepRestriction(
  step: Step,
  actionPath: string | undefined,
): 'full-access' | 'unverified' | undefined {
  const inputs: unknown = step.with;
  if (typeof inputs === 'string') return 'unverified';
  let restriction: 'unverified' | undefined;
  for (const [name, value] of Object.entries(step.with ?? {})) {
    if (isExpression(name)) restriction = 'unverified';
    const fullAccess = FULL_ACCESS_INPUTS.get(toEnvKey(name));
    if (fullAccess === undefined || !isSetInput(value)) continue;
    if (String(value).trim() === fullAccess) return 'full-access';
    if (isExpression(value)) restriction = 'unverified';
  }
  return actionPath !== undefined &&
    FULL_ACCESS_DEFAULT_ACTIONS.has(actionPath) &&
    (step.with?.permission_preset ?? null) === null
    ? 'full-access'
    : restriction;
}

export function ownedWorkflowRestriction(
  raw: string,
): AgentWorkflowRestriction | undefined {
  const definitions = new Set([raw]);
  try {
    for (const definition of definitions) {
      const pipeline = parsePipelineText(definition);
      for (const job of Object.values(pipeline.jobs)) {
        if (!Array.isArray(job.steps)) return 'unverified';
        for (const step of job.steps) {
          if (step.uses && isUnmatchedBuiltinAction(step.uses))
            return { unmatchedAction: step.uses };
          if (step.uses && isExpression(step.uses)) return 'unverified';
          const actionPath = step.uses
            ? builtinActionPath(step.uses)
            : undefined;
          const restriction = stepRestriction(step, actionPath);
          if (restriction !== undefined) return restriction;
          if (actionPath !== 'run-pipeline') continue;
          const ref = step.with?.pipeline;
          if (typeof ref === 'string' && ref.trim() && !isExpression(ref))
            continue;
          const child = step.with?.pipeline_yaml;
          if (child === undefined) continue;
          if (typeof child !== 'string') return 'unverified';
          definitions.add(child);
        }
      }
    }
    return undefined;
  } catch {
    return 'unverified';
  }
}

function literalJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function givesNewChatPlugins(
  inputs: Record<string, unknown> | undefined,
): boolean {
  if (!inputs || isSetInput(inputs.chat_id)) return false;
  const literal = (name: string): boolean =>
    isSetInput(inputs[name]) && !isExpression(inputs[name]);
  if (literal('plugin_selections') || literal('plugin_collection_id'))
    return true;
  const plugins = literal('plugins') ? literalJson(inputs.plugins) : undefined;
  if (Array.isArray(plugins) && plugins.length > 0) return true;
  const references = literal('text_references')
    ? literalJson(inputs.text_references)
    : undefined;
  return Array.isArray(references) && hasPluginReference(references);
}

export interface AgentPipelinePolicyOptions {
  shared?: boolean;
  baseline?: Pipeline;
}

function validatePipeline(
  content: Pipeline,
  depth: number,
  visitedPipelines: WeakSet<object>,
  visitedInlineYaml: Set<string>,
  options: AgentPipelinePolicyOptions,
  trusted: ReadonlySet<string> | 'all',
): string | null {
  if (visitedPipelines.has(content)) return null;
  visitedPipelines.add(content);

  for (const [jobId, job] of Object.entries(content.jobs)) {
    if (!Array.isArray(job.steps)) {
      if (trusted === 'all') continue;
      return AGENT_PIPELINE_INLINE_CHILD_POLICY_ERROR;
    }
    for (const [index, step] of job.steps.entries()) {
      const isTrusted =
        trusted === 'all' || trusted.has(shellStepKey(jobId, index));
      if (step.run !== undefined && !isTrusted) {
        return AGENT_PIPELINE_RUN_STEP_POLICY_ERROR;
      }
      if (step.uses !== undefined && isUnmatchedBuiltinAction(step.uses))
        return unmatchedBuiltinActionMessage(step.uses);
      const actionPath =
        step.uses !== undefined ? builtinActionPath(step.uses) : undefined;
      if (
        actionPath === 'send-agent-message' &&
        changesChatAuthority(step.with)
      ) {
        return AGENT_PIPELINE_SESSION_AUTHORITY_POLICY_ERROR;
      }
      if (
        actionPath === 'send-agent-message' &&
        !options.shared &&
        givesNewChatPlugins(step.with)
      ) {
        return AGENT_PIPELINE_NEW_CHAT_PLUGINS_POLICY_ERROR;
      }
      if (actionPath !== 'run-pipeline') continue;

      const referencedPipeline = step.with?.pipeline;
      if (
        typeof referencedPipeline === 'string' &&
        referencedPipeline.trim() &&
        !isTrusted
      ) {
        return AGENT_PIPELINE_RUN_STEP_POLICY_ERROR;
      }

      if (
        isTrusted &&
        typeof referencedPipeline === 'string' &&
        referencedPipeline.trim() &&
        !referencedPipeline.includes('${{')
      )
        continue;
      const inlineYaml = step.with?.pipeline_yaml;
      if (typeof inlineYaml !== 'string' || !inlineYaml.trim()) continue;
      const visitKey = `${isTrusted ? 'trusted' : 'agent'}\0${inlineYaml}`;
      if (visitedInlineYaml.has(visitKey)) continue;
      if (
        depth >=
        (isTrusted
          ? RUNNER_MAX_NESTED_STEP_DEPTH - 1
          : AGENT_PIPELINE_MAX_INLINE_DEPTH)
      ) {
        return AGENT_PIPELINE_INLINE_DEPTH_POLICY_ERROR;
      }
      visitedInlineYaml.add(visitKey);

      let child: Pipeline;
      try {
        child = parsePipelineText(inlineYaml);
      } catch {
        if (isTrusted && inlineYaml.includes('${{')) continue;
        return AGENT_PIPELINE_INLINE_CHILD_POLICY_ERROR;
      }
      const childError = validatePipeline(
        child,
        depth + 1,
        visitedPipelines,
        visitedInlineYaml,
        options,
        isTrusted ? 'all' : new Set(),
      );
      if (childError) return childError;
    }
  }
  return null;
}

const PLUGIN_INPUTS = [
  'plugins',
  'plugin_selections',
  'plugin_collection_id',
  'file_references',
] as const;

function mayChoosePlugins(content: Pipeline): boolean {
  if ((content.plugin_collections ?? []).length > 0) return true;
  if ((content.model_aliases ?? []).length > 0) return true;
  for (const job of Object.values(content.jobs)) {
    for (const step of job.steps) {
      const actionPath =
        step.uses !== undefined ? builtinActionPath(step.uses) : undefined;
      if (step.uses !== undefined && actionPath === undefined) return true;
      const inputs = step.with;
      if (
        inputs &&
        (PLUGIN_INPUTS.some((name) => isSetInput(inputs[name])) ||
          mayReferencePlugins(inputs.text_references))
      )
        return true;
      if (actionPath === 'run-pipeline') return true;
    }
  }
  return false;
}

export function pipelineMayChooseNewChatPlugins(content: Pipeline): boolean {
  try {
    return mayChoosePlugins(content);
  } catch {
    return true;
  }
}

export function validateAgentPipelineMutationPolicy(
  content: Pipeline,
  options: AgentPipelinePolicyOptions = {},
): string | null {
  return validatePipeline(
    content,
    0,
    new WeakSet(),
    new Set(),
    options,
    options.baseline ? trustedShellSteps(content, options.baseline) : new Set(),
  );
}
