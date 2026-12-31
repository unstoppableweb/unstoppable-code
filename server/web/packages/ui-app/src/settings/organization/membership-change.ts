'use client';

import { useCallback, useMemo } from 'react';
import { useSettingsHost, useSettingsRouter } from '../host';

export function useMembershipChangeFollowUp(): (
  destination?: string,
  options?: { readonly replace?: boolean },
) => void {
  const router = useSettingsRouter();
  const host = useSettingsHost();
  const logger = useMemo(() => host.logger('organization:membership'), [host]);
  return useCallback(
    (destination?: string, options?: { readonly replace?: boolean }): void => {
      if (destination !== undefined) {
        if (options?.replace) router.replace(destination);
        else router.push(destination);
      }
      try {
        router.refresh();
      } catch {
        logger.warn(
          'Refreshing organizations after a membership change failed',
        );
      }
    },
    [logger, router],
  );
}
