'use client';

import { ListRowLinkFrame } from '@canopy/ui-shared/primitives/ListRow';
import { useCallback, useEffect, useId, useState, type JSX } from 'react';
import Link from 'next/link';
import {
  Stack,
  Badge,
  Button,
  FormField,
  DialogModal,
  EmptyState,
  ErrorBanner,
  Select,
  TextInput,
  Surface,
  type BadgeTone,
} from '@canopy/ui-shared/components';
import { ChevronRight, Plus } from 'lucide-react';
import type {
  ServiceAccountAdminView,
  ServiceAccountRole,
} from '@/lib/admin/service-accounts-schemas';
import {
  serviceAccountAdminViewListSchema,
  serviceAccountAdminViewSchema,
  serviceAccountRoleSchema,
} from '@/lib/admin/service-accounts-schemas';
import {
  SERVICE_ACCOUNT_ROLE_OPTIONS,
  formatServiceAccountDate,
  formatServiceAccountRole,
  readServiceAccountApiError,
} from '@/components/admin/service-accounts-shared';
import { clientLoggerFor } from '@/lib/client-logger';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

const logger = clientLoggerFor('service-accounts-panel');

const GENERIC_ERROR = 'Unable to manage service accounts.';

type PanelStatus = 'loading' | 'ready' | 'error';

/**
 * Admin list of service accounts plus the "New service account" dialog.
 * Follows the fetch/error conventions of the account API-keys panel: inline
 * `ErrorBanner` (no toasts), the API's `{ error }` message when safely
 * available, and a retry action after a failed list fetch.
 */
export function ServiceAccountsPanel(): JSX.Element {
  const [status, setStatus] = useState<PanelStatus>('loading');
  const [accounts, setAccounts] = useState<ServiceAccountAdminView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setStatus('loading');
      setError(null);
      const res = await fetchBackendUrl('/admin/service-accounts', {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        throw new Error(await readServiceAccountApiError(res, GENERIC_ERROR));
      }
      const data = serviceAccountAdminViewListSchema.parse(await res.json());
      setAccounts(data);
      setStatus('ready');
    } catch (err) {
      logger.error('Failed to load service accounts', { error: err });
      setStatus('error');
      setError(
        err instanceof Error && err.message ? err.message : GENERIC_ERROR,
      );
    }
  }, []);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void refresh();
    }, 0);
    return (): void => {
      window.clearTimeout(timeoutId);
    };
  }, [refresh]);

  const handleCreated = useCallback((account: ServiceAccountAdminView) => {
    setAccounts((prev) => [account, ...prev]);
    setCreating(false);
  }, []);

  return (
    <section className="flex flex-col gap-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <Stack gap="tight">
          <Heading level={2} variant="page">
            Service accounts
          </Heading>
          <p className="max-w-xl text-s fg-secondary">
            API-only automation principals. Service accounts cannot sign in;
            they authenticate with API keys created after the account exists.
          </p>
        </Stack>
        <Button
          size="compact"
          variant="primary"
          onClick={() => setCreating(true)}
        >
          <Plus size={14} aria-hidden />
          New service account
        </Button>
      </header>

      {status === 'error' && (
        <Stack gap="item">
          <ErrorBanner
            errorSource="service-accounts-panel"
            className=""
            error={error}
          />
          <Button
            className="self-start"
            size="compact"
            variant="secondary"
            onClick={() => void refresh()}
          >
            Try again
          </Button>
        </Stack>
      )}

      {status === 'loading' && (
        <p className="text-s fg-secondary">Loading service accounts…</p>
      )}

      {status === 'ready' && accounts.length === 0 && (
        <EmptyState
          title="No service accounts yet."
          subtitle="Create one to mint API keys for automation."
        />
      )}

      {status === 'ready' && accounts.length > 0 && (
        <Surface variant="outline" size="small">
          <ul className="divide-y">
            {accounts.map((account) => (
              <ServiceAccountRow key={account.id} account={account} />
            ))}
          </ul>
        </Surface>
      )}

      {creating && (
        <CreateServiceAccountDialog
          onCreated={handleCreated}
          onClose={() => setCreating(false)}
        />
      )}
    </section>
  );
}

/**
 * Presentational row for one service account: name, synthetic email, role,
 * status, key count, created date, and a link to the detail page. Exported
 * for unit tests.
 */
