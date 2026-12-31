import {
  LEDGER_DEFAULT_STATUS_BY_TYPE,
  LEDGER_MAX_OPEN_CHILD_ENTRY_IDS,
  isLedgerTerminalStatus,
  type LedgerActorKind,
  type LedgerActorRef,
  isLedgerGlobalContainer,
  type LedgerAttribution,
  type LedgerContainer,
  type LedgerEntryType,
  type LedgerErrorReason,
  type LedgerOpenChildrenChoice,
  type LedgerStatus,
} from './schemas';

export const LEDGER_ADD_AUTHOR_KINDS: readonly LedgerActorKind[] = [
  'user',
  'chat',
  'pipeline_agent',
  'managed_delegation',
];

export const LEDGER_SUMMARY_AUTHOR_KIND: LedgerActorKind = 'background';

export type LedgerEntryCreationPath = 'add' | 'summary';

export interface LedgerPolicyViolation {
  readonly reason: LedgerErrorReason;
  readonly field?: string;
}

export function defaultLedgerStatus(type: LedgerEntryType): LedgerStatus {
  return LEDGER_DEFAULT_STATUS_BY_TYPE[type];
}

export function isLedgerEntryOpen(status: LedgerStatus): boolean {
  return !isLedgerTerminalStatus(status);
}

export function sameLedgerActor(
  left: LedgerActorRef,
  right: LedgerActorRef,
): boolean {
  return (
    left.actorId === right.actorId &&
    left.kind === right.kind &&
    left.authorityId === right.authorityId
  );
}

export function canLedgerActorOwn(kind: LedgerActorKind): boolean {
  return kind !== 'ledger_sidecar';
}

export function canLedgerActorAuthor(
  kind: LedgerActorKind,
  path: LedgerEntryCreationPath,
): boolean {
  return path === 'summary'
    ? kind === LEDGER_SUMMARY_AUTHOR_KIND
    : LEDGER_ADD_AUTHOR_KINDS.includes(kind);
}

export function resolveLedgerInitialStatus(
  type: LedgerEntryType,
  requested: LedgerStatus | undefined,
): LedgerStatus | LedgerPolicyViolation {
  if (type === 'SUMMARY' && requested !== undefined && requested !== 'INFO') {
    return { reason: 'INVALID_INPUT', field: 'status' };
  }
  return requested ?? defaultLedgerStatus(type);
}

export function isLedgerPolicyViolation(
  value: LedgerStatus | LedgerPolicyViolation,
): value is LedgerPolicyViolation {
  return typeof value !== 'string';
}

export function checkLedgerAttribution(
  attribution: LedgerAttribution,
): LedgerPolicyViolation | null {
  if (!canLedgerActorOwn(attribution.effectiveActor.kind)) {
    return { reason: 'FORBIDDEN', field: 'attribution.effectiveActor' };
  }
  const recordedBySidecar = attribution.recordedBy.kind === 'ledger_sidecar';
  if (attribution.kind !== 'sidecar') {
    return recordedBySidecar
      ? { reason: 'FORBIDDEN', field: 'attribution.recordedBy' }
      : null;
  }
  if (!recordedBySidecar) {
    return { reason: 'INVALID_INPUT', field: 'attribution.recordedBy' };
  }
  return attribution.primaryActorId === attribution.effectiveActor.actorId
    ? null
    : { reason: 'INVALID_INPUT', field: 'attribution.primaryActorId' };
}

export interface LedgerCreationPolicyInput {
  readonly path: LedgerEntryCreationPath;
  readonly type: LedgerEntryType;
  readonly author: LedgerActorRef;
  readonly owner: LedgerActorRef;
  readonly attribution: LedgerAttribution;
}

export function checkLedgerCreation(
  input: LedgerCreationPolicyInput,
): LedgerPolicyViolation | null {
  if ((input.type === 'SUMMARY') !== (input.path === 'summary')) {
    return { reason: 'INVALID_INPUT', field: 'type' };
  }
  if (!canLedgerActorAuthor(input.author.kind, input.path)) {
    return { reason: 'FORBIDDEN', field: 'author' };
  }
  if (!sameLedgerActor(input.author, input.attribution.effectiveActor)) {
    return { reason: 'INVALID_INPUT', field: 'attribution.effectiveActor' };
  }
  const attributionViolation = checkLedgerAttribution(input.attribution);
  if (attributionViolation !== null) return attributionViolation;
  if (!canLedgerActorOwn(input.owner.kind)) {
    return { reason: 'OWNER_UNAVAILABLE', field: 'owner' };
  }
  if (input.path === 'summary' && !sameLedgerActor(input.owner, input.author)) {
    return { reason: 'INVALID_INPUT', field: 'owner' };
  }
  return null;
}

