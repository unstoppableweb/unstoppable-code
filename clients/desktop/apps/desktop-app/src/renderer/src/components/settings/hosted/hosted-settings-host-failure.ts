import { useEffect } from 'react';
import { create } from 'zustand';
import type { InlineFailure } from '@/lib/inline-app-error';
import { shownHostedLocation } from '@/stores/navigationStore';
import type { HostedSettingsAccount } from './desktop-settings-host-context';
import {
  hostedSettingsRouteKey,
  type HostedSettingsLocation,
} from './hosted-settings-location';

export interface HostedSettingsFailureScope {
  readonly routeKey: string;
  readonly accountId: string | null;
}

interface HostedSettingsHostFailure {
  readonly attempt: number;
  readonly scope: HostedSettingsFailureScope;
  readonly failure: InlineFailure;
}

interface HostedSettingsHostFailureState {
  readonly current: HostedSettingsHostFailure | null;
}

const useHostedSettingsHostFailureStore =
  create<HostedSettingsHostFailureState>(() => ({ current: null }));

let latestAttempt = 0;

export function hostedSettingsFailureScope(
  location: HostedSettingsLocation | null,
  account: HostedSettingsAccount | null,
): HostedSettingsFailureScope | null {
  if (location === null) return null;
  return {
    routeKey: hostedSettingsRouteKey(location.route),
    accountId: account?.status === 'signed_in' ? account.accountId : null,
  };
}

export function beginHostedSettingsAction(): number {
  latestAttempt += 1;
  useHostedSettingsHostFailureStore.setState({ current: null });
  return latestAttempt;
}

export function raiseHostedSettingsFailure(
  attempt: number,
  scope: HostedSettingsFailureScope | null,
  failure: InlineFailure,
): void {
  if (attempt !== latestAttempt || scope === null) return;
  const showing = shownHostedLocation();
  if (
    showing === null ||
    hostedSettingsRouteKey(showing.route) !== scope.routeKey
  )
    return;
  useHostedSettingsHostFailureStore.setState({
    current: { attempt, scope, failure },
  });
}

export function clearHostedSettingsFailure(attempt?: number): void {
  const { current } = useHostedSettingsHostFailureStore.getState();
  if (current === null) return;
  if (attempt !== undefined && current.attempt !== attempt) return;
  useHostedSettingsHostFailureStore.setState({ current: null });
}

export function useHostedSettingsFailureSession(
  sessionKey: number | null,
): void {
  useEffect(() => {
    if (sessionKey === null) return;
    latestAttempt += 1;
    clearHostedSettingsFailure();
  }, [sessionKey]);
}

function belongsTo(
  failure: HostedSettingsHostFailure,
  routeKey: string,
  account: HostedSettingsAccount,
): boolean {
  if (failure.scope.routeKey !== routeKey) return false;
  if (failure.scope.accountId === null) return true;
  return (
    account.status === 'signed_in' &&
    account.accountId === failure.scope.accountId
  );
}

export function useHostedSettingsHostFailure(
  location: HostedSettingsLocation,
  account: HostedSettingsAccount,
): InlineFailure | null {
  const current = useHostedSettingsHostFailureStore((state) => state.current);
  const routeKey = hostedSettingsRouteKey(location.route);
  const visible = current !== null && belongsTo(current, routeKey, account);
  useEffect(() => {
    if (current !== null && !visible)
      clearHostedSettingsFailure(current.attempt);
  }, [current, visible]);
  return visible ? current.failure : null;
}
