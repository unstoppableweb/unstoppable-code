import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import {
  SkillHostReplySchema,
  type SkillHostReply,
} from '@canopy/protocol/canopy-core';
import type { InstallReceipt } from '@canopy/protocol/install-receipt';
import { SkillRemoveAdmissionChangedError } from './skill-remove-admissions';

/*
 * CAN-9911 (S2b): Shared wire-protocol helpers for Electron main's skill host
 * responder: refusal classification, receipt narrowing and wire-safe uninstall
 * projection, strict snapshot tuple validation, and `SkillHostReplySchema`
 * reply parsing.
 */
export type SkillHostRefusalReason = Extract<
  SkillHostReply,
  { ok: false }
>['reason'];

export type WireUninstallReceipt = NonNullable<
  Extract<
    SkillHostReply,
    { ok: true; method: 'prepareSkillUninstall' }
  >['result']
>['receipt'];

export class ResponderRefusedError extends Error {
  constructor(readonly reason: SkillHostRefusalReason) {
    super(reason);
    this.name = 'ResponderRefusedError';
  }
}

const MSG_REASONS = new Map<string, SkillHostRefusalReason>([
  ['Skill unavailable (access-removed)', 'denied'],
  ['Skill unavailable (context-mismatch)', 'changed'],
  ["Couldn't check the skill in time. Try again.", 'expired'],
]);

function isPlainObject(value: unknown): value is object {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwnData(obj: object, key: string): boolean {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return desc !== undefined && desc.enumerable === true && 'value' in desc;
}

function cloneWireContext(
  value: unknown,
): WireUninstallReceipt['ownerContext'] | undefined {
  if (!isPlainObject(value)) return undefined;
  const keys = Reflect.ownKeys(value);
  if (keys.some((k) => typeof k !== 'string' || !hasOwnData(value, k)))
    return undefined;
  const entries = new Map<string, unknown>(Object.entries(value));
  const kind = entries.get('kind');
  if (kind === 'personal' && keys.length === 1) return { kind: 'personal' };
  const organizationId = entries.get('organizationId');
  return kind === 'organization' &&
    keys.length === 2 &&
    typeof organizationId === 'string'
    ? { kind: 'organization', organizationId }
    : undefined;
}

export function narrowSkillReceipt<T extends { readonly family: string }>(
  receipt: T,
): T & { readonly family: 'skills' } {
  if (
    !isPlainObject(receipt) ||
    !hasOwnData(receipt, 'family') ||
    receipt.family !== 'skills'
  )
    throw new ResponderRefusedError('denied');
  return { ...receipt, family: 'skills' };
}

/** Trusted responder callers only; parentId/requestId come from the daemon stream. */
export function parseWireReply(reply: SkillHostReply): SkillHostReply {
  const checked = SkillHostReplySchema.safeParse(reply);
  if (!checked.success) throw new ResponderRefusedError('invalid');
  return checked.data;
}

/** Projects a stored skill receipt onto wire-safe removal fields and validates it. */
export function projectUninstallReceipt(
  receipt: InstallReceipt,
  localId: string,
): WireUninstallReceipt {
  const narrow = narrowSkillReceipt(receipt);
  const ownerContext = cloneWireContext(narrow.ownerContext);
  if (!ownerContext) throw new ResponderRefusedError('invalid');
  const hashes = narrow.localContentHashes;
  const roles = narrow.localResourceRoles;
  if (
    (hashes !== undefined && !isPlainObject(hashes)) ||
    (roles !== undefined && !isPlainObject(roles))
  )
    throw new ResponderRefusedError('invalid');
  const hash =
    hashes && hasOwnData(hashes, localId) ? hashes[localId] : undefined;
  const role = roles && hasOwnData(roles, localId) ? roles[localId] : undefined;
  const projected: WireUninstallReceipt = {
    family: 'skills',
    remoteId: narrow.remoteId,
    ownerContext,
    shareScope: narrow.shareScope,
    hash: narrow.hash,
    authorizedAt: narrow.authorizedAt,
    localResourceIds: [localId],
    ...(hash !== undefined ? { localContentHashes: { [localId]: hash } } : {}),
    ...(role !== undefined ? { localResourceRoles: { [localId]: role } } : {}),
  };
  const checked = parseWireReply({
    parentId: 0,
    requestId: 0,
    method: 'prepareSkillUninstall',
    ok: true,
    result: { accountId: 'receipt', receipt: projected },
  });
  if (
    !checked.ok ||
    checked.method !== 'prepareSkillUninstall' ||
    checked.result === null
  )
    throw new ResponderRefusedError('invalid');
  return checked.result.receipt;
}

export function classifySkillHostErrorReason(
  error: unknown,
  expired: boolean,
): SkillHostRefusalReason {
  if (error instanceof ResponderRefusedError) return error.reason;
  if (
    error instanceof SkillRemoveAdmissionChangedError ||
    readErrorClassification(error)?.code === 'external.state_changed'
  )
    return 'changed';
  if (expired) return 'expired';
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'expired';
    return MSG_REASONS.get(error.message) ?? 'failed';
  }
  return 'failed';
}

export function isSnapshotTuple(
  v: unknown,
): v is [
  number,
  number,
  { kind: 'personal' } | { kind: 'organization'; organizationId: string },
] {
  if (
    !Array.isArray(v) ||
    Object.getPrototypeOf(v) !== Array.prototype ||
    v.length !== 3 ||
    Reflect.ownKeys(v).length !== 4 ||
    !['0', '1', '2'].every((k) => hasOwnData(v, k))
  )
    return false;
  const items: readonly unknown[] = v;
  const [epoch, revision, ctx] = [items[0], items[1], items[2]];
  const okInt = (n: unknown): boolean =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  return okInt(epoch) && okInt(revision) && cloneWireContext(ctx) !== undefined;
}
