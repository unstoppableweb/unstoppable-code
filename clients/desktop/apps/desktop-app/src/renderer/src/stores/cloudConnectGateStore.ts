import { create } from 'zustand';
import type { CanopyCloudAccountPublicState } from '@canopy/desktop-shared/types';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { isCanopyCloudConnected } from '@/lib/canopy-cloud';
import { invalidateSharedAiCreditsRead } from '@/lib/openBillingPage';

export interface CloudConnectGateContext {
  title?: string;
  subtitle?: string | null;
  description?: string;
  toastMessage?: string;
  guestBenefits?: boolean;
  reauthenticate?: boolean;
}

interface PendingConnect {
  context: CloudConnectGateContext;
  proceed: () => void;
}

interface CloudConnectGateState {
  pending: PendingConnect | null;
  requestConnect: (
    context: CloudConnectGateContext,
    proceed: () => void,
  ) => void;
  resolve: () => void;
}

function isConnectedNonGuest(
  account: CanopyCloudAccountPublicState | null | undefined,
): boolean {
  return isCanopyCloudConnected(account) && !isGuestAccount(account);
}

export const useCloudConnectGateStore = create<CloudConnectGateState>(
  (set) => ({
    pending: null,
    requestConnect: (context, proceed): void => {
      void (async (): Promise<void> => {
        let account: CanopyCloudAccountPublicState | null | undefined;
        try {
          account = await window.api.loadCanopyCloudAccount();
        } catch {
          set({
            pending: {
              context: { ...context, guestBenefits: false },
              proceed,
            },
          });
          return;
        }
        const sessionExpired =
          isConnectedNonGuest(account) && account?.sessionExpired === true;
        if (
          isConnectedNonGuest(account) &&
          !sessionExpired &&
          context.reauthenticate !== true
        ) {
          proceed();
          return;
        }
        set({
          pending: {
            context: {
              ...context,
              guestBenefits: isGuestAccount(account),
              ...(sessionExpired ? { reauthenticate: true } : {}),
            },
            proceed,
          },
        });
      })();
    },
    resolve: (): void => {
      invalidateSharedAiCreditsRead();
      set({ pending: null });
    },
  }),
);

export { isConnectedNonGuest };
