import { types } from 'node:util';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import {
  SkillHostReplySchema,
  type SkillHostReply,
} from '@canopy/protocol/canopy-core';
import type { InstallReceipt } from '@canopy/protocol/install-receipt';
import { SkillRemoveAdmissionChangedError } from './skill-remove-admissions';

/*
 * CAN-9911 (S2b/S3a-1a): Shared wire-protocol helpers for Electron main's skill
 * host responder: refusal classification, proxy-safe descriptor-only receipt
 * narrowing and wire-safe uninstall projection, strict snapshot tuple
 * validation, and `SkillHostReplySchema` reply parsing.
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

const PROTO = ['__proto__', 'constructor', 'prototype'];
export const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(PROTO);

export function isPlainObject(value: unknown): value is object {
  if (
    !value ||
    typeof value !== 'object' ||
    types.isProxy(value) ||
    Array.isArray(value)
  )
    return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function ownDataDesc(
  obj: object,
  key: string,
): { readonly value: unknown } | undefined {
  if (types.isProxy(obj)) return undefined;
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return desc !== undefined && desc.enumerable === true && 'value' in desc
    ? { value: desc.value }
    : undefined;
}

function ownSafeMap(v: unknown): Map<string, unknown> | undefined {
  if (!isPlainObject(v)) return undefined;
  const out = new Map<string, unknown>();
  for (const k of Reflect.ownKeys(v)) {
    if (typeof k !== 'string' || PROTOTYPE_KEYS.has(k)) return undefined;
    const d = ownDataDesc(v, k);
    if (!d) return undefined;
    out.set(k, d.value);
  }
  return out;
}

function ownDenseArray(v: unknown): unknown[] | undefined {
  if (
    !v ||
    typeof v !== 'object' ||
    types.isProxy(v) ||
    !Array.isArray(v) ||
    Object.getPrototypeOf(v) !== Array.prototype
  )
    return undefined;
  const lenDesc = Object.getOwnPropertyDescriptor(v, 'length');
  const len: unknown =
    lenDesc !== undefined && 'value' in lenDesc ? lenDesc.value : undefined;
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0)
    return undefined;
  if (Reflect.ownKeys(v).length !== len + 1) return undefined;
  const out: unknown[] = [];
  for (let i = 0; i < len; i += 1) {
    const d = ownDataDesc(v, String(i));
    if (!d) return undefined;
    out.push(d.value);
  }
  return out;
}

function cloneWireContext(
  value: unknown,
): WireUninstallReceipt['ownerContext'] | undefined {
  const entries = ownSafeMap(value);
  if (!entries) return undefined;
  const kind = entries.get('kind');
  if (kind === 'personal' && entries.size === 1) return { kind: 'personal' };
  const organizationId = entries.get('organizationId');
  return kind === 'organization' &&
    entries.size === 2 &&
    typeof organizationId === 'string'
    ? { kind: 'organization', organizationId }
    : undefined;
}

const isStr = (v: unknown): v is string => typeof v === 'string';
const isScope = (v: unknown): v is WireUninstallReceipt['shareScope'] =>
  v === 'private' || v === 'team' || v === 'organization';
const isRole = (v: unknown): v is 'primary' | 'dependency' =>
  v === 'primary' || v === 'dependency';
const inv = (): never => {
  throw new ResponderRefusedError('invalid');
};

function cloneList(v: unknown): string[] {
  const items = ownDenseArray(v) ?? inv();
  return items.map((x) => (isStr(x) ? x : inv()));
}

function cloneRec<V extends string>(
  v: unknown,
  ok: (x: unknown) => x is V,
): Record<string, V> {
  const m = ownSafeMap(v) ?? inv();
  return Object.fromEntries(
    Array.from(m, ([k, x]): [string, V] => (ok(x) ? [k, x] : inv())),
  );
}

/** Wire-safe projection: picks receipt fields, drops display/extra keys, clones nested data. */
export function narrowSkillReceipt(receipt: unknown): WireUninstallReceipt {
  if (
    !isPlainObject(receipt) ||
    ownDataDesc(receipt, 'family')?.value !== 'skills'
  )
    throw new ResponderRefusedError('denied');
  const m = ownSafeMap(receipt) ?? inv();
  const s = (k: string): string => {
    const v = m.get(k);
    return isStr(v) ? v : inv();
  };
  const sc = m.get('shareScope');
  const ids = m.get('localResourceIds');
  const un = m.get('uninstalledLocalResourceIds');
  const hs = m.get('localContentHashes');
  const rl = m.get('localResourceRoles');
  return {
    family: 'skills',
    remoteId: s('remoteId'),
    ownerContext: cloneWireContext(m.get('ownerContext')) ?? inv(),
    shareScope: isScope(sc) ? sc : inv(),
    hash: s('hash'),
    authorizedAt: s('authorizedAt'),
    ...(ids !== undefined ? { localResourceIds: cloneList(ids) } : {}),
    ...(un !== undefined ? { uninstalledLocalResourceIds: cloneList(un) } : {}),
    ...(hs !== undefined ? { localContentHashes: cloneRec(hs, isStr) } : {}),
    ...(rl !== undefined ? { localResourceRoles: cloneRec(rl, isRole) } : {}),
  };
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
  const hashes = narrow.localContentHashes;
  const roles = narrow.localResourceRoles;
  const rawHash = hashes ? ownDataDesc(hashes, localId)?.value : undefined;
  const rawRole = roles ? ownDataDesc(roles, localId)?.value : undefined;
  const hash = isStr(rawHash) ? rawHash : undefined;
  const role = isRole(rawRole) ? rawRole : undefined;
  const projected: WireUninstallReceipt = {
    family: 'skills',
    remoteId: narrow.remoteId,
    ownerContext: narrow.ownerContext,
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
  const items = ownDenseArray(v);
  if (!items || items.length !== 3) return false;
  const [epoch, revision, ctx] = items;
  const okInt = (n: unknown): boolean =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  return okInt(epoch) && okInt(revision) && cloneWireContext(ctx) !== undefined;
}
