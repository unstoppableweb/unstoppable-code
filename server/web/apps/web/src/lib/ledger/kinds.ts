import type {
  LedgerActorKind,
  LedgerAttributionKind,
  LedgerEntryType,
  LedgerStatus,
} from '@canopy/protocol/canopy-core';
import type {
  LedgerScopeKind,
  LedgerSyncEventKind,
} from '@canopy/protocol/ledger-sync';
import type {
  LedgerActorKind as DbLedgerActorKind,
  LedgerAttributionKind as DbLedgerAttributionKind,
  LedgerEntryStatus as DbLedgerEntryStatus,
  LedgerEntryType as DbLedgerEntryType,
  LedgerReplicationEventKind as DbLedgerReplicationEventKind,
  LedgerScopeKind as DbLedgerScopeKind,
} from '../../../generated/client';

/** Wire values of the Ledger's enums, as the mirror's columns store them. */

export const DB_SCOPE_KIND: {
  readonly [Kind in LedgerScopeKind]: DbLedgerScopeKind;
} = {
  code_worktree: 'CODE_WORKTREE',
  cowork_entry: 'COWORK_ENTRY',
  advisor_entry: 'ADVISOR_ENTRY',
  global: 'GLOBAL',
};

export const WIRE_SCOPE_KIND: {
  readonly [Kind in DbLedgerScopeKind]: LedgerScopeKind;
} = {
  CODE_WORKTREE: 'code_worktree',
  COWORK_ENTRY: 'cowork_entry',
  ADVISOR_ENTRY: 'advisor_entry',
  GLOBAL: 'global',
};

export const DB_ACTOR_KIND: {
  readonly [Kind in LedgerActorKind]: DbLedgerActorKind;
} = {
  user: 'USER',
  chat: 'CHAT',
  pipeline_agent: 'PIPELINE_AGENT',
  managed_delegation: 'MANAGED_DELEGATION',
  background: 'BACKGROUND',
  ledger_sidecar: 'LEDGER_SIDECAR',
};

export const WIRE_ACTOR_KIND: {
  readonly [Kind in DbLedgerActorKind]: LedgerActorKind;
} = {
  USER: 'user',
  CHAT: 'chat',
  PIPELINE_AGENT: 'pipeline_agent',
  MANAGED_DELEGATION: 'managed_delegation',
  BACKGROUND: 'background',
  LEDGER_SIDECAR: 'ledger_sidecar',
};

export const DB_ENTRY_TYPE: {
  readonly [Type in LedgerEntryType]: DbLedgerEntryType;
} = {
  TASK: 'TASK',
  ACTION: 'ACTION',
  DECISION: 'DECISION',
  OBSERVATION: 'OBSERVATION',
  SUMMARY: 'SUMMARY',
  OPERATION: 'OPERATION',
};

export const DB_STATUS: {
  readonly [Status in LedgerStatus]: DbLedgerEntryStatus;
} = {
  TODO: 'TODO',
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  BLOCKED: 'BLOCKED',
  NEEDS_REVIEW: 'NEEDS_REVIEW',
  INFO: 'INFO',
};

export const DB_ATTRIBUTION_KIND: {
  readonly [Kind in LedgerAttributionKind]: DbLedgerAttributionKind;
} = {
  self_reported: 'SELF_REPORTED',
  user: 'USER',
  system: 'SYSTEM',
  sidecar: 'SIDECAR',
};

export const DB_EVENT_KIND: {
  readonly [Kind in LedgerSyncEventKind]: DbLedgerReplicationEventKind;
} = {
  scope_registered: 'SCOPE_REGISTERED',
  actor_registered: 'ACTOR_REGISTERED',
  entry_revision: 'ENTRY_REVISION',
  scope_archived: 'SCOPE_ARCHIVED',
  scope_restored: 'SCOPE_RESTORED',
};
