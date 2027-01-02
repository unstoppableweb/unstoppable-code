import {
  LedgerActorKindSchema,
  LedgerContainerSchema,
  LedgerDisplayNameSchema,
  LedgerGlobalOwnerSchema,
  LedgerOpaqueIdSchema,
  countCodePoints,
  isLedgerGlobalContainer,
  ledgerGlobalAccountKey,
  ledgerGlobalOwnerKey,
  type LedgerActorKind,
  type LedgerContainer,
  type LedgerGlobalContainer,
  type LedgerGlobalOwner,
} from '@canopy/protocol/canopy-core';

import { LedgerStoreError } from './errors';
import { isLedgerScopeLifecycleState } from './lifecycle';
import {
  parseLedgerInput,
  toContainerColumns,
  type LedgerContainerColumns,
} from './records';
import { canonicalizeLedgerInstant } from './time';
import type {
  LedgerActorRecord,
  LedgerBindGlobalScopeInput,
  LedgerBindScopeInput,
  LedgerFindGlobalScopeInput,
  LedgerRebindScopeInput,
  LedgerRegisterActorInput,
  LedgerScopeLifecycleState,
  LedgerSetScopeLifecycleInput,
} from './types';

export const LEDGER_ACTOR_ORIGIN_KEY_MAX_CODE_POINTS = 2_048;

export interface LedgerScopeIdentity {
  readonly container: LedgerContainer;
  readonly columns: LedgerContainerColumns;
  readonly containerCreatedAt: string;
}

export interface LedgerScopeBinding extends LedgerScopeIdentity {
  readonly authorityId: string;
  readonly accountId: string | null;
}

export interface LedgerGlobalScopeKey {
  readonly owner: LedgerGlobalOwner;
  readonly ownerKey: string;
  readonly accountId: string | null;
  readonly accountKey: string;
}

export interface LedgerGlobalScopeBinding extends LedgerGlobalScopeKey {
  readonly authorityId: string;
  readonly container: LedgerGlobalContainer;
  readonly columns: LedgerContainerColumns;
}

export interface LedgerActorRegistration {
  readonly kind: LedgerActorKind;
  readonly authorityId: string;
  readonly originKey: string;
  readonly displayName: string;
}

export interface LedgerScopeLifecycleChange {
  readonly ledgerId: string;
  readonly state: LedgerScopeLifecycleState;
}

export interface LedgerScopeRebinding extends LedgerScopeIdentity {
  readonly ledgerId: string;
}

export function parseLedgerScopeIdentity(
  container: LedgerContainer,
  containerCreatedAt: string,
): LedgerScopeIdentity {
  const parsed = parseLedgerInput(
    LedgerContainerSchema,
    container,
    'container',
  );
  const canonical = canonicalizeLedgerInstant(containerCreatedAt);
  if (canonical === null) {
    throw new LedgerStoreError('INVALID_INPUT', {
      field: 'containerCreatedAt',
    });
  }
  return {
    container: parsed,
    columns: toContainerColumns(parsed),
    containerCreatedAt: canonical,
  };
}

export function parseLedgerContainerColumns(
  container: LedgerContainer,
): LedgerContainerColumns {
  return toContainerColumns(
    parseLedgerInput(LedgerContainerSchema, container, 'container'),
  );
}

function parseAuthorityId(value: string): string {
  return parseLedgerInput(LedgerOpaqueIdSchema, value, 'authorityId');
}

function parseAccountId(value: string | null): string | null {
  return value === null
    ? null
    : parseLedgerInput(LedgerOpaqueIdSchema, value, 'accountId');
}

export function parseLedgerScopeBinding(
  input: LedgerBindScopeInput,
): LedgerScopeBinding {
  const identity = parseLedgerScopeIdentity(
    input.container,
    input.containerCreatedAt,
  );
  if (isLedgerGlobalContainer(identity.container)) {
    throw new LedgerStoreError('INVALID_INPUT', { field: 'container.kind' });
  }
  return {
    ...identity,
    authorityId: parseAuthorityId(input.authorityId),
    accountId: parseAccountId(input.accountId),
  };
}

export { ledgerGlobalAccountKey };

export function parseLedgerGlobalScopeKey(
  input: LedgerFindGlobalScopeInput,
): LedgerGlobalScopeKey {
  const owner = parseLedgerInput(LedgerGlobalOwnerSchema, input.owner, 'owner');
  const accountId = parseAccountId(input.accountId);
  return {
    owner,
    ownerKey: ledgerGlobalOwnerKey(owner),
    accountId,
    accountKey: ledgerGlobalAccountKey(accountId),
  };
}

export function parseLedgerGlobalScopeBinding(
  input: LedgerBindGlobalScopeInput,
): LedgerGlobalScopeBinding {
  const authorityId = parseAuthorityId(input.authorityId);
  const key = parseLedgerGlobalScopeKey(input);
  const container: LedgerGlobalContainer = { kind: 'global', owner: key.owner };
  return {
    ...key,
    authorityId,
    container,
    columns: toContainerColumns(container),
  };
}

export function parseLedgerIdInput(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new LedgerStoreError('INVALID_INPUT', { field: 'ledgerId' });
  }
  return value;
}

export function parseLedgerScopeLifecycleChange(
  input: LedgerSetScopeLifecycleInput,
): LedgerScopeLifecycleChange {
  const ledgerId = parseLedgerIdInput(input.ledgerId);
  const state: unknown = input.state;
  if (!isLedgerScopeLifecycleState(state)) {
    throw new LedgerStoreError('INVALID_INPUT', { field: 'state' });
  }
  return { ledgerId, state };
}

export function parseLedgerScopeRebinding(
  input: LedgerRebindScopeInput,
): LedgerScopeRebinding {
  const ledgerId = parseLedgerIdInput(input.ledgerId);
  return {
    ...parseLedgerScopeIdentity(input.container, input.containerCreatedAt),
    ledgerId,
  };
}

export function parseLedgerActorRegistration(
  input: LedgerRegisterActorInput,
): LedgerActorRegistration {
  const originKey = input.originKey;
  if (
    typeof originKey !== 'string' ||
    originKey.length === 0 ||
    countCodePoints(originKey) > LEDGER_ACTOR_ORIGIN_KEY_MAX_CODE_POINTS
  ) {
    throw new LedgerStoreError('INVALID_INPUT', {
      field: 'originKey',
      limit: LEDGER_ACTOR_ORIGIN_KEY_MAX_CODE_POINTS,
    });
  }
  return {
    kind: parseLedgerInput(LedgerActorKindSchema, input.kind, 'kind'),
    authorityId: parseLedgerInput(
      LedgerOpaqueIdSchema,
      input.authorityId,
      'authorityId',
    ),
    originKey,
    displayName: parseLedgerInput(
      LedgerDisplayNameSchema,
      input.displayName,
      'displayName',
    ),
  };
}

export function assertSameLedgerActorRegistration(
  existing: LedgerActorRecord,
  registration: LedgerActorRegistration,
): LedgerActorRecord {
  if (existing.actor.kind !== registration.kind) {
    throw new LedgerStoreError('INVALID_INPUT', { field: 'kind' });
  }
  if (existing.actor.authorityId !== registration.authorityId) {
    throw new LedgerStoreError('FORBIDDEN', { field: 'authorityId' });
  }
  return existing;
}
