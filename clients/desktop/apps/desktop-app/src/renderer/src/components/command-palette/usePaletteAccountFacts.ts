import { useEffect, useState } from 'react';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { normalizePersonalOrganizationId } from '@canopy/protocol/workspace-context';

export interface PaletteAccountFacts {
  readonly personalOrganizationId: string | null;
}

const NO_ACCOUNT_FACTS: PaletteAccountFacts = {
  personalOrganizationId: null,
};

export function usePaletteAccountFacts(enabled: boolean): PaletteAccountFacts {
  const [facts, setFacts] = useState<PaletteAccountFacts>(NO_ACCOUNT_FACTS);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void window.api
      .loadCanopyCloudAccount()
      .then((account) => {
        if (cancelled) return;
        setFacts({
          personalOrganizationId: isGuestAccount(account)
            ? null
            : normalizePersonalOrganizationId(account.personalOrganizationId),
        });
      })
      .catch(() => {});
    return (): void => {
      cancelled = true;
    };
  }, [enabled]);
  return enabled ? facts : NO_ACCOUNT_FACTS;
}
