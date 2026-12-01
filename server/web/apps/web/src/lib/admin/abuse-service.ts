import { z } from 'zod';
import {
  Prisma,
  type AdminAuditEvent,
  type User,
} from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  SERIALIZABLE,
  withSerializationRetry,
  isUniqueConstraintError,
} from '@/lib/prisma-serializable';
import { loggerFor } from '@/lib/logger';
import type { AdminPrincipal } from './require-admin';
import { AbuseAdminError } from './abuse-errors';
import {
  abuseDisableSchema,
  abuseEnableSchema,
  canonicalAbuseHash,
  normalizeAbuseKey,
  type AbuseMutationInput,
} from './abuse-schemas';
import {
  auditPayloadSchema,
  auditJson,
  readAuditPayload,
  recoverySummary,
  type AbuseAuditPayload,
  type AbuseOutcome,
} from './abuse-audit';
import { recoverAbuseAudit } from './abuse-recovery';
import {
  revokeSharedArtifactGrantsOnAccountDeactivation,
  revokeSharedArtifactGrantsOnAccountReactivation,
} from '@/lib/shared-artifacts/departure';
export { listAbuseUsers, listAbuseDomains } from './abuse-reads';
export type { AbuseUsersResult, AbuseDomainsResult } from './abuse-reads';

type Action = 'abuse.users.disable' | 'abuse.users.enable';
type TargetUser = Pick<
  User,
  'id' | 'externalId' | 'email' | 'role' | 'status' | 'isServiceAccount'
>;
export interface AbuseMutationResult {
  action: Action;
  dryRun: boolean;
  idempotent: boolean;
  auditId: string | null;
  outcomes: AbuseOutcome[];
  summary: {
    requested: number;
    eligible: number;
    changed: number;
    refused: number;
    notFound: number;
    skipped: number;
    revokedSessions: number;
    revokedApiKeys: number;
  };
  recovery: ReturnType<typeof recoverySummary>;
}
function result(
  action: Action,
  payload: AbuseAuditPayload,
  dryRun: boolean,
  auditId: string | null,
  idempotent: boolean,
): AbuseMutationResult {
  const outcomes = payload.outcomes;
  return {
    action,
    dryRun,
    idempotent,
    auditId,
    outcomes,
    summary: {
      requested: outcomes.length,
      eligible: outcomes.filter((o) =>
        ['eligible', 'disabled', 'enabled'].includes(o.outcome),
      ).length,
      changed: outcomes.filter((o) =>
        ['disabled', 'enabled'].includes(o.outcome),
      ).length,
      refused: outcomes.filter((o) => o.outcome.startsWith('refused_')).length,
      notFound: outcomes.filter((o) => o.outcome === 'not_found').length,
      skipped: outcomes.filter((o) =>
        ['already_inactive', 'not_inactive'].includes(o.outcome),
      ).length,
      revokedSessions: outcomes.reduce((sum, o) => sum + o.revokedSessions, 0),
      revokedApiKeys: outcomes.reduce((sum, o) => sum + o.revokedApiKeys, 0),
    },
    recovery: recoverySummary(outcomes),
  };
}
function verifyReplay(
  event: AdminAuditEvent,
  hash: string,
  actor: AdminPrincipal,
): AbuseAuditPayload {
  const payload = readAuditPayload(event.payload);
  if (
    payload.requestHash !== hash ||
    payload.actor.externalId !== actor.externalId ||
    payload.actor.id !== actor.id ||
    payload.actor.isServiceAccount !== actor.isServiceAccount
  )
    throw new AbuseAdminError(
      409,
      'Idempotency-Key belongs to a different request or actor',
    );
  return payload;
}
function specificKeyConflict(error: unknown): boolean {
  if (!isUniqueConstraintError(error)) return false;
  const parsedError = z
    .object({
      meta: z.object({
        modelName: z.string().optional(),
        target: z.unknown().optional(),
        driverAdapterError: z.unknown().optional(),
      }),
    })
    .safeParse(error);
  if (
    !parsedError.success ||
    (parsedError.data.meta.modelName !== undefined &&
      parsedError.data.meta.modelName !== 'AdminAuditEvent')
  )
    return false;
  const meta = parsedError.data.meta;
  const target = meta.target;
  if (Array.isArray(target))
    return (
      target.length === 2 &&
      target.includes('action') &&
      target.includes('idempotency_key')
    );
  if (target === 'admin_audit_events_action_idempotency_key_key') return true;
  // Prisma's pg adapter reports the constraint name (7.10+) or its fields
  // under driverAdapterError.
  const adapter = z
    .object({
      modelName: z.literal('AdminAuditEvent'),
      driverAdapterError: z.object({
        cause: z.object({
          kind: z.literal('UniqueConstraintViolation'),
          constraint: z.union([
            z.object({ index: z.string() }),
            z.object({ fields: z.array(z.string()) }),
          ]),
        }),
      }),
    })
    .safeParse(meta);
  if (!adapter.success) return false;
  const constraint = adapter.data.driverAdapterError.cause.constraint;
  if ('index' in constraint)
    return constraint.index === 'admin_audit_events_action_idempotency_key_key';
  const fields = constraint.fields;
  return (
    fields.length === 2 &&
    fields.includes('action') &&
    fields.includes('idempotency_key')
  );
}
async function provenance(
  tx: Prisma.TransactionClient,
  ids: number[],
): Promise<
  Map<number, { status: 'ACTIVE' | 'PENDING'; blocked: boolean } | null>
