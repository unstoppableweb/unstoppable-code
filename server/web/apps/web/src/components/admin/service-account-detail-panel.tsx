'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import Link from 'next/link';
import {
  Stack,
  Badge,
  Button,
  ConfirmDialog,
  ErrorBanner,
  EmptyStateRow,
  FormField,
  Select,
  TextInput,
  Surface,
} from '@canopy/ui-shared/components';
import { ArrowLeft, Copy, Plus, Trash2 } from 'lucide-react';
import type {
  CreateServiceAccountApiKeyResponse,
  ServiceAccountAdminView,
  ServiceAccountApiKeyListItem,
  ServiceAccountRole,
} from '@/lib/admin/service-accounts-schemas';
import {
  createServiceAccountApiKeyResponseSchema,
  serviceAccountAdminViewSchema,
  serviceAccountApiKeyListSchema,
  serviceAccountRoleSchema,
} from '@/lib/admin/service-accounts-schemas';
import {
  SERVICE_ACCOUNT_ROLE_OPTIONS,
  formatServiceAccountApiKeyMetadata,
  formatServiceAccountDateTime,
  readServiceAccountApiError,
} from '@/components/admin/service-accounts-shared';
import { SERVICE_ACCOUNT_STATUS_BADGE } from '@/components/admin/service-accounts-panel';
import { clientLoggerFor } from '@/lib/client-logger';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

const logger = clientLoggerFor('service-account-detail-panel');

const GENERIC_ERROR = 'Unable to manage this service account.';
const KEYS_GENERIC_ERROR = 'Unable to manage API keys.';

type DetailStatus = 'loading' | 'ready' | 'not-found' | 'error';
type KeysStatus = 'loading' | 'ready' | 'error';

interface ServiceAccountDetailPanelProps {
  accountId: string;
}

/**
 * Detail view for one service account: read-only identity metadata, a
 * name/role editor, confirmed activate/deactivate, and API-key management
 * scoped to the account (create with one-time token reveal, revoke with
 * confirmation). Account and key state load and mutate independently so
 * editing the account never discards already-loaded key metadata.
 *
 * The one-time `csk_` token lives only in React component state and is
 * cleared when the reveal is dismissed and on unmount; it is never written to
 * storage, logs, URL state, or analytics.
 */
