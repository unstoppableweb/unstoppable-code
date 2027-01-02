export type CodexAccountModelAccessFailureKind = 'model_unsupported';

export interface CodexAccountModelAccessFailure {
  kind: CodexAccountModelAccessFailureKind;
  model: string;
  modelLabel: string;
  fallbackModel?: string;
  fallbackModelLabel?: string;
}

export const CANOPY_MODEL_ACCESS_FAILURE_FIELD = 'canopy_model_access_failure';

export const MAX_MODEL_ACCESS_STRING_LENGTH = 256;

function isBoundedString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_MODEL_ACCESS_STRING_LENGTH
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isCodexAccountModelAccessFailure(
  value: unknown,
): value is CodexAccountModelAccessFailure {
  if (!isRecord(value)) return false;
  if (value.kind !== 'model_unsupported') return false;
  if (!isBoundedString(value.model) || !isBoundedString(value.modelLabel)) {
    return false;
  }
  if (value.fallbackModel === undefined) {
    return value.fallbackModelLabel === undefined;
  }
  return (
    isBoundedString(value.fallbackModel) &&
    isBoundedString(value.fallbackModelLabel)
  );
}

export function readCodexAccountModelAccessFailure(
  value: unknown,
): CodexAccountModelAccessFailure | undefined {
  if (!isCodexAccountModelAccessFailure(value)) return undefined;
  return {
    kind: value.kind,
    model: value.model,
    modelLabel: value.modelLabel,
    ...(value.fallbackModel !== undefined &&
    value.fallbackModelLabel !== undefined
      ? {
          fallbackModel: value.fallbackModel,
          fallbackModelLabel: value.fallbackModelLabel,
        }
      : {}),
  };
}
