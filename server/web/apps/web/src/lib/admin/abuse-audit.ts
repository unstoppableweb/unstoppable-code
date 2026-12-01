import { z } from 'zod';
import { Prisma } from '../../../generated/client';

const recoverySchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('pending') }),
  z.strictObject({
    state: z.literal('retryable'),
    code: z.enum(['write_conflict', 'recovery_failed']),
  }),
  z.strictObject({
    state: z.literal('nothing_to_claw_back'),
    credits: z.literal('0'),
  }),
  z.strictObject({
    state: z.literal('applied'),
    credits: z
      .string()
      .regex(/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/)
      .refine((value) => new Prisma.Decimal(value).gt(0)),
    ledgerId: z.uuid(),
  }),
]);
const outcomeSchema = z.strictObject({
  requested: z.union([z.number().int(), z.string()]),
  userId: z.number().int().optional(),
  externalId: z.string().optional(),
  email: z.string().optional(),
  outcome: z.enum([
    'disabled',
    'enabled',
    'eligible',
    'not_found',
    'refused_admin',
    'refused_service_account',
    'refused_self',
    'already_inactive',
    'not_inactive',
    'refused_provenance',
  ]),
  previousStatus: z.enum(['ACTIVE', 'PENDING', 'INACTIVE']).optional(),
  restoredStatus: z.enum(['ACTIVE', 'PENDING']).optional(),
  revokedSessions: z.number().int().default(0),
  revokedApiKeys: z.number().int().default(0),
  recovery: recoverySchema.optional(),
});
export const auditPayloadSchema = z.strictObject({
  version: z.literal(1),
  actor: z.strictObject({
    id: z.number().int(),
    externalId: z.string(),
    via: z.enum(['csk', 'session']),
    isServiceAccount: z.boolean(),
  }),
  requestHash: z.string(),
  options: z.strictObject({
    revokeSessions: z.boolean(),
    revokeApiKeys: z.boolean(),
    clawBackUnspentDrip: z.boolean(),
  }),
  outcomes: z.array(outcomeSchema),
});
export type AbuseOutcome = z.output<typeof outcomeSchema>;
export type AbuseAuditPayload = z.output<typeof auditPayloadSchema>;
export function readAuditPayload(value: unknown): AbuseAuditPayload {
  const parsed = auditPayloadSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid persisted abuse audit');
  return parsed.data;
}
export function auditJson(payload: AbuseAuditPayload): Prisma.InputJsonValue {
  return readAuditPayload(payload);
}
export function recoverySummary(outcomes: AbuseOutcome[]): {
  state: 'not_requested' | 'pending' | 'partial' | 'complete';
  pending: number;
  applied: number;
  nothingToClawBack: number;
  retryable: number;
} {
  const states = outcomes.flatMap((outcome) =>
    outcome.recovery ? [outcome.recovery.state] : [],
  );
  const pending = states.filter((s) => s === 'pending').length;
  const retryable = states.filter((s) => s === 'retryable').length;
  const applied = states.filter((s) => s === 'applied').length;
  const nothingToClawBack = states.filter(
    (s) => s === 'nothing_to_claw_back',
  ).length;
  return {
    state: !states.length
      ? 'not_requested'
      : pending + retryable
        ? applied + nothingToClawBack
          ? 'partial'
          : 'pending'
        : 'complete',
    pending,
    retryable,
    applied,
    nothingToClawBack,
  };
}
