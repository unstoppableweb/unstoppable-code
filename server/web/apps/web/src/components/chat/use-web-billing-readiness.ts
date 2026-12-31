'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  INITIAL_BILLING_GATE_STATE,
  resolveBillingGate,
  type BillingGateState,
} from '@canopy/app-state/provider-choice';
import {
  resolveWebBillingReadiness,
  webBillingGateScopeKey,
  type WebBillingReadiness,
  type WebBillingTarget,
  type WebOwnerFundingRead,
} from '@/lib/cloud-client/billing-readiness';
import { readSendFunding } from '@/lib/cloud-client/send-funding';
import { recordBillingSetupGate } from '@/lib/billing-setup-gate-telemetry';
import { useOtherBillingSourceReady } from './use-other-billing-source-ready';

const subscribeToNothing = (): (() => void) => () => {};

function useOwnerSendFunding(workspaceLocalId: string | null): {
  readonly answer: WebOwnerFundingRead | null;
  readonly refresh: () => void;
} {
  const [answer, setAnswer] = useState<WebOwnerFundingRead | null>(null);
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    if (workspaceLocalId === null) return undefined;
    const controller = new AbortController();
    void readSendFunding(workspaceLocalId, {
      signal: controller.signal,
    }).then((read) => {
      if (controller.signal.aborted) return;
      setAnswer({ workspaceLocalId, read });
    });
    return (): void => controller.abort();
  }, [workspaceLocalId, generation]);
  const refresh = useCallback((): void => setGeneration((n) => n + 1), []);
  return { answer, refresh };
}

export interface WebBillingReadinessOptions {
  readonly target: WebBillingTarget;
  readonly accountKey: string | null;
  readonly walletCredits: number | null;
}

export interface WebBillingReadinessResult {
  readonly readiness: WebBillingReadiness;
  readonly refresh: () => void;
}

export function useWebBillingReadiness({
  target,
  accountKey,
  walletCredits,
}: WebBillingReadinessOptions): WebBillingReadinessResult {
  const hydrated = useSyncExternalStore(
    subscribeToNothing,
    () => true,
    () => false,
  );
  const personal = useOtherBillingSourceReady(
    target.kind === 'personal' ? accountKey : null,
  );
  const owner = useOwnerSendFunding(
    target.kind === 'organization' ? target.workspaceLocalId : null,
  );
  const readiness = resolveWebBillingReadiness({
    hydrated,
    target,
    walletCredits,
    personalFunding: personal.funding,
    ownerFunding: owner.answer,
  });
  const refreshPersonal = personal.refresh;
  const refreshOwner = owner.refresh;
  const refresh = useCallback((): void => {
    refreshPersonal();
    refreshOwner();
  }, [refreshPersonal, refreshOwner]);
  return { readiness, refresh };
}

export function useWebBillingGate(
  readiness: WebBillingReadiness,
  accountKey: string | null,
  target: WebBillingTarget,
): boolean {
  const scopeKey = webBillingGateScopeKey(accountKey, target);
  const [gate, setGate] = useState<BillingGateState>(
    INITIAL_BILLING_GATE_STATE,
  );
  const next = resolveBillingGate(gate, readiness.state, scopeKey).state;
  if (next !== gate) setGate(next);
  const firstReady = readiness.readyIds[0];
  const reportedRef = useRef<BillingGateState>(INITIAL_BILLING_GATE_STATE);
  useEffect(() => {
    const previous = reportedRef.current;
    reportedRef.current = next;
    if (
      previous.shown &&
      !next.shown &&
      previous.scopeKey === next.scopeKey &&
      firstReady !== undefined
    ) {
      recordBillingSetupGate({
        name: 'billing:setup_gate_end',
        payload: { gate_surface: 'web_new_task', gate_source: firstReady },
      });
    }
  }, [next, firstReady]);
  return next.shown;
}