> {
  const latest = new Map<
    number,
    { status: 'ACTIVE' | 'PENDING'; blocked: boolean } | null
  >();
  if (!ids.length) return latest;
  const events = await tx.adminAuditEvent.findMany({
    where: {
      action: { in: ['abuse.users.disable', 'abuse.users.enable'] },
      targetUserIds: { hasSome: ids },
    },
    orderBy: { id: 'desc' },
  });
  const requested = new Set(ids);
  for (const event of events) {
    const parsed = auditPayloadSchema.safeParse(event.payload);
    if (!parsed.success) {
      for (const id of event.targetUserIds)
        if (requested.has(id) && !latest.has(id)) latest.set(id, null);
      continue;
    }
    for (const outcome of parsed.data.outcomes) {
      if (
        outcome.userId === undefined ||
        !requested.has(outcome.userId) ||
        latest.has(outcome.userId) ||
        !['disabled', 'enabled'].includes(outcome.outcome)
      )
        continue;
      if (
        event.action !== 'abuse.users.disable' ||
        outcome.outcome !== 'disabled' ||
        (outcome.previousStatus !== 'ACTIVE' &&
          outcome.previousStatus !== 'PENDING')
      )
        latest.set(outcome.userId, null);
      else
        latest.set(outcome.userId, {
          status: outcome.previousStatus,
          blocked:
            outcome.recovery?.state === 'pending' ||
            outcome.recovery?.state === 'retryable' ||
            (parsed.data.options.clawBackUnspentDrip && !outcome.recovery),
        });
    }
  }
  return latest;
}
async function mutate(
  action: Action,
  rawInput: AbuseMutationInput,
  actor: AdminPrincipal,
  rawKey?: string,
): Promise<AbuseMutationResult> {
  const input =
    action === 'abuse.users.disable'
      ? abuseDisableSchema.parse(rawInput)
      : abuseEnableSchema.parse(rawInput);
  const key = normalizeAbuseKey(rawKey);
  const hash = canonicalAbuseHash(input);
  const disable = action === 'abuse.users.disable';
  const options = {
    revokeSessions: 'revokeSessions' in input && input.revokeSessions === true,
    revokeApiKeys: 'revokeApiKeys' in input && input.revokeApiKeys === true,
    clawBackUnspentDrip:
      'clawBackUnspentDrip' in input && input.clawBackUnspentDrip === true,
  };
  if (!input.dryRun && options.clawBackUnspentDrip && !key)
    throw new AbuseAdminError(400, 'Clawback requires an Idempotency-Key');
  const lookup = key
    ? { action_idempotencyKey: { action, idempotencyKey: key } }
    : undefined;
  if (!input.dryRun && lookup) {
    const existing = await prisma.adminAuditEvent.findUnique({ where: lookup });
    if (existing) return replay(existing);
  }
  let decision: {
    payload: AbuseAuditPayload;
    audit: AdminAuditEvent | null;
    idempotent: boolean;
    /** Grants a re-enable revoked that escaped the disable (CAN-8014). */
    escapedGrants?: { userIds: number[]; count: number };
  };
  try {
    decision = await withSerializationRetry(() =>
      prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET LOCAL statement_timeout = '15s'`;
          // A concurrent winner may have committed since the outside lookup,
          // especially before a serialization retry. Replay its decision before
          // reclassifying changed targets or enforcing expectedCount again.
          if (!input.dryRun && lookup) {
            const existing = await tx.adminAuditEvent.findUnique({
              where: lookup,
            });
            if (existing)
              return {
                payload: verifyReplay(existing, hash, actor),
                audit: existing,
                idempotent: true,
              };
          }
          const ids = input.userIds
            ? [...new Set(input.userIds)].sort((a, b) => a - b)
            : undefined;
          const externalIds = input.externalIds
            ? [...new Set(input.externalIds)].sort()
            : undefined;
          const selector = ids
            ? Prisma.sql`id IN (${Prisma.join(ids)})`
            : Prisma.sql`external_id IN (${Prisma.join((externalIds ?? []).map((id) => Prisma.sql`${id}::uuid`))})`;
          // Ordered locks serialize with all existing ledger writers. Classify after locking.
          const users = await tx.$queryRaw<TargetUser[]>(
            Prisma.sql`SELECT id, external_id AS "externalId", email, role, status, is_service_account AS "isServiceAccount" FROM users WHERE ${selector} ORDER BY id ASC FOR UPDATE`,
          );
          const byId = new Map(users.map((u) => [u.id, u]));
          const byExternalId = new Map(users.map((u) => [u.externalId, u]));
          const history = disable
            ? new Map<
                number,
                { status: 'ACTIVE' | 'PENDING'; blocked: boolean } | null
              >()
            : await provenance(
                tx,
                users.map((u) => u.id),
              );
          const outcomes: AbuseOutcome[] = (ids ?? externalIds ?? []).map(
            (requested) => {
              const user =
                typeof requested === 'number'
                  ? byId.get(requested)
                  : byExternalId.get(requested);
              const base: AbuseOutcome = {
                requested,
                outcome: 'not_found',
                revokedSessions: 0,
                revokedApiKeys: 0,
              };
              if (!user) return base;
              base.userId = user.id;
              base.externalId = user.externalId;
              base.email = user.email;
              if (user.id === actor.id) base.outcome = 'refused_self';
              else if (user.role === 'ADMIN') base.outcome = 'refused_admin';
              else if (user.isServiceAccount)
                base.outcome = 'refused_service_account';
              else if (disable && user.status === 'INACTIVE')
                base.outcome = 'already_inactive';
              else if (!disable && user.status !== 'INACTIVE')
                base.outcome = 'not_inactive';
              else if (!disable && !history.get(user.id))
                base.outcome = 'refused_provenance';
              else {
                const prior = history.get(user.id);
                if (prior?.blocked)
                  throw new AbuseAdminError(
                    409,
                    'Credit recovery must finish before enabling',
                  );
                base.outcome = 'eligible';
                base.previousStatus = user.status;
                if (prior) base.restoredStatus = prior.status;
              }
              return base;
            },
          );
          const eligible = outcomes.filter((o) => o.outcome === 'eligible');
          if (
            input.expectedCount !== undefined &&
            input.expectedCount !== eligible.length
          )
            throw new AbuseAdminError(
              409,
              'Expected eligible count does not match',
              {
                expectedCount: input.expectedCount,
                eligibleCount: eligible.length,
              },
            );
          const payload: AbuseAuditPayload = {
            version: 1,
            actor: {
              id: actor.id,
              externalId: actor.externalId,
              via: actor.via,
              isServiceAccount: actor.isServiceAccount,
            },
            requestHash: hash,
            options,
            outcomes,
          };
          if (input.dryRun) return { payload, audit: null, idempotent: false };
          let escapedGrants: { userIds: number[]; count: number } | undefined;
          const eligibleIds = eligible.flatMap((o) =>
            o.userId === undefined ? [] : [o.userId],
          );
          if (disable && eligibleIds.length) {
            await tx.user.updateMany({
              where: { id: { in: eligibleIds } },
              data: { status: 'INACTIVE' },
            });
            await revokeSharedArtifactGrantsOnAccountDeactivation(
              tx,
              eligibleIds,
            );
          }
          if (!disable) {
            for (const status of ['ACTIVE', 'PENDING'] as const) {
              const restoreIds = eligible
                .filter((o) => o.restoredStatus === status)
                .flatMap((o) => (o.userId === undefined ? [] : [o.userId]));
              if (restoreIds.length)
                await tx.user.updateMany({
                  where: { id: { in: restoreIds } },
                  data: { status },
                });
            }
            // A grant committed while the disable waited for the account's
            // lock escaped it; it must not come back with the account.
            // Revoking every active grant is right only because `eligible`
            // holds INACTIVE accounts with an abuse-disable provenance, which
            // could create no grant since that disable.
            const escaped =
              await revokeSharedArtifactGrantsOnAccountReactivation(
                tx,
                eligibleIds,
              );
            // Logged after commit (CAN-8220): a retried or rolled-back
            // attempt revoked nothing.
            if (escaped > 0)
              escapedGrants = { userIds: eligibleIds, count: escaped };
          }
          for (const outcome of eligible) {
            if (outcome.userId === undefined) continue;
            outcome.outcome = disable ? 'disabled' : 'enabled';
            if (disable && options.revokeSessions)
              outcome.revokedSessions = (
                await tx.session.deleteMany({
                  where: { userId: outcome.userId },
                })
              ).count;
            if (disable && options.revokeApiKeys)
              outcome.revokedApiKeys = (
                await tx.userApiKey.deleteMany({
                  where: { userId: outcome.userId },
                })
              ).count;
            if (disable && options.clawBackUnspentDrip)
              outcome.recovery = { state: 'pending' };
          }
          const audit = await tx.adminAuditEvent.create({
            data: {
              action,
              actorUserId: actor.id,
              actorVia: actor.via,
              reason: input.reason,
              targetUserIds: users.map((u) => u.id),
              idempotencyKey: key,
              payload: auditJson(payload),
            },
          });
          return { payload, audit, idempotent: false, escapedGrants };
        },
        { ...SERIALIZABLE, timeout: 30_000, maxWait: 5_000 },
      ),
    );
  } catch (error) {
    if (lookup && !input.dryRun && specificKeyConflict(error)) {
      const winner = await prisma.adminAuditEvent.findUnique({ where: lookup });
      if (winner) return replay(winner);
    }
    throw error;
  }
  if (decision.escapedGrants)
    loggerFor('admin:abuse').warn(
      'admin.abuse.enable revoked grants that escaped the disable',
      {
        userIds: decision.escapedGrants.userIds,
        revokedGrants: decision.escapedGrants.count,
      },
    );
  if (decision.audit && options.clawBackUnspentDrip) {
    await recoverAbuseAudit(decision.audit.id);
    const updated = await prisma.adminAuditEvent.findUniqueOrThrow({
      where: { id: decision.audit.id },
    });
    decision.payload = readAuditPayload(updated.payload);
  }
  const response = result(
    action,
    decision.payload,
    input.dryRun,
    decision.audit?.externalId ?? null,
    decision.idempotent,
  );
  log(response, decision.payload);
  return response;
  async function replay(event: AdminAuditEvent): Promise<AbuseMutationResult> {
    const original = verifyReplay(event, hash, actor);
    if (original.options.clawBackUnspentDrip) await recoverAbuseAudit(event.id);
    const updated = await prisma.adminAuditEvent.findUniqueOrThrow({
      where: { id: event.id },
    });
    const payload = readAuditPayload(updated.payload);
    const response = result(action, payload, false, updated.externalId, true);
    log(response, payload);
    return response;
  }
}
function log(response: AbuseMutationResult, payload: AbuseAuditPayload): void {
  loggerFor('admin:abuse').info('admin.abuse.action', {
    actorId: payload.actor.id,
    via: payload.actor.via,
    auditId: response.auditId,
    action: response.action,
    dryRun: response.dryRun,
    idempotent: response.idempotent,
    counts: response.summary,
    options: payload.options,
    recovery: response.recovery,
  });
}
export function disableAbuseUsers(
  input: AbuseMutationInput,
  actor: AdminPrincipal,
  key?: string,
): Promise<AbuseMutationResult> {
  return mutate('abuse.users.disable', input, actor, key);
}
export function enableAbuseUsers(
  input: AbuseMutationInput,
  actor: AdminPrincipal,
  key?: string,
): Promise<AbuseMutationResult> {
  return mutate('abuse.users.enable', input, actor, key);
}
