'use client';

import {
  useMemo,
  useEffect,
  useState,
  useRef,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { MarketplaceSourceAddDialog } from '@canopy/ui-app/marketplace-sources';
import type { AddMarketplaceConfirmation } from '@canopy/ui-app';
import type { MarketplaceSourcesClient } from '@canopy/app-core/client';
import { authClient } from '@/lib/auth-client';
import { createHttpMarketplaceSourcesClient } from '@/lib/canopy-client/marketplace-sources-http';
export { CLOUD_MARKETPLACE_INVALID_REPO_TEXT } from '@/lib/canopy-client/marketplace-source-add-session';

export const CLOUD_MARKETPLACE_ADDED_TEXT =
  'Marketplace added. Its plugins are now available in the picker.';

/**
 * A finished add closes the dialog and the picker confirms it inline
 * (CAN-3710), so there is no Done screen. A catalog refresh that failed after
 * the marketplace landed still reaches the user, as the confirmation itself.
 */
function addedConfirmation(
  refresh: { ok: true } | { ok: false; failure: unknown },
): AddMarketplaceConfirmation {
  if (refresh.ok) {
    return { message: CLOUD_MARKETPLACE_ADDED_TEXT, intent: 'positive' };
  }
  return {
    message:
      refresh.failure instanceof Error && refresh.failure.message.trim()
        ? `Marketplace added, but the catalog could not refresh: ${refresh.failure.message}`
        : 'Marketplace added, but the catalog could not refresh.',
    intent: 'attention',
  };
}

export interface CloudMarketplaceAddDialogProps {
  onClose: () => void;
  onCatalogRefresh: () => void | Promise<void>;
  onAdded?: (confirmation: AddMarketplaceConfirmation) => void;
}

function accountIdentity(): string | null {
  const state: unknown = authClient.$store.atoms.session?.get();
  if (typeof state !== 'object' || state === null || !('data' in state))
    return null;
  const data = state.data;
  if (typeof data !== 'object' || data === null || !('user' in data))
    return null;
  const user = data.user;
  return typeof user === 'object' &&
    user !== null &&
    'id' in user &&
    typeof user.id === 'string'
    ? user.id
    : null;
}

/**
 * The account, or `undefined` while the session has no data yet. The atom
 * starts pending, and this dialog's subscription can be what starts its fetch.
 */
function accountSnapshot(): string | null | undefined {
  const state: unknown = authClient.$store.atoms.session?.get();
  if (
    typeof state === 'object' &&
    state !== null &&
    'data' in state &&
    state.data === null &&
    'isPending' in state &&
    state.isPending === true
  )
    return undefined;
  return accountIdentity();
}

function subscribeAccount(listener: () => void): () => void {
  return (
    authClient.$store.atoms.session?.listen(listener) ?? ((): void => undefined)
  );
}

interface AccountAddClient {
  readonly account: string | null;
  readonly client: MarketplaceSourcesClient;
}

let fallbackBinding: AccountAddClient | null = null;

/** Keep uncertain registrations across dialog reopen within this account/client. */
function accountAddClient(account: string | null): MarketplaceSourcesClient {
  if (account !== null && fallbackBinding?.account === account)
    return fallbackBinding.client;
  const binding: AccountAddClient = {
    account,
    client: createHttpMarketplaceSourcesClient({
      isCurrent: () =>
        fallbackBinding === binding && accountIdentity() === account,
      canCleanup: () =>
        fallbackBinding === binding &&
        account !== null &&
        accountIdentity() === account,
    }),
  };
  fallbackBinding = binding;
  return binding.client;
}

/** The chat picker retains its own refresh and inline confirmation behavior. */
export function CloudMarketplaceAddDialog({
  onClose,
  onCatalogRefresh,
  onAdded,
}: CloudMarketplaceAddDialogProps): JSX.Element {
  const account = useSyncExternalStore(
    subscribeAccount,
    accountSnapshot,
    (): null => null,
  );
  // The origin is the first settled account, so a session that is still
  // loading at mount is not mistaken for an account replacement.
  const [origin, setOrigin] = useState(account);
  if (origin === undefined && account !== undefined) setOrigin(account);
  const replaced =
    origin !== undefined && account !== undefined && account !== origin;
  const [abandoned, setAbandoned] = useState(false);
  if (replaced && !abandoned) setAbandoned(true);
  const sharedClient = useOptionalCanopyClient();
  useEffect(() => {
    if (abandoned) onClose();
  }, [abandoned, onClose]);
  // Chat Add remains independent of the Marketplaces list-page rollout.
  const fallbackClient = useMemo(
    () => (origin === undefined ? null : accountAddClient(origin)),
    [origin],
  );
  const sourceClient =
    sharedClient?.capabilities.marketplaceSourceAdd === true &&
    sharedClient.marketplaceSources?.createAddSession
      ? sharedClient.marketplaceSources
      : fallbackClient;
  const client = useMemo(
    () =>
      sourceClient === null
        ? null
        : {
            ...sourceClient,
            createAddSession: () => {
              if (!sourceClient.createAddSession)
                throw new Error('Adding marketplaces is unavailable.');
              return sourceClient.createAddSession({
                isCurrent: () =>
                  origin === null || accountIdentity() === origin,
                canCleanup: () =>
                  origin !== null && accountIdentity() === origin,
              });
            },
          },
    [sourceClient, origin],
  );
  const lifecycle = useRef(0);
  useEffect(() => {
    lifecycle.current += 1;
    return (): void => {
      lifecycle.current += 1;
    };
  }, [sourceClient, abandoned]);
  if (origin === undefined || client === null || replaced || abandoned)
    return <></>;
  return (
    <MarketplaceSourceAddDialog
      client={client}
      dataTestId="cloud-marketplace-add-dialog"
      onClose={async () => {
        const generation = lifecycle.current;
        try {
          await onCatalogRefresh();
        } catch {
          /* The next picker open retries. */
        }
        if (lifecycle.current === generation && accountIdentity() === origin)
          onClose();
      }}
      onComplete={async (_result, isCurrent) => {
        let refresh: Parameters<typeof addedConfirmation>[0] = { ok: true };
        try {
          await onCatalogRefresh();
        } catch (failure) {
          refresh = { ok: false, failure };
        }
        if (!isCurrent() || abandoned || accountIdentity() !== origin) return;
        onAdded?.(addedConfirmation(refresh));
        onClose();
      }}
    />
  );
}
