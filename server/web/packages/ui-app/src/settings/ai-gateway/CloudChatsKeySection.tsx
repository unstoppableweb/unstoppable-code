'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_ROW_CLASS,
  SETTINGS_CARD_SUBTITLE_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import {
  Button,
  ErrorBanner,
  Heading,
  TextInput,
} from '@canopy/ui-shared/components';
import type { SettingsOperationResult } from '@canopy/protocol/settings';
import {
  SettingsConfirmDialog,
  useSettingsClient,
  useSettingsPrivacy,
} from '../host';
import {
  settingsErrorFacts,
  useSettingsErrorCopy,
  type KnownSettingsError,
  type SettingsFailure,
} from '../errors';
import { AI_GATEWAY_ERROR_SCOPE } from './ai-gateway-copy';

export type CloudKeyStatus =
  SettingsOperationResult<'organization.settings.ai-gateway.cloud-key.read'>['status'];

// One line per stored state; `stale_url` is a key saved for an older address.
const STATUS_COPY: Record<CloudKeyStatus, string> = {
  none: 'Add your key so cloud chats can use this gateway.',
  saved: 'Key saved for cloud chats.',
  rejected: "Your gateway didn't accept your saved key. Save a new one.",
  stale_url:
    'The gateway address changed since you saved your key. Save it again.',
};

// An address that isn't public HTTPS fails the server's probe as unreachable.
const SAVE_ERRORS: readonly KnownSettingsError[] = [
  {
    serverCode: 'key_rejected',
    copy: "Couldn't save your key. Your gateway didn't accept it.",
  },
  {
    serverCode: 'gateway_unreachable',
    copy: "Couldn't reach your gateway. Cloud chats need a public HTTPS address.",
  },
  {
    serverCode: 'gateway_off',
    copy: "Couldn't save your key. This AI gateway is turned off.",
  },
  {
    serverCode: 'gateway_changed',
    copy: "Couldn't save your key. The gateway changed while it was being checked. Try again.",
  },
  {
    serverCode: 'key_changed',
    copy: "Couldn't save your key. It was saved or removed somewhere else at the same time. Try again.",
  },
];

/** Codes after which the status on screen may be out of date. */
const REFRESH_CODES: ReadonlySet<string | undefined> = new Set([
  'gateway_changed',
  'key_changed',
]);

export type CloudChatsKeyState = CloudKeyStatus | 'off';

function gatewayChanged(expected?: string, actual?: string | null): boolean {
  return expected !== undefined && actual !== undefined && expected !== actual;
}

/**
 * The member's cloud chats key state for this organization's gateway, whether
 * or not the gateway is on: `off` while cloud keys are off (the key routes
 * answer 404), `null` until the read answers or when it fails for another
 * reason. The setter takes a status the key section just saved or removed.
 */
export function useCloudChatsKeyState(
  organizationId: string | undefined,
  sectionVisible: boolean,
  gatewayId?: string,
  baseUrl?: string,
  revision?: number,
  onGatewayChanged?: () => void,
): readonly [
  CloudChatsKeyState | null,
  (status: CloudChatsKeyState | null) => void,
] {
  const client = useSettingsClient();
  const scope = JSON.stringify([organizationId, gatewayId, baseUrl, revision]);
  const [state, setState] = useState<{
    scope: string;
    status: CloudChatsKeyState;
  } | null>(null);
  const report = useCallback(
    (status: CloudChatsKeyState | null): void => {
      setState(status === null ? null : { scope, status });
    },
    [scope],
  );
  useEffect(() => {
    if (organizationId === undefined || sectionVisible) return;
    let cancelled = false;
    void client
      .read('organization.settings.ai-gateway.cloud-key.read', {
        organizationId,
      })
      .then(
        (result) => {
          if (cancelled) return;
          if (gatewayChanged(gatewayId, result.gatewayId)) {
            report(null);
            onGatewayChanged?.();
            return;
          }
          report(result.status);
        },
        (err: unknown) => {
          if (!cancelled && settingsErrorFacts(err).status === 404)
            report('off');
        },
      );
    return (): void => {
      cancelled = true;
    };
  }, [
    client,
    organizationId,
    sectionVisible,
    report,
    gatewayId,
    onGatewayChanged,
  ]);
  return [state?.scope === scope ? state.status : null, report];
}

/**
 * The member's own key for cloud chats, saved on the server for this
 * organization's gateway (Personal included). Cloud chats can't reach a
 * device's secure storage, so this is separate from any desktop key. The
 * routes answer 404 while cloud keys are off, and the section then renders
 * nothing. It needs only the organization id and a settings host, so it can
 * also mount outside the settings page, such as in a dialog.
 */
