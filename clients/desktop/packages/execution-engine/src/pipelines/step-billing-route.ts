export const AI_CREDITS_ROUTED_OUTPUT_KEY = 'canopy_ai_credits_routed';
export const MODEL_GATEWAY_ROUTED_OUTPUT_KEY = 'canopy_model_gateway_routed';
export const ACCOUNT_PROXY_ROUTED_OUTPUT_KEY = 'canopy_account_proxy_routed';

const ROUTED_OUTPUT_VALUE = 'true';

export const STEP_BILLING_ROUTE_OUTPUT_KEYS: ReadonlySet<string> = new Set([
  AI_CREDITS_ROUTED_OUTPUT_KEY,
  MODEL_GATEWAY_ROUTED_OUTPUT_KEY,
  ACCOUNT_PROXY_ROUTED_OUTPUT_KEY,
]);

export type StepBillingRoute = 'ai_credits' | 'model_gateway' | 'account_proxy';

export function stepBillingRoute(
  outputs: Readonly<Record<string, string>> | undefined,
): StepBillingRoute | undefined {
  if (!outputs) return undefined;
  if (outputs[MODEL_GATEWAY_ROUTED_OUTPUT_KEY] === ROUTED_OUTPUT_VALUE) {
    return 'model_gateway';
  }
  if (outputs[ACCOUNT_PROXY_ROUTED_OUTPUT_KEY] === ROUTED_OUTPUT_VALUE) {
    return 'account_proxy';
  }
  if (outputs[AI_CREDITS_ROUTED_OUTPUT_KEY] === ROUTED_OUTPUT_VALUE) {
    return 'ai_credits';
  }
  return undefined;
}

export type StepBillingOwnerKind = 'personal' | 'organization';

export function executionOwnerKind(
  executionContext: string | undefined,
): StepBillingOwnerKind {
  return executionContext === undefined || executionContext === 'personal'
    ? 'personal'
    : 'organization';
}
