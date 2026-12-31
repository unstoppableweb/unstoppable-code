'use client';

import { useEffect, useState } from 'react';
import { useSettingsClient } from '../../host';

export type TranscriptExportsStatus =
  | { readonly status: 'loading' }
  | { readonly status: 'error' }
  | {
      readonly status: 'ready';
      readonly activeExport: boolean;
      readonly storageAvailable: boolean;
    };

export function useTranscriptExportsStatus(
  organizationId: string,
): TranscriptExportsStatus {
  const client = useSettingsClient();
  const [state, setState] = useState<TranscriptExportsStatus>({
    status: 'loading',
  });
  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    client
      .read('organization.transcripts.exports', { organizationId, limit: 1 })
      .then(
        (result) => {
          if (cancelled) return;
          setState({
            status: 'ready',
            activeExport: result.activeExport !== null,
            storageAvailable: result.storageAvailable,
          });
        },
        () => {
          if (!cancelled) setState({ status: 'error' });
        },
      );
    return (): void => {
      cancelled = true;
    };
  }, [client, organizationId]);
  return state;
}
