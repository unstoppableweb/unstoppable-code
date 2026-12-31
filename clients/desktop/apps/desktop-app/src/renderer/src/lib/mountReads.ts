import { isConclusiveAccountRead } from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import { messageOwnerOf } from '@canopy/desktop-shared/lib/guest-account';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

function shareMountRead<T>(
  read: () => Promise<T>,
): (reason: 'mount' | 'refresh') => Promise<T> {
  let initial: Promise<T> | undefined;
  return (reason) => {
    if (reason === 'refresh') {
      initial = undefined;
      return read();
    }
    if (!initial) {
      initial = read();
      queueMicrotask(() => {
        initial = undefined;
      });
    }
    return initial;
  };
}

export const readDisplayAccount = shareMountRead(async () => {
  const { accountEpoch } = useWorkspaceContextStore.getState();
  const account = await window.api.loadCanopyCloudAccount();
  const current = useWorkspaceContextStore.getState();
  if (
    current.accountEpoch === accountEpoch &&
    !current.messageOwner &&
    !current.displayedOwner &&
    account &&
    isConclusiveAccountRead(account)
  ) {
    useWorkspaceContextStore.setState({
      displayedOwner: messageOwnerOf(account, account.hasApiKey),
    });
  }
  return account;
});

export const readDisplayPreferences = shareMountRead(() =>
  window.api.loadPreferences(),
);
