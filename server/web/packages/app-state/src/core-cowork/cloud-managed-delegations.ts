import {
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  isAgentDelegationSnapshotValue,
  type AgentDelegationSnapshot,
} from '@canopy/protocol/delegation';
import type { CoreCoworkInvoker } from './invoker';

const LIST =
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS['core.managedDelegation.list'];
const GET =
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS['core.managedDelegation.get'];
const STOP =
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS[
    'core.managedDelegation.stop'
  ];
const STOP_ALL =
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS[
    'core.managedDelegation.stopAll'
  ];

export const LIVE_DELEGATION_POLL_MS = 4_000;
const MAX_LIST_PAGES = 5;
const MAX_CLOSED_READS = 10;
const MAX_CLOSED_READ_FAILURES = 5;

export interface CloudDelegationChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface CloudManagedDelegationsView {
  readonly snapshots: ReadonlyMap<string, AgentDelegationSnapshot>;
  readonly loaded: boolean;
  readonly settled: ReadonlySet<string>;
  readonly epochs: ReadonlyMap<string, number>;
  readonly unavailable: boolean;
}

const EMPTY_VIEW: CloudManagedDelegationsView = {
  snapshots: new Map(),
  loaded: false,
  settled: new Set(),
  epochs: new Map(),
  unavailable: false,
};

function changeSignature(snapshot: AgentDelegationSnapshot): string {
  return JSON.stringify([
    snapshot.status,
    snapshot.phase ?? null,
    snapshot.runGeneration ?? 1,
    snapshot.resultIndex ?? null,
  ]);
}

const FINAL_REFUSALS: ReadonlySet<CanopyErrorPayload['kind']> = new Set([
  'capability_unavailable',
  'not_found',
  'permission_denied',
  'invalid_argument',
]);

export function isLiveDelegationSnapshot(
  snapshot: Pick<AgentDelegationSnapshot, 'status'>,
): boolean {
  return snapshot.status === 'pending' || snapshot.status === 'running';
}

export class CloudDelegationStopError extends Error {
  readonly kind: CanopyErrorPayload['kind'];

  constructor(error: CanopyErrorPayload) {
    super(error.message);
    this.name = 'CloudDelegationStopError';
    this.kind = error.kind;
  }
}

interface ChatEntry {
  scope: CloudDelegationChatScope;
  invoker: CoreCoworkInvoker;
  view: CloudManagedDelegationsView;
  watchers: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  readSequence: number;
  reading: boolean;
  rereadQueued: boolean;
  tracked: ReadonlySet<string>;
  active: number;
  closed: Map<string, AgentDelegationSnapshot>;
  closedFailures: Map<string, number>;
  closedRefused: Set<string>;
  signatures: Map<string, string>;
}

function scopeKey(scope: CloudDelegationChatScope): string {
  return JSON.stringify([scope.workspaceId, scope.worktreeId, scope.chatId]);
}

function chatParams(scope: CloudDelegationChatScope): Record<string, unknown> {
  return {
    scope: { workspaceId: scope.workspaceId, worktreeId: scope.worktreeId },
    chatId: scope.chatId,
  };
}

function keyed(params: Record<string, unknown>): Record<string, unknown> {
  return { ...params, _meta: { idempotencyKey: crypto.randomUUID() } };
}

class CloudManagedDelegationStore {
  private readonly chats = new Map<string, ChatEntry>();
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  view(scope: CloudDelegationChatScope): CloudManagedDelegationsView {
    return this.chats.get(scopeKey(scope))?.view ?? EMPTY_VIEW;
  }