export interface LedgerStatusChange {
  readonly from: LedgerStatus;
  readonly to: LedgerStatus;
}

export interface LedgerOwnerChange {
  readonly from: LedgerActorRef;
  readonly to: LedgerActorRef;
}

export type LedgerUpdateRejection =
  | 'REVISION_CONFLICT'
  | 'TERMINAL_ENTRY'
  | 'FORBIDDEN';

export type LedgerUpdateDecision =
  | {
      readonly kind: 'reject';
      readonly reason: LedgerUpdateRejection;
      readonly field?: string;
    }
  | { readonly kind: 'noop' }
  | {
      readonly kind: 'change';
      readonly status: LedgerStatusChange | null;
      readonly owner: LedgerOwnerChange | null;
      readonly parent: {
        readonly from: string | null;
        readonly to: string | null;
      } | null;
    };

export interface LedgerUpdatePolicyInput {
  readonly current: {
    readonly revision: number;
    readonly status: LedgerStatus;
    readonly owner: LedgerActorRef;
    readonly parentEntryId?: string;
  };
  readonly expectedRevision: number;
  readonly requestedStatus?: LedgerStatus;
  readonly requestedOwner?: LedgerActorRef;
  readonly requestedParentEntryId?: string | null;
  readonly attribution: LedgerAttribution;
  readonly delegateOwnerActorIds?: readonly string[];
  readonly mayUpdateAnyOpenEntry: boolean;
}

export function canLedgerActorUpdateOwnedEntry(
  attribution: LedgerAttribution,
  ownerActorId: string,
  delegateOwnerActorIds?: readonly string[],
): boolean {
  if (attribution.effectiveActor.actorId === ownerActorId) return true;
  if (
    attribution.kind === 'sidecar' ||
    (attribution.effectiveActor.kind !== 'chat' &&
      attribution.effectiveActor.kind !== 'managed_delegation')
  ) {
    return false;
  }
  return delegateOwnerActorIds?.includes(ownerActorId) === true;
}

function checkUpdatePermission(
  input: LedgerUpdatePolicyInput,
): LedgerUpdateDecision | null {
  const actor = input.attribution.effectiveActor;
  if (input.mayUpdateAnyOpenEntry) {
    return actor.kind === 'user'
      ? null
      : { kind: 'reject', reason: 'FORBIDDEN', field: 'mayUpdateAnyOpenEntry' };
  }
  if (
    !canLedgerActorUpdateOwnedEntry(
      input.attribution,
      input.current.owner.actorId,
      input.delegateOwnerActorIds,
    )
  ) {
    return { kind: 'reject', reason: 'FORBIDDEN', field: 'owner' };
  }
  if (
    input.attribution.kind === 'sidecar' &&
    (input.requestedOwner !== undefined ||
      input.requestedParentEntryId !== undefined)
  ) {
    return {
      kind: 'reject',
      reason: 'FORBIDDEN',
      field: input.requestedOwner !== undefined ? 'owner' : 'parentEntryId',
    };
  }
  return null;
}

export function evaluateLedgerUpdate(
  input: LedgerUpdatePolicyInput,
): LedgerUpdateDecision {
  if (input.current.revision !== input.expectedRevision) {
    return {
      kind: 'reject',
      reason: 'REVISION_CONFLICT',
      field: 'expectedRevision',
    };
  }
  if (!isLedgerEntryOpen(input.current.status)) {
    return { kind: 'reject', reason: 'TERMINAL_ENTRY' };
  }
  const permission = checkUpdatePermission(input);
  if (permission !== null) return permission;

  const status: LedgerStatusChange | null =
    input.requestedStatus !== undefined &&
    input.requestedStatus !== input.current.status
      ? { from: input.current.status, to: input.requestedStatus }
      : null;
  const owner: LedgerOwnerChange | null =
    input.requestedOwner !== undefined &&
    input.requestedOwner.actorId !== input.current.owner.actorId
      ? { from: input.current.owner, to: input.requestedOwner }
      : null;
  const currentParentEntryId = input.current.parentEntryId ?? null;
  const parent: {
    readonly from: string | null;
    readonly to: string | null;
  } | null =
    input.requestedParentEntryId !== undefined &&
    input.requestedParentEntryId !== currentParentEntryId
      ? {
          from: currentParentEntryId,
          to: input.requestedParentEntryId,
        }
      : null;
  if (status === null && owner === null && parent === null) {
    return { kind: 'noop' };
  }
  return { kind: 'change', status, owner, parent };
}

