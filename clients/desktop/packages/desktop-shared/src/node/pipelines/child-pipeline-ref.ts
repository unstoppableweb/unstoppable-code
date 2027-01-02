import type { PipelineScalar } from '@canopy/pipeline-interop/document';
import {
  buildExpressionContext,
  cascadeEnv,
} from '@canopy/execution-engine/node/pipelines/executor/execution-context';
import { interpolateExpression } from '@canopy/execution-engine/node/pipelines/executor/expression-evaluator';

export type ChildPipelineRefUnresolvedReason =
  | 'non_env_reference'
  | 'runtime_env'
  | 'expression_env_value'
  | 'step_env'
  | 'empty';

export type ChildPipelineRefResolution =
  | { kind: 'literal'; raw: string }
  | { kind: 'resolved'; raw: string; evaluated: string }
  | {
      kind: 'unresolved';
      raw: string;
      reason: ChildPipelineRefUnresolvedReason;
    };

type EnvLayer = Readonly<Record<string, PipelineScalar | string>> | undefined;

export interface ResolveChildPipelineRefInput {
  ref: string;
  pipelineEnv?: EnvLayer;
  jobEnv?: EnvLayer;
  stepEnv?: EnvLayer;
}

const TEMPLATE_EXPRESSION_PATTERN = /\$\{\{\s*(.*?)\s*\}\}/g;

const ENV_REFERENCE_PATTERN =
  /^env\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\[\s*'([^'\\]+)'\s*\]|\[\s*"([^"\\]+)"\s*\])$/;

function envReferenceName(expression: string): string | undefined {
  const match = ENV_REFERENCE_PATTERN.exec(expression.trim());
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

function hasOwn(layer: EnvLayer, name: string): boolean {
  return (
    layer !== undefined && Object.prototype.hasOwnProperty.call(layer, name)
  );
}

export function resolveChildPipelineRef(
  input: ResolveChildPipelineRefInput,
): ChildPipelineRefResolution {
  const raw = input.ref.trim();
  if (!raw.includes('${{')) return { kind: 'literal', raw };
  const names: string[] = [];
  const outside = raw.replace(
    TEMPLATE_EXPRESSION_PATTERN,
    (_match, expression: string) => {
      const name = envReferenceName(expression);
      names.push(name ?? '');
      return '';
    },
  );
  if (outside.includes('${{') || names.some((name) => name === '')) {
    return { kind: 'unresolved', raw, reason: 'non_env_reference' };
  }
  const env = cascadeEnv(input.pipelineEnv, input.jobEnv);
  for (const name of names) {
    if (hasOwn(input.stepEnv, name)) {
      return { kind: 'unresolved', raw, reason: 'step_env' };
    }
    const value = env[name];
    if (value === undefined) {
      return { kind: 'unresolved', raw, reason: 'runtime_env' };
    }
    if (value.includes('${{')) {
      return { kind: 'unresolved', raw, reason: 'expression_env_value' };
    }
  }
  let evaluated: string;
  try {
    evaluated = interpolateExpression(
      raw,
      buildExpressionContext({ env }),
    ).trim();
  } catch {
    return { kind: 'unresolved', raw, reason: 'non_env_reference' };
  }
  if (!evaluated) return { kind: 'unresolved', raw, reason: 'empty' };
  return { kind: 'resolved', raw, evaluated };
}
