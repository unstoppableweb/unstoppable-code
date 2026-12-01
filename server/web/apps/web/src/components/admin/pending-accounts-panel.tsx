'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { z } from 'zod';
import {
  Stack,
  Badge,
  Button,
  ConfirmDialog,
  DelayedLoadingPlaceholder,
  EmptyState,
  ErrorBanner,
  Skeleton,
  Surface,
} from '@canopy/ui-shared/components';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { formatServiceAccountDate } from '@/components/admin/service-accounts-shared';
import { useBrand } from '@/components/brand-provider';
import { clientLoggerFor } from '@/lib/client-logger';
import { fetchBackendUrl } from '@/lib/backend-api/base';

const logger = clientLoggerFor('pending-accounts-panel');

const LOAD_ERROR = "Couldn't load pending accounts.";
const LOAD_MORE_ERROR = "Couldn't load more pending accounts.";
const ACTIVATE_ERROR = "Couldn't activate this account.";

/** `GET /api/admin/users/pending` (CAN-8123). */
const pendingAccountSchema = z.object({
  externalId: z.string(),
  email: z.string(),
  name: z.string(),
  emailVerified: z.boolean(),
  role: z.enum(['VIEWER', 'DEVELOPER', 'ADMIN']),
  createdAt: z.string(),
});

const pendingAccountsPageSchema = z.object({
  accounts: z.array(pendingAccountSchema),
  nextCursor: z.string().nullable(),
});

/** `POST /api/admin/users/activate` answers this with 200, 404 and 409. */
const activateResultSchema = z.object({
  outcome: z.enum([
    'activated',
    'already_active',
    'not_found',
    'not_pending',
    'refused_service_account',
    'refused_anonymous',
  ]),
});

export type PendingAccount = z.infer<typeof pendingAccountSchema>;
type ActivateOutcome = z.infer<typeof activateResultSchema>['outcome'];

/**
 * Why a row left the list without being activated here. The list was stale,
 * so the row goes and the banner says what happened.
 */
const STALE_OUTCOME_MESSAGE: Readonly<
  Record<Exclude<ActivateOutcome, 'activated' | 'already_active'>, string>
> = {
  not_found: 'That account no longer exists.',
  not_pending: 'That account is no longer pending.',
  refused_service_account: "That account can't be activated.",
  refused_anonymous: "That account can't be activated.",
};

type PanelStatus = 'loading' | 'ready' | 'error';

/** Sample rows the loading skeleton measures, in the real row's shape. */
const SAMPLE_ACCOUNTS: readonly PendingAccount[] = [1, 2, 3].map((n) => ({
  externalId: `sample-${n}`,
  email: 'person@example.com',
  name: 'Sample person',
  emailVerified: true,
  role: 'VIEWER',
  createdAt: '2026-01-01T00:00:00.000Z',
}));

/**
 * Who the confirmation names: the address, or the name when the account has
 * no address.
 */
function confirmationSubject(account: PendingAccount): string {
  const email = account.email.trim();
  return email.length > 0 ? email : account.name.trim();
}

