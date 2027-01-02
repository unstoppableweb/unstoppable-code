import type { NormalizedStep } from './types';
import type { buildExpressionContext } from './execution-context';
import { interpolateExpression } from './expression-evaluator';
import {
  BROWSER_ACTIONS_LITERAL_INPUTS,
  BROWSER_ACTIONS_USES,
  interpolateBrowserActions,
} from '../../../pipelines/host-browser-actions';
import { literalSendInputs } from '../../../pipelines/host-send-agent-message';
import {
  interpolateActionInput,
  interpolateKeptText,
  isProjectAction,
} from '../../../pipelines/inline-child-workflow';
import type {
  PipelineRunTarget,
  PipelineScalar,
} from '@canopy/execution-engine/types/pipeline';

type ExpressionContext = ReturnType<typeof buildExpressionContext>;

function interpolateScalars(
  values: Record<string, PipelineScalar>,
  context: ExpressionContext,
  fill: typeof interpolateExpression,
  literalKeys: ReadonlySet<string> = new Set(),
): Record<string, PipelineScalar> {
  const result: Record<string, PipelineScalar> = {};
  for (const [key, value] of Object.entries(values)) {
    result[key] =
      typeof value === 'string' && !literalKeys.has(key)
        ? fill(value, context)
        : value;
  }
  return result;
}

function interpolateTarget(
  target: PipelineRunTarget | undefined,
  context: ExpressionContext,
): PipelineRunTarget | undefined {
  if (!target) {
    return undefined;
  }
  if (target.scope === 'directory') {
    return target.path
      ? {
          scope: 'directory',
          path: interpolateExpression(target.path, context),
        }
      : target;
  }
  if (target.scope !== 'worktree') {
    return target;
  }

  const interpolated = {
    ...target,
    workspace_id: interpolateExpression(target.workspace_id, context),
    worktree: {
      id: interpolateExpression(target.worktree.id, context),
    },
  };

  return interpolated;
}

export function interpolateNormalizedStep(
  step: NormalizedStep,
  context: ExpressionContext,
): NormalizedStep {
  const interpolated: NormalizedStep = { ...step };

  if (interpolated.run) {
    interpolated.run = interpolateExpression(interpolated.run, context);
  }

  if (interpolated.env) {
    interpolated.env = interpolateScalars(
      interpolated.env,
      context,
      interpolateKeptText,
    );
  }

  if (interpolated.with) {
    interpolated.with = interpolateScalars(
      interpolated.with,
      context,
      isProjectAction(step) ? interpolateActionInput : interpolateExpression,
      step.uses === BROWSER_ACTIONS_USES
        ? BROWSER_ACTIONS_LITERAL_INPUTS
        : literalSendInputs(step.uses, step.with?.literal_text),
    );
    const { actions } = interpolated.with;
    if (step.uses === BROWSER_ACTIONS_USES && typeof actions === 'string')
      interpolated.with.actions = interpolateBrowserActions(actions, (text) =>
        interpolateExpression(text, context),
      );
  }

  interpolated.target = interpolateTarget(interpolated.target, context);

  return interpolated;
}
