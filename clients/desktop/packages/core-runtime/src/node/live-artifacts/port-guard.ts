import {
  TunnelBudget,
  TunnelDialer,
  type DialedConnection,
  type LoopbackListenerOwner,
  type TunnelDialerDeps,
  type TunnelOpenDecision,
  type TunnelOpenHandler,
} from '../loopback-tunnel';

export type LiveArtifactPortPolicy =
  | {
      readonly mode: 'agent';
      readonly roots: readonly string[];
      readonly program: string | null;
    }
  | { readonly mode: 'person'; readonly program: string | null };

export type LiveArtifactPortRefusal =
  | 'notListening'
  | 'appListener'
  | 'notInWorkspace'
  | 'otherProgram'
  | 'ownershipUnavailable';

export type LiveArtifactPortVerdict =
  | { readonly ok: true; readonly program: string }
  | { readonly ok: false; readonly reason: LiveArtifactPortRefusal };

export interface LiveArtifactPortGuardDeps {
  readonly portReserved: (
    port: number,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  readonly listenerOwner: (
    connection: DialedConnection,
    signal?: AbortSignal,
  ) => Promise<LoopbackListenerOwner>;
  readonly holders: (
    connection: DialedConnection,
    signal?: AbortSignal,
  ) => Promise<ReadonlySet<number> | null>;
  readonly belongsToWorkspace: (
    connection: DialedConnection,
    roots: readonly string[],
    holders: ReadonlySet<number>,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  readonly executable: (pid: number) => Promise<string | null>;
  readonly workspaceLookupAvailable: boolean;
  readonly dialer?: Partial<
    Omit<TunnelDialerDeps, 'isReservedPort' | 'listenerOwner'>
  >;
}

export async function liveArtifactPortVerdict(
  policy: LiveArtifactPortPolicy,
  connection: DialedConnection,
  deps: LiveArtifactPortGuardDeps,
  signal?: AbortSignal,
): Promise<LiveArtifactPortVerdict> {
  const refuse = (
    reason: LiveArtifactPortRefusal,
  ): LiveArtifactPortVerdict => ({
    ok: false,
    reason,
  });
  if (policy.mode === 'agent' && !deps.workspaceLookupAvailable)
    return refuse('ownershipUnavailable');
  const owner = await deps
    .listenerOwner(connection, signal)
    .catch((): LoopbackListenerOwner => 'unknown');
  if (owner === 'canopy') return refuse('appListener');
  if (owner !== 'other') return refuse('ownershipUnavailable');
  const holders = await deps.holders(connection, signal).catch(() => null);
  if (holders === null || holders.size === 0)
    return refuse('ownershipUnavailable');
  const programs = new Set<string>();
  for (const pid of holders) {
    const program = await deps.executable(pid).catch(() => null);
    if (program === null) return refuse('ownershipUnavailable');
    programs.add(program);
  }
  const [program] = programs;
  if (programs.size !== 1 || program === undefined)
    return refuse('ownershipUnavailable');
  if (policy.program !== null && program !== policy.program)
    return refuse('otherProgram');
  if (policy.mode === 'agent') {
    const belongs = await deps
      .belongsToWorkspace(connection, policy.roots, holders, signal)
      .catch(() => false);
    if (!belongs) return refuse('notInWorkspace');
  }
  return { ok: true, program };
}

interface VerdictSlot {
  verdict: LiveArtifactPortVerdict | null;
}

export interface LiveArtifactDialer {
  readonly open: TunnelOpenHandler;
  close(): void;
}

export function liveArtifactDialer(options: {
  readonly policy: () => LiveArtifactPortPolicy;
  readonly deps: LiveArtifactPortGuardDeps;
  readonly budget: TunnelBudget;
  readonly active: () => boolean;
  readonly onRefused?: (reason: LiveArtifactPortRefusal) => void;
  readonly slot?: VerdictSlot;
  readonly log?: TunnelDialerDeps['log'];
}): LiveArtifactDialer {
  const refused = (reason: LiveArtifactPortRefusal): TunnelOpenDecision => {
    if (options.slot) options.slot.verdict = { ok: false, reason };
    options.onRefused?.(reason);
    return { ok: false, code: 'policy' };
  };
  const dialer = new TunnelDialer({
    kind: 'desktop',
    isAuthorized: options.active,
    allowed: options.active,
    budget: options.budget,
    limits: options.budget.limits,
    deps: {
      ...options.deps.dialer,
      log: options.log ?? options.deps.dialer?.log ?? ((): void => undefined),
      isReservedPort: (): boolean => false,
      listenerOwner: async (
        connection,
        signal,
      ): Promise<LoopbackListenerOwner> => {
        const verdict = await liveArtifactPortVerdict(
          options.policy(),
          connection,
          options.deps,
          signal,
        );
        if (options.slot) options.slot.verdict = verdict;
        if (verdict.ok) return 'other';
        options.onRefused?.(verdict.reason);
        return verdict.reason === 'appListener' ? 'canopy' : 'unknown';
      },
    },
  });
  return {
    open: async (request, signal) => {
      let reserved: boolean;
      try {
        reserved = await options.deps.portReserved(request.port, signal);
      } catch {
        return refused('ownershipUnavailable');
      }
      if (reserved) return refused('appListener');
      return dialer.open(request, signal);
    },
    close: () => dialer.close(),
  };
}

export async function probeLiveArtifactPort(
  port: number,
  policy: LiveArtifactPortPolicy,
  deps: LiveArtifactPortGuardDeps,
): Promise<LiveArtifactPortVerdict> {
  const slot: VerdictSlot = { verdict: null };
  const dialer = liveArtifactDialer({
    policy: () => policy,
    deps,
    budget: new TunnelBudget({ maxStreams: 1 }),
    active: () => true,
    slot,
  });
  let decision: TunnelOpenDecision;
  try {
    decision = await dialer.open(
      { host: 'localhost', port, class: 'loopback', tls: false },
      new AbortController().signal,
    );
  } finally {
    dialer.close();
  }
  if (decision.ok) {
    decision.socket.destroy();
    return slot.verdict ?? { ok: false, reason: 'ownershipUnavailable' };
  }
  if (slot.verdict !== null && !slot.verdict.ok) return slot.verdict;
  if (decision.code === 'refused' || decision.code === 'unreachable')
    return { ok: false, reason: 'notListening' };
  return { ok: false, reason: 'ownershipUnavailable' };
}
