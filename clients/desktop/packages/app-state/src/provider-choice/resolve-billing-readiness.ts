export const BILLING_READINESS_SOURCE_ORDER = [
  'claude',
  'codex',
  'credits',
  'gateway',
  'org-gateway',
  'ollama',
  'cursor',
  'copilot',
  'opencode',
  'antigravity',
  'provider-key',
] as const;

export type BillingReadinessSourceId =
  (typeof BILLING_READINESS_SOURCE_ORDER)[number];

export type BillingReadinessFactState = 'ready' | 'unavailable' | 'unknown';

export interface BillingReadinessFact {
  id: BillingReadinessSourceId;
  state: BillingReadinessFactState;
}

export type BillingReadinessState = 'ready' | 'none' | 'unknown';

export interface BillingReadiness {
  state: BillingReadinessState;
  readyIds: readonly BillingReadinessSourceId[];
}

export function resolveBillingReadiness(
  facts: readonly BillingReadinessFact[],
): BillingReadiness {
  const ready = new Set<BillingReadinessSourceId>();
  let anyUnknown = false;
  for (const fact of facts) {
    if (fact.state === 'ready') ready.add(fact.id);
    else if (fact.state === 'unknown') anyUnknown = true;
  }
  const readyIds = BILLING_READINESS_SOURCE_ORDER.filter((id) => ready.has(id));
  if (readyIds.length > 0) return { state: 'ready', readyIds };
  if (facts.length === 0 || anyUnknown) return { state: 'unknown', readyIds };
  return { state: 'none', readyIds };
}

export interface BillingGateState {
  shown: boolean;
  scopeKey: string | null;
}

export const INITIAL_BILLING_GATE_STATE: BillingGateState = {
  shown: false,
  scopeKey: null,
};

export type BillingGateTransition = 'none' | 'shown' | 'ended' | 'scope-reset';

export interface BillingGateResult {
  state: BillingGateState;
  transition: BillingGateTransition;
}

export function resolveBillingGate(
  previous: BillingGateState,
  readiness: BillingReadinessState,
  scopeKey: string | null,
): BillingGateResult {
  const scopeChanged = previous.scopeKey !== scopeKey;
  const wasShown = scopeChanged ? false : previous.shown;
  const shown =
    readiness === 'none' ? true : readiness === 'ready' ? false : wasShown;
  const transition: BillingGateTransition =
    previous.shown && !shown
      ? scopeChanged
        ? 'scope-reset'
        : 'ended'
      : !wasShown && shown
        ? 'shown'
        : 'none';
  if (!scopeChanged && shown === previous.shown) {
    return { state: previous, transition };
  }
  return { state: { shown, scopeKey }, transition };
}
