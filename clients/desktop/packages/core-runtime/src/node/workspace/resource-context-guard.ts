import type {
  CoreAgentCheckedContext,
  CoreWorkspaceContextSnapshot,
} from '@canopy/protocol/canopy-core';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  isSameWorkspaceContext,
  parseWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { CanopyOperationError } from '../../runtime/errors';

export interface ResourceContextReceipt {
  readonly ownerContext: WorkspaceContext;
  readonly sourceKind?: string;
  readonly remoteId?: string;
}

export interface ResourceContextTarget {
  readonly workspaceOwner: WorkspaceContext;
  readonly linkedOrganizationIds?: readonly string[];
}

export interface ResourceContextInput<Receipt = ResourceContextReceipt> {
  resource: {
    owner: unknown;
    provenance?: Receipt;
    subject?: { kind: 'plugin' | 'skill' | 'mcp'; name: string };
  };
  invocation: {
    mode: 'foreground' | 'background';
    context: WorkspaceContext;
    boundBindingId?: string;
    executionContext?: string;
  };
  target?: ResourceContextTarget;
}

export type ResourceContextDecision =
  | { allow: true }
  | { allow: false; reason: string; subject?: unknown };

export interface ResourceContextPolicy<Receipt = ResourceContextReceipt> {
  classifyResourceOwner(
    owner: unknown,
    options: { strict: boolean },
  ): 'global' | 'personal' | { organizationId: string } | 'unknown';
  decideResourceContext(
    input: ResourceContextInput<Receipt>,
    options: { strict: boolean; personalOrganizationId: string | null },
  ): ResourceContextDecision;
  normalizeResourceContextSubjectName(name: string): string | undefined;
}

export class ResourceContextRefusal extends Error {
  constructor(
    readonly reason: string,
    readonly policy: boolean,
    readonly verdict: boolean = true,
  ) {
    super(`Resource unavailable (${reason})`);
    this.name = 'ResourceContextRefusal';
  }
}

export interface ResourceContextAccount {
  readonly status: 'ok' | 'unavailable';
  readonly entry: {
    readonly capabilities: readonly string[];
    readonly personalOrganizationId?: string | null;
    readonly organizations?: readonly { readonly id: string }[];
    readonly accountId?: string | null;
  } | null;
}

export function decideAccountResourceContext<
  Receipt extends ResourceContextReceipt,
>(
  policy: ResourceContextPolicy<Receipt>,
  input: ResourceContextInput<Receipt>,
  account: ResourceContextAccount,
  selected: WorkspaceContext,
  epochMoved: boolean,
): ResourceContextDecision {
  const { invocation } = input;
  const background = invocation.mode === 'background';
  const context: WorkspaceContext | null = !background
    ? selected
    : invocation.executionContext === undefined
      ? PERSONAL_WORKSPACE_CONTEXT
      : typeof invocation.executionContext === 'string'
        ? parseWorkspaceContext(invocation.executionContext)
        : null;
  const entry = account.status === 'ok' ? account.entry : null;
  const strict =
    entry === null || entry.capabilities.includes('resource-context-v1');
  const owner = policy.classifyResourceOwner(input.resource.owner, { strict });
  const provenance = input.resource.provenance?.ownerContext;
  const organizationIds = [
    ...(background && context?.kind === 'organization'
      ? [context.organizationId]
      : []),
    ...(typeof owner === 'object' ? [owner.organizationId] : []),
    ...(provenance?.kind === 'organization' ? [provenance.organizationId] : []),
  ];
  let result: ResourceContextDecision;
  if (epochMoved) result = { allow: false, reason: 'access-removed' };
  else if (
    !context ||
    (background &&
      invocation.boundBindingId !== undefined &&
      invocation.executionContext === undefined)
  )
    result = { allow: false, reason: 'unsupported-target' };
  else if (
    organizationIds.some(
      (id) =>
        account.status !== 'ok' ||
        (entry?.personalOrganizationId !== id &&
          !entry?.organizations?.some((org) => org.id === id)),
    )
  )
    result = { allow: false, reason: 'access-removed' };
  else
    result = policy.decideResourceContext(
      { ...input, invocation: { ...invocation, context } },
      { strict, personalOrganizationId: entry?.personalOrganizationId ?? null },
    );
  const subject = input.resource.subject;
  if (!result.allow && result.reason === 'unknown-provenance' && subject) {
    const name = policy.normalizeResourceContextSubjectName(subject.name);
    if (name) result = { ...result, subject: { ...subject, name } };
  }
  return result;
}

