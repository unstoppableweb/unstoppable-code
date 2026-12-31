import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { getAppErrorDefinition } from '@canopy/protocol/app-errors';
import {
  classifyError,
  validRetryAt,
} from '@canopy/protocol/app-errors/classification';
import {
  CATALOG_SKILL_RISK_LEVELS,
  SkillHostOriginPlanSchema,
  skillHostFailureCode,
  type SkillHostReply,
  type SkillHostRequest,
} from '@canopy/protocol/canopy-core';
import type { InstallReceipt } from '@canopy/protocol/install-receipt';
import * as accountStore from '../lib/canopy-cloud-account-store';
import * as installFailures from '../lib/install-failure-reporting';
import * as receipts from '../lib/resource-install-receipts';
import * as lanes from './resource-lanes';
import * as risk from './risk';
import * as installContext from './skill-install-context';
import * as proto from './skill-host-responder-protocol';

/*
 * CAN-9911 (S3a): Prototype/map guards + the 5 origin-copy responder methods
 * and the 2 risk/failure responder methods (`fetchRiskAssessment`,
 * `reportInstallFailure`).
 * - A `null` plan is reserved for a verified absence of provenance under a
 *   consistent account read (never a sign-out/switch race or unreadable
 *   credentials).
 * - `applySkillInstallOriginCopy` and `undoSkillInstallOriginCopy` serialize
 *   per `(accountId, remoteId)` binding and recheck expiry/abort immediately
 *   before starting the durable write while preserving the writer's committed
 *   outcome once started.
 */
export const PROTOTYPE_KEYS = proto.PROTOTYPE_KEYS;
const PK = ['accountId', 'destination', 'receipt', 'previous'];
const PLAN_KEYS = new Set<PropertyKey>(PK);
type SkillRiskLevel = (typeof CATALOG_SKILL_RISK_LEVELS)[number];
const RISK_LEVELS: ReadonlySet<string> = new Set(CATALOG_SKILL_RISK_LEVELS);
const isRiskLevel = (value: unknown): value is SkillRiskLevel =>
  typeof value === 'string' && RISK_LEVELS.has(value);
const refuse: (r: proto.SkillHostRefusalReason) => never = (r) => {
  throw new proto.ResponderRefusedError(r);
};

export function hasPrototypeKey(value: unknown, depth = 0): boolean {
  if (typeof value !== 'object' || value === null)
    return typeof value === 'function';
  if (types.isProxy(value) || depth > 32) return true;
  const p: unknown = Object.getPrototypeOf(value);
  const arr = Array.isArray(value);
  if (arr ? p !== Array.prototype : p !== null && p !== Object.prototype)
    return true;
  if (arr) {
    const lenDesc = Object.getOwnPropertyDescriptor(value, 'length');
    const len: unknown =
      lenDesc !== undefined && 'value' in lenDesc ? lenDesc.value : undefined;
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0)
      return true;
    if (Reflect.ownKeys(value).length !== len + 1) return true;
    for (let i = 0; i < len; i += 1) {
      const d = proto.ownDataDesc(value, String(i));
      if (!d || hasPrototypeKey(d.value, depth + 1)) return true;
    }
    return false;
  }
  for (const k of Reflect.ownKeys(value)) {
    if (typeof k !== 'string' || PROTOTYPE_KEYS.has(k)) return true;
    const d = proto.ownDataDesc(value, k);
    if (!d || hasPrototypeKey(d.value, depth + 1)) return true;
  }
  return false;
}

export function capMap<K, V>(map: Map<K, V>, max: number): void {
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  if (limit === 0) return map.clear();
  while (map.size >= limit) {
    const first = map.keys().next();
    if (first.done) break;
    map.delete(first.value);
  }
}

export interface SkillHostOriginDeps {
  readonly installContext?: Partial<typeof installContext>;
  readonly risk?: Partial<typeof risk>;
  readonly installFailures?: Partial<typeof installFailures>;
  /** Signed-in account id, `null` when confirmed signed out; rejects when unreadable. */
  readonly accountId?: () => Promise<string | null>;
  readonly contextEnabled?: () => boolean;
  readonly storedLocalReceipt?: (
    accountId: string,
    localId: string,
  ) => Promise<InstallReceipt | undefined>;
}

