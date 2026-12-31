import type { CoreWorkspaceContextSnapshot } from '@canopy/protocol/canopy-core';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  isSameWorkspaceContext,
  parseWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { CanopyOperationError } from '../../runtime/errors';

/*
 * CAN-9911 R1: the daemon's resource context guard, the read-only management
 * check of a local Collection binding over the daemon's own workspace context
 * and Cloud account custody. Receipt writes and other callers stay in main.
 */

/** An install receipt, as far as the guard reads it. */
export interface ResourceContextReceipt {
  readonly ownerContext: WorkspaceContext;
  readonly sourceKind?: string;
  readonly remoteId?: string;
}

/** The policy input (execution-engine's `ResourceContextInput`). */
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
}

export type ResourceContextDecision =
  | { allow: true }
  | { allow: false; reason: string; subject?: unknown };

/** Execution-engine's portable policy core, which main's service also runs. */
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

/**
 * The guard's refusal, before any effect. `policy` marks the policy's own
 * denial, which main records as `resource_context_denied`; the message is
 * main's `Resource unavailable (<reason>)` refusal.
 */
export class ResourceContextRefusal extends Error {
  constructor(
    readonly reason: string,
    readonly policy: boolean,
  ) {
    super(`Resource unavailable (${reason})`);
    this.name = 'ResourceContextRefusal';
  }
}

/** The account read the policy takes, as main's account store answers it. */
export interface ResourceContextAccount {
  readonly status: 'ok' | 'unavailable';
  readonly entry: {
    readonly capabilities: readonly string[];
    readonly personalOrganizationId?: string | null;
    readonly organizations?: readonly { readonly id: string }[];
    readonly accountId?: string | null;
  } | null;
}

/**
 * The daemon's copy of main's account and membership check
 * (resource-context-policy-service.ts `decide`); a golden pins both copies to
 * the same verdicts. `epochMoved`: the account changed while this was read.
 */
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
  // An unavailable capability read must not silently opt into legacy mode.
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
  /** The daemon's workspace context: its selection, revision and account epoch. */
  readonly context: {
    get(): Promise<CoreWorkspaceContextSnapshot>;
    organizationProjectsAvailable(): boolean;
    /** The account main last synced, which custody must hold. */
    accountId(): string | null;
  };
  /** The daemon's custody read; throws or answers `unavailable` on an outage. */
  readonly account: () => Promise<ResourceContextAccount>;
  /** The read-only install receipt lookup; throws on an unreadable file. */
  readonly findReceipt: (
    family: 'collections' | 'skills',
    localId: string,
  ) => Promise<{ accountId: string; receipt: Receipt } | undefined>;
  /** The daemon's own bounded account refresh (its refresher's outcome). */
  readonly refresh: (
    signal?: AbortSignal,
  ) => Promise<{ readonly outcome: string }>;
}

