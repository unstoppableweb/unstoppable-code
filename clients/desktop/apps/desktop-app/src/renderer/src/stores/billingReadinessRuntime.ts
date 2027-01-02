import {
  INITIAL_BILLING_GATE_STATE,
  resolveBillingGate,
  resolveBillingReadiness,
  type BillingGateState,
  type BillingGateTransition,
  type BillingReadiness,
  type BillingReadinessFact,
} from '@canopy/app-state/provider-choice';

export interface DesktopBillingGateSnapshot {
  readonly readiness: BillingReadiness;
  readonly gate: BillingGateState;
}

const UNKNOWN_SNAPSHOT: DesktopBillingGateSnapshot = {
  readiness: { state: 'unknown', readyIds: [] },
  gate: INITIAL_BILLING_GATE_STATE,
};

let snapshot: DesktopBillingGateSnapshot = UNKNOWN_SNAPSHOT;
let factsKey = '';
const listeners = new Set<() => void>();
const transitionListeners = new Set<
  (transition: BillingGateTransition, readiness: BillingReadiness) => void
>();

function factsSignature(
  facts: readonly BillingReadinessFact[],
  scopeKey: string | null,
): string {
  return `${scopeKey ?? ''}#${facts
    .map((fact) => `${fact.id}:${fact.state}`)
    .join(',')}`;
}

export function publishDesktopBillingReadiness(
  facts: readonly BillingReadinessFact[],
  scopeKey: string | null,
): void {
  const key = factsSignature(facts, scopeKey);
  if (key === factsKey) return;
  factsKey = key;
  const readiness = resolveBillingReadiness(facts);
  const { state: gate, transition } = resolveBillingGate(
    snapshot.gate,
    readiness.state,
    scopeKey,
  );
  snapshot = { readiness, gate };
  listeners.forEach((listener) => listener());
  if (transition !== 'none') {
    transitionListeners.forEach((listener) => listener(transition, readiness));
  }
}

export function getDesktopBillingGateSnapshot(): DesktopBillingGateSnapshot {
  return snapshot;
}

export function subscribeDesktopBillingGate(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function subscribeDesktopBillingGateTransitions(
  listener: (
    transition: BillingGateTransition,
    readiness: BillingReadiness,
  ) => void,
): () => void {
  transitionListeners.add(listener);
  return (): void => {
    transitionListeners.delete(listener);
  };
}