type WireOriginPlan = ReturnType<typeof SkillHostOriginPlanSchema.parse>;

function narrowOriginPlan(v: unknown): WireOriginPlan {
  if (!proto.isPlainObject(v) || hasPrototypeKey(v))
    throw new proto.ResponderRefusedError('invalid');
  const keys = Reflect.ownKeys(v);
  if (keys.length !== 4 || keys.some((k) => !PLAN_KEYS.has(k)))
    refuse('invalid');
  const g = (k: string): unknown => proto.ownDataDesc(v, k)?.value;
  const [rec, prev] = [g('receipt'), g('previous')];
  if (rec === undefined || prev === undefined) refuse('invalid');
  const p = SkillHostOriginPlanSchema.safeParse({
    accountId: g('accountId'),
    destination: g('destination'),
    receipt: proto.narrowSkillReceipt(rec),
    previous: proto.narrowSkillReceipt(prev),
  });
  return p.success ? p.data : refuse('invalid');
}

async function readAccountId(): Promise<string | null> {
  const result = await accountStore.readCanopyCloudAccountWithStatus();
  if (result.status !== 'ok')
    throw new proto.ResponderRefusedError('unavailable');
  if (result.entry === null) return null;
  const id = result.entry.account?.id?.trim();
  if (!id) throw new proto.ResponderRefusedError('unavailable');
  return id;
}

async function readStoredLocalReceipt(
  accountId: string,
  localId: string,
): Promise<InstallReceipt | undefined> {
  const found = await receipts
    .createResourceInstallReceiptsStore(accountId)
    .findLocal('skills', localId);
  return found?.receipt;
}

/*
 * Serialize apply/undo per receipt binding so a compensating undo sent after a
 * timed-out apply cannot complete before apply's deferred store.record().
 */
const bindingTurns = new Map<string, Promise<void>>();

async function inBindingTurn<T>(
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = bindingTurns.get(key) ?? Promise.resolve();
  let release = (): void => {};
  const turn = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => turn);
  bindingTurns.set(key, tail);
  try {
    await previous;
    return await work();
  } finally {
    release();
    if (bindingTurns.get(key) === tail) bindingTurns.delete(key);
  }
}

