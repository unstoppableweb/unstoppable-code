export interface ClaudeSessionModelFallback {
  subtype: 'model_fallback' | 'model_refusal_fallback';
  originalModel?: string;
  fallbackModel: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values)
    if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

export function readClaudeSessionModelFallback(
  data: unknown,
): ClaudeSessionModelFallback | undefined {
  if (!isRecord(data) || data.type !== 'system') return undefined;
  if (data.parent_tool_use_id != null) return undefined;
  const subtype = data.subtype;
  if (subtype !== 'model_fallback' && subtype !== 'model_refusal_fallback')
    return undefined;
  if (subtype === 'model_refusal_fallback' && data.scope === 'local')
    return undefined;
  const fallbackModel = firstNonEmptyString(
    data.fallbackModel,
    data.fallback_model,
  );
  if (fallbackModel === undefined) return undefined;
  const originalModel = firstNonEmptyString(
    data.originalModel,
    data.original_model,
  );
  return {
    subtype,
    fallbackModel,
    ...(originalModel !== undefined ? { originalModel } : {}),
  };
}
