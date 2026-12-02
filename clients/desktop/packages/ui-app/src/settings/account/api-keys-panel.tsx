'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type JSX,
} from 'react';
import {
  Button,
  FormField,
  DialogModal,
  ErrorBanner,
  SettingsAddRow,
  SettingsListItemRow,
  SettingsMarkLabel,
  SettingsRowsGroup,
  SettingsRowsSection,
  Surface,
  TextInput,
} from '@canopy/ui-shared/components';
import { Copy, KeyIcon } from '@canopy/ui-shared/icons/AppIcons';
import { formatDate, formatDateTime } from '@canopy/ui-shared/lib';
import type {
  UserApiKeyListItem,
  UserApiKeySource,
} from '@canopy/protocol/settings/account';
import {
  useSettingsClient,
  useSettingsHost,
  useSettingsPrivacy,
} from '../host';
import { sessionLastActive } from './active-sessions-section';
import { withPrivacyClass } from './privacy-class';
import { useSettingsErrorCopy } from '../errors';
import type { SettingsFailure } from '../errors';

const API_KEYS_ERROR_SCOPE = 'api-keys-panel';

/**
 * Human-facing label for each key provenance value the list shows:
 *
 * - `MANUAL`: created by a user through the API-keys UI.
 * - `OAUTH_DESKTOP`: minted by the desktop OAuth-style sign-in flow.
 *
 * Raw tokens and SHA-256 hashes are NEVER part of a list row — only the
 * metadata needed to render rows, surface provenance, and identify keys for
 * deletion. A created key's `token` is the only raw `csk_…` value ever sent
 * to the client; the panel keeps it strictly in component state and clears
 * it on `Done` / unmount. It is never written to localStorage /
 * sessionStorage / IndexedDB.
 */
const SOURCE_LABELS: Partial<Record<UserApiKeySource, string>> = {
  MANUAL: 'Manual',
  OAUTH_DESKTOP: 'Desktop OAuth',
};

type PanelStatus = 'loading' | 'ready' | 'error';

/** A failure's row, between the keys and the Create key row. */
const KEY_DETAIL_CLASS = 'flex flex-col gap-3';

/**
 * Build the per-key metadata line:
 * `Created {createdAt} · {sourceLabel} · IP {createdIpOrUnknown} · {lastUsedText}`
 *
 * - `createdIpOrUnknown` is the raw IP string or `Unknown` when absent.
 * - `lastUsedText` is `Last used {lastUsedAt}` or `Never used`.
 */
export function formatApiKeyMetadata(key: UserApiKeyListItem): string {
  const sourceLabel = SOURCE_LABELS[key.source] ?? key.source;
  const createdIpOrUnknown =
    key.createdIp && key.createdIp.trim().length > 0
      ? key.createdIp
      : 'Unknown';
  const lastUsedText = key.lastUsedAt
    ? `Last used ${formatDateTime(key.lastUsedAt)}`
    : 'Never used';
  return `Created ${formatDateTime(key.createdAt)} · ${sourceLabel} · IP ${createdIpOrUnknown} · ${lastUsedText}`;
}

/**
 * The Account page's API keys section: the keys other tools sign in with, in
 * a section of their own under Sign-in and security.
 */
export function ApiKeysPanel(): JSX.Element {
  return (
    <SettingsRowsSection title="API keys" dataTestId="account-api-keys">
      <SettingsRowsGroup>
        <ApiKeysManager />
      </SettingsRowsGroup>
    </SettingsRowsSection>
  );
}

/**
 * The API keys rows: one row per key, then the Create key row. Creating a key
 * happens in a dialog (Daniil, 2026-11-26): its name, then the new key's
 * one-time copy. Every row is a direct child of the caller's settings box.
 */
