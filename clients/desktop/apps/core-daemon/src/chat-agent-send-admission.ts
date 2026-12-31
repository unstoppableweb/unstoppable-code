const saving = new Map<string, { pending: number; readers: Set<() => void> }>();

function keyOf(params: unknown): string | undefined {
  if (
    !params ||
    typeof params !== 'object' ||
    !('scope' in params) ||
    !('commandId' in params) ||
    typeof params.commandId !== 'string'
  )
    return;
  const { scope } = params;
  if (
    !scope ||
    typeof scope !== 'object' ||
    !('workspaceId' in scope) ||
    !('worktreeId' in scope) ||
    typeof scope.workspaceId !== 'string' ||
    typeof scope.worktreeId !== 'string'
  )
    return;
  return JSON.stringify([
    scope.workspaceId,
    scope.worktreeId,
    params.commandId,
  ]);
}

export async function trackAgentAdmission(
  params: unknown,
  run: () => Promise<unknown>,
): Promise<unknown> {
  const key = keyOf(params);
  if (!key) return run();
  const group = saving.get(key) ?? {
    pending: 0,
    readers: new Set<() => void>(),
  };
  group.pending++;
  saving.set(key, group);
  try {
    return await run();
  } finally {
    if (--group.pending === 0) {
      saving.delete(key);
      for (const finish of group.readers) finish();
    }
  }
}

export async function waitForAgentAdmission(
  params: unknown,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const key = keyOf(params);
  const group = key ? saving.get(key) : undefined;
  if (!group) return;
  await new Promise<void>((resolve, reject) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      group.readers.delete(finish);
      if (signal.aborted || group.pending)
        reject(new Error('Admission still unresolved'));
      else resolve();
    };
    const timer = setTimeout(finish, 1000);
    group.readers.add(finish);
    signal.addEventListener('abort', finish, { once: true });
  });
}

type Scope = { readonly projectId: string; readonly worktreeId: string };
interface LeaseAdmissions {
  pending: number;
  ended: boolean;
  scopes: Map<string, { scope: Scope; refs: Set<string> }>;
}

export class AgentAdmissionOwners {
  private readonly leases = new Map<string, LeaseAdmissions>();
  constructor(
    private readonly interrupt: (
      scope: Scope,
      eligible: (ref: string) => boolean,
    ) => void,
  ) {}

  begin(id: string): () => void {
    const lease = this.leases.get(id) ?? {
      pending: 0,
      ended: false,
      scopes: new Map<string, { scope: Scope; refs: Set<string> }>(),
    };
    this.leases.set(id, lease);
    lease.pending++;
    return () => {
      lease.pending--;
      if (lease.ended) this.leaseEnded(id);
    };
  }

  bind(id: string, scope: Scope, ref: string): void {
    const lease = this.leases.get(id);
    if (!lease) return;
    const key = JSON.stringify([scope.projectId, scope.worktreeId]);
    const entry = lease.scopes.get(key) ?? { scope, refs: new Set<string>() };
    entry.refs.add(ref);
    lease.scopes.set(key, entry);
  }

  owned(ref: string): boolean {
    for (const lease of this.leases.values())
      if (!lease.ended)
        for (const entry of lease.scopes.values())
          if (entry.refs.has(ref)) return true;
    return false;
  }

  leaseEnded(id: string): void {
    const lease = this.leases.get(id);
    if (!lease) return;
    lease.ended = true;
    if (!lease.pending) this.leases.delete(id);
    for (const { scope, refs } of lease.scopes.values())
      this.interrupt(scope, (ref) => refs.has(ref) && !this.owned(ref));
  }
}
