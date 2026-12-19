import { readFile, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type {
  LiveShareHostScope,
  LiveShareOwnerLayout,
  LiveShareOwnerLayoutNode,
  LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { classifyLiveShareBrowserUrl } from '@canopy/protocol/live-share';
import {
  connectionHolders,
  loopbackListenerOwner,
  runSystemTool,
  type DialedConnection,
  type LoopbackListenerOwner,
} from '../lib/loopback-listeners';
import {
  TunnelBudget,
  TunnelDialer,
  type TunnelDialerDeps,
  type TunnelDialerLimits,
} from '../remote-control/host/tunnel-dialer';
import type {
  TunnelOpenDecision,
  TunnelOpenRequest,
} from '../remote-control/tunnel/stream-mux';

/*
 * A viewer's tunnel to the shared entry's dev servers (CAN-10565,
 * docs/live-share.md). The owner's followed browser page may be a local
 * server this entry's own scripts started; a viewer reaches it through the
 * owner's computer, and nothing else on it. A stream opens only when all of
 * these hold, and anything that can't be decided refuses:
 *
 * 1. core admits the viewer now;
 * 2. the port is a dev-server page in the entry's latest published layout:
 *    the owner shows it now;
 * 3. the destination is loopback by the Remote Control tunnel policy, and
 *    the port isn't one of Canopy's reserved ones;
 * 4. once the dial connected, the process holding its accepting socket
 *    isn't Canopy's, and it or one of its parents (up to
 *    {@link MAX_ANCESTORS}, stopping at this app's own process) runs with
 *    its working directory inside the shared entry. macOS and Linux only:
 *    Windows has no reliable working-directory lookup, so it refuses.
 *
 * The dial, its limits and the owner check are Remote Control's own
 * `TunnelDialer`, with this check added to its listener lookup.
 */

/** Parents checked above the listening process. */
const MAX_ANCESTORS = 8;

/** One viewer device's tunnel limits, across its sessions. */
export const LIVE_SHARE_TUNNEL_LIMITS: Partial<TunnelDialerLimits> = {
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

/** The dev-server ports each shared entry's owner shows now. */
export class LiveShareShownDevServers {
  private readonly shown = new Map<string, ReadonlySet<number>>();
  private readonly listeners = new Set<() => void>();

  /** The owner published `layout` for a shared entry; null forgets it. */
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

  /** Told after every record; returns the removal. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  ports(projectId: string, entryId: string): ReadonlySet<number> {
    return this.shown.get(entryKey(projectId, entryId)) ?? new Set();
  }
}

/** A process's parent and working directory, or null when unknown. */
export interface ProcessFacts {
  parentPid(pid: number): Promise<number | null>;
  cwd(pid: number): Promise<string | null>;
}

const linuxProcesses: ProcessFacts = {
  parentPid: async (pid) => {
    const stat = await readFile(`/proc/${String(pid)}/stat`, 'utf8').catch(
      () => null,
    );
    // `pid (comm) state ppid …`; the command may hold spaces and parens.
    const after = stat?.slice(stat.lastIndexOf(')') + 2).split(' ');
    const parent = Number(after?.[1]);
    return Number.isInteger(parent) && parent > 0 ? parent : null;
  },
  cwd: (pid) => readlink(`/proc/${String(pid)}/cwd`).catch(() => null),
};

const macProcesses: ProcessFacts = {
  parentPid: async (pid) => {
    const result = await runSystemTool('/bin/ps', [
      '-o',
      'ppid=',
      '-p',
      String(pid),
    ]);
    const parent = result.ok ? Number(result.stdout.trim()) : NaN;
    return Number.isInteger(parent) && parent > 0 ? parent : null;
  },
  cwd: async (pid) => {
    const result = await runSystemTool('/usr/sbin/lsof', [
      '-a',
      '-p',
      String(pid),
      '-d',
      'cwd',
      '-Fn',
    ]);
    if (!result.ok) return null;
    const line = result.stdout
      .split('\n')
      .find((entry) => entry.startsWith('n'));
    return line === undefined ? null : line.slice(1);
  },
};

/** How long a process's parent and folder are reused across stream opens. */
const PROCESS_FACTS_TTL_MS = 10_000;

/**
 * `facts`, each answer reused for a few seconds per pid: a page opens many
 * streams to one server, and each would otherwise run ps and lsof for the
 * same processes. A pid reused within that window could read another
 * process's facts; the port must still be shown and the listener not
 * Canopy's.
 */
function cachedProcessFacts(
  facts: ProcessFacts,
  now: () => number = Date.now,
): ProcessFacts {
  const remembered = <T>(
    read: (pid: number) => Promise<T>,
  ): ((pid: number) => Promise<T>) => {
    const cache = new Map<number, { at: number; value: Promise<T> }>();
    return (pid) => {
      const at = now();
      if (cache.size > 512)
        for (const [entry, hit] of cache)
          if (at - hit.at >= PROCESS_FACTS_TTL_MS) cache.delete(entry);
      const hit = cache.get(pid);
      if (hit && at - hit.at < PROCESS_FACTS_TTL_MS) return hit.value;
      const value = read(pid);
      cache.set(pid, { at, value });
      return value;
    };
  };
  return {
    parentPid: remembered((pid) => facts.parentPid(pid)),
    cwd: remembered((pid) => facts.cwd(pid)),
  };
}

function platformProcesses(): ProcessFacts | null {
  const os = hostPlatformOperatingSystem();
  if (os === 'linux') return linuxProcesses;
  if (os === 'darwin') return macProcesses;
  return null;
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/**
 * Whether a process holding `connection`'s accepting socket, or one of its
 * parents, works inside one of `roots` (real paths).
 */
export async function listenerBelongsToEntry(
  connection: DialedConnection,
  roots: readonly string[],
  options: {
    readonly processes: ProcessFacts | null;
    readonly holders?: typeof connectionHolders;
    readonly selfPid?: number;
    readonly signal?: AbortSignal;
  },
): Promise<boolean> {
  const { processes } = options;
  if (processes === null || roots.length === 0) return false;
  const holders = await (options.holders ?? connectionHolders)(
    connection,
    new Set(),
    options.signal,
  );
  if (holders === null || holders.size === 0) return false;
  const selfPid = options.selfPid ?? process.pid;
  for (const holder of holders) {
    let pid: number | null = holder;
    for (let depth = 0; pid !== null && depth <= MAX_ANCESTORS; depth += 1) {
      if (options.signal?.aborted === true) return false;
      if (pid === selfPid || pid <= 1) break;
      const cwd = await processes.cwd(pid);
      const real = cwd === null ? null : await realpath(cwd).catch(() => null);
      if (real !== null && roots.some((root) => inside(root, real)))
        return true;
      pid = await processes.parentPid(pid);
    }
  }
  return false;
}

export interface LiveShareTunnelOpenDeps {
  readonly admit: (
    viewer: LiveShareViewerIdentity,
  ) => Promise<LiveShareHostScope>;
  readonly shown: LiveShareShownDevServers;
  /** The shared entry's folders (real paths) its scripts run in. */
  readonly entryRoots: (
    scope: LiveShareHostScope,
  ) => Promise<readonly string[]>;
  /** Whether a viewer grant is hosted now; checked again on each tick. */
  readonly active: (grantId: string) => boolean;
  readonly processes?: ProcessFacts | null;
  readonly listenerOwner?: (
    connection: DialedConnection,
    signal?: AbortSignal,
  ) => Promise<LoopbackListenerOwner>;
  readonly belongsToEntry?: (
    connection: DialedConnection,
    roots: readonly string[],
    signal?: AbortSignal,
  ) => Promise<boolean>;
  readonly dialerDeps?: Partial<TunnelDialerDeps>;
  readonly limits?: Partial<TunnelDialerLimits>;
  readonly log?: (
    message: string,
    fields: Record<string, number | string>,
  ) => void;
}

/** Plugs into `LiveShareHostTransportOptions.tunnelOpen`. */
export function createLiveShareTunnelOpen(
  deps: LiveShareTunnelOpenDeps,
): (
  viewer: LiveShareViewerIdentity,
  request: TunnelOpenRequest,
  signal: AbortSignal,
) => Promise<TunnelOpenDecision> {
  const limits = { ...LIVE_SHARE_TUNNEL_LIMITS, ...deps.limits };
  /** Each viewer device's limits, shared by its sessions. */
  const budgets = new Map<string, TunnelBudget>();
  const found =
    deps.processes === undefined ? platformProcesses() : deps.processes;
  const processes = found === null ? null : cachedProcessFacts(found);
  const belongs =
    deps.belongsToEntry ??
    ((connection, roots, signal): Promise<boolean> =>
      listenerBelongsToEntry(connection, roots, { processes, signal }));
  const owner = deps.listenerOwner ?? loopbackListenerOwner;
  /**
   * Each open's dialer, with the page it serves: a page the owner stops
   * showing closes its streams at once, kept-alive ones included.
   */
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
      budget = new TunnelBudget(limits);
      budgets.set(key, budget);
    }
    const dialer = new TunnelDialer({
      kind: 'desktop',
      isAuthorized: (): boolean => deps.active(viewer.grantId),
      // Shown now: a page the owner stops showing resets its streams.
      allowed: (): boolean =>
        deps.shown.ports(scope.projectId, scope.entryId).has(request.port),
      budget,
      limits,
      deps: {
        ...deps.dialerDeps,
        log: deps.log ?? ((): void => undefined),
        // Only a listener of this entry's own processes; one that can't be
        // told, or a platform without a lookup, refuses.
        listenerOwner: async (
          connection,
          ownerSignal,
        ): Promise<LoopbackListenerOwner> => {
          const found = await owner(connection, ownerSignal);
          if (found === 'canopy') return 'canopy';
          if (found !== 'other') return 'unknown';
          return (await belongs(connection, roots, ownerSignal))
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
    // Forgotten once its stream's socket closes.
    decision.socket.once('close', () => open.delete(dialer));
    return decision;
  };
}
