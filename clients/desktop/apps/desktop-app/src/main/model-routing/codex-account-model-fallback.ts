import {
  MAX_MODEL_ACCESS_STRING_LENGTH,
  type CodexAccountModelAccessFailure,
} from '@canopy/protocol/auth-recovery';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { classifyCodexAccountModelRejection } from '@canopy/execution-engine/agent-failures';
import { isCodexModelAvailableToAccount } from '@canopy/desktop-shared/lib/default-model-lane';
import {
  CODEX_ACCOUNT_MODELS,
  CODEX_MODELS,
  getExecutionHarnessForModel,
  getModelDisplayName,
  resolveKnownModel,
} from '@canopy/desktop-shared/types';
import { isModelExcludedByCurrentGatewayRequirement } from '../lib/model-gateway-state';
import { isModelBlockedByCurrentPolicy } from '../lib/model-policy-state';
import {
  peekCodexAccountModelIds,
  readCodexSpeedCatalog,
} from './codex-account-models';

export interface CodexAccountModelAccessFailureInput {
  error: string | undefined;
  codexErrorInfo?: unknown;
  owner: WorkOwner | undefined;
  turnModel?: string;
}

async function readAccountModelsForFallback(): Promise<ReadonlySet<string> | null> {
  const cached = peekCodexAccountModelIds();
  if (cached) return cached;
  await readCodexSpeedCatalog();
  return peekCodexAccountModelIds();
}

function carrierLabel(model: string): string {
  const label = getModelDisplayName(model);
  return label.length <= MAX_MODEL_ACCESS_STRING_LENGTH
    ? label
    : `${label.slice(0, MAX_MODEL_ACCESS_STRING_LENGTH - 1)}…`;
}

export async function resolveCodexAccountModelAccessFailure(
  input: CodexAccountModelAccessFailureInput,
): Promise<CodexAccountModelAccessFailure | null> {
  const rejection = classifyCodexAccountModelRejection(
    input.error,
    input.codexErrorInfo,
  );
  if (!rejection) return null;
  const accountModels = await readAccountModelsForFallback();
  const refused = new Set(
    [rejection.model, input.turnModel].filter(
      (model): model is string => typeof model === 'string',
    ),
  );
  const fallbackModel = accountModels
    ? [...CODEX_MODELS, ...CODEX_ACCOUNT_MODELS].find(
        (model) =>
          model.length <= MAX_MODEL_ACCESS_STRING_LENGTH &&
          !refused.has(model) &&
          resolveKnownModel(model) !== undefined &&
          getExecutionHarnessForModel(model) === 'codex' &&
          isCodexModelAvailableToAccount(model, accountModels) &&
          !isModelBlockedByCurrentPolicy(model, input.owner) &&
          !isModelExcludedByCurrentGatewayRequirement(model, input.owner),
      )
    : undefined;
  return {
    kind: rejection.kind,
    model: rejection.model,
    modelLabel: carrierLabel(rejection.model),
    ...(fallbackModel
      ? {
          fallbackModel,
          fallbackModelLabel: carrierLabel(fallbackModel),
        }
      : {}),
  };
}
