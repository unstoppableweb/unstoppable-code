import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { CreditsBillingTarget } from '@canopy/protocol/billing';

export interface OrgCreditPoolBalance {
  readonly balanceCredits: number | null;
  readonly refresh: () => void;
}

interface PoolTarget {
  readonly key: string;
  readonly organizationId: string;
}

export function useOrgCreditPoolBalance(
  target: CreditsBillingTarget,
  accountKey: string | null,
): OrgCreditPoolBalance {
  const organizationId =
    target.kind === 'organization' && accountKey !== null
      ? target.organizationId
      : null;
  const key =
    organizationId === null
      ? null
      : `${accountKey ?? ''}\u0000${organizationId.toLowerCase()}`;
  const [state, setState] = useState<{
    readonly key: string;
    readonly balance: number;
  } | null>(null);
  const targetRef = useRef<PoolTarget | null>(null);
  const requestRef = useRef(0);

  const refresh = useCallback((): void => {
    const current = targetRef.current;
    if (current === null) return;
    const load = window.api?.loadNativeAiCreditsAvailability;
    if (typeof load !== 'function') return;
    const request = ++requestRef.current;
    const stale = (): boolean =>
      request !== requestRef.current || targetRef.current?.key !== current.key;
    void load()
      .then((availability) => {
        if (stale()) return;
        const balance = availability.ownerOrganizationBalanceCredits;
        if (
          availability.ownerOrganization?.id.toLowerCase() ===
            current.organizationId.toLowerCase() &&
          typeof balance === 'number' &&
          Number.isFinite(balance)
        ) {
          setState({ key: current.key, balance });
        } else {
          setState(null);
        }
      })
      .catch(() => {
        if (stale()) return;
        setState(null);
      });
  }, []);

  useLayoutEffect(() => {
    targetRef.current =
      key === null || organizationId === null ? null : { key, organizationId };
    requestRef.current += 1;
    setState((previous) =>
      previous !== null && previous.key !== key ? null : previous,
    );
    return (): void => {
      targetRef.current = null;
      requestRef.current += 1;
    };
  }, [key, organizationId]);

  useEffect(() => {
    if (key === null) return;
    refresh();
    window.addEventListener('focus', refresh);
    return (): void => {
      window.removeEventListener('focus', refresh);
    };
  }, [key, refresh]);

  return {
    balanceCredits: state !== null && state.key === key ? state.balance : null,
    refresh,
  };
}