export interface LedgerCascadeNode {
  readonly entry: {
    readonly entryId: string;
    readonly type: LedgerEntryType;
    readonly status: LedgerStatus;
    readonly owner: Pick<LedgerActorRef, 'actorId'>;
    readonly parentEntryId?: string;
  };
}

function namedOpenChildren(entryIds: readonly string[]): {
  readonly openChildEntryIds: readonly string[];
  readonly limit?: number;
} {
  return entryIds.length > LEDGER_MAX_OPEN_CHILD_ENTRY_IDS
    ? {
        openChildEntryIds: entryIds.slice(0, LEDGER_MAX_OPEN_CHILD_ENTRY_IDS),
        limit: LEDGER_MAX_OPEN_CHILD_ENTRY_IDS,
      }
    : { openChildEntryIds: entryIds };
}

export type LedgerChildClosePlan<Node extends LedgerCascadeNode> =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'refuse';
      readonly openChildEntryIds: readonly string[];
      readonly limit?: number;
    }
  | { readonly kind: 'cycle' }
  | {
      readonly kind: 'plan';
      readonly choice: LedgerOpenChildrenChoice;
      readonly detachTargets: readonly Node[];
      readonly openDescendants: readonly Node[];
    };

export interface LedgerChildClosePlanInput<Node extends LedgerCascadeNode> {
  readonly entryId: string;
  readonly targetStatus: LedgerStatus | undefined;
  readonly choice: LedgerOpenChildrenChoice | undefined;
  readonly attribution: LedgerAttribution;
  readonly delegateOwnerActorIds?: readonly string[];
  readonly mayUpdateAnyOpenEntry: boolean;
  readonly childrenOf: (entryId: string) => readonly Node[];
}

function openDescendants<Node extends LedgerCascadeNode>(
  entryId: string,
  childrenOf: (entryId: string) => readonly Node[],
  order: 'nearest' | 'post-order',
): Node[] | null {
  const open: Node[] = [];
  const visited = new Set<string>([entryId]);
  const visit = (parentEntryId: string): boolean => {
    for (const child of childrenOf(parentEntryId)) {
      if (visited.has(child.entry.entryId)) return false;
      visited.add(child.entry.entryId);
      const isOpen = isLedgerEntryOpen(child.entry.status);
      if (order === 'nearest' && isOpen) {
        open.push(child);
        continue;
      }
      if (!visit(child.entry.entryId)) return false;
      if (order === 'post-order' && isOpen) open.push(child);
    }
    return true;
  };
  return visit(entryId) ? open : null;
}

export function planLedgerChildClose<Node extends LedgerCascadeNode>(
  input: LedgerChildClosePlanInput<Node>,
): LedgerChildClosePlan<Node> {
  if (input.targetStatus === undefined || isLedgerEntryOpen(input.targetStatus))
    return { kind: 'none' };
  const nearestOpen = openDescendants(
    input.entryId,
    input.childrenOf,
    'nearest',
  );
  if (nearestOpen === null) return { kind: 'cycle' };
  if (nearestOpen.length === 0) return { kind: 'none' };
  if (input.choice === undefined) {
    return input.mayUpdateAnyOpenEntry
      ? { kind: 'none' }
      : {
          kind: 'refuse',
          ...namedOpenChildren(nearestOpen.map((child) => child.entry.entryId)),
        };
  }
  const revised =
    input.choice === 'detach'
      ? nearestOpen
      : openDescendants(input.entryId, input.childrenOf, 'post-order');
  if (revised === null) return { kind: 'cycle' };
  if (!input.mayUpdateAnyOpenEntry) {
    const unauthorized = revised.filter(
      (child) =>
        !canLedgerActorUpdateOwnedEntry(
          input.attribution,
          child.entry.owner.actorId,
          input.delegateOwnerActorIds,
        ),
    );
    if (unauthorized.length > 0)
      return {
        kind: 'refuse',
        ...namedOpenChildren(unauthorized.map((child) => child.entry.entryId)),
      };
  }
  return {
    kind: 'plan',
    choice: input.choice,
    detachTargets: nearestOpen,
    openDescendants: revised,
  };
}