export interface DaemonResourceContextGuard {
  /**
   * Main's `assertLocalCollectionManagementContext` on the daemon: throws a
   * {@link ResourceContextRefusal}, or `capability_unavailable` (main checks
   * the call) before any sync, while custody lags it or is of unknown age.
   */
  assertLocalCollectionManagement(
    localId: string,
    signal?: AbortSignal,
  ): Promise<void>;
  /**
   * CAN-9911 S-E2: the same check before a Collection entry read or write,
   * which also declines an installed Collection to main (its hosted share is
   * main's to re-read). Its answer fences the call: it refuses once the
   * account epoch, the context revision or the selection moved since.
   */
  assertLocalCollectionEntry(
    localId: string,
    signal?: AbortSignal,
  ): Promise<() => Promise<void>>;
  /**
   * CAN-9913 L7: main's foreground check of a hosted resource read under
   * `before` (taken before the read): refuses like main's lanes, including
   * `context-mismatch` once the selection moved since `before`.
   */
  assertRemoteOwner(
    owner: unknown,
    before: CoreWorkspaceContextSnapshot,
    signal?: AbortSignal,
  ): Promise<void>;
  /**
   * CAN-9911: main's foreground `assertStoredSkillContext` on the daemon,
   * checking a local custom skill against its install receipt (reauthorizing
   * the remote owner when one exists) under `before`.
   */
  assertStoredSkill(
    localId: string,
    readRemoteOwner: (remoteId: string) => Promise<unknown>,
    before: CoreWorkspaceContextSnapshot,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Whether the policy plane is on (organization projects available). */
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
  const guard = {
    // `entry` (S-E2) also declines an installed Collection; the snapshot the
    // check was made on is the entry fence's.
    // A `remote` target is a hosted resource's owner, read under `before`.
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
      // CAN-2960: without organization projects the policy plane is inert.
      if (!options.context.organizationProjectsAvailable()) return null;
      const unavailable = { status: 'unavailable', entry: null } as const;
      const account = await options.account().catch(() => unavailable);
      // Until custody holds the synced account main checks the call; an
      // outage stays a refusal below, and a moved epoch refuses first.
      if (
        account.status === 'ok' &&
        (account.entry?.accountId ?? null) !== synced
      ) {
        if ((await options.context.get()).accountEpoch !== before.accountEpoch)
          throw new ResourceContextRefusal('access-removed', true);
        decline('Cloud account custody has not reached the daemon yet.');
      }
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
      // Fenced on the daemon's own account epoch, then its selection.
      let after = await options.context.get();
      const fg = { mode: 'foreground' as const, context: before.context };
      const decide = (read: ResourceContextAccount): ResourceContextDecision =>
        decideAccountResourceContext(
          options.policy,
          { resource, invocation: fg },
          read,
          before.context,
          after.accountEpoch !== before.accountEpoch,
        );
      let decision = decide(account);
      // Custody may predate a same-account membership gain only the daemon's
      // probe applies: refresh, revalidate. Only a verified list decides and
      // only a refused credential keeps the denial; any other or unknown
      // result (hosted offline included) goes to main's checked path.
      if (
        account.status === 'ok' &&
        !decision.allow &&
        decision.reason === 'access-removed'
      ) {
        const { outcome } = await options
          .refresh(signal)
          .catch(() => ({ outcome: 'offline' }));
        const fresh = /^(applied|superseded)$/.test(outcome)
          ? await options.account().catch(() => unavailable)
          : account;
        after = await options.context.get();
        if (
          after.accountEpoch === before.accountEpoch &&
          (!/^(applied|superseded|forbidden|unauthenticated)$/.test(outcome) ||
            (fresh.status === 'ok' &&
              (fresh.entry?.accountId ?? null) !== synced))
        )
          decline('Cloud account membership has not reached the daemon yet.');
        decision = decide(fresh);
      }
      if (!decision.allow)
        throw new ResourceContextRefusal(decision.reason, true);
      if (
        after.revision !== before.revision ||
        !isSameWorkspaceContext(after.context, before.context)
      )
        throw new ResourceContextRefusal('context-mismatch', false);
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
      const unavailable = { status: 'unavailable', entry: null } as const;
      const account = await options.account().catch(() => unavailable);
      if (
        account.status === 'ok' &&
        (account.entry?.accountId ?? null) !== synced
      ) {
        if ((await options.context.get()).accountEpoch !== before.accountEpoch)
          throw new ResourceContextRefusal('access-removed', true);
        decline('Cloud account custody has not reached the daemon yet.');
      }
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
      let after = await options.context.get();
      const fg = { mode: 'foreground' as const, context: before.context };
      const decide = (read: ResourceContextAccount): ResourceContextDecision =>
        decideAccountResourceContext(
          options.policy,
          { resource, invocation: fg },
          read,
          before.context,
          after.accountEpoch !== before.accountEpoch,
        );
      let decision = decide(account);
      if (
        account.status === 'ok' &&
        !decision.allow &&
        decision.reason === 'access-removed'
      ) {
        const { outcome } = await options
          .refresh(signal)
          .catch(() => ({ outcome: 'offline' }));
        const fresh = /^(applied|superseded)$/.test(outcome)
          ? await options.account().catch(() => unavailable)
          : account;
        after = await options.context.get();
        if (
          after.accountEpoch === before.accountEpoch &&
          (!/^(applied|superseded|forbidden|unauthenticated)$/.test(outcome) ||
            (fresh.status === 'ok' &&
              (fresh.entry?.accountId ?? null) !== synced))
        )
          decline('Cloud account membership has not reached the daemon yet.');
        decision = decide(fresh);
      }
      if (!decision.allow)
        throw new ResourceContextRefusal(decision.reason, true);
      if (
        after.revision !== before.revision ||
        !isSameWorkspaceContext(after.context, before.context)
      )
        throw new ResourceContextRefusal('context-mismatch', false);
    },
    enforced: (): boolean => options.context.organizationProjectsAvailable(),
  };
  return guard;
}
