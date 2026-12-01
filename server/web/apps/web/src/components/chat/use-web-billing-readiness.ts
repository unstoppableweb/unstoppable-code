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

/**
 * The selected organization project's scoped funding read. Keyed by the
 * project: switching aborts the previous read, and an answer for a project
 * that is no longer selected never lands.
 */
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
  /** `account|authGeneration`, shared with the composers' reads. */
  readonly accountKey: string | null;
  /** The personal wallet's raw balance, from the composers' shared entry. */
  readonly walletCredits: number | null;
}

export interface WebBillingReadinessResult {
  readonly readiness: WebBillingReadiness;
  /** Read the funding again (after a purchase or a key connects). */
  readonly refresh: () => void;
}

/**
 * {@link resolveWebBillingReadiness} over the live reads. Client-only: the
 * hydration snapshot is `unknown`, so the server and the first client render
 * agree and the gate never causes a hydration mismatch.
 */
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

/**
 * The billing setup gate's latch for the New Task view. Shown only after a
 * confirmed `none`, held through `unknown` (a refresh while the person
 * connects a key), and hidden on `ready`. Scoped to the account plus the
 * target owner: switching owner or account resets it to hidden, so a `none`
 * for Personal never carries to an organization. Records the `end` event on
 * the shown → hidden edge a ready source causes, never on a scope reset.
 */
export function useWebBillingGate(
  readiness: WebBillingReadiness,
  accountKey: string | null,
  target: WebBillingTarget,
): boolean {
  const scopeKey = webBillingGateScopeKey(accountKey, target);
  // Applied during render, so a scope switch hides the gate on the same
  // render instead of showing the old owner's gate for a frame.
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
