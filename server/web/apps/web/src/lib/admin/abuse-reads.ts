import { Prisma, type User } from '../../../generated/client';
import { normalizeIpLiteral } from '@/lib/client-ip';
import { prisma } from '@/lib/prisma';
import { AbuseAdminError } from './abuse-errors';
import type { AbuseUsersQuery, AbuseDomainsQuery } from './abuse-schemas';

export const ABUSE_CANDIDATE_CAP = 5_000;
export const ABUSE_OBSERVATION_CAP = 100_000;
type Candidate = Pick<
  User,
  | 'id'
  | 'externalId'
  | 'email'
  | 'name'
  | 'status'
  | 'role'
  | 'isServiceAccount'
  | 'createdAt'
>;
export interface AbuseUserRow extends Candidate {
  dripCredits: string;
  usageCredits: string;
  balanceCredits: string;
  distinctIpCount: number;
  ips: string[];
  largestIpClusterSize: number;
}
export interface AbuseUsersResult {
  users: AbuseUserRow[];
  nextCursor: number | null;
  candidateCount: number;
}
interface Observation {
  userId: number;
  ip: string | null;
}
interface CreditAggregate {
  userId: number;
  drip: Prisma.Decimal | null;
  usage: Prisma.Decimal | null;
  balance: Prisma.Decimal | null;
}

