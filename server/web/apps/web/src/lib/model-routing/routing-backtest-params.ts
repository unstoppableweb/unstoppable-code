import { TeamServiceError } from '@/lib/teams/team-service';
import type { BacktestRangeParams } from './routing-backtest-service';

const DEFAULT_RANGE_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Parse the lookup query string. Mirrors the Statistics usage params (`start`,
 * `end`, `scope`, `teamId`, `userId`) so the card reads the dashboard's range
 * and filter unchanged.
 */
export function parseRoutingBacktestLookupParams(
  searchParams: URLSearchParams,
  now: Date = new Date(),
): BacktestRangeParams {
  const scope = searchParams.get('scope') ?? 'organization';
  if (scope !== 'organization' && scope !== 'team') {
    throw new TeamServiceError(400, 'Invalid scope');
  }
  const teamId = searchParams.get('teamId') ?? undefined;
  if (scope === 'team' && !teamId) {
    throw new TeamServiceError(400, 'teamId is required for team scope');
  }
  const userId = searchParams.get('userId') ?? undefined;
  return {
    startIso:
      searchParams.get('start') ??
      new Date(now.getTime() - DEFAULT_RANGE_DAYS * MS_PER_DAY).toISOString(),
    endIso: searchParams.get('end') ?? now.toISOString(),
    scope,
    ...(teamId === undefined ? {} : { teamId }),
    ...(userId === undefined ? {} : { userId }),
  };
}