export function ApiKeysManager(): JSX.Element {
  const client = useSettingsClient();
  const host = useSettingsHost();
  const logger = useMemo(() => host.logger(API_KEYS_ERROR_SCOPE), [host]);
  const errorCopy = useSettingsErrorCopy(API_KEYS_ERROR_SCOPE);
  const { blockClassName } = useSettingsPrivacy();
  const [status, setStatus] = useState<PanelStatus>('loading');
  const [keys, setKeys] = useState<UserApiKeyListItem[]>([]);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [createError, setCreateError] = useState<SettingsFailure | null>(null);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [createdToken, setCreatedToken] = useState<{
    token: string;
    userApiKey: UserApiKeyListItem;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const copiedTimeoutRef = useRef<number | null>(null);
  const createFormId = useId();
  const createNameId = useId();

  const clearCopiedTimeout = useCallback((): void => {
    if (copiedTimeoutRef.current) {
      window.clearTimeout(copiedTimeoutRef.current);
      copiedTimeoutRef.current = null;
    }
  }, []);

  // Counts the reads of the list: only the newest one's answer is used. A
  // key created or deleted here reads again, so a read that started before
  // the change cannot put the old list back.
  const readRef = useRef(0);

  const refresh = useCallback(async (): Promise<void> => {
    const read = ++readRef.current;
    try {
      // A read after the first keeps the rows it already shows.
      setStatus((current) => (current === 'ready' ? 'ready' : 'loading'));
      setLoadError(null);
      setError(null);
      const data = await client.read('account.apiKeys.list', {});
      if (read !== readRef.current) return;
      setKeys(Array.isArray(data) ? data : []);
      setStatus('ready');
    } catch (err: unknown) {
      if (read !== readRef.current) return;
      setStatus('error');
      setLoadError(errorCopy.loadFailure(err));
    }
  }, [client, errorCopy]);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void refresh();
    }, 0);
    return (): void => {
      window.clearTimeout(timeoutId);
      // A page kept alive hidden reads again when it shows: that read
      // answers for one still out.
      readRef.current += 1;
    };
  }, [refresh]);

  useEffect(() => {
    return (): void => {
      // "Copied" ends with its timer: a desktop Settings page keeps this
      // mounted while it is hidden, and shows it again with this state.
      if (copiedTimeoutRef.current) setCopied(false);
      clearCopiedTimeout();
    };
  }, [clearCopiedTimeout]);

  const handleStartCreate = (): void => {
    setCreating(true);
    setNewName('');
    setCreateError(null);
  };

  const handleCancelCreate = (): void => {
    setCreating(false);
    setNewName('');
    setCreateError(null);
  };

  const handleSubmitCreate = async (
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    const name = newName.trim();
    if (!name) return;
    try {
      setSubmitting(true);
      setCreateError(null);
      const data = await client.write('account.apiKeys.create', { name });
      setCreatedToken({ token: data.token, userApiKey: data.userApiKey });
      setKeys((prev) => [data.userApiKey, ...prev]);
      setCreating(false);
      setNewName('');
      void refresh();
    } catch (err: unknown) {
      setCreateError(
        errorCopy.actionFailure(err, { action: 'create the API key' }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopy = async (): Promise<void> => {
    if (!createdToken) return;
    try {
      await navigator.clipboard.writeText(createdToken.token);
      clearCopiedTimeout();
      setCopied(true);
      copiedTimeoutRef.current = window.setTimeout(() => {
        setCopied(false);
        copiedTimeoutRef.current = null;
      }, 1500);
    } catch (err: unknown) {
      logger.error('Failed to copy token to clipboard', { error: err });
    }
  };

  const handleDoneToken = (): void => {
    clearCopiedTimeout();
    setCreatedToken(null);
    setCopied(false);
  };

  const handleRequestDelete = (id: string): void => {
    setPendingDeleteId(id);
  };

  const handleCancelDelete = (): void => {
    setPendingDeleteId(null);
  };

  const handleConfirmDelete = async (id: string): Promise<void> => {
    try {
      setDeletingId(id);
      setError(null);
      await client.write('account.apiKeys.revoke', { apiKeyId: id });
      setKeys((prev) => prev.filter((k) => k.id !== id));
      setPendingDeleteId(null);
      void refresh();
    } catch (err: unknown) {
      setError(errorCopy.actionFailure(err, { action: 'revoke the API key' }));
    } finally {
      setDeletingId(null);
    }
  };

  // A desktop app's sign-in is a session, listed under Active sessions.
  const listedKeys = keys.filter((key) => key.source !== 'OAUTH_DESKTOP');
  return (
    <>
      {status === 'ready'
        ? listedKeys.map((key) => (
            <ApiKeyRow
              key={key.id}
              apiKey={key}
              sameName={listedKeys.some(
                (other) => other.id !== key.id && other.name === key.name,
              )}
              pendingDelete={pendingDeleteId === key.id}
              deleting={deletingId === key.id}
              onRequestDelete={handleRequestDelete}
              onConfirmDelete={(id) => void handleConfirmDelete(id)}
              onCancelDelete={handleCancelDelete}
            />
          ))
        : null}
      {/* A failed load or a failed removal takes a row of its own, between
          the keys and the add row. */}
      {loadError !== null || error !== null ? (
        <div
          className="flex flex-col gap-3"
          data-testid="account-api-keys-form"
        >
          {loadError !== null ? (
            <div className={KEY_DETAIL_CLASS}>
              <ErrorBanner
                errorSource="api-keys-manager-load"
                className=""
                error={loadError.copy}
                details={loadError.details}
                onRetry={() => void refresh()}
              />
            </div>
          ) : null}
          {error !== null ? (
            <div className={KEY_DETAIL_CLASS}>
              <ErrorBanner
                errorSource="api-keys-manager"
                className=""
                error={error.copy}
                details={error.details}
              />
            </div>
          ) : null}
        </div>
      ) : null}
      <SettingsAddRow
        label="Create key"
        onClick={handleStartCreate}
        data-testid="account-api-keys-create"
      />
      {createdToken !== null ? (
        <DialogModal
          title="API key created"
          subtitle="Copy this key now. It will not be shown again."
          maxWidth="sm"
          onClose={handleDoneToken}
          dataTestId="account-api-keys-created-dialog"
          footer={
            <>
              <Button size="compact" onClick={() => void handleCopy()}>
                <Copy size={14} aria-hidden="true" />
                {copied ? 'Copied' : 'Copy'}
              </Button>
              <Button
                size="compact"
                variant="primary"
                onClick={handleDoneToken}
              >
                Done
              </Button>
            </>
          }
        >
          <FormField label={createdToken.userApiKey.name}>
            <Surface
              variant="card"
              size="small"
              className="overflow-hidden"
              aria-live="polite"
            >
              <code
                className={withPrivacyClass(
                  // The whole key shows, wrapped: nothing to scroll for.
                  'block break-all px-3 py-2 font-mono text-xs fg-primary',
                  blockClassName,
                )}
                data-testid="account-api-keys-created-token"
              >
                {createdToken.token}
              </code>
            </Surface>
          </FormField>
        </DialogModal>
      ) : creating ? (
        <DialogModal
          title="Create API key"
          maxWidth="sm"
          onClose={handleCancelCreate}
          dataTestId="account-api-keys-create-dialog"
          footer={
            <>
              <Button size="compact" onClick={handleCancelCreate}>
                Cancel
              </Button>
              <Button
                type="submit"
                form={createFormId}
                size="compact"
                variant="primary"
                disabled={!newName.trim()}
                loading={submitting}
                loadingLabel="Creating…"
                loadingSpinnerOnly
                data-testid="account-api-keys-create-submit"
              >
                Create key
              </Button>
            </>
          }
        >
          {/* A small form, like the other add dialogs: the label over its
              field, in one column. */}
          <form
            id={createFormId}
            onSubmit={(event) => void handleSubmitCreate(event)}
            className="flex flex-col gap-4"
          >
            <ErrorBanner
              errorSource="api-keys-manager-create"
              className=""
              error={createError?.copy}
              details={createError?.details}
            />
            <FormField label="Name" id={createNameId}>
              <TextInput
                id={createNameId}
                density="settings"
                type="text"
                autoFocus
                required
                maxLength={256}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                data-testid="account-api-keys-create-name"
              />
            </FormField>
          </form>
        </DialogModal>
      ) : null}
    </>
  );
}

interface ApiKeyRowProps {
  apiKey: UserApiKeyListItem;
  /** Another listed key has this key's name. */
  sameName?: boolean;
  pendingDelete: boolean;
  deleting: boolean;
  onRequestDelete: (id: string) => void;
  onConfirmDelete: (id: string) => void;
  onCancelDelete: () => void;
}

/**
 * Presentational row for a single API key. Renders the key name, the
 * provenance/IP/last-used metadata line, and the delete affordance. Kept as a
 * standalone export so it can be unit-tested without driving the list-loading
 * fetch in {@link ApiKeysPanel}.
 */
export function ApiKeyRow({
  apiKey,
  sameName = false,
  pendingDelete,
  deleting,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
}: ApiKeyRowProps): JSX.Element {
  // A key of the list: its name and when it was last used, and its delete
  // asked in place.
  return (
    <SettingsListItemRow
      // The key's mark, its name, and one plain line like a session's row:
      // when it was last used. The full record (created, source, IP) stays
      // out of the list.
      label={
        <SettingsMarkLabel
          mark={<KeyIcon size="md" className="shrink-0" />}
          title={
            <span className="block truncate" title={apiKey.name}>
              {apiKey.name}
            </span>
          }
          subtitle={
            // Keys that share a name are told apart by the day each was made.
            sameName
              ? `${sessionLastActive(apiKey.lastUsedAt)} · Created ${formatDate(apiKey.createdAt)}`
              : sessionLastActive(apiKey.lastUsedAt)
          }
        />
      }
      dataTestId={`account-api-key-${apiKey.id}`}
      control={
        pendingDelete ? (
          <>
            <Button
              size="compact"
              variant="destructive"
              onClick={() => onConfirmDelete(apiKey.id)}
              loading={deleting}
              loadingLabel="Deleting…"
              loadingSpinnerOnly
            >
              Delete
            </Button>
            <Button size="compact" onClick={onCancelDelete} disabled={deleting}>
              Cancel
            </Button>
          </>
        ) : undefined
      }
      {...(pendingDelete
        ? {}
        : {
            onRemove: () => onRequestDelete(apiKey.id),
            removeLabel: `Delete ${apiKey.name}`,
          })}
    />
  );
}
