'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import {
  resolveDetailPrimaryCta,
  type TryItCapability,
} from '@canopy/protocol/try-it';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  DetailFactError,
  DetailPrimaryCta,
  ErrorBanner,
  TryItSignInNotice,
  useItemStateMarks,
} from '@canopy/ui-shared/components';
import { useGuestGate } from '@/components/guest-gate';
import {
  useCloudCapabilityCatalog,
  fetchCloudCapabilityCatalog,
} from '@/lib/cloud-client/cloud-capability-catalog';
import type { TryItCloudHarnessSupport } from '@/lib/guest-draft-store';
import {
  TRY_IT_RESUME_PARAM,
  TRY_IT_RESUME_VALUE,
  tryItResumeSignInHref,
  useStartTryItChat,
} from './start-try-it-chat';

/** Drop the resume marker from the address bar without a navigation. */
function stripTryItResumeParam(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete(TRY_IT_RESUME_PARAM);
  window.history.replaceState(window.history.state, '', url.toString());
}

export interface WebTryItPrimaryCtaProps {
  readonly capability: TryItCapability;
  readonly prompt: string;
  /** Runtime refs the chat selects; without any, the catalog identity. */
  readonly runtimeSelections?: Omit<
    RemoteControlChatTabPluginSelections,
    'collectionIds' | 'unresolvedCapabilities'
  >;
  /** Host installation semantics; `pending` while a connect is in flight. */
  readonly installation:
    | 'loading'
    | 'pending'
    | 'installed'
    | 'not-installed'
    | 'catalog';
  /**
   * The capability's Harness rows. The chat starts on a supported harness,
   * and Try it yields to setup when the capability runs on neither. Absent
   * means both are supported.
   */
  readonly harnessSupport?: TryItCloudHarnessSupport;
  /** The host's existing Add/connect flow. */
  readonly onInstall: () => void;
  readonly installLabel?: string;
  readonly installBusyLabel?: string;
  readonly installBusy?: boolean;
  readonly installDisabled?: boolean;
}

/**
 * Web host for the shared detail-page CTA (CAN-4359): Try it for a guest or an
 * installed capability, Install for an account without it, and a disabled
 * Try it while either state is unresolved.
 */
