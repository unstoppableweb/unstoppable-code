import { createHash } from 'node:crypto';
import { z } from 'zod';
import { startOfPtDay } from '@/lib/billing/pt-day';
import { AbuseAdminError } from './abuse-errors';

const DAY = 86_400_000;
const id = z.number().int().min(1).max(2_147_483_647);
const queryInt = z.string().regex(/^\d+$/).transform(Number).pipe(id);
const datetime = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value));
const domain = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
  );

const usersSchema = z.strictObject({
  emailDomain: z.array(domain).max(50).optional(),
  createdAfter: datetime.optional(),
  createdBefore: datetime.optional(),
  dripSince: datetime.optional(),
  status: z.enum(['ACTIVE', 'PENDING', 'INACTIVE']).optional(),
  ip: z.string().trim().min(1).max(128).optional(),
  minIpClusterSize: queryInt.optional(),
  cursor: queryInt.optional(),
  limit: queryInt.pipe(z.number().max(200)).default(50),
});
const domainsSchema = z.strictObject({
  since: datetime.optional(),
  until: datetime.optional(),
  minAccounts: queryInt.optional(),
  limit: queryInt.pipe(z.number().max(500)).default(50),
});

function queryObject(
  params: URLSearchParams,
  repeatedDomain: boolean,
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    if (key === 'emailDomain' && repeatedDomain) result[key] = values;
    else {
      if (values.length !== 1)
        throw new AbuseAdminError(400, `Repeated query parameter: ${key}`);
      result[key] = values[0];
    }
  }
  return result;
}
export type AbuseUsersQuery = z.output<typeof usersSchema>;
export function parseAbuseUsersQuery(
  params: URLSearchParams,
  now: Date,
): AbuseUsersQuery {
  const parsed = usersSchema.parse(queryObject(params, true));
  if (parsed.emailDomain)
    parsed.emailDomain = [...new Set(parsed.emailDomain)].sort();
  if (
    !parsed.emailDomain?.length &&
    !parsed.createdAfter &&
    !parsed.dripSince &&
    !parsed.ip
  )
    parsed.createdAfter = new Date(now.getTime() - 30 * DAY);
  if (
    parsed.createdAfter &&
    parsed.createdBefore &&
    parsed.createdAfter > parsed.createdBefore
  )
    throw new AbuseAdminError(400, 'Inverted creation window');
  return parsed;
}
export type AbuseDomainsQuery = z.output<typeof domainsSchema> & {
  since: Date;
  until: Date;
};
export function parseAbuseDomainsQuery(
  params: URLSearchParams,
  now: Date,
): AbuseDomainsQuery {
  const parsed = domainsSchema.parse(queryObject(params, false));
  const since = parsed.since ?? startOfPtDay(now);
  const until = parsed.until ?? now;
  if (
    since.getTime() < now.getTime() - 90 * DAY ||
    since > until ||
    until > now
  )
    throw new AbuseAdminError(400, 'Window must be within the last 90 days');
  return { ...parsed, since, until };
}
const targets = {
  userIds: z.array(id).min(1).max(500).optional(),
  externalIds: z
    .array(z.uuid().transform((value) => value.toLowerCase()))
    .min(1)
    .max(500)
    .optional(),
  reason: z.string().trim().min(1).max(500),
  dryRun: z.boolean().default(true),
  expectedCount: z.number().int().min(0).max(2_147_483_647).optional(),
};
function oneTarget(input: {
  userIds?: number[];
  externalIds?: string[];
}): boolean {
  return (input.userIds !== undefined) !== (input.externalIds !== undefined);
}
export const abuseEnableSchema = z
  .strictObject(targets)
  .refine(oneTarget, 'Specify exactly one target list');
export const abuseDisableSchema = z
  .strictObject({
    ...targets,
    revokeSessions: z.boolean().default(false),
    revokeApiKeys: z.boolean().default(false),
    clawBackUnspentDrip: z.boolean().default(false),
  })
  .refine(oneTarget, 'Specify exactly one target list');
export type AbuseEnableInput = z.output<typeof abuseEnableSchema>;
export type AbuseDisableInput = z.output<typeof abuseDisableSchema>;
export type AbuseMutationInput = AbuseEnableInput | AbuseDisableInput;

export function normalizeAbuseKey(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const key = raw.trim();
  if (
    !key ||
    key.length > 128 ||
    !/^[\x21-\x7e]+$/.test(key) ||
    key.includes(',')
  )
    throw new AbuseAdminError(400, 'Invalid Idempotency-Key');
  return key;
}
export function canonicalAbuseHash(input: AbuseMutationInput): string {
  const request = Object.fromEntries(
    Object.entries(input).filter(([key]) => key !== 'dryRun'),
  );
  const canonical = {
    ...request,
    ...(input.userIds
      ? { userIds: [...new Set(input.userIds)].sort((a, b) => a - b) }
      : {}),
    ...(input.externalIds
      ? { externalIds: [...new Set(input.externalIds)].sort() }
      : {}),
  };
  // Field order is independent of the caller's JSON key order.
  return createHash('sha256')
    .update(
      JSON.stringify(
        Object.fromEntries(
          Object.entries(canonical).sort(([a], [b]) => a.localeCompare(b)),
        ),
      ),
    )
    .digest('hex');
}
