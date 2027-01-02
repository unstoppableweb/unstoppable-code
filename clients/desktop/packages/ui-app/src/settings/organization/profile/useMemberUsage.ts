'use client';

import { useCallback, useEffect, useState } from 'react';
import type { TeamUsageResponse } from '@canopy/protocol/telemetry';
import { useSettingsClient } from '../../host';
import { fetchTeamUsage } from '../team-api';
import { USAGE_KNOWN_LOAD_ERRORS } from '../statistics/usage-error-copy';
import { useSettingsLoadFailure } from '../../errors';
import { MEMBER_PROFILE_ERROR_SCOPE } from './use-member-paged-resource';
import type { SettingsFailure } from '../../errors';
import {
  DEFAULT_USAGE_RANGE_MS,
  USAGE_RANGE_OPTIONS,
} from './UsageRangeSelect';

export {
  DEFAULT_USAGE_RANGE_MS,
  USAGE_RANGE_OPTIONS,
  type UsageRangeOption,
} from './UsageRangeSelect';

export interface MemberUsageState {
  usage: TeamUsageResponse | null;
  loading: boolean;
  error: SettingsFailure | null;
  rangeMs: number;
  setRangeMs: (ms: number) => void;
  retry: () => void;
}

export function useMemberUsage(
  orgId: string,
  userId: string,
  enabled: boolean,
): MemberUsageState {
  const client = useSettingsClient();
  const loadErrorCopy = useSettingsLoadFailure(MEMBER_PROFILE_ERROR_SCOPE);
  const [reloadToken, setReloadToken] = useState(0);
  const [rangeMs, setRangeMs] = useState<number>(DEFAULT_USAGE_RANGE_MS);
  const [usage, setUsage] = useState<TeamUsageResponse | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<SettingsFailure | null>(null);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    let ignore = false;
    const option =
      USAGE_RANGE_OPTIONS.find((opt) => opt.ms === rangeMs) ??
      USAGE_RANGE_OPTIONS[1];
    const endIso = new Date().toISOString();
    const startIso = new Date(Date.now() - rangeMs).toISOString();
    void (async (): Promise<void> => {
      setLoading(true);
      setError(null);
      try {
        const result = await fetchTeamUsage(client, orgId, {
          scope: 'organization',
          granularity: option.granularity,
          startIso,
          endIso,
          userId,
        });
        if (!ignore) {
          setUsage(result);
        }
      } catch (err: unknown) {
        if (!ignore) {
          setError(loadErrorCopy(err, USAGE_KNOWN_LOAD_ERRORS));
          setUsage(null);
        }
      } finally {
        if (!ignore) {
          setLoading(false);
        }
      }
    })();
    return (): void => {
      ignore = true;
    };
  }, [client, orgId, userId, rangeMs, enabled, loadErrorCopy, reloadToken]);

  const retry = useCallback((): void => {
    setReloadToken((token) => token + 1);
  }, []);

  return { usage, loading, error, rangeMs, setRangeMs, retry };
}
