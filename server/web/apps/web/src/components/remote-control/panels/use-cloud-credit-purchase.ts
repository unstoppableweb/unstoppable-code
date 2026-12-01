'use client';
import { useCallback, useEffect, useState } from 'react';
import type { CreditsNoticeOwner } from '@canopy/ui-app/credits';
import {
  ownSourcesCanFundOf,
  readSendFunding,
  type SendFundingRead,
} from '@/lib/cloud-client/send-funding';

/** Who pays for a cloud workspace's work, and whether this user may buy. */
export interface CloudCreditPurchase {
  /** The billing flag, and for an organization, whether this user funds it. */
  readonly canPurchase: boolean;
  /** `unknown` until the read answers, and when it fails. */
  readonly owner: CreditsNoticeOwner;
  /** Whether the owner can pay for the work now; `null` until a read answers. */
  readonly funded: boolean | null;
  /** A key or gateway can pay for this work (CAN-7502); false until read. */
  readonly ownSourcesCanFund: boolean;
  /**
   * Read again, for example after a checkout completes or closes. The last
   * answer stays until the new one lands; a failed read keeps it.
   */
  readonly refresh: () => void;
}

/**
 * This reader never had a timeout of its own: a hung read leaves the
 * purchase unknown until it answers. `readSendFunding` always bounds its
 * request, so it gets the largest delay a browser timer holds.
 */
const NO_READ_TIMEOUT_MS = 2_147_483_647;

/**
 * The paying owner from the recovery read. An organization's workspace runs
 * on its pool (CAN-3463), so a member who can't buy asks its admin.
 */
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

/**
 * Whether the user may buy credits, and for which wallet: the billing flag
 * and owner the chat's credit recovery notice reads, through the one send
 * funding read (`readSendFunding`, `/cloud/credits/recovery`). Asked only
 * while `needed` (the work is out of credits), and again on `refresh`. It
 * stays unknown, offering no purchase, until known and when the request
 * fails, so a user without billing is never offered one.
 *
 * `workspaceLocalId` scopes the read to that workspace's owner (CAN-3463): only
 * the owning org's pool can fund its sandbox, never another org's.
 */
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
      // Unknown billing offers no purchase; the host's own retry stays.
      if (read !== null && !controller.signal.aborted)
        setPurchase(cloudCreditPurchaseOf(read));
    })();
    return () => {
      controller.abort();
    };
  }, [needed, workspaceLocalId, readCount]);
  return { ...purchase, refresh };
}
