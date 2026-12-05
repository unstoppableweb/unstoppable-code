'use client';

import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { browserTelemetry } from '@/lib/browser-telemetry';
import { useRouter } from 'next/navigation';
import { Button, Stack, Surface } from '@canopy/ui-shared/components';
import { clientLoggerFor } from '@/lib/client-logger';
import {
  clearDesktopAuthCallback,
  DESKTOP_AUTH_RECOVERY_PATH,
  readDesktopAuthCallbackParams,
} from '@/lib/desktop-auth-stash';
import {
  parseDesktopAuthParams,
  type DesktopAuthParams,
  type RawDesktopAuthParams,
} from '@/lib/desktop-auth-params';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { ErrorBanner } from '@canopy/ui-shared/components';
import { Fact, FactList } from '@canopy/ui-shared/primitives/FactList';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

export { parseDesktopAuthParams } from '@/lib/desktop-auth-params';
export type { DesktopAuthParams } from '@/lib/desktop-auth-params';

const logger = clientLoggerFor('desktop-auth-panel');

async function deriveDesktopOAuthCorrelationId(
  state: string | undefined,
): Promise<string | null> {
  if (!state) return null;
  try {
    const digest = await globalThis.crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(state),
    );
    return Array.from(new Uint8Array(digest).slice(0, 8), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  } catch {
    return null;
  }
}

function getErrorText(brandDisplayName: string): string {
  return `Unable to connect desktop app. Return to ${brandDisplayName} Desktop and try again.`;
}

function haveSameCoreDesktopAuthParams(
  left: DesktopAuthParams,
  right: DesktopAuthParams,
): boolean {
  return (
    left.state === right.state &&
    left.codeChallenge === right.codeChallenge &&
    left.codeChallengeMethod === right.codeChallengeMethod &&
    left.redirectUri === right.redirectUri &&
    left.clientName === right.clientName
  );
}

function restoreOptionalDesktopAuthParams(
  queryParams: DesktopAuthParams | null,
  stashedParams: DesktopAuthParams | null,
): DesktopAuthParams | null {
  if (!queryParams) return stashedParams;
  if (
    queryParams.guestLinkTicket ||
    !stashedParams?.guestLinkTicket ||
    !haveSameCoreDesktopAuthParams(queryParams, stashedParams)
  ) {
    return queryParams;
  }
  return {
    ...queryParams,
    guestLinkTicket: stashedParams.guestLinkTicket,
  };
}

/**
 * Which of the three fallbacks actually supplied the core desktop-auth params.
 * The server page logs its own `serverParamSource`, but it can only see `query`
 * and `recovery_cookie`: the tab-scoped `sessionStorage` stash is client-only,
 * so the final precedence among all three is knowable here and nowhere else.
 */
type ResolvedDesktopAuthParamSource =
  | 'query'
  | 'session_storage'
  | 'recovery_cookie'
  | 'unrecoverable';

function resolveDesktopAuthParamSource(
  queryParams: DesktopAuthParams | null,
  stashedParams: DesktopAuthParams | null,
  serverRecoveryParams: DesktopAuthParams | null,
): ResolvedDesktopAuthParamSource {
  // Mirrors the precedence used to compute `params` below: the core params
  // always come from the first non-null source, and the later sources only
  // ever graft the optional guest link ticket on top.
  if (queryParams) return 'query';
  if (stashedParams) return 'session_storage';
  if (serverRecoveryParams) return 'recovery_cookie';
  return 'unrecoverable';
}

interface DesktopAuthPanelProps {
  userName: string;
  brandDisplayName: string;
  apiNamespace: string;
  searchParams: RawDesktopAuthParams;
  recoverySearchParams?: RawDesktopAuthParams | null;
}