  watch(
    invoker: CoreCoworkInvoker,
    scope: CloudDelegationChatScope,
  ): () => void {
    const key = scopeKey(scope);
    let entry = this.chats.get(key);
    if (entry === undefined || entry.invoker !== invoker) {
      if (entry !== undefined) clearTimeout(entry.timer);
      entry = {
        scope,
        invoker,
        view: entry?.view ?? EMPTY_VIEW,
        watchers: entry?.watchers ?? 0,
        timer: undefined,
        readSequence: 0,
        reading: false,
        rereadQueued: false,
        tracked: entry?.tracked ?? new Set(),
        active: entry?.active ?? 0,
        closed: entry?.closed ?? new Map<string, AgentDelegationSnapshot>(),
        closedFailures: entry?.closedFailures ?? new Map<string, number>(),
        closedRefused: entry?.closedRefused ?? new Set(),
        signatures: entry?.signatures ?? new Map<string, string>(),
      };
      this.chats.set(key, entry);
    }
    entry.watchers += 1;
    this.refresh(scope);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.chats.get(key);
      if (current === undefined) return;
      current.watchers -= 1;
      if (current.watchers > 0) return;
      clearTimeout(current.timer);
      this.chats.delete(key);
      this.emit();
    };
  }

  track(
    scope: CloudDelegationChatScope,
    delegationIds: readonly string[],
  ): void {
    const entry = this.chats.get(scopeKey(scope));
    if (entry === undefined) return;
    const added = delegationIds.filter((id) => !entry.tracked.has(id));
    if (added.length === 0) return;
    entry.tracked = new Set([...entry.tracked, ...added]);
    this.refresh(scope);
  }

  holdActive(scope: CloudDelegationChatScope): () => void {
    const entry = this.chats.get(scopeKey(scope));
    if (entry === undefined) return () => undefined;
    entry.active += 1;
    if (entry.active === 1 && entry.timer === undefined && !entry.reading)
      this.refresh(scope);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.active = Math.max(0, entry.active - 1);
    };
  }

  refresh(scope: CloudDelegationChatScope): void {
    const entry = this.chats.get(scopeKey(scope));
    if (entry === undefined) return;
    entry.closedFailures.clear();
    if (entry.reading) {
      entry.rereadQueued = true;
      return;
    }
    clearTimeout(entry.timer);
    entry.timer = undefined;
    void this.read(entry);
  }

  async stop(
    invoker: CoreCoworkInvoker,
    scope: CloudDelegationChatScope,
    delegationId: string,
  ): Promise<void> {
    const reply = await invoker.request(
      'core.managedDelegation.stop',
      keyed({ ...chatParams(scope), delegationId }),
    );
    this.refresh(scope);
    if (!reply.ok) throw new CloudDelegationStopError(reply.error);
    STOP.result.parse(reply.value);
  }

  async stopAll(
    invoker: CoreCoworkInvoker,
    scope: CloudDelegationChatScope,
  ): Promise<number> {
    const reply = await invoker.request(
      'core.managedDelegation.stopAll',
      keyed(chatParams(scope)),
    );
    this.refresh(scope);
    if (!reply.ok) throw new CloudDelegationStopError(reply.error);
    return STOP_ALL.result.parse(reply.value).stopped;
  }

  private async read(entry: ChatEntry): Promise<void> {
    entry.reading = true;
    entry.rereadQueued = false;
    const sequence = ++entry.readSequence;
    const snapshots = new Map<string, AgentDelegationSnapshot>();
    let answered = false;
    let refused = false;
    let unresolved = false;
    const stale = new Set<string>();
    const settled = new Set(entry.view.settled);
    try {
      let cursor: string | null = null;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const reply = await entry.invoker.request(
          'core.managedDelegation.list',
          {
            ...chatParams(entry.scope),
            ...(cursor === null ? {} : { cursor }),
          },
        );
        if (!reply.ok) {
          refused = FINAL_REFUSALS.has(reply.error.kind);
          answered = false;
          break;
        }
        const parsed = LIST.result.safeParse(reply.value);
        if (!parsed.success) break;
        for (const snapshot of parsed.data.items)
          if (isAgentDelegationSnapshotValue(snapshot))
            snapshots.set(snapshot.delegationId, snapshot);
        entry.tracked = new Set([...entry.tracked, ...snapshots.keys()]);
        answered = true;
        cursor = parsed.data.nextCursor;
        if (cursor === null) break;
      }
      if (answered) {
        const unread = Array.from(entry.tracked).filter(
          (id) => !snapshots.has(id) && !entry.closed.has(id),
        );
        const readable = (id: string): boolean =>
          !entry.closedRefused.has(id) &&
          (entry.closedFailures.get(id) ?? 0) < MAX_CLOSED_READ_FAILURES;
        for (const id of unread.filter((id) => !readable(id))) {
          const last = entry.view.snapshots.get(id);
          if (last !== undefined) snapshots.set(id, last);
          stale.add(id);
          settled.add(id);
        }
        const missing = unread.filter(readable);
        unresolved = missing.length > MAX_CLOSED_READS;
        for (const id of missing.slice(0, MAX_CLOSED_READS)) {
          const read = await this.readOne(entry, id);
          settled.add(id);
          if (read.kind === 'snapshot') {
            if (isLiveDelegationSnapshot(read.snapshot))
              snapshots.set(id, read.snapshot);
            else entry.closed.set(id, read.snapshot);
            continue;
          }
          const last = entry.view.snapshots.get(id);
          if (last !== undefined) snapshots.set(id, last);
          stale.add(id);
          if (read.kind === 'refused') entry.closedRefused.add(id);
          else {
            unresolved = true;
            entry.closedFailures.set(
              id,
              (entry.closedFailures.get(id) ?? 0) + 1,
            );
          }
        }
      }
    } catch {
    } finally {
      entry.reading = false;
    }
    const current = this.chats.get(scopeKey(entry.scope));
    if (current !== entry || sequence !== entry.readSequence) return;
    for (const id of snapshots.keys()) settled.add(id);
    if (!answered && !refused) {
      const before = entry.view.settled.size;
      for (const id of entry.tracked) settled.add(id);
      if (settled.size !== before) {
        entry.view = { ...entry.view, settled };
        this.emit();
      }
    }
    if (answered || refused) {
      if (refused) {
        entry.view = {
          snapshots: new Map(),
          loaded: true,
          settled,
          epochs: entry.view.epochs,
          unavailable: true,
        };
      } else {
        for (const id of snapshots.keys()) entry.closed.delete(id);
        const merged = new Map([...entry.closed, ...snapshots]);
        const epochs = new Map(entry.view.epochs);
        for (const [id, snapshot] of merged) {
          const signature = changeSignature(snapshot);
          if (entry.signatures.get(id) === signature) continue;
          entry.signatures.set(id, signature);
          epochs.set(id, (epochs.get(id) ?? 0) + 1);
        }
        entry.view = {
          snapshots: merged,
          loaded: true,
          settled,
          epochs,
          unavailable: false,
        };
      }
      this.emit();
    }
    if (refused) return;
    if (entry.rereadQueued) {
      void this.read(entry);
      return;
    }
    const live = Array.from(entry.view.snapshots).some(
      ([id, snapshot]) => !stale.has(id) && isLiveDelegationSnapshot(snapshot),
    );
    if (live || !answered || unresolved || entry.active > 0)
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        if (this.chats.get(scopeKey(entry.scope)) === entry)
          void this.read(entry);
      }, LIVE_DELEGATION_POLL_MS);
  }

  private async readOne(
    entry: ChatEntry,
    delegationId: string,
  ): Promise<
    | { readonly kind: 'snapshot'; readonly snapshot: AgentDelegationSnapshot }
    | { readonly kind: 'refused' | 'failed' }
  > {
    try {
      const reply = await entry.invoker.request('core.managedDelegation.get', {
        ...chatParams(entry.scope),
        delegationId,
      });
      if (!reply.ok)
        return {
          kind: FINAL_REFUSALS.has(reply.error.kind) ? 'refused' : 'failed',
        };
      const parsed = GET.result.safeParse(reply.value);
      return parsed.success && isAgentDelegationSnapshotValue(parsed.data)
        ? { kind: 'snapshot', snapshot: parsed.data }
        : { kind: 'failed' };
    } catch {
      return { kind: 'failed' };
    }
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export type { CloudManagedDelegationStore };

export function createCloudManagedDelegationStore(): CloudManagedDelegationStore {
  return new CloudManagedDelegationStore();
}
