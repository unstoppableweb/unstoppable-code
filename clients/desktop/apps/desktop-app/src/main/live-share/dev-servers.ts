import {
  cachedProcessFacts,
  listenerBelongsToEntry,
  platformProcesses,
} from '@canopy/core-platform/loopback-listeners';
import type {
  LiveShareHostScope,
  LiveShareOwnerLayout,
  LiveShareOwnerLayoutNode,
  LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { classifyLiveShareBrowserUrl } from '@canopy/protocol/live-share';
import {
  TunnelBudget,
  TunnelDialer,
  type LoopbackListenerOwner,
  type TunnelDialerLimits,
  type TunnelOpenDecision,
  type TunnelOpenRequest,
} from '@canopy/core-runtime/node/loopback-tunnel';
import {
  isReservedLoopbackPort,
  loopbackListenerOwner,
} from '../lib/loopback-listeners';

const LIVE_SHARE_TUNNEL_LIMITS: Partial<TunnelDialerLimits> = {
  maxStreams: 32,
  opensPerSecond: 50,
  byteBudget: 1024 * 1024 * 1024,
  byteBudgetWindowMs: 60 * 60 * 1000,
};

function entryKey(projectId: string, entryId: string): string {
  return `${projectId}\0${entryId}`;
}

function shownPorts(root: LiveShareOwnerLayoutNode): Set<number> {
  const ports = new Set<number>();
  const stack: LiveShareOwnerLayoutNode[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.type === 'branch') {
      stack.push(...node.children);
      continue;
    }
    for (const tab of node.tabs) {
      if (tab.kind !== 'browser') continue;
      const target = classifyLiveShareBrowserUrl(tab.url);
      if (target?.kind === 'dev-server') ports.add(target.port);
    }
  }
  return ports;
}

export class LiveShareShownDevServers {
  private readonly shown = new Map<string, ReadonlySet<number>>();
  private readonly listeners = new Set<() => void>();

  record(
    projectId: string,
    entryId: string,
    layout: LiveShareOwnerLayout | null,
  ): void {
    const key = entryKey(projectId, entryId);
    if (layout === null) this.shown.delete(key);
    else this.shown.set(key, shownPorts(layout.root));
    for (const listener of Array.from(this.listeners)) listener();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  ports(projectId: string, entryId: string): ReadonlySet<number> {
    return this.shown.get(entryKey(projectId, entryId)) ?? new Set();
  }
}

export interface LiveShareTunnelOpenDeps {
  readonly admit: (
    viewer: LiveShareViewerIdentity,
  ) => Promise<LiveShareHostScope>;
  readonly shown: LiveShareShownDevServers;
  readonly entryRoots: (
    scope: LiveShareHostScope,
  ) => Promise<readonly string[]>;
  readonly active: (grantId: string) => boolean;
  readonly log?: (
    message: string,
    fields: Record<string, number | string>,
  ) => void;
}

export function createLiveShareTunnelOpen(
  deps: LiveShareTunnelOpenDeps,
): (
  viewer: LiveShareViewerIdentity,
  request: TunnelOpenRequest,
  signal: AbortSignal,
) => Promise<TunnelOpenDecision> {
  const budgets = new Map<string, TunnelBudget>();
  const found = platformProcesses();
  const processes = found === null ? null : cachedProcessFacts(found);
  const open = new Map<
    TunnelDialer,
    {
      readonly projectId: string;
      readonly entryId: string;
      readonly port: number;
    }
  >();
  deps.shown.onChange(() => {
    for (const [dialer, page] of Array.from(open))
      if (!deps.shown.ports(page.projectId, page.entryId).has(page.port)) {
        open.delete(dialer);
        dialer.close();
      }
  });
  return async (viewer, request, signal) => {
    let scope: LiveShareHostScope;
    try {
      scope = await deps.admit(viewer);
    } catch {
      return { ok: false, code: 'unavailable' };
    }
    if (!deps.shown.ports(scope.projectId, scope.entryId).has(request.port)) {
      deps.log?.('Live share tunnel refused', {
        port: request.port,
        reason: 'not-shown',
      });
      return { ok: false, code: 'policy' };
    }
    const roots = await deps.entryRoots(scope).catch(() => []);
    const key = `${viewer.grantId}\0${viewer.deviceId}`;
    let budget = budgets.get(key);
    if (!budget) {
      if (budgets.size > 1_024) budgets.clear();
      budget = new TunnelBudget(LIVE_SHARE_TUNNEL_LIMITS);
      budgets.set(key, budget);
    }
    const dialer = new TunnelDialer({
      kind: 'desktop',
      isAuthorized: (): boolean => deps.active(viewer.grantId),
      allowed: (): boolean =>
        deps.shown.ports(scope.projectId, scope.entryId).has(request.port),
      budget,
      limits: LIVE_SHARE_TUNNEL_LIMITS,
      deps: {
        log: deps.log ?? ((): void => undefined),
        isReservedPort: isReservedLoopbackPort,
        listenerOwner: async (
          connection,
          ownerSignal,
        ): Promise<LoopbackListenerOwner> => {
          const found = await loopbackListenerOwner(connection, ownerSignal);
          if (found === 'canopy') return 'canopy';
          if (found !== 'other') return 'unknown';
          return (await listenerBelongsToEntry(connection, roots, {
            processes,
            signal: ownerSignal,
          }))
            ? 'other'
            : 'unknown';
        },
      },
    });
    const page = {
      projectId: scope.projectId,
      entryId: scope.entryId,
      port: request.port,
    };
    open.set(dialer, page);
    const decision = await dialer.open(request, signal);
    if (!decision.ok) {
      open.delete(dialer);
      return decision;
    }
    decision.socket.once('close', () => open.delete(dialer));
    return decision;
  };
}