export interface DaemonResourceContextGuardOptions<
  Receipt extends ResourceContextReceipt = ResourceContextReceipt,
> {
  readonly policy: ResourceContextPolicy<Receipt>;
  readonly context: {
    get(): Promise<CoreWorkspaceContextSnapshot>;
    organizationProjectsAvailable(): boolean;
    accountId(): string | null;
  };
  readonly account: () => Promise<ResourceContextAccount>;
  readonly findReceipt: (
    family: 'collections' | 'skills' | 'agents',
    localId: string,
  ) => Promise<{ accountId: string; receipt: Receipt } | undefined>;
  readonly refresh: (
    signal?: AbortSignal,
  ) => Promise<{ readonly outcome: string }>;
  readonly resolveTarget?: (
    projectId: string,
    context: WorkspaceContext,
  ) => Promise<ResourceContextTarget | null>;
}

export interface ResourceContextBasis {
  readonly snapshot: CoreWorkspaceContextSnapshot;
  readonly accountId: string | null;
  readonly enforced: boolean;
}

export interface StoredAgentReference {
  readonly localId: string;
  readonly remoteId?: string;
  readonly projectId?: string;
}

export interface StoredAgentPorts<Detail extends { readonly owner: unknown }> {
  readRemote(remoteId: string): Promise<Detail>;
  recordMissingReceipt?(
    detail: Detail,
    localId: string,
    checkedFor: CoreAgentCheckedContext,
  ): Promise<void>;
}

export interface DaemonResourceContextGuard {
  assertLocalCollectionManagement(
    localId: string,
    signal?: AbortSignal,
  ): Promise<void>;
  assertLocalCollectionEntry(
    localId: string,
    signal?: AbortSignal,
  ): Promise<() => Promise<void>>;
  assertRemoteOwner(
    owner: unknown,
    before: CoreWorkspaceContextSnapshot,
    signal?: AbortSignal,
  ): Promise<void>;
  assertStoredSkill(
    localId: string,
    readRemoteOwner: (remoteId: string) => Promise<unknown>,
    before: CoreWorkspaceContextSnapshot,
    signal?: AbortSignal,
  ): Promise<void>;
  begin(): Promise<ResourceContextBasis>;
  assertUnmoved(basis: ResourceContextBasis): Promise<void>;
  assertStoredAgent<Detail extends { readonly owner: unknown }>(
    agent: StoredAgentReference,
    ports: StoredAgentPorts<Detail>,
    basis: ResourceContextBasis,
    signal?: AbortSignal,
  ): Promise<string | null>;
  enforced(): boolean;
}

export function createDaemonResourceContextGuard<
  Receipt extends ResourceContextReceipt,