async function fetchPendingPage(
  cursor: string | null,
): Promise<z.infer<typeof pendingAccountsPageSchema>> {
  const query = cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`;
  const res = await fetchBackendUrl(`/admin/users/pending${query}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Pending accounts answered ${res.status}`);
  return pendingAccountsPageSchema.parse(await res.json());
}

/**
 * Admin list of pending accounts under closed sign-up, each with an
 * `Activate` action (CAN-8123). Activation changes the status only; the
 * route refuses it when sign-up is open, and the page is not served then.
 * A failed load retries from its `ErrorBanner`; the confirmation is a
 * `ConfirmDialog`.
 */
export function PendingAccountsPanel(): JSX.Element {
  const [status, setStatus] = useState<PanelStatus>('loading');
  const [accounts, setAccounts] = useState<PendingAccount[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<PendingAccount | null>(null);
  const loadMorePendingRef = useRef(false);

  const refresh = useCallback(async () => {
    try {
      setStatus('loading');
      setNotice(null);
      setLoadMoreFailed(false);
      const page = await fetchPendingPage(null);
      setAccounts(page.accounts);
      setNextCursor(page.nextCursor);
      setStatus('ready');
    } catch (err) {
      logger.error('Failed to load pending accounts', { error: err });
      setStatus('error');
    }
  }, []);

  const loadMore = useCallback(async () => {
    if (nextCursor === null || loadMorePendingRef.current) return;
    loadMorePendingRef.current = true;
    try {
      setLoadingMore(true);
      setLoadMoreFailed(false);
      const page = await fetchPendingPage(nextCursor);
      setAccounts((prev) => {
        const seen = new Set(prev.map((account) => account.externalId));
        return [
          ...prev,
          ...page.accounts.filter((account) => !seen.has(account.externalId)),
        ];
      });
      setNextCursor(page.nextCursor);
    } catch (err) {
      logger.error('Failed to load more pending accounts', { error: err });
      setLoadMoreFailed(true);
    } finally {
      loadMorePendingRef.current = false;
      setLoadingMore(false);
    }
  }, [nextCursor]);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void refresh();
    }, 0);
    return (): void => {
      window.clearTimeout(timeoutId);
    };
  }, [refresh]);

  const handleSettled = useCallback(
    (account: PendingAccount, outcome: ActivateOutcome) => {
      setAccounts((prev) =>
        prev.filter((entry) => entry.externalId !== account.externalId),
      );
      setNotice(
        outcome === 'activated' || outcome === 'already_active'
          ? null
          : STALE_OUTCOME_MESSAGE[outcome],
      );
      setConfirming(null);
    },
    [],
  );

  return (
    <section className="flex flex-col gap-4">
      <header>
        <Stack gap="tight">
          <Heading level={2} variant="page">
            Pending accounts
          </Heading>
          <p className="max-w-xl text-s fg-secondary">
            Accounts waiting to be let in. Activate one to let that person use
            this server without an invite.
          </p>
        </Stack>
      </header>

      {status === 'error' && (
        <ErrorBanner
          errorSource="pending-accounts-panel"
          className=""
          error={LOAD_ERROR}
          onRetry={() => void refresh()}
        />
      )}

      {status === 'loading' && (
        <DelayedLoadingPlaceholder slowNote="Still loading pending accounts…">
          <Skeleton loading label="Loading pending accounts">
            <Surface variant="outline" size="small">
              <ul className="divide-y">
                {SAMPLE_ACCOUNTS.map((account) => (
                  <PendingAccountRow
                    key={account.externalId}
                    account={account}
                    onActivate={() => undefined}
                  />
                ))}
              </ul>
            </Surface>
          </Skeleton>
        </DelayedLoadingPlaceholder>
      )}

      {status === 'ready' && (
        <ErrorBanner
          errorSource="pending-accounts-panel"
          className=""
          error={notice}
        />
      )}

      {status === 'ready' && accounts.length === 0 && nextCursor === null && (
        <EmptyState
          title="No pending accounts"
          subtitle="Accounts that sign in without an invite wait here until you activate them."
        />
      )}

      {status === 'ready' && accounts.length > 0 && (
        <Surface variant="outline" size="small">
          <ul className="divide-y" data-testid="pending-accounts-list">
            {accounts.map((account) => (
              <PendingAccountRow
                key={account.externalId}
                account={account}
                onActivate={() => setConfirming(account)}
              />
            ))}
          </ul>
        </Surface>
      )}

      {status === 'ready' && loadMoreFailed && (
        <ErrorBanner
          errorSource="pending-accounts-panel-more"
          className=""
          error={LOAD_MORE_ERROR}
          onRetry={() => void loadMore()}
          retrying={loadingMore}
        />
      )}

      {status === 'ready' && nextCursor !== null && !loadMoreFailed && (
        <Button
          className="self-start"
          size="compact"
          variant="secondary"
          disabled={loadingMore}
          onClick={() => void loadMore()}
        >
          Load more
        </Button>
      )}

      {confirming && (
        <ActivateAccountDialog
          account={confirming}
          onSettled={handleSettled}
          onClose={() => setConfirming(null)}
        />
      )}
    </section>
  );
}

/**
 * One pending account: name (or address), address, created date, an
 * unverified-email badge, an admin-role badge, and `Activate`. Exported for
 * scratch tests.
 */
export function PendingAccountRow({
  account,
  onActivate,
}: {
  account: PendingAccount;
  onActivate: () => void;
}): JSX.Element {
  const name = account.name.trim();
  const hasEmail = account.email.trim().length > 0;
  return (
    <li
      className="flex items-center justify-between gap-3 px-3 py-2.5"
      data-testid={`pending-account-row-${account.externalId}`}
    >
      <span className="min-w-0">
        <span className="flex flex-wrap items-center gap-2">
          <span className="truncate text-s font-medium fg-primary">
            {name.length > 0 ? name : account.email}
          </span>
          {!account.emailVerified && (
            <Badge tone="neutral">Email not verified</Badge>
          )}
          {/* Activation keeps the role, so an admin role is called out. */}
          {account.role === 'ADMIN' && <Badge tone="warning">Admin</Badge>}
        </span>
        {name.length > 0 && hasEmail && (
          <span className="mt-0.5 block truncate text-xs fg-secondary">
            {account.email}
          </span>
        )}
        <span className="mt-0.5 block text-xs fg-secondary">
          Created {formatServiceAccountDate(account.createdAt)}
        </span>
      </span>
      <Button
        size="compact"
        variant="secondary"
        onClick={onActivate}
        data-testid={`pending-account-activate-${account.externalId}`}
      >
        Activate
      </Button>
    </li>
  );
}

interface ActivateAccountDialogProps {
  account: PendingAccount;
  onSettled: (account: PendingAccount, outcome: ActivateOutcome) => void;
  onClose: () => void;
}

/**
 * Confirmation for one activation. The dialog can't be dismissed while the
 * request runs. An answer the server understood settles the row; anything
 * else keeps the dialog open with an inline error so `Activate` can retry.
 */
export function ActivateAccountDialog({
  account,
  onSettled,
  onClose,
}: ActivateAccountDialogProps): JSX.Element {
  const brand = useBrand();
  const productName = brand.web.title || brand.displayName;
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);

  const handleActivate = async (): Promise<void> => {
    if (submitting) return;
    try {
      setSubmitting(true);
      setFailed(false);
      const res = await fetchBackendUrl('/admin/users/activate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ externalId: account.externalId }),
      });
      if (res.status !== 200 && res.status !== 404 && res.status !== 409) {
        throw new Error(`Activate answered ${res.status}`);
      }
      const result = activateResultSchema.parse(await res.json());
      onSettled(account, result.outcome);
    } catch (err) {
      logger.error('Failed to activate pending account', { error: err });
      setFailed(true);
      setSubmitting(false);
    }
  };

  return (
    <ConfirmDialog
      title={`Activate “${confirmationSubject(account)}”?`}
      message={`They'll be able to use ${productName}, with the same role and email verification.`}
      confirmLabel="Activate"
      busyLabel="Activating…"
      busy={submitting}
      errorMessage={failed ? ACTIVATE_ERROR : null}
      errorSource="activate-pending-account-dialog"
      onConfirm={() => void handleActivate()}
      onCancel={onClose}
      dataTestId="activate-pending-account-dialog"
      confirmTestId="activate-pending-account-submit"
    />
  );
}