export function findLedgerAutoStartOperation<Node extends LedgerCascadeNode>(
  child: LedgerCascadeNode['entry'],
  entryOf: (entryId: string) => Node,
): Node | null | 'cycle' {
  let ancestor: LedgerCascadeNode['entry'] = child;
  const visited = new Set([child.entryId]);
  while (ancestor.parentEntryId !== undefined) {
    if (visited.has(ancestor.parentEntryId)) return 'cycle';
    visited.add(ancestor.parentEntryId);
    const current = entryOf(ancestor.parentEntryId);
    ancestor = current.entry;
    if (ancestor.type === 'OPERATION' && ancestor.status === 'TODO')
      return current;
  }
  return null;
}

export interface LedgerParentFacts {
  readonly type: LedgerEntryType;
  readonly status: LedgerStatus;
}

export interface LedgerParentCheckInput {
  readonly childType: LedgerEntryType;
  readonly parent: LedgerParentFacts | undefined;
  readonly allowClosedParent?: boolean;
  readonly parentInMovedSubtree?: () => boolean;
  readonly parentTaskDepth: () => number;
  readonly movedTaskDepth?: () => number;
}

export function checkLedgerParent(
  input: LedgerParentCheckInput,
): LedgerPolicyViolation | null {
  const invalid: LedgerPolicyViolation = {
    reason: 'PARENT_INVALID',
    field: 'parentEntryId',
  };
  if (input.childType === 'OPERATION' || input.childType === 'SUMMARY')
    return invalid;
  if (input.parent === undefined) return invalid;
  if (
    input.allowClosedParent !== true &&
    !isLedgerEntryOpen(input.parent.status)
  )
    return { reason: 'PARENT_CLOSED', field: 'parentEntryId' };
  if (input.parent.type !== 'OPERATION' && input.parent.type !== 'TASK')
    return invalid;
  if (input.parentInMovedSubtree?.() === true) return invalid;
  if (
    input.childType === 'TASK' &&
    input.parentTaskDepth() + 1 + (input.movedTaskDepth?.() ?? 0) > 2
  )
    return invalid;
  return null;
}

export type LedgerHierarchyDamage =
  | 'ledger_parent_cycle'
  | 'ledger_parent_type'
  | 'ledger_task_depth';

export function ledgerTaskAncestorDepth(
  entry: Pick<LedgerCascadeNode['entry'], 'entryId' | 'type' | 'parentEntryId'>,
  entryOf: (
    entryId: string,
  ) => Pick<LedgerCascadeNode['entry'], 'entryId' | 'type' | 'parentEntryId'>,
): number | { readonly damage: LedgerHierarchyDamage } {
  let depth = 0;
  let current = entry;
  const visited = new Set<string>();
  for (;;) {
    if (visited.has(current.entryId)) return { damage: 'ledger_parent_cycle' };
    visited.add(current.entryId);
    if (current.type === 'OPERATION') return depth;
    if (current.type !== 'TASK') return { damage: 'ledger_parent_type' };
    depth += 1;
    if (depth > 2) return { damage: 'ledger_task_depth' };
    if (current.parentEntryId === undefined) return depth;
    current = entryOf(current.parentEntryId);
  }
}

export function resolveLedgerCreationParent(input: {
  readonly requestedParentEntryId: string | undefined;
  readonly corrected: { readonly parentEntryId?: string } | undefined;
}):
  | {
      readonly parentEntryId: string | undefined;
      readonly allowClosedParent: boolean;
    }
  | LedgerPolicyViolation {
  if (input.corrected === undefined)
    return {
      parentEntryId: input.requestedParentEntryId,
      allowClosedParent: false,
    };
  if (
    input.requestedParentEntryId !== undefined &&
    input.requestedParentEntryId !== input.corrected.parentEntryId
  )
    return { reason: 'PARENT_INVALID', field: 'parentEntryId' };
  return {
    parentEntryId: input.corrected.parentEntryId,
    allowClosedParent: true,
  };
}

export function checkLedgerScopeContent(input: {
  readonly container: LedgerContainer;
  readonly referenceFileCount: number;
}): LedgerPolicyViolation | null {
  return isLedgerGlobalContainer(input.container) &&
    input.referenceFileCount > 0
    ? { reason: 'INVALID_INPUT', field: 'referenceFiles' }
    : null;
}