interface CloudChatsKeyProps {
  readonly personal: boolean;
  readonly organizationId: string;
  readonly gatewayName?: string;
  /** Re-reads the status when the gateway address changes. */
  readonly baseUrl?: string;
  /**
   * The default gateway's id in the owner's list (CAN-10012), so a key saves
   * only for it, even beside another gateway at the same URL.
   */
  readonly gatewayId?: string;
  /** Re-reads the status after a key is saved elsewhere on the page. */
  readonly revision?: number;
  readonly onInvalidate: () => void;
  readonly onGatewayChanged?: () => void;
  /** Told every status the section settles on, read or written. */
  readonly onStatusChange?: (status: CloudChatsKeyState | null) => void;
}

export function CloudChatsKeySection(props: CloudChatsKeyProps): JSX.Element {
  return (
    <CloudChatsKeyForm
      key={JSON.stringify([
        props.organizationId,
        props.gatewayId,
        props.baseUrl,
      ])}
      {...props}
    />
  );
}

function CloudChatsKeyForm({
  personal,
  organizationId,
  baseUrl,
  gatewayId,
  gatewayName,
  revision,
  onInvalidate,
  onGatewayChanged,
  onStatusChange,
}: CloudChatsKeyProps): JSX.Element | null {
  const client = useSettingsClient();
  const { maskClassName } = useSettingsPrivacy();
  const errorCopy = useSettingsErrorCopy(AI_GATEWAY_ERROR_SCOPE);
  const [status, setStatus] = useState<CloudKeyStatus | 'loading' | 'off'>(
    'loading',
  );
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null);
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const sectionError = loadError ?? (confirming ? null : error);
  const saved = status === 'saved' && !replacing;
  const [reads, setReads] = useState(0);
  const busyRef = useRef(false);
  // Bumped by every save or removal, so a read that started earlier can't
  // replace the status the mutation returned.
  const readGenerationRef = useRef(0);
  const reportRef = useRef<CloudChatsKeyProps['onStatusChange'] | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLButtonElement>(null);
  const focusPending = useRef(false);

  useLayoutEffect(() => {
    reportRef.current = onStatusChange;
    return (): void => {
      reportRef.current = null;
    };
  }, [onStatusChange]);

  useEffect(() => {
    if (!focusPending.current || busy !== null) return;
    focusPending.current = false;
    (saved ? replaceRef.current : inputRef.current)?.focus();
  }, [busy, saved]);

  const edit = (next: boolean): void => {
    setKey('');
    setError(null);
    focusPending.current = true;
    setReplacing(next);
  };

  useEffect(() => {
    const generation = readGenerationRef.current;
    const stale = (): boolean => generation !== readGenerationRef.current;
    setLoadError(null);
    void client
      .read('organization.settings.ai-gateway.cloud-key.read', {
        organizationId,
      })
      .then(
        (result) => {
          if (stale()) return;
          if (gatewayChanged(gatewayId, result.gatewayId)) {
            setStatus('loading');
            setKey('');
            setConfirming(false);
            setReplacing(false);
            setLoadError({
              copy: 'The default gateway changed. Refresh settings to see the current gateway.',
            });
            onStatusChange?.(null);
            onGatewayChanged?.();
            return;
          }
          setStatus(result.status);
          onStatusChange?.(result.status);
        },
        (err: unknown) => {
          if (stale()) return;
          if (settingsErrorFacts(err).status === 404) {
            setStatus('off');
            onStatusChange?.('off');
          } else {
            setLoadError(errorCopy.loadFailure(err));
          }
        },
      );
    return (): void => {
      readGenerationRef.current += 1;
    };
  }, [
    client,
    errorCopy,
    organizationId,
    baseUrl,
    revision,
    reads,
    gatewayId,
    onGatewayChanged,
    onStatusChange,
  ]);

  const run = async (
    action: 'save' | 'remove',
    call: () => Promise<{ status: CloudKeyStatus }>,
  ): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    readGenerationRef.current += 1;
    setBusy(action);
    setError(null);
    // The banner shows this action's outcome, not an older failed re-read.
    setLoadError(null);
    try {
      const result = await call();
      if (reportRef.current === null) {
        onInvalidate();
        return;
      }
      readGenerationRef.current += 1;
      setLoadError(null);
      setStatus(result.status);
      reportRef.current?.(result.status);
      setConfirming(false);
      edit(false);
    } catch (err) {
      if (reportRef.current === null) return;
      setError(
        errorCopy.actionFailure(err, {
          action:
            action === 'remove'
              ? 'remove your cloud chat keys'
              : 'save your key',
          known: SAVE_ERRORS,
        }),
      );
      if (REFRESH_CODES.has(settingsErrorFacts(err).serverCode))
        setReads((count) => count + 1);
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const save = (): void => {
    const apiKey = key.trim();
    if (!apiKey) return;
    void run('save', () =>
      client.write('organization.settings.ai-gateway.cloud-key.save', {
        organizationId,
        apiKey,
        ...(baseUrl === undefined ? {} : { expectedBaseUrl: baseUrl }),
        ...(gatewayId === undefined ? {} : { expectedGatewayId: gatewayId }),
      }),
    );
  };

  if (status === 'off') return null;
  if (status === 'loading' && loadError === null) return null;

  return (
    <section className={SETTINGS_CARD_CLASS} data-testid="ai-gateway-cloud-key">
      <div className="flex min-w-0 flex-col gap-1">
        <Heading level={2} variant="section">
          Cloud chats
        </Heading>
        {/* Your provider bills the model; the cloud machine is still ours. */}
        <p
          className={SETTINGS_CARD_SUBTITLE_CLASS}
          data-testid="ai-gateway-cloud-key-credits"
        >
          Cloud chats on your gateway&apos;s models still use AI Credits for the
          cloud machine they run on.
        </p>
      </div>
      <ErrorBanner
        errorSource="cloud-chats-key-section"
        error={sectionError?.copy}
        details={sectionError?.details}
        onRetry={
          loadError ? (): void => setReads((count) => count + 1) : undefined
        }
      />
      {status === 'loading' ? null : (
        <div className={SETTINGS_CARD_GROUP_CLASS}>
          <div className={SETTINGS_CARD_ROW_CLASS}>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-s font-medium fg-primary wrap-anywhere">
                API key
                {gatewayName ? (
                  <>
                    {' '}
                    for <span className={maskClassName}>{gatewayName}</span>
                  </>
                ) : null}
              </span>
              <p
                role="status"
                className="text-xs text-pretty fg-secondary"
                data-testid="ai-gateway-cloud-key-status"
              >
                {STATUS_COPY[status]}
              </p>
            </div>
            {saved ? (
              <Button
                ref={replaceRef}
                type="button"
                variant="secondary"
                size="compact"
                disabled={busy !== null}
                onClick={() => edit(true)}
              >
                Replace key
              </Button>
            ) : null}
            {status === 'none' || replacing ? null : (
              <Button
                type="button"
                variant="secondary"
                size="compact"
                disabled={busy !== null}
                data-testid="ai-gateway-cloud-key-remove"
                onClick={() => {
                  setError(null);
                  setConfirming(true);
                }}
              >
                Remove all my keys
              </Button>
            )}
          </div>
          {saved ? null : (
            <form
              className={SETTINGS_CARD_ROW_CLASS}
              onSubmit={(event) => {
                event.preventDefault();
                save();
              }}
            >
              <div className="min-w-0 flex-1">
                <TextInput
                  ref={inputRef}
                  density="settings"
                  mono
                  type="password"
                  aria-label="API key for cloud chats"
                  autoComplete="off"
                  value={key}
                  // Read-only, not disabled: disabling the focused field drops
                  // focus to the page when Enter saves.
                  readOnly={busy !== null}
                  data-testid="ai-gateway-cloud-key-input"
                  onChange={(event) => setKey(event.target.value)}
                />
              </div>
              {replacing ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  disabled={busy !== null}
                  onClick={() => edit(false)}
                >
                  Cancel
                </Button>
              ) : null}
              <Button
                type="submit"
                variant="primary"
                size="compact"
                disabled={busy === 'remove' || !key.trim()}
                loading={busy === 'save'}
                loadingLabel="Saving…"
                loadingSpinnerOnly
                data-testid="ai-gateway-cloud-key-save"
              >
                Save
              </Button>
            </form>
          )}
        </div>
      )}
      {confirming ? (
        <SettingsConfirmDialog
          destructive
          title={`Remove all your cloud chat keys for “${personal ? 'Personal' : 'this organization'}”?`}
          message="This removes your keys for the current and previous default gateways. Your desktop keys stay saved. You can’t undo this."
          confirmLabel="Remove keys"
          busyLabel="Removing…"
          busy={busy === 'remove'}
          errorSource="cloud-chats-key-remove"
          errorMessage={error?.copy}
          errorDetails={error?.details}
          restoreFocusRef={inputRef}
          onCancel={() => {
            setError(null);
            setConfirming(false);
          }}
          onConfirm={() =>
            void run('remove', () =>
              client.write(
                'organization.settings.ai-gateway.cloud-key.remove',
                { organizationId },
              ),
            )
          }
        />
      ) : null}
    </section>
  );
}