export function ServiceAccountDetailPanel({
  accountId,
}: ServiceAccountDetailPanelProps): JSX.Element {
  const accountPath = `/admin/service-accounts/${encodeURIComponent(accountId)}`;

  // -- Account state ---------------------------------------------------------
  const [detailStatus, setDetailStatus] = useState<DetailStatus>('loading');
  const [account, setAccount] = useState<ServiceAccountAdminView | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);

  // Editable fields, reconciled from the last server state after each PATCH.
  const [name, setName] = useState('');
  const [role, setRole] = useState<ServiceAccountRole>('VIEWER');
  const [saving, setSaving] = useState(false);

  // Status-change confirmation dialog + in-flight flag.
  const [pendingStatusChange, setPendingStatusChange] = useState<
    'ACTIVE' | 'INACTIVE' | null
  >(null);
  const [changingStatus, setChangingStatus] = useState(false);

  // -- API-key state ---------------------------------------------------------
  const [keysStatus, setKeysStatus] = useState<KeysStatus>('loading');
  const [keys, setKeys] = useState<ServiceAccountApiKeyListItem[]>([]);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [creatingKey, setCreatingKey] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [submittingKey, setSubmittingKey] = useState(false);
  const [createdToken, setCreatedToken] =
    useState<CreateServiceAccountApiKeyResponse | null>(null);
  const [copied, setCopied] = useState(false);
  const [pendingDeleteKeyId, setPendingDeleteKeyId] = useState<string | null>(
    null,
  );
  const [deletingKeyId, setDeletingKeyId] = useState<string | null>(null);
  const copiedTimeoutRef = useRef<number | null>(null);
  // Revoking removes the row holding the Revoke button, so focus has no
  // trigger to return to. The API keys heading is the nearest thing that
  // survives the mutation.
  const keysHeadingRef = useRef<HTMLHeadingElement | null>(null);

  const clearCopiedTimeout = useCallback(() => {
    if (copiedTimeoutRef.current) {
      window.clearTimeout(copiedTimeoutRef.current);
      copiedTimeoutRef.current = null;
    }
  }, []);

  const applyServerAccount = useCallback(
    (next: ServiceAccountAdminView): void => {
      setAccount(next);
      setName(next.name);
      setRole(next.role);
    },
    [],
  );

  const loadAccount = useCallback(async (): Promise<void> => {
    try {
      setDetailStatus('loading');
      setAccountError(null);
      const res = await fetchBackendUrl(accountPath, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (res.status === 404) {
        setDetailStatus('not-found');
        return;
      }
      if (!res.ok) {
        throw new Error(await readServiceAccountApiError(res, GENERIC_ERROR));
      }
      applyServerAccount(serviceAccountAdminViewSchema.parse(await res.json()));
      setDetailStatus('ready');
    } catch (err) {
      logger.error('Failed to load service account', { error: err });
      setDetailStatus('error');
      setAccountError(
        err instanceof Error && err.message ? err.message : GENERIC_ERROR,
      );
    }
  }, [accountPath, applyServerAccount]);

  const loadKeys = useCallback(async (): Promise<void> => {
    try {
      setKeysStatus('loading');
      setKeysError(null);
      const res = await fetchBackendUrl(`${accountPath}/api-keys`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        throw new Error(
          await readServiceAccountApiError(res, KEYS_GENERIC_ERROR),
        );
      }
      const data = serviceAccountApiKeyListSchema.parse(await res.json());
      setKeys(data);
      setKeysStatus('ready');
    } catch (err) {
      logger.error('Failed to load service-account API keys', { error: err });
      setKeysStatus('error');
      setKeysError(
        err instanceof Error && err.message ? err.message : KEYS_GENERIC_ERROR,
      );
    }
  }, [accountPath]);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void loadAccount();
      void loadKeys();
    }, 0);
    return (): void => {
      window.clearTimeout(timeoutId);
    };
  }, [loadAccount, loadKeys]);

  // Clear the copied-feedback timer (and with it any pending state update)
  // on unmount. The one-time token itself lives only in this component's
  // state, so unmounting drops the last reference to the plaintext.
  useEffect(() => {
    return clearCopiedTimeout;
  }, [clearCopiedTimeout]);

  // -- Account mutations -----------------------------------------------------

  const trimmedName = name.trim();
  const nameValid = trimmedName.length > 0 && trimmedName.length <= 256;
  const dirty =
    account !== null && (trimmedName !== account.name || role !== account.role);
  const canSave = !saving && !changingStatus && nameValid && dirty;

  const patchAccount = useCallback(
    async (
      body:
        | { name?: string; role?: ServiceAccountRole }
        | { status: 'ACTIVE' | 'INACTIVE' },
      fallback: string,
    ): Promise<ServiceAccountAdminView> => {
      const res = await fetchBackendUrl(accountPath, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
      });
      if (res.status === 404) {
        setDetailStatus('not-found');
        throw new Error('Service account not found.');
      }
      if (!res.ok) {
        throw new Error(await readServiceAccountApiError(res, fallback));
      }
      return serviceAccountAdminViewSchema.parse(await res.json());
    },
    [accountPath],
  );

  const handleSave = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (!canSave || !account) return;
    const body: { name?: string; role?: ServiceAccountRole } = {};
    if (trimmedName !== account.name) body.name = trimmedName;
    if (role !== account.role) body.role = role;
    try {
      setSaving(true);
      setAccountError(null);
      applyServerAccount(await patchAccount(body, GENERIC_ERROR));
    } catch (err) {
      logger.error('Failed to update service account', { error: err });
      setAccountError(
        err instanceof Error && err.message ? err.message : GENERIC_ERROR,
      );
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmStatusChange = async (): Promise<void> => {
    if (!pendingStatusChange || changingStatus) return;
    try {
      setChangingStatus(true);
      setAccountError(null);
      applyServerAccount(
        await patchAccount({ status: pendingStatusChange }, GENERIC_ERROR),
      );
      setPendingStatusChange(null);
    } catch (err) {
      logger.error('Failed to change service-account status', { error: err });
      setAccountError(
        err instanceof Error && err.message ? err.message : GENERIC_ERROR,
      );
      setPendingStatusChange(null);
    } finally {
      setChangingStatus(false);
    }
  };

  // -- API-key mutations -----------------------------------------------------

  const handleSubmitCreateKey = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    const keyName = newKeyName.trim();
    if (!keyName || submittingKey) return;
    try {
      setSubmittingKey(true);
      setKeysError(null);
      const res = await fetchBackendUrl(`${accountPath}/api-keys`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ name: keyName }),
      });
      if (res.status !== 201) {
        throw new Error(
          await readServiceAccountApiError(res, KEYS_GENERIC_ERROR),
        );
      }
      const data = createServiceAccountApiKeyResponseSchema.parse(
        await res.json(),
      );
      setCreatedToken(data);
      setKeys((prev) => [data.userApiKey, ...prev]);
      setAccount((prev) =>
        prev ? { ...prev, apiKeyCount: prev.apiKeyCount + 1 } : prev,
      );
      setCreatingKey(false);
      setNewKeyName('');
    } catch (err) {
      logger.error('Failed to create service-account API key', { error: err });
      setKeysError(
        err instanceof Error && err.message ? err.message : KEYS_GENERIC_ERROR,
      );
    } finally {
      setSubmittingKey(false);
    }
  };

  const handleCopyToken = async (): Promise<void> => {
    if (!createdToken) return;
    try {
      await navigator.clipboard.writeText(createdToken.token);
      clearCopiedTimeout();
      setCopied(true);
      copiedTimeoutRef.current = window.setTimeout(() => {
        setCopied(false);
        copiedTimeoutRef.current = null;
      }, 1500);
    } catch (err) {
      logger.error('Failed to copy token to clipboard', { error: err });
    }
  };

  const handleDismissToken = (): void => {
    clearCopiedTimeout();
    setCreatedToken(null);
    setCopied(false);
  };

  const handleConfirmDeleteKey = async (keyId: string): Promise<void> => {
    if (deletingKeyId) return;
    try {
      setDeletingKeyId(keyId);
      setKeysError(null);
      const res = await fetchBackendUrl(
        `${accountPath}/api-keys/${encodeURIComponent(keyId)}`,
        {
          method: 'DELETE',
          headers: {
            Accept: 'application/json',
          },
        },
      );
      if (res.status !== 204) {
        throw new Error(
          await readServiceAccountApiError(res, KEYS_GENERIC_ERROR),
        );
      }
      setKeys((prev) => prev.filter((key) => key.id !== keyId));
      setAccount((prev) =>
        prev
          ? { ...prev, apiKeyCount: Math.max(0, prev.apiKeyCount - 1) }
          : prev,
      );
      setPendingDeleteKeyId(null);
    } catch (err) {
      logger.error('Failed to revoke service-account API key', { error: err });
      setKeysError(
        err instanceof Error && err.message ? err.message : KEYS_GENERIC_ERROR,
      );
    } finally {
      setDeletingKeyId(null);
    }
  };

  // -- Render ----------------------------------------------------------------

  if (detailStatus === 'not-found') {
    return (
      <section className="flex flex-col gap-4">
        <BackToListLink />
        <Surface
          gap="tight"
          variant="outline"
          corner="8"
          padding="roomy"
          className="text-center"
        >
          <p className="text-s font-medium fg-primary">
            Service account not found.
          </p>
          <p className="text-s fg-secondary">
            It may have been removed, or the link may be incorrect.
          </p>
        </Surface>
      </section>
    );
  }

  if (detailStatus === 'loading') {
    return (
      <section className="flex flex-col gap-4">
        <BackToListLink />
        <p className="text-s fg-secondary">Loading service account…</p>
      </section>
    );
  }

  if (detailStatus === 'error' || !account) {
    return (
      <section className="flex flex-col gap-4">
        <BackToListLink />
        <ErrorBanner
          errorSource="service-account-load"
          className=""
          error={accountError ?? GENERIC_ERROR}
        />
        <div>
          <Button
            size="compact"
            onClick={() => {
              void loadAccount();
              void loadKeys();
            }}
          >
            Try again
          </Button>
        </div>
      </section>
    );
  }

  const isActive = account.status === 'ACTIVE';

  return (
    <section className="flex flex-col gap-6">
      <BackToListLink />

      <header className="flex flex-wrap items-start justify-between gap-3">
        <Stack gap="tight" className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Heading level={2} variant="page" truncate>
              {account.name}
            </Heading>
            <Badge tone={SERVICE_ACCOUNT_STATUS_BADGE[account.status].tone}>
              {SERVICE_ACCOUNT_STATUS_BADGE[account.status].label}
            </Badge>
          </div>
          <p className="text-s fg-secondary">{account.email}</p>
          <p className="text-xs fg-secondary">
            Created {formatServiceAccountDateTime(account.createdAt)} · Updated{' '}
            {formatServiceAccountDateTime(account.updatedAt)}
          </p>
        </Stack>
        {isActive ? (
          <Button
            variant="ghost-destructive"
            size="compact"
            onClick={() => setPendingStatusChange('INACTIVE')}
            disabled={changingStatus || saving}
            data-testid="service-account-deactivate"
          >
            Deactivate
          </Button>
        ) : (
          <Button
            size="compact"
            onClick={() => setPendingStatusChange('ACTIVE')}
            disabled={changingStatus || saving}
            data-testid="service-account-reactivate"
          >
            Reactivate
          </Button>
        )}
      </header>

      <ErrorBanner
        errorSource="service-account-update"
        className=""
        error={accountError}
      />

      <Surface variant="elevated" corner="16">
        <form onSubmit={handleSave} className="flex flex-col gap-4 p-5">
          <Heading level={3} variant="title">
            Details
          </Heading>
          <FormField label="Name">
            {(control) => (
              <TextInput
                {...control}
                type="text"
                required
                maxLength={256}
                value={name}
                onChange={(e) => setName(e.target.value)}
                data-testid="service-account-name"
              />
            )}
          </FormField>
          <FormField label="Role">
            {(control) => (
              <Select
                {...control}
                options={SERVICE_ACCOUNT_ROLE_OPTIONS}
                value={role}
                onValueChange={(value) => {
                  const parsedRole = serviceAccountRoleSchema.safeParse(value);
                  if (parsedRole.success) setRole(parsedRole.data);
                }}
                data-testid="service-account-role"
              />
            )}
          </FormField>
          <div>
            <Button
              // The open create-key form owns the one primary action.
              variant={creatingKey ? 'secondary' : 'primary'}
              size="compact"
              type="submit"
              disabled={!canSave}
              data-testid="service-account-save"
            >
              {saving ? 'Saving…' : 'Save changes'}
            </Button>
          </div>
        </form>
      </Surface>

      <Surface variant="elevated" corner="16">
        <div className="flex flex-col gap-4 p-5">
          <header className="flex flex-wrap items-start justify-between gap-3">
            <Stack gap="tight">
              <Heading
                level={3}
                variant="title"
                ref={keysHeadingRef}
                tabIndex={-1}
              >
                API keys
                <span
                  className="pl-2 font-normal fg-secondary"
                  data-testid="service-account-key-count"
                >
                  {account.apiKeyCount === 1
                    ? '1 API key'
                    : `${account.apiKeyCount} API keys`}
                </span>
              </Heading>
              <p className="max-w-xl text-s fg-secondary">
                Keys authenticate this service account. New keys are shown once
                and stored only as a secure hash.
              </p>
            </Stack>
            {!creatingKey && !createdToken && (
              <Button
                size="compact"
                onClick={() => {
                  setCreatingKey(true);
                  setNewKeyName('');
                  setKeysError(null);
                }}
                data-testid="service-account-create-key"
              >
                <Plus size={14} />
                Create API key
              </Button>
            )}
          </header>

          <ErrorBanner
            errorSource="service-account-detail-panel-keys"
            className=""
            error={keysError}
          />

          {createdToken && (
            <Surface
              gap="item"
              variant="subtle"
              corner="8"
              padding="default"
              aria-live="polite"
              data-testid="service-account-token-reveal"
            >
              <Stack gap="tight">
                <p className="text-s font-medium fg-primary">
                  Copy this API key now. It will not be shown again.
                </p>
                <p className="text-xs fg-secondary">
                  Name: {createdToken.userApiKey.name}
                </p>
              </Stack>
              <div className="flex items-center gap-2">
                <Surface
                  variant="base"
                  corner="8"
                  className="flex-1 overflow-x-auto"
                >
                  <code className="block px-3 py-2 font-mono text-xs fg-primary">
                    {createdToken.token}
                  </code>
                </Surface>
                <Button size="compact" onClick={() => void handleCopyToken()}>
                  <Copy size={14} />
                  {copied ? 'Copied' : 'Copy'}
                </Button>
                <Button size="compact" onClick={handleDismissToken}>
                  Done
                </Button>
              </div>
            </Surface>
          )}

          {creatingKey && (
            <form
              onSubmit={handleSubmitCreateKey}
              className="flex flex-col gap-3"
            >
              <FormField label="Name">
                {(control) => (
                  <TextInput
                    {...control}
                    type="text"
                    autoFocus
                    required
                    maxLength={256}
                    value={newKeyName}
                    onChange={(e) => setNewKeyName(e.target.value)}
                    data-testid="service-account-key-name"
                  />
                )}
              </FormField>
              <div className="flex items-center gap-2">
                <Button
                  variant="primary"
                  size="compact"
                  type="submit"
                  disabled={submittingKey || !newKeyName.trim()}
                  data-testid="service-account-key-submit"
                >
                  {submittingKey ? 'Creating…' : 'Create API key'}
                </Button>
                <Button
                  size="compact"
                  onClick={() => {
                    setCreatingKey(false);
                    setNewKeyName('');
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          )}

          {keysStatus === 'loading' && (
            <p className="text-s fg-secondary">Loading API keys…</p>
          )}
          {keysStatus === 'error' && (
            <div>
              <Button size="compact" onClick={() => void loadKeys()}>
                Try again
              </Button>
            </div>
          )}
          {keysStatus === 'ready' && keys.length === 0 && !creatingKey && (
            <EmptyStateRow title="No API keys yet." />
          )}
          {keysStatus === 'ready' && keys.length > 0 && (
            <Surface variant="outline" corner="8">
              <ul className="divide-y">
                {keys.map((key) => (
                  <ServiceAccountApiKeyRow
                    key={key.id}
                    apiKey={key}
                    deleting={deletingKeyId === key.id}
                    onRequestDelete={() => setPendingDeleteKeyId(key.id)}
                  />
                ))}
              </ul>
            </Surface>
          )}
        </div>
      </Surface>

      {pendingStatusChange && (
        <ConfirmDialog
          title={
            pendingStatusChange === 'INACTIVE'
              ? 'Deactivate service account'
              : 'Reactivate service account'
          }
          message={
            pendingStatusChange === 'INACTIVE' ? (
              <>
                Deactivating <strong>{account.name}</strong> immediately rejects
                all of its existing API keys. You can reactivate the account
                later to restore them.
              </>
            ) : (
              <>
                Reactivating <strong>{account.name}</strong> restores all of its
                existing API keys immediately.
              </>
            )
          }
          confirmLabel={
            pendingStatusChange === 'INACTIVE' ? 'Deactivate' : 'Reactivate'
          }
          busyLabel={
            pendingStatusChange === 'INACTIVE'
              ? 'Deactivating…'
              : 'Reactivating…'
          }
          busy={changingStatus}
          destructive={pendingStatusChange === 'INACTIVE'}
          onConfirm={() => void handleConfirmStatusChange()}
          onCancel={() => setPendingStatusChange(null)}
          dataTestId="service-account-status-confirm"
        />
      )}

      {pendingDeleteKeyId && (
        <ConfirmDialog
          title="Revoke API key"
          message={
            <>
              Revoking{' '}
              <strong>
                {keys.find((key) => key.id === pendingDeleteKeyId)?.name ??
                  'this API key'}
              </strong>{' '}
              immediately rejects requests using it. This cannot be undone.
            </>
          }
          confirmLabel="Revoke"
          busyLabel="Revoking…"
          busy={deletingKeyId === pendingDeleteKeyId}
          destructive
          onConfirm={() => void handleConfirmDeleteKey(pendingDeleteKeyId)}
          onCancel={() => setPendingDeleteKeyId(null)}
          restoreFocusRef={keysHeadingRef}
          dataTestId="service-account-key-revoke-confirm"
        />
      )}
    </section>
  );
}

function BackToListLink(): JSX.Element {
  return (
    <div>
      <Link
        href="/admin/service-accounts"
        data-testid="service-account-back"
        className="inline-flex items-center gap-2 text-s font-medium fg-secondary transition-colors hover:fg-primary"
      >
        <ArrowLeft size={14} />
        Service accounts
      </Link>
    </div>
  );
}

interface ServiceAccountApiKeyRowProps {
  apiKey: ServiceAccountApiKeyListItem;
  deleting: boolean;
  onRequestDelete: () => void;
}

/**
 * Presentational row for a single service-account API key: name, creation /
 * IP / last-used metadata, and the revoke affordance. Exported for unit
 * tests.
 */
export function ServiceAccountApiKeyRow({
  apiKey,
  deleting,
  onRequestDelete,
}: ServiceAccountApiKeyRowProps): JSX.Element {
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0">
        <p className="truncate text-s font-medium fg-primary">{apiKey.name}</p>
        <p className="text-xs fg-secondary">
          {formatServiceAccountApiKeyMetadata(apiKey)}
        </p>
      </div>
      <Button
        variant="ghost-destructive"
        size="compact"
        onClick={onRequestDelete}
        disabled={deleting}
        data-testid={`service-account-key-revoke-${apiKey.id}`}
      >
        <Trash2 size={14} />
        {deleting ? 'Revoking…' : 'Revoke'}
      </Button>
    </li>
  );
}
