import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import schema from '@agentclientprotocol/sdk/schema/v1/schema.unstable.json';

let validate: ValidateFunction | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalMeta(value: Record<string, unknown>): boolean {
  return !('_meta' in value) || value._meta === null || isRecord(value._meta);
}

export function isLegacyFilePlanUpdate(value: unknown): boolean {
  if (!isRecord(value) || typeof value.sessionId !== 'string') return false;
  if (!isOptionalMeta(value)) return false;
  const update = value.update;
  if (!isRecord(update) || update.sessionUpdate !== 'plan_update') return false;
  if (!isOptionalMeta(update)) return false;
  const plan = update.plan;
  return (
    isRecord(plan) &&
    plan.type === 'file' &&
    typeof plan.planId === 'string' &&
    typeof plan.uri === 'string' &&
    isOptionalMeta(plan)
  );
}

export function isPromptSuggestionsUpdate(value: unknown): boolean {
  return (
    isRecord(value) &&
    isRecord(value.update) &&
    value.update.sessionUpdate === 'prompt_suggestions_update'
  );
}

export function promptSuggestionsSessionId(value: unknown): string {
  return isRecord(value) && typeof value.sessionId === 'string'
    ? value.sessionId
    : '';
}

export function isValidAcpSessionUpdate(value: unknown): boolean {
  validate ??= new Ajv2020({
    strict: false,
    validateFormats: false,
    allErrors: false,
    logger: false,
    ownProperties: true,
  }).compile({
    $schema: schema.$schema,
    $defs: schema.$defs,
    $ref: '#/$defs/SessionNotification',
  });
  return validate(value) === true;
}
