import type { McpAccountReauthMark } from '@canopy/protocol/canopy-core';
import { peekCanopyCloudAccountId } from '../lib/canopy-cloud-account-store';

interface AccountMcpRouteStatus {
  serverId: string;
  configId: string;
  cloudRouteId: string;
  reauthRequired: boolean;
  accountId: string | undefined;
}

const routes = new Map<string, AccountMcpRouteStatus>();
let changeListener: ((mark: McpAccountReauthMark) => void) | undefined;

export function setAccountMcpReauthListener(
  listener: ((mark: McpAccountReauthMark) => void) | undefined,
): void {
  changeListener = listener;
}

function isMarked(route: AccountMcpRouteStatus): boolean {
  return Array.from(routes.values()).some(
    (other): boolean =>
      other.reauthRequired &&
      other.serverId === route.serverId &&
      other.configId === route.configId &&
      other.cloudRouteId === route.cloudRouteId,
  );
}

function change(route: AccountMcpRouteStatus, apply: () => void): void {
  const before = isMarked(route);
  apply();
  const after = isMarked(route);
  if (before !== after) changeListener?.(markOf(route, after));
}

function markOf(
  route: AccountMcpRouteStatus,
  reauthRequired: boolean,
): McpAccountReauthMark {
  return {
    serverId: route.serverId,
    configId: route.configId,
    routeId: route.cloudRouteId,
    reauthRequired,
  };
}

export function registerAccountMcpRouteStatus(
  routeId: string,
  serverId: string,
  configId: string,
  cloudRouteId: string,
): void {
  routes.set(routeId, {
    serverId,
    configId,
    cloudRouteId,
    reauthRequired: false,
    accountId: peekCanopyCloudAccountId() ?? undefined,
  });
}
export function setAccountMcpRouteReauthRequired(
  routeId: string,
  reauthRequired: boolean,
): void {
  const route = routes.get(routeId);
  if (!route || route.reauthRequired === reauthRequired) return;
  const accountId = peekCanopyCloudAccountId() ?? undefined;
  if (
    reauthRequired &&
    accountId !== undefined &&
    route.accountId !== undefined &&
    accountId !== route.accountId
  )
    return;
  route.accountId ??= accountId;
  change(route, (): void => {
    route.reauthRequired = reauthRequired;
  });
}
export function removeAccountMcpRouteStatus(routeId: string): void {
  const route = routes.get(routeId);
  if (route) change(route, (): boolean => routes.delete(routeId));
}
export function noteAccountMcpSignedIn(connection: {
  readonly serverKey: string;
  readonly configId: string;
  readonly routeId?: string;
}): void {
  const { serverKey, configId, routeId } = connection;
  if (!routeId) return;
  for (const route of Array.from(routes.values()))
    if (route.cloudRouteId === routeId) route.reauthRequired = false;
  changeListener?.({
    serverId: serverKey,
    configId,
    routeId,
    reauthRequired: false,
  });
}
export function clearAccountMcpReauthMarks(): void {
  for (const route of Array.from(routes.values())) route.reauthRequired = false;
}
export function listAccountMcpReauthMarks(
  accountId: string,
): McpAccountReauthMark[] {
  const marks = new Map<string, McpAccountReauthMark>();
  for (const route of Array.from(routes.values())) {
    if (!route.reauthRequired || route.accountId !== accountId) continue;
    const mark = markOf(route, true);
    marks.set(JSON.stringify(mark), mark);
  }
  return Array.from(marks.values());
}
export function isAccountMcpReauthRequired(
  serverId: string,
  configId: string,
  cloudRouteId?: string,
): boolean {
  return Array.from(routes.values()).some(
    (route): boolean =>
      route.serverId === serverId &&
      route.configId === configId &&
      (cloudRouteId === undefined || route.cloudRouteId === cloudRouteId) &&
      route.reauthRequired,
  );
}