export function DesktopAuthPanel({
  userName,
  brandDisplayName,
  apiNamespace,
  searchParams,
  recoverySearchParams = null,
}: DesktopAuthPanelProps): JSX.Element {
  const router = useRouter();
  const queryParams = useMemo(
    () => parseDesktopAuthParams(searchParams),
    [searchParams],
  );
  const serverRecoveryParams = useMemo(
    () =>
      recoverySearchParams
        ? parseDesktopAuthParams(recoverySearchParams)
        : null,
    [recoverySearchParams],
  );
  // The server recovery params come from the continuation captured before the
  // sign-in redirect. Keep consulting the older sessionStorage fallback too,
  // both for in-flight sessions created before this server fallback shipped and
  // to recover optional guest metadata. Reading browser storage during render
  // would mismatch the server HTML, so it is published from a mount effect.
  const [stash, setStash] = useState<{
    checked: boolean;
    params: DesktopAuthParams | null;
  }>({ checked: false, params: null });
  useEffect(() => {
    if (queryParams?.guestLinkTicket) return;
    const restored = readDesktopAuthCallbackParams();
    const parsed = restored ? parseDesktopAuthParams(restored) : null;
    if (parsed) {
      logger.info('Restored desktop auth params from stashed callback');
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setStash({ checked: true, params: parsed });
  }, [queryParams]);
  const browserRecoveryParams = stash.params
    ? restoreOptionalDesktopAuthParams(stash.params, serverRecoveryParams)
    : serverRecoveryParams;
  const params = queryParams
    ? restoreOptionalDesktopAuthParams(
        restoreOptionalDesktopAuthParams(queryParams, serverRecoveryParams),
        stash.params,
      )
    : stash.checked
      ? browserRecoveryParams
      : null;
  const stashChecked = queryParams ? true : stash.checked;
  // Emit the resolved source exactly once per mount, as soon as every fallback
  // has been consulted. Diagnostics only: never log `state`, the code, the
  // verifier, or the guest link ticket itself.
  const paramSourceLogged = useRef(false);
  // The stash effect above bails out early when the query already carries a
  // guest link ticket, so `stash.checked` never flips in that case. Treat that
  // as settled too, otherwise the diagnostic would silently never fire.
  const paramResolutionSettled =
    stash.checked || Boolean(queryParams?.guestLinkTicket);
  const selectedState = params?.state;
  const resolvedParamSource = resolveDesktopAuthParamSource(
    queryParams,
    stash.params,
    serverRecoveryParams,
  );
  const guestLinkTicketRecovered =
    Boolean(params?.guestLinkTicket) && !queryParams?.guestLinkTicket;
  useEffect(() => {
    if (!paramResolutionSettled || paramSourceLogged.current) return;
    void deriveDesktopOAuthCorrelationId(selectedState)
      .then((correlationId) => {
        // Multiple renders can hash concurrently. Claim the single emission
        // only after hashing settles so effect cleanup (including React
        // StrictMode's mount probe) cannot permanently suppress it.
        if (paramSourceLogged.current) return;
        paramSourceLogged.current = true;
        const diagnostic = {
          correlationId,
          paramSource: resolvedParamSource,
          guestLinkTicketRecovered,
        };
        try {
          logger.info('desktop_oauth_param_source_resolved', diagnostic);
        } catch {
          // Client logging is best-effort and must not affect consent rendering.
        }
        try {
          browserTelemetry.addAction(
            'desktop_oauth_param_source_resolved',
            diagnostic,
          );
        } catch {
          // RUM collection is best-effort and must never affect consent rendering.
        }
      })
      .catch(() => undefined);
  }, [
    guestLinkTicketRecovered,
    paramResolutionSettled,
    resolvedParamSource,
    selectedState,
  ]);
  const serverRecoveryState = serverRecoveryParams?.state;
  useEffect(() => {
    if (
      !stash.checked ||
      !serverRecoveryState ||
      selectedState !== serverRecoveryState
    ) {
      return;
    }
    void fetch(DESKTOP_AUTH_RECOVERY_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ state: serverRecoveryState }),
    }).catch((err: unknown) => {
      logger.warn('Failed to consume desktop auth recovery cookie', {
        error: err,
      });
    });
  }, [selectedState, serverRecoveryState, stash.checked]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorText = getErrorText(brandDisplayName);

  const handleConnect = async (): Promise<void> => {
    if (!params) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetchBackendUrl(
        `/v1/${apiNamespace}/desktop-auth/authorize`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            state: params.state,
            codeChallenge: params.codeChallenge,
            codeChallengeMethod: params.codeChallengeMethod,
            redirectUri: params.redirectUri,
            clientName: params.clientName,
            ...(params.clientDeviceId
              ? { clientDeviceId: params.clientDeviceId }
              : {}),
            ...(params.clientVersion
              ? { clientVersion: params.clientVersion }
              : {}),
            ...(params.clientHostname
              ? { clientHostname: params.clientHostname }
              : {}),
            ...(params.guestLinkTicket
              ? { guestLinkTicket: params.guestLinkTicket }
              : {}),
          }),
        },
      );
      if (!res.ok) {
        throw new Error(`Unexpected status ${res.status}`);
      }
      const data = (await res.json()) as { redirectUrl?: unknown };
      if (
        typeof data.redirectUrl !== 'string' ||
        data.redirectUrl.length === 0
      ) {
        throw new Error('Authorization response missing redirectUrl');
      }
      clearDesktopAuthCallback();
      window.location.href = data.redirectUrl;
    } catch (err) {
      logger.error('Failed to authorize desktop app', { error: err });
      setError(errorText);
      setSubmitting(false);
    }
  };

  const handleCancel = (): void => {
    if (params) {
      void fetch(DESKTOP_AUTH_RECOVERY_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        keepalive: true,
        body: JSON.stringify({ state: params.state }),
      });
    }
    clearDesktopAuthCallback();
    router.push(CHAT_PAGE);
  };

  return (
    <Surface
      as="section"
      variant="elevated"
      corner="16"
      className="w-full max-w-md"
      data-testid="desktop-auth-panel"
    >
      <div className="flex flex-col gap-3 p-8">
        <Heading level={1} variant="page">
          Connect {brandDisplayName} Desktop
        </Heading>

        {!params ? (
          stashChecked ? (
            <div>
              <ErrorBanner
                errorSource="desktop-auth-email-submit"
                className=""
                error={errorText}
              />
            </div>
          ) : (
            <p className="text-s fg-secondary">Connecting…</p>
          )
        ) : (
          <Stack gap="section">
            <Stack gap="group">
              <p className="text-s fg-secondary">
                You are signed in as{' '}
                <span className="font-medium fg-primary">{userName}</span>.
                Continue to connect this desktop app to {brandDisplayName}.
              </p>

              <FactList size="s" rowGap="1" columnGap="2" valueTone="secondary">
                <Fact
                  label={
                    <span className="font-medium fg-primary">Desktop app:</span>
                  }
                >
                  {params.clientName}
                </Fact>
                {params.clientHostname && (
                  <Fact
                    label={
                      <span className="font-medium fg-primary">Device:</span>
                    }
                  >
                    {params.clientHostname}
                  </Fact>
                )}
              </FactList>

              <div className="empty:hidden">
                <ErrorBanner
                  errorSource="desktop-auth-flow"
                  className=""
                  error={error}
                />
              </div>
            </Stack>

            <div className="flex items-center gap-3">
              <Button
                variant="primary"
                onClick={() => void handleConnect()}
                disabled={submitting}
              >
                {submitting ? 'Connecting…' : 'Connect desktop app'}
              </Button>
              <Button onClick={handleCancel} disabled={submitting}>
                Cancel
              </Button>
            </div>
          </Stack>
        )}
      </div>
    </Surface>
  );
}