async function snapshot<T>(
  read: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '10s'`;
      return read(tx);
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: 15_000,
      maxWait: 5_000,
    },
  );
}

export function clusterAbuseCandidates(
  candidates: Candidate[],
  observations: Observation[],
  query: AbuseUsersQuery,
): {
  users: Array<
    Candidate & {
      distinctIpCount: number;
      ips: string[];
      largestIpClusterSize: number;
    }
  >;
  nextCursor: number | null;
} {
  if (observations.length > ABUSE_OBSERVATION_CAP)
    throw new AbuseAdminError(400, 'Too many IP observations; narrow filters');
  const byUser = new Map<number, Set<string>>();
  const byIp = new Map<string, Set<number>>();
  for (const { userId, ip } of observations) {
    if (!ip?.trim()) continue;
    const ips = byUser.get(userId) ?? new Set<string>();
    ips.add(ip);
    byUser.set(userId, ips);
    const ids = byIp.get(ip) ?? new Set<number>();
    ids.add(userId);
    byIp.set(ip, ids);
  }
  const eligible = candidates
    .map((user) => {
      const ips = [...(byUser.get(user.id) ?? [])].sort();
      const largestIpClusterSize = ips.reduce(
        (largest, ip) => Math.max(largest, byIp.get(ip)?.size ?? 0),
        0,
      );
      return {
        ...user,
        distinctIpCount: ips.length,
        ips: ips.slice(0, 20),
        largestIpClusterSize,
      };
    })
    .filter(
      (user) =>
        (!query.minIpClusterSize ||
          user.largestIpClusterSize >= query.minIpClusterSize + 1) &&
        (!query.cursor || user.id < query.cursor),
    );
  const users = eligible.slice(0, query.limit);
  return {
    users,
    nextCursor:
      eligible.length > query.limit ? (users.at(-1)?.id ?? null) : null,
  };
}

/**
 * The typed IP plus its stored spelling. Audit IPs come from the trusted
 * resolver, which writes IPv6 expanded and unwraps mapped IPv4, while older
 * rows keep whatever was sent; matching both finds either. Never empty.
 */
function abuseIpCandidates(ip: string): string[] {
  const normalized = normalizeIpLiteral(ip);
  return normalized && normalized !== ip ? [ip, normalized] : [ip];
}

export async function listAbuseUsers(
  query: AbuseUsersQuery,
): Promise<AbuseUsersResult> {
  return snapshot(async (tx) => {
    const filters: Prisma.Sql[] = [Prisma.sql`TRUE`];
    if (query.emailDomain?.length)
      filters.push(
        Prisma.sql`lower(split_part(u.email, '@', 2)) IN (${Prisma.join(query.emailDomain)})`,
      );
    if (query.createdAfter)
      filters.push(Prisma.sql`u.created_at >= ${query.createdAfter}`);
    if (query.createdBefore)
      filters.push(Prisma.sql`u.created_at < ${query.createdBefore}`);
    if (query.status)
      filters.push(Prisma.sql`u.status::text = ${query.status}`);
    if (query.dripSince)
      filters.push(
        Prisma.sql`EXISTS (SELECT 1 FROM ai_credit_ledger_entries l WHERE l.user_id = u.id AND l.transaction_type = 'DAILY_DRIP' AND l.created_at >= ${query.dripSince})`,
      );
    if (query.ip) {
      const ips = Prisma.join(abuseIpCandidates(query.ip));
      filters.push(
        Prisma.sql`(EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = u.id AND s.ip_address IN (${ips})) OR EXISTS (SELECT 1 FROM user_api_keys k WHERE k.user_id = u.id AND k.created_ip IN (${ips})))`,
      );
    }
    const candidates = await tx.$queryRaw<Candidate[]>(Prisma.sql`
      SELECT u.id, u.external_id AS "externalId", u.email, u.name, u.status, u.role,
        u.is_service_account AS "isServiceAccount", u.created_at AS "createdAt"
      FROM users u WHERE ${Prisma.join(filters, ' AND ')} ORDER BY u.id DESC LIMIT ${ABUSE_CANDIDATE_CAP + 1}`);
    if (candidates.length > ABUSE_CANDIDATE_CAP)
      throw new AbuseAdminError(
        400,
        'Too many candidate users; narrow filters',
      );
    if (!candidates.length)
      return { users: [], nextCursor: null, candidateCount: 0 };
    const ids = candidates.map((user) => user.id);
    const observations = await tx.$queryRaw<Observation[]>(Prisma.sql`
      SELECT user_id AS "userId", ip FROM (
        SELECT user_id, ip_address AS ip FROM sessions WHERE user_id IN (${Prisma.join(ids)}) AND ip_address IS NOT NULL AND btrim(ip_address) <> ''
        UNION ALL
        SELECT user_id, created_ip AS ip FROM user_api_keys WHERE user_id IN (${Prisma.join(ids)}) AND created_ip IS NOT NULL AND btrim(created_ip) <> ''
      ) observations LIMIT ${ABUSE_OBSERVATION_CAP + 1}`);
    const page = clusterAbuseCandidates(candidates, observations, query);
    if (!page.users.length)
      return { users: [], nextCursor: null, candidateCount: candidates.length };
    const pageIds = page.users.map((user) => user.id);
    const totals = await tx.$queryRaw<CreditAggregate[]>(Prisma.sql`
      SELECT user_id AS "userId", SUM(amount_credits) AS balance,
        SUM(amount_credits) FILTER (WHERE transaction_type = 'DAILY_DRIP') AS drip,
        SUM(amount_credits) FILTER (WHERE transaction_type = 'USAGE') AS usage
      FROM ai_credit_ledger_entries WHERE user_id IN (${Prisma.join(pageIds)}) GROUP BY user_id`);
    const sums = new Map(totals.map((total) => [total.userId, total]));
    return {
      candidateCount: candidates.length,
      nextCursor: page.nextCursor,
      users: page.users.map((user) => ({
        ...user,
        dripCredits: new Prisma.Decimal(
          sums.get(user.id)?.drip ?? 0,
        ).toString(),
        usageCredits: new Prisma.Decimal(
          sums.get(user.id)?.usage ?? 0,
        ).toString(),
        balanceCredits: new Prisma.Decimal(
          sums.get(user.id)?.balance ?? 0,
        ).toString(),
      })),
    };
  });
}
export interface AbuseDomainRow {
  domain: string;
  totalAccounts: number;
  accountsCreatedInWindow: number;
  inactiveAccounts: number;
  dripRecipients: number;
  dripCredits: string;
  shareOfAllDripCredits: string;
}
export interface AbuseDomainsResult {
  since: Date;
  until: Date;
  totalDripCredits: string;
  domains: AbuseDomainRow[];
}
export async function listAbuseDomains(
  query: AbuseDomainsQuery,
): Promise<AbuseDomainsResult> {
  return snapshot(async (tx) => {
    const bounds = Prisma.sql`transaction_type = 'DAILY_DRIP' AND created_at >= ${query.since} AND created_at < ${query.until}`;
    const total = await tx.$queryRaw<Array<{ credits: Prisma.Decimal | null }>>(
      Prisma.sql`SELECT SUM(amount_credits) AS credits FROM ai_credit_ledger_entries WHERE ${bounds}`,
    );
    const denominator = new Prisma.Decimal(total[0]?.credits ?? 0);
    const rows = await tx.$queryRaw<
      Array<{
        domain: string;
        totalAccounts: bigint;
        accountsCreatedInWindow: bigint;
        inactiveAccounts: bigint;
        dripRecipients: bigint;
        credits: Prisma.Decimal;
      }>
    >(Prisma.sql`
      WITH drip AS (
        SELECT lower(split_part(u.email, '@', 2)) AS domain, COUNT(DISTINCT l.user_id) AS recipients, SUM(l.amount_credits) AS credits
        FROM ai_credit_ledger_entries l JOIN users u ON u.id = l.user_id
        WHERE l.transaction_type = 'DAILY_DRIP' AND l.created_at >= ${query.since} AND l.created_at < ${query.until}
        GROUP BY lower(split_part(u.email, '@', 2))
      ), accounts AS (
        SELECT lower(split_part(u.email, '@', 2)) AS domain, COUNT(*) AS total,
          COUNT(*) FILTER (WHERE u.created_at >= ${query.since} AND u.created_at < ${query.until}) AS created,
          COUNT(*) FILTER (WHERE u.status = 'INACTIVE') AS inactive
        FROM users u JOIN drip d ON lower(split_part(u.email, '@', 2)) = d.domain GROUP BY lower(split_part(u.email, '@', 2))
      ) SELECT d.domain, a.total AS "totalAccounts", a.created AS "accountsCreatedInWindow", a.inactive AS "inactiveAccounts", d.recipients AS "dripRecipients", d.credits
      FROM drip d JOIN accounts a ON a.domain = d.domain WHERE a.total >= ${query.minAccounts ?? 1}
      ORDER BY d.credits DESC, d.domain ASC LIMIT ${query.limit}`);
    return {
      since: query.since,
      until: query.until,
      totalDripCredits: denominator.toString(),
      domains: rows.map((row) => ({
        domain: row.domain,
        totalAccounts: Number(row.totalAccounts),
        accountsCreatedInWindow: Number(row.accountsCreatedInWindow),
        inactiveAccounts: Number(row.inactiveAccounts),
        dripRecipients: Number(row.dripRecipients),
        dripCredits: row.credits.toString(),
        shareOfAllDripCredits: denominator.isZero()
          ? '0'
          : new Prisma.Decimal(row.credits).div(denominator).toString(),
      })),
    };
  });
}
