import {
  UNKNOWN_USER_KEY,
  UNKNOWN_USER_LABEL,
} from '@canopy/protocol/settings/digest-report';
import { memberProfileHref } from '../organization/profile-links';

export interface DigestHeadlineMetric {
  key: string;
  label: string;
  value: number | null;
  previousValue: number | null;
}

export interface DigestContributorMetric {
  key: string;
  name: string;
  turns: number;
  costUsd: number;
  impactScore: number | null;
  href: string | null;
}

export interface DigestContributorList {
  rows: DigestContributorMetric[];
  remainderCount: number;
}

export const TEAM_LIST_LIMIT = 10;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? { ...value }
    : null;
}

function readCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readLength(value: unknown): number | null {
  return Array.isArray(value) ? value.length : null;
}

type HeadlineMetricKey =
  | 'merged'
  | 'worktrees'
  | 'plans'
  | 'cost'
  | 'turns'
  | 'contributors';

const USER_PRIMARY_KEYS: readonly HeadlineMetricKey[] = [
  'merged',
  'worktrees',
  'plans',
  'cost',
];

const ORGANIZATION_PRIMARY_KEYS: readonly HeadlineMetricKey[] = [
  'merged',
  'worktrees',
  'contributors',
  'cost',
];

const USER_FALLBACK_KEYS: readonly HeadlineMetricKey[] = ['turns'];
const ORGANIZATION_FALLBACK_KEYS: readonly HeadlineMetricKey[] = [
  'plans',
  'turns',
];

function buildHeadlineCandidates(
  metrics: unknown,
): Record<HeadlineMetricKey, DigestHeadlineMetric> {
  const root = asRecord(metrics);
  const turnTotals = asRecord(root?.turnTotals);
  const previous = asRecord(root?.previousPeriod);

  return {
    merged: {
      key: 'merged',
      label: 'PRs merged',
      value:
        readCount(root?.mergedPullRequestCount) ??
        readLength(root?.mergedPullRequests),
      previousValue: readCount(previous?.mergedPullRequestCount),
    },
    worktrees: {
      key: 'worktrees',
      label: 'Worktrees',
      value: readCount(root?.worktreeCount),
      previousValue: readCount(previous?.worktreeCount),
    },
    plans: {
      key: 'plans',
      label: 'Plans',
      value: readCount(root?.planCount),
      previousValue: readCount(previous?.planCount),
    },
    cost: {
      key: 'cost',
      label: 'Spend',
      value: readCount(turnTotals?.totalCostUsd),
      previousValue: readCount(previous?.totalCostUsd),
    },
    turns: {
      key: 'turns',
      label: 'Turns',
      value: readCount(turnTotals?.turnCount),
      previousValue: readCount(previous?.turnCount),
    },
    contributors: {
      key: 'contributors',
      label: 'Contributors',
      value: readLength(root?.contributors),
      previousValue: readCount(previous?.contributorCount),
    },
  };
}

export function readHeadlineMetrics(
  metrics: unknown,
  subjectType: string,
): DigestHeadlineMetric[] {
  const candidates = buildHeadlineCandidates(metrics);
  const isOrganization = subjectType === 'ORGANIZATION';
  const primaryKeys = isOrganization
    ? ORGANIZATION_PRIMARY_KEYS
    : USER_PRIMARY_KEYS;
  const fallbackKeys: HeadlineMetricKey[] = [
    ...(isOrganization ? ORGANIZATION_FALLBACK_KEYS : USER_FALLBACK_KEYS),
  ];

  const resolved: DigestHeadlineMetric[] = [];
  for (const key of primaryKeys) {
    const primary = candidates[key];
    if (primary.value !== null) {
      resolved.push(primary);
      continue;
    }
    let substitute: DigestHeadlineMetric | null = null;
    while (substitute === null) {
      const fallbackKey = fallbackKeys.shift();
      if (fallbackKey === undefined) break;
      const candidate = candidates[fallbackKey];
      if (candidate.value !== null) substitute = candidate;
    }
    if (substitute !== null) resolved.push(substitute);
  }
  return resolved;
}

export function readContributorMetrics(
  metrics: unknown,
  options?: { orgId?: string | null },
): DigestContributorList {
  const contributors = asRecord(metrics)?.contributors;
  if (!Array.isArray(contributors)) return { rows: [], remainderCount: 0 };
  const orgId = options?.orgId ?? null;

  let parsedCount = 0;
  const ranked: DigestContributorMetric[] = [];

  contributors.forEach((value, index) => {
    const contributor = asRecord(value);
    const turns = readCount(contributor?.turnCount);
    const costUsd = readCount(contributor?.totalCostUsd);
    if (turns === null || costUsd === null) return;
    parsedCount += 1;
    const externalId =
      typeof contributor?.userExternalId === 'string' &&
      contributor.userExternalId
        ? contributor.userExternalId
        : null;
    if (
      externalId === UNKNOWN_USER_KEY ||
      (externalId === null && contributor?.userName === UNKNOWN_USER_LABEL)
    )
      return;
    ranked.push({
      key: externalId ?? `contributor-${String(index)}`,
      name:
        typeof contributor?.userName === 'string' && contributor.userName
          ? contributor.userName
          : UNKNOWN_USER_LABEL,
      turns,
      costUsd,
      impactScore: readCount(contributor?.impactScore),
      href:
        orgId === null || externalId === null
          ? null
          : memberProfileHref(orgId, externalId),
    });
  });

  ranked.sort((a, b) => (b.impactScore ?? -1) - (a.impactScore ?? -1));
  const rows = ranked.slice(0, TEAM_LIST_LIMIT);

  return { rows, remainderCount: parsedCount - rows.length };
}
