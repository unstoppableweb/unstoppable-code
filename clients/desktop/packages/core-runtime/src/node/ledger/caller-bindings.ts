import { randomUUID } from 'node:crypto';
import type {
  LedgerAuthorDetails,
  LedgerContainer,
} from '@canopy/protocol/canopy-core';
import type {
  LedgerCallerActor,
  LedgerCallerBindingRegistration,
  LedgerCallerDelegationOrigin,
  LedgerCallerOrigin,
  LedgerCallerParentActor,
  LedgerCallerRole,
} from './caller-binding-types';

export type {
  LedgerCallerActor,
  LedgerCallerBindingRegistration,
  LedgerCallerDelegationOrigin,
  LedgerCallerOrigin,
  LedgerCallerParentActor,
  LedgerCallerRole,
};

export interface LedgerCallerBinding {
  readonly bindingId: string;
  readonly container: Readonly<LedgerContainer>;
  readonly containerCreatedAt: string;
  readonly actor: Readonly<LedgerCallerActor>;
  readonly role: LedgerCallerRole;
  readonly authorDetails: Readonly<LedgerAuthorDetails>;
  readonly runtimeGeneration: number;
  readonly origin?: Readonly<LedgerCallerOrigin>;
  readonly secretValues?: readonly string[];
  readonly registeredAt: number;
  readonly expiresAt: number | null;
}

export interface LedgerCallerBindingRegistryOptions {
  now?: () => number;
}

function sameContainer(left: LedgerContainer, right: LedgerContainer): boolean {
  switch (left.kind) {
    case 'code_worktree':
      return (
        right.kind === 'code_worktree' &&
        left.workspaceId === right.workspaceId &&
        left.worktreeId === right.worktreeId
      );
    case 'cowork_entry':
      return (
        right.kind === 'cowork_entry' &&
        left.workspaceId === right.workspaceId &&
        left.entryId === right.entryId
      );
    case 'advisor_entry':
      return (
        right.kind === 'advisor_entry' &&
        left.appWorkspaceId === right.appWorkspaceId &&
        left.entryId === right.entryId
      );
    case 'global':
      return (
        right.kind === 'global' &&
        left.owner.kind === right.owner.kind &&
        (left.owner.kind !== 'organization' ||
          (right.owner.kind === 'organization' &&
            left.owner.organizationId === right.owner.organizationId))
      );
  }
}

export class LedgerCallerBindingRegistry {
  private readonly bindings = new Map<string, LedgerCallerBinding>();
  private readonly now: () => number;

  constructor(options: LedgerCallerBindingRegistryOptions = {}) {
    this.now = options.now ?? ((): number => Date.now());
  }

  register(registration: LedgerCallerBindingRegistration): string {
    const { runtimeGeneration, ttlMs } = registration;
    if (!Number.isSafeInteger(runtimeGeneration) || runtimeGeneration < 0) {
      throw new RangeError(
        'A Ledger caller runtime generation must be a non-negative integer',
      );
    }
    if (ttlMs !== undefined && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
      throw new RangeError(
        'A Ledger caller binding lifetime must be a positive duration',
      );
    }
    const registeredAt = this.now();
    this.dropExpired(registeredAt);
    const bindingId = randomUUID();
    const binding: LedgerCallerBinding = Object.freeze({
      bindingId,
      container: Object.freeze({ ...registration.container }),
      containerCreatedAt: registration.containerCreatedAt,
      actor: Object.freeze({ ...registration.actor }),
      role: registration.role,
      authorDetails: Object.freeze({ ...registration.authorDetails }),
      runtimeGeneration,
      ...(registration.origin === undefined
        ? {}
        : { origin: freezeCallerOrigin(registration.origin) }),
      ...(registration.secretValues === undefined ||
      registration.secretValues.length === 0
        ? {}
        : { secretValues: Object.freeze([...registration.secretValues]) }),
      registeredAt,
      expiresAt: ttlMs === undefined ? null : registeredAt + ttlMs,
    });
    this.bindings.set(bindingId, binding);
    return bindingId;
  }

  resolve(bindingId: string): LedgerCallerBinding | undefined {
    const binding = this.bindings.get(bindingId);
    if (!binding) return undefined;
    if (isExpired(binding, this.now())) {
      this.bindings.delete(bindingId);
      return undefined;
    }
    return binding;
  }

  listForScope(
    container: LedgerContainer,
    containerCreatedAt: string,
  ): readonly LedgerCallerBinding[] {
    const now = this.now();
    return Array.from(this.bindings.values()).filter(
      (binding) =>
        sameContainer(binding.container, container) &&
        binding.containerCreatedAt === containerCreatedAt &&
        !isExpired(binding, now),
    );
  }

  revoke(bindingId: string): boolean {
    const live = this.resolve(bindingId) !== undefined;
    this.bindings.delete(bindingId);
    return live;
  }

  revokeWhere(predicate: (binding: LedgerCallerBinding) => boolean): number {
    const now = this.now();
    let revoked = 0;
    this.bindings.forEach((binding, bindingId): void => {
      if (isExpired(binding, now)) {
        this.bindings.delete(bindingId);
      } else if (predicate(binding)) {
        this.bindings.delete(bindingId);
        revoked += 1;
      }
    });
    return revoked;
  }

  private dropExpired(now: number): void {
    this.bindings.forEach((binding, bindingId): void => {
      if (isExpired(binding, now)) this.bindings.delete(bindingId);
    });
  }
}

function isExpired(binding: LedgerCallerBinding, now: number): boolean {
  return binding.expiresAt !== null && now >= binding.expiresAt;
}

function freezeCallerOrigin(
  origin: LedgerCallerOrigin,
): Readonly<LedgerCallerOrigin> {
  if (origin.kind === 'managed_delegation') {
    return Object.freeze({
      ...origin,
      parent: Object.freeze({ ...origin.parent }),
      root: Object.freeze({ ...origin.root }),
    });
  }
  return Object.freeze({ ...origin });
}

let defaultRegistry: LedgerCallerBindingRegistry | undefined;

export function getLedgerCallerBindingRegistry(): LedgerCallerBindingRegistry {
  defaultRegistry ??= new LedgerCallerBindingRegistry();
  return defaultRegistry;
}