export async function handleSkillHostOriginRequest(
  req: SkillHostRequest,
  signal: AbortSignal,
  isExpired: () => boolean,
  deps: SkillHostOriginDeps = {},
): Promise<SkillHostReply | undefined> {
  const ic = { ...installContext, ...deps.installContext };
  const rk = { ...risk, ...deps.risk };
  const ifail = { ...installFailures, ...deps.installFailures };
  const readAccount = deps.accountId ?? readAccountId;
  const accountId = (): Promise<string | null> =>
    readAccount().catch((error: unknown) =>
      error instanceof proto.ResponderRefusedError
        ? Promise.reject(error)
        : refuse('unavailable'),
    );
  const contextEnabled =
    deps.contextEnabled ?? lanes.skillResourceContextEnabled;
  const storedLocalReceipt = deps.storedLocalReceipt ?? readStoredLocalReceipt;
  const { parentId, requestId } = req;
  const h = { parentId, requestId, ok: true as const };
  const live = (): void => {
    if (isExpired() || signal.aborted) refuse('expired');
  };
  const guard = (): void => {
    if (hasPrototypeKey(req.params)) refuse('invalid');
    live();
  };
  const out = proto.parseWireReply;
  switch (req.method) {
    case 'planSkillInstallOriginCopy': {
      guard();
      if (!contextEnabled()) {
        return out({ ...h, method: req.method, result: null });
      }
      const { source, destination } = req.params;
      // Bind planning to one consistent account read on both sides of the
      // planner, and verify absence against disk before returning null.
      const before = await accountId();
      live();
      const planned = await ic.planSkillInstallOriginCopy(source, destination);
      live();
      const after = await accountId();
      live();
      if (before !== after) refuse('changed');
      if (!planned) {
        const stored = await storedLocalReceipt(after ?? 'any', source);
        live();
        if (stored !== undefined) refuse('changed');
        return out({ ...h, method: req.method, result: null });
      }
      const result = narrowOriginPlan(planned);
      if (result.destination !== destination) refuse('invalid');
      if (after === null || result.accountId !== after) refuse('changed');
      return out({ ...h, method: req.method, result });
    }
    case 'skillOriginBinding': {
      guard();
      const plan = narrowOriginPlan(req.params.plan);
      const result = await ic.skillOriginBinding(plan);
      live();
      return out({ ...h, method: req.method, result });
    }
    case 'skillOriginSnapshot': {
      guard();
      const raw = await ic.skillOriginSnapshot(req.params.localId);
      live();
      if (typeof raw !== 'string') refuse('invalid');
      const result = createHash('sha256').update(raw).digest('hex');
      return out({ ...h, method: req.method, result });
    }
    case 'applySkillInstallOriginCopy':
    case 'undoSkillInstallOriginCopy': {
      guard();
      const method = req.method;
      const plan = narrowOriginPlan(req.params.plan);
      const key = `${plan.accountId}\u0000${plan.receipt.remoteId}`;
      await inBindingTurn(key, async () => {
        // Recheck deadline/abort after validation and queue wait, right before
        // starting the durable write. Once the writer starts, its outcome stands.
        live();
        await ic[method](plan);
      });
      return out({ ...h, method, result: {} });
    }
    case 'fetchRiskAssessment': {
      guard();
      const rawRisks = await rk.fetchRiskAssessment(req.params.source, [
        ...req.params.skillNames,
      ]);
      live();
      if (!proto.isPlainObject(rawRisks)) refuse('invalid');
      const risks: Record<
        string,
        { level: SkillRiskLevel; socketAlerts: number | null }
      > = {};
      for (const key of Reflect.ownKeys(rawRisks)) {
        if (typeof key !== 'string')
          throw new proto.ResponderRefusedError('invalid');
        if (PROTOTYPE_KEYS.has(key)) continue;
        const desc = proto.ownDataDesc(rawRisks, key);
        if (!desc) throw new proto.ResponderRefusedError('invalid');
        const entry = desc.value;
        if (entry === undefined || entry === null) continue;
        if (!proto.isPlainObject(entry) || hasPrototypeKey(entry))
          throw new proto.ResponderRefusedError('invalid');
        const levelDesc = proto.ownDataDesc(entry, 'level');
        if (!levelDesc || !isRiskLevel(levelDesc.value))
          throw new proto.ResponderRefusedError('invalid');
        const rawAlerts = proto.ownDataDesc(entry, 'socketAlerts')?.value;
        const socketAlerts =
          typeof rawAlerts === 'number' &&
          Number.isSafeInteger(rawAlerts) &&
          rawAlerts >= 0
            ? rawAlerts
            : null;
        risks[key] = { level: levelDesc.value, socketAlerts };
      }
      live();
      return out({ ...h, method: req.method, result: { risks } });
    }
    case 'reportInstallFailure': {
      guard();
      if (
        req.params.retryAt !== undefined &&
        getAppErrorDefinition(req.params.code).recovery !== 'wait'
      ) {
        refuse('invalid');
      }
      const failure = new Error(req.params.code);
      if (req.params.code === 'external.rate_limited') {
        const retryAt = validRetryAt(req.params.retryAt);
        classifyError(
          failure,
          'external.rate_limited',
          retryAt !== undefined ? { retryAt } : undefined,
        );
      } else {
        classifyError(failure, req.params.code);
      }
      const reported = ifail.reportInstallFailure(failure, req.params.source);
      const appError = reported.appError;
      if (!appError) {
        return out({ ...h, method: req.method, result: {} });
      }
      const code = skillHostFailureCode(appError.code);
      const waits = getAppErrorDefinition(code).recovery === 'wait';
      return out({
        ...h,
        method: req.method,
        result: {
          appError: {
            code,
            referenceId: appError.referenceId,
            occurredAt: appError.occurredAt,
            ...(waits && appError.retryAt !== undefined
              ? { retryAt: appError.retryAt }
              : {}),
          },
        },
      });
    }
    default:
      return undefined;
  }
}