export function ServiceAccountRow({
  account,
}: {
  account: ServiceAccountAdminView;
}): JSX.Element {
  return (
    <li>
      <ListRowLinkFrame
        as={Link}
        layout="detail-inset"
        href={`/admin/service-accounts/${encodeURIComponent(account.id)}`}
        data-testid={`service-account-row-${account.id}`}
      >
        <span className="min-w-0">
          <span className="flex flex-wrap items-center gap-2">
            <span className="truncate text-s font-medium fg-primary">
              {account.name}
            </span>
            <Badge tone={SERVICE_ACCOUNT_STATUS_BADGE[account.status].tone}>
              {SERVICE_ACCOUNT_STATUS_BADGE[account.status].label}
            </Badge>
          </span>
          <span className="mt-0.5 block truncate text-xs fg-secondary">
            {account.email}
          </span>
          <span className="mt-0.5 block text-xs fg-secondary">
            {formatServiceAccountRole(account.role)} ·{' '}
            {account.apiKeyCount === 1
              ? '1 API key'
              : `${account.apiKeyCount} API keys`}{' '}
            · Created {formatServiceAccountDate(account.createdAt)}
          </span>
        </span>
        <ChevronRight size={16} className="shrink-0 fg-secondary" />
      </ListRowLinkFrame>
    </li>
  );
}

/**
 * ACTIVE/INACTIVE as the shared `Badge`'s tone and label, for the list and
 * detail views.
 */
export const SERVICE_ACCOUNT_STATUS_BADGE: Readonly<
  Record<
    ServiceAccountAdminView['status'],
    { readonly tone: BadgeTone; readonly label: string }
  >
> = {
  ACTIVE: { tone: 'success', label: 'Active' },
  INACTIVE: { tone: 'neutral', label: 'Inactive' },
};

interface CreateServiceAccountDialogProps {
  onCreated: (account: ServiceAccountAdminView) => void;
  onClose: () => void;
}

/**
 * "New service account" dialog: required trimmed name (max 256 chars) and a
 * role select. Email is generated by the server, so none is collected here.
 * Submission is disabled while pending to prevent duplicate POSTs; errors
 * stay inline in the dialog so the input remains actionable.
 */
export function CreateServiceAccountDialog({
  onCreated,
  onClose,
}: CreateServiceAccountDialogProps): JSX.Element {
  const [name, setName] = useState('');
  const [role, setRole] = useState<ServiceAccountRole>('VIEWER');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameId = useId();
  const roleId = useId();

  const trimmedName = name.trim();
  const canSubmit = !submitting && trimmedName.length > 0;

  const handleSubmit = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (!canSubmit) return;
    try {
      setSubmitting(true);
      setError(null);
      const res = await fetchBackendUrl('/admin/service-accounts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ name: trimmedName, role }),
      });
      if (res.status !== 201) {
        throw new Error(await readServiceAccountApiError(res, GENERIC_ERROR));
      }
      const account = serviceAccountAdminViewSchema.parse(await res.json());
      onCreated(account);
    } catch (err) {
      logger.error('Failed to create service account', { error: err });
      setError(
        err instanceof Error && err.message ? err.message : GENERIC_ERROR,
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <DialogModal
      onClose={() => (submitting ? undefined : onClose())}
      title="New service account"
      maxWidth="md"
      dataTestId="create-service-account-dialog"
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <p className="text-s fg-secondary">
          Service accounts cannot sign in. The account email is generated
          automatically, and API keys are created after the account exists.
        </p>

        <ErrorBanner
          errorSource="create-service-account-dialog"
          className=""
          error={error}
        />

        <FormField label="Name" id={nameId}>
          <TextInput
            id={nameId}
            type="text"
            autoFocus
            required
            maxLength={256}
            value={name}
            onChange={(e) => setName(e.target.value)}
            data-testid="create-service-account-name"
          />
        </FormField>

        <FormField label="Role" id={roleId}>
          <Select
            id={roleId}
            options={SERVICE_ACCOUNT_ROLE_OPTIONS}
            value={role}
            onValueChange={(value) => {
              const parsedRole = serviceAccountRoleSchema.safeParse(value);
              if (parsedRole.success) setRole(parsedRole.data);
            }}
            data-testid="create-service-account-role"
          />
        </FormField>

        <div className="flex items-center justify-end gap-2">
          <Button
            size="compact"
            variant="secondary"
            onClick={onClose}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button
            size="compact"
            variant="primary"
            type="submit"
            disabled={!canSubmit}
            data-testid="create-service-account-submit"
          >
            {submitting ? 'Creating…' : 'Create service account'}
          </Button>
        </div>
      </form>
    </DialogModal>
  );
}