export function WebTryItPrimaryCta({
  capability,
  prompt,
  runtimeSelections,
  installation,
  harnessSupport,
  onInstall,
  installLabel,
  installBusyLabel,
  installBusy = false,
  installDisabled = false,
}: WebTryItPrimaryCtaProps): JSX.Element {
  const inlineError = useItemStateMarks();
  const launcher = useStartTryItChat();
  const { start } = launcher;
  const gate = useGuestGate();
  // Cloud capabilities are materialized for the account, rather than installed
  // into a browser. Membership in its executable catalog is the host authority.
  const { catalog } = useCloudCapabilityCatalog(
    gate.accountKey,
    installation === 'catalog' &&
      launcher.account === 'signed-in' &&
      gate.accountKey !== undefined,
  );
  useEffect(() => {
    if (
      installation !== 'catalog' ||
      launcher.account !== 'signed-in' ||
      !gate.accountKey
    )
      return;
    const refresh = (): void => {
      if (document.visibilityState === 'visible')
        void fetchCloudCapabilityCatalog({ scope: gate.accountKey });
    };
    refresh();
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, 30_000);
    return () => {
      window.removeEventListener('focus', refresh);
      window.clearInterval(timer);
    };
  }, [installation, launcher.account, gate.accountKey]);
  const resolvedInstallation =
    installation !== 'catalog'
      ? installation
      : launcher.account === 'guest'
        ? 'not-installed'
        : catalog === null
          ? 'loading'
          : catalog.plugins.some(
                (plugin) =>
                  plugin.marketplaceId === capability.sourceId &&
                  plugin.pluginName === capability.catalogId,
              )
            ? 'installed'
            : 'not-installed';
  const state = resolveDetailPrimaryCta({
    account: launcher.account,
    installation: resolvedInstallation,
    runtime:
      harnessSupport && !harnessSupport.claude && !harnessSupport.codex
        ? 'setup-required'
        : 'ready',
  });
  const restrictedHarnesses =
    harnessSupport && !(harnessSupport.claude && harnessSupport.codex)
      ? harnessSupport
      : undefined;
  const onTry = useCallback((): void => {
    const skillRefs = runtimeSelections?.skillRefs ?? [];
    const pluginRefs = runtimeSelections?.pluginRefs ?? [];
    const mcpServerRefs = runtimeSelections?.mcpServerRefs ?? [];
    const resolved =
      skillRefs.length + pluginRefs.length + mcpServerRefs.length > 0;
    start({
      capability,
      prompt,
      pluginSelections: {
        collectionIds: [],
        skillRefs,
        pluginRefs,
        ...(mcpServerRefs.length ? { mcpServerRefs } : {}),
        // Without a runtime ref the catalog identity survives until a later
        // install or sign-in resolves it, so the chat keeps what was tried.
        ...(resolved ? {} : { unresolvedCapabilities: [capability] }),
      },
      ...(restrictedHarnesses ? { harnessSupport: restrictedHarnesses } : {}),
    });
  }, [capability, prompt, runtimeSelections, restrictedHarnesses, start]);
  // Signed out, the first click offers sign-up and sign-in beside the button
  // (CAN-7493); the notice's links do the navigation and carry the resume
  // marker. The hrefs are read from the address bar at the click.
  const [signInHrefs, setSignInHrefs] = useState<{
    readonly signUp: string;
    readonly signIn: string;
  } | null>(null);
  const onTryClick = useCallback((): void => {
    if (!launcher.needsSignIn) {
      onTry();
      return;
    }
    setSignInHrefs({
      signUp: tryItResumeSignInHref(window.location, 'signup'),
      signIn: tryItResumeSignInHref(window.location, 'signin'),
    });
  }, [launcher.needsSignIn, onTry]);
  // CAN-4769: a signed-out Try it signs in and returns here with the resume
  // marker. Strip it at once so a reload or a bookmark cannot start Try it
  // later, and hold the resume in state instead. A signed-in account offered
  // Try it starts once. One offered Install keeps the resume through the
  // install, `pending` included, and starts once the CTA reads Try it
  // (CAN-7493). Anything else drops it.
  const [resumePending, setResumePending] = useState(false);
  const resumeStartedRef = useRef(false);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get(TRY_IT_RESUME_PARAM) !== TRY_IT_RESUME_VALUE) return;
    stripTryItResumeParam();
    // The address bar is read after hydration so the server and first client
    // render match.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setResumePending(true);
  }, []);
  useEffect(() => {
    if (!resumePending || state === 'pending') return;
    if (launcher.account === 'signed-in' && state === 'install') return;
    if (
      launcher.account === 'signed-in' &&
      state === 'try' &&
      !resumeStartedRef.current
    ) {
      // A double effect run cannot start a second chat.
      resumeStartedRef.current = true;
      onTry();
    }
    // Settles the one-shot resume once the CTA resolves past Install.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setResumePending(false);
  }, [launcher.account, onTry, resumePending, state]);
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {signInHrefs !== null && launcher.needsSignIn && (
        <TryItSignInNotice
          state="sign-in"
          capabilityName={capability.name}
          needsCredits
          createAccount={{ href: signInHrefs.signUp }}
          signIn={{ href: signInHrefs.signIn }}
          testId="detail-try-it-sign-in-notice"
        />
      )}
      {resumePending && state === 'install' && (
        // Names the step, not the button: the host's install label may read
        // Add or Connect.
        <span
          className="text-s fg-secondary"
          data-testid="detail-primary-cta-resume-hint"
        >
          Install {capability.name} to try it.
        </span>
      )}
      {/* New Customize: the failure sits beside the button that started
          it, plain text with a colored icon, never a banner. */}
      {inlineError ? (
        launcher.error && (
          <DetailFactError
            error={launcher.error}
            testId="detail-primary-cta-error"
          />
        )
      ) : (
        <ErrorBanner
          errorSource="detail-primary-cta-error"
          className="min-w-0"
          error={launcher.error}
          testId="detail-primary-cta-error"
        />
      )}
      <DetailPrimaryCta
        state={state}
        disabled={state === 'install' && installDisabled}
        subjectName={capability.name}
        onTry={onTryClick}
        onInstall={onInstall}
        busy={state === 'install' ? installBusy : launcher.busy}
        installLabel={installLabel}
        installBusyLabel={installBusyLabel}
      />
    </span>
  );
}
