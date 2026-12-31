'use client';

import { useEffect, useRef, useState } from 'react';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  SettingsEvent,
  SettingsSubscriptionState,
} from '@canopy/protocol/settings';

export interface UseSettingsCreditPoolSubscriptionParams {
  readonly client: AccountOrganizationSettingsClient | null;
  readonly organizationId?: string;
  readonly enabled?: boolean;
  readonly onSignal: () => void;
  readonly onReconnect?: () => void;
}

export function useSettingsCreditPoolSubscription(
  params: UseSettingsCreditPoolSubscriptionParams,
): SettingsSubscriptionState {
  const {
    client,
    organizationId,
    enabled = true,
    onSignal,
    onReconnect,
  } = params;
  const [state, setState] = useState<SettingsSubscriptionState>('connecting');
  const onSignalRef = useRef(onSignal);
  const onReconnectRef = useRef(onReconnect);
  useEffect(() => {
    onSignalRef.current = onSignal;
    onReconnectRef.current = onReconnect;
  }, [onSignal, onReconnect]);

  useEffect(() => {
    if (!enabled || client === null) {
      setState('disabled');
      return;
    }
    let active = true;
    setState('connecting');
    const listener = (event: SettingsEvent): void => {
      if (!active || event.organizationId !== organizationId) return;
      switch (event.type) {
        case 'credit.pool':
          onSignalRef.current();
          return;
        case 'reconnected':
          onReconnectRef.current?.();
          return;
        case 'state':
          setState(event.state);
          if (event.state === 'disabled' && event.error !== undefined)
            active = false;
          return;
        case 'feed.item':
          return;
      }
    };
    const unsubscribe = client.subscribe(
      {
        kind: 'credit-pool',
        ...(organizationId === undefined ? {} : { organizationId }),
      },
      listener,
    );
    return (): void => {
      active = false;
      unsubscribe();
    };
  }, [client, organizationId, enabled]);

  return state;
}
