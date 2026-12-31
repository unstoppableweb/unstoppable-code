import type {
  McpAccountReauthMark,
  McpAccountReauthReport,
} from '@canopy/protocol/canopy-core';

export type McpAccountReauthRoute = Omit<
  McpAccountReauthMark,
  'reauthRequired'
>;

export interface McpAccountReauthMarks {
  report(accountId: string, report: McpAccountReauthReport): void;
  observe(
    accountId: string,
    route: McpAccountReauthRoute,
    required: boolean,
  ): void;
  clearRoute(routeId: string): void;
  leaveToCloud(routeId: string): void;
  hasRoute(routeId: string): boolean;
  isRequired(
    accountId: string,
    route: McpAccountReauthRoute,
    unconfirmed?: McpAccountReauthReport,
  ): boolean;
  accountChanged(accountId: string | null): void;
}

export function createMcpAccountReauthMarks(): McpAccountReauthMarks {
  let account: string | null = null;
  const desktop = new Map<string, McpAccountReauthRoute>();
  const own = new Map<string, McpAccountReauthRoute>();
  const keyOf = ({
    serverId,
    configId,
    routeId,
  }: McpAccountReauthRoute): string =>
    JSON.stringify([serverId, configId, routeId]);
  const dropRoute = (
    marks: Map<string, McpAccountReauthRoute>,
    routeId: string,
  ): void => {
    for (const [key, route] of Array.from(marks))
      if (route.routeId === routeId) marks.delete(key);
  };
  const accountChanged = (accountId: string | null): void => {
    if (accountId === account) return;
    account = accountId;
    desktop.clear();
    own.clear();
  };
  const clearRoute = (routeId: string): void => {
    dropRoute(desktop, routeId);
    dropRoute(own, routeId);
  };
  const apply = (
    { replace, marks }: McpAccountReauthReport,
    toDesktop: Map<string, McpAccountReauthRoute>,
    toOwn: Map<string, McpAccountReauthRoute>,
  ): void => {
    if (replace) toDesktop.clear();
    for (const { reauthRequired, ...route } of marks) {
      if (reauthRequired) toDesktop.set(keyOf(route), route);
      else {
        dropRoute(toDesktop, route.routeId);
        dropRoute(toOwn, route.routeId);
      }
    }
  };
  return {
    report(accountId, report) {
      accountChanged(accountId);
      apply(report, desktop, own);
    },
    observe(accountId, route, required) {
      accountChanged(accountId);
      if (required) own.set(keyOf(route), route);
      else clearRoute(route.routeId);
    },
    clearRoute,
    leaveToCloud: (routeId) => dropRoute(own, routeId),
    hasRoute: (routeId) =>
      [...desktop.values(), ...own.values()].some(
        (route) => route.routeId === routeId,
      ),
    isRequired(accountId, route, unconfirmed) {
      const known = accountId === account;
      const fromDesktop = new Map<string, McpAccountReauthRoute>(
        known ? desktop : [],
      );
      const fromOwn = new Map<string, McpAccountReauthRoute>(known ? own : []);
      if (unconfirmed) apply(unconfirmed, fromDesktop, fromOwn);
      return fromDesktop.has(keyOf(route)) || fromOwn.has(keyOf(route));
    },
    accountChanged,
  };
}
