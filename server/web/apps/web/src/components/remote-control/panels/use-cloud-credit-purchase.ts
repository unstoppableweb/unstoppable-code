'use client';
import { useCallback, useEffect, useState } from 'react';
import type { CreditsNoticeOwner } from '@canopy/ui-app/credits';
import {
  ownSourcesCanFundOf,
  readSendFunding,
  type SendFundingRead,
} from '@/lib/cloud-client/send-funding';

export interface CloudCreditPurchase {
  readonly canPurchase: boolean;
  readonly owner: CreditsNoticeOwner;
  readonly funded: boolean | null;
  readonly ownSourcesCanFund: boolean;
  readonly refresh: () => void;
}

const NO_READ_TIMEOUT_MS = 2_147_483_647;

function cloudCreditPurchaseOf(
  read: SendFundingRead,
): Omit<CloudCreditPurchase, 'refresh'> {
  return {
    canPurchase: read.canPurchase,
    funded: read.funded,
    ownSourcesCanFund: ownSourcesCanFundOf(read),
    owner:
      read.organizationId !== undefined
        ? {
            kind: 'organization',
            organizationId: read.organizationId,
            canFund: read.canPurchase,
            creditPool: true,
          }
        : { kind: 'personal' },
  };
}

const UNKNOWN: Omit<CloudCreditPurchase, 'refresh'> = {
  canPurchase: false,
  owner: { kind: 'unknown' },
  funded: null,
  ownSourcesCanFund: false,
};

export function useCloudCreditPurchase(
  needed: boolean,
  workspaceLocalId?: string,
): CloudCreditPurchase {
  const [purchase, setPurchase] =
    useState<Omit<CloudCreditPurchase, 'refresh'>>(UNKNOWN);
  const [readCount, setReadCount] = useState(0);
  const refresh = useCallback((): void => {
    setReadCount((count) => count + 1);
  }, []);
  useEffect(() => {
    if (!needed) return undefined;
    const controller = new AbortController();
    void (async (): Promise<void> => {
      const read = await readSendFunding(workspaceLocalId, {
        timeoutMs: NO_READ_TIMEOUT_MS,
        signal: controller.signal,
      });
      if (read !== null && !controller.signal.aborted)
        setPurchase(cloudCreditPurchaseOf(read));
    })();
    return () => {
      controller.abort();
    };
  }, [needed, workspaceLocalId, readCount]);
  return { ...purchase, refresh };
}