>(
  options: DaemonResourceContextGuardOptions<Receipt>,
): DaemonResourceContextGuard {
  const decline = (message: string): never => {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message,
      retry: { kind: 'never' },
    });
  };
  const unavailable = { status: 'unavailable', entry: null } as const;
  type Resource = ResourceContextInput<Receipt>['resource'];

  const lags = (
    account: ResourceContextAccount,
    synced: string | null,
  ): boolean =>
    account.status === 'ok' && (account.entry?.accountId ?? null) !== synced;

  async function assertCustodyCurrent(
    account: ResourceContextAccount,
    before: CoreWorkspaceContextSnapshot,
    synced: string | null,
  ): Promise<void> {
    if (!lags(account, synced)) return;
    if ((await options.context.get()).accountEpoch !== before.accountEpoch)
      throw new ResourceContextRefusal('access-removed', true);
    decline('Cloud account custody has not reached the daemon yet.');
  }

  async function settle(
    resource: Resource,
    account: ResourceContextAccount,
    before: CoreWorkspaceContextSnapshot,
    synced: string | null,
    signal?: AbortSignal,
    target?: ResourceContextTarget,
  ): Promise<void> {
    let after = await options.context.get();
    let read = account;
    const decide = (): ResourceContextDecision =>
      decideAccountResourceContext(
        options.policy,
        {
          resource,
          invocation: { mode: 'foreground', context: before.context },
          ...(target ? { target } : {}),
        },
        read,
        before.context,
        after.accountEpoch !== before.accountEpoch,
      );
    let decision = decide();
    if (
      account.status === 'ok' &&
      !decision.allow &&
      decision.reason === 'access-removed'
    ) {
      const { outcome } = await options
        .refresh(signal)
        .catch(() => ({ outcome: 'offline' }));
      if (/^(applied|superseded)$/.test(outcome))
        read = await options.account().catch(() => unavailable);
      after = await options.context.get();
      if (
        after.accountEpoch === before.accountEpoch &&
        (!/^(applied|superseded|forbidden|unauthenticated)$/.test(outcome) ||
          lags(read, synced))
      )
        decline('Cloud account membership has not reached the daemon yet.');
      decision = decide();
    }
    if (!decision.allow)
      throw new ResourceContextRefusal(
        decision.reason,
        true,
        read.status === 'ok',
      );
    if (
      after.revision !== before.revision ||
      !isSameWorkspaceContext(after.context, before.context)
    )
      throw new ResourceContextRefusal('context-mismatch', false);
  }

  const guard = {
    async check(
      target:
        | string
        | { remote: unknown; before: CoreWorkspaceContextSnapshot },
      entry = false,
      signal?: AbortSignal,
    ): Promise<CoreWorkspaceContextSnapshot | null> {
      const before =
        typeof target === 'string'
          ? await options.context.get()
          : target.before;
      const synced = options.context.accountId();
      if (before.accountEpoch === 0)
        decline('The workspace context has not reached the daemon yet.');
      if (!options.context.organizationProjectsAvailable()) return null;
      const account = await options.account().catch(() => unavailable);
      await assertCustodyCurrent(account, before, synced);
      const binding =
        typeof target === 'string'
          ? await options.findReceipt('collections', target).catch(() => {
              throw new ResourceContextRefusal('receipt-unreadable', false);
            })
          : undefined;
      const id = account.entry?.accountId ?? undefined;
      let resource: ResourceContextInput<Receipt>['resource'] = {
        owner:
          typeof target === 'string'
            ? { type: 'user', id: 'local', name: null }
            : target.remote,
      };
      if (binding && entry)
        decline('An installed Collection is read in the desktop app.');
      if (binding) {
        const publicShare = binding.receipt.sourceKind === 'public-share';
        if (!publicShare && (!id || binding.accountId !== id))
          throw new ResourceContextRefusal('access-removed', false);
        const owner = binding.receipt.ownerContext;
        resource = {
          owner:
            owner.kind === 'organization'
              ? { type: 'organization', id: owner.organizationId, name: null }
              : { type: 'user', id: id ?? 'local', name: null },
          provenance: binding.receipt,
        };
      }
      await settle(resource, account, before, synced, signal);
      return before;
    },
    async assertLocalCollectionManagement(
      localId: string,
      signal?: AbortSignal,
    ): Promise<void> {
      await guard.check(localId, false, signal);
    },
    async assertLocalCollectionEntry(
      localId: string,
      signal?: AbortSignal,
    ): Promise<() => Promise<void>> {
      const before = await guard.check(localId, true, signal);
      return async (): Promise<void> => {
        if (!before) return;
        const now = await options.context.get();
        if (now.accountEpoch !== before.accountEpoch)
          throw new ResourceContextRefusal('access-removed', true);
        if (
          now.revision !== before.revision ||
          !isSameWorkspaceContext(now.context, before.context)
        )
          throw new ResourceContextRefusal('context-mismatch', false);
      };
    },
    async assertRemoteOwner(
      owner: unknown,
      before: CoreWorkspaceContextSnapshot,
      signal?: AbortSignal,
    ): Promise<void> {
      await guard.check({ remote: owner, before }, false, signal);
    },
    async assertStoredSkill(
      localId: string,
      readRemoteOwner: (remoteId: string) => Promise<unknown>,
      before: CoreWorkspaceContextSnapshot,
      signal?: AbortSignal,
    ): Promise<void> {
      const synced = options.context.accountId();
      if (before.accountEpoch === 0)
        decline('The workspace context has not reached the daemon yet.');
      if (!options.context.organizationProjectsAvailable()) return;
      const account = await options.account().catch(() => unavailable);
      await assertCustodyCurrent(account, before, synced);
      const binding = await options.findReceipt('skills', localId).catch(() => {
        throw new ResourceContextRefusal('receipt-unreadable', false);
      });
      const id = account.entry?.accountId ?? undefined;
      let resource: ResourceContextInput<Receipt>['resource'];
      if (!binding) {
        resource = { owner: { type: 'user', id: 'local', name: null } };
      } else {
        if (!id || binding.accountId !== id)
          throw new ResourceContextRefusal('access-removed', false);
        if (!binding.receipt.remoteId)
          throw new ResourceContextRefusal('receipt-unreadable', false);
        const owner = await readRemoteOwner(binding.receipt.remoteId);
        resource = { owner, provenance: binding.receipt };
      }
      await settle(resource, account, before, synced, signal);
    },
    async begin(): Promise<ResourceContextBasis> {
      const snapshot = await options.context.get();
      if (snapshot.accountEpoch === 0)
        decline('The workspace context has not reached the daemon yet.');
      return {
        snapshot,
        accountId: options.context.accountId(),
        enforced: options.context.organizationProjectsAvailable(),
      };
    },
    async assertUnmoved({
      snapshot,
      accountId,
      enforced,
    }: ResourceContextBasis): Promise<void> {
      const now = await options.context.get();
      if (
        now.accountEpoch !== snapshot.accountEpoch ||
        now.revision !== snapshot.revision ||
        !isSameWorkspaceContext(now.context, snapshot.context) ||
        options.context.accountId() !== accountId ||
        options.context.organizationProjectsAvailable() !== enforced
      )
        throw new ResourceContextRefusal('context-mismatch', false);
    },
    async assertStoredAgent<Detail extends { readonly owner: unknown }>(
      agent: StoredAgentReference,
      ports: StoredAgentPorts<Detail>,
      basis: ResourceContextBasis,
      signal?: AbortSignal,
    ): Promise<string | null> {
      if (!basis.enforced) return null;
      const { snapshot: before, accountId: synced } = basis;
      const { localId, projectId } = agent;
      const account = await options.account().catch(() => unavailable);
      const binding = await options.findReceipt('agents', localId).catch(() => {
        throw new ResourceContextRefusal('receipt-unreadable', false, false);
      });
      const remoteId = binding ? binding.receipt.remoteId : agent.remoteId;
      const local = !binding && remoteId === undefined;
      if (!local || projectId !== undefined)
        await assertCustodyCurrent(account, before, synced);
      const id = account.status === 'ok' ? account.entry?.accountId : undefined;
      if (binding && (!id || binding.accountId !== id)) {
        await settle({ owner: undefined }, account, before, synced, signal);
        throw new ResourceContextRefusal(
          'access-removed',
          false,
          account.status === 'ok',
        );
      }
      if (binding && remoteId === undefined)
        throw new ResourceContextRefusal('receipt-unreadable', false, false);
      const detail =
        remoteId === undefined ? null : await ports.readRemote(remoteId);
      let target: ResourceContextTarget | null = null;
      if (projectId !== undefined) {
        if (!options.resolveTarget)
          throw new ResourceContextRefusal('unsupported-target', false);
        target = await options.resolveTarget(projectId, before.context);
      }
      await settle(
        {
          owner: detail
            ? detail.owner
            : { type: 'user', id: 'local', name: null },
          ...(binding ? { provenance: binding.receipt } : {}),
        },
        account,
        before,
        synced,
        signal,
        target ?? undefined,
      );
      if (detail && !binding && ports.recordMissingReceipt) {
        signal?.throwIfAborted();
        await ports.recordMissingReceipt(detail, localId, {
          accountId: basis.accountId,
          context: before.context,
          revision: before.revision,
        });
        await guard.assertUnmoved(basis);
      }
      return remoteId ?? null;
    },
    enforced: (): boolean => options.context.organizationProjectsAvailable(),
  };
  return guard;
}
