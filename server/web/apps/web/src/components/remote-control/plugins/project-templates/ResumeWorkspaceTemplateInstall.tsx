'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  WORKSPACE_LABEL,
  WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER,
  workspaceTemplateSharePath,
} from '@canopy/protocol';
import { LoadingSpinner } from '@canopy/ui-shared';
import { SHARE_CTA_LINK_CLASS } from '@/components/share/share-cta-styles';
import { TWO_FACTOR_PAGE } from '@/lib/account-api-contracts';
import { CALLBACK_URL_PARAM } from '@/lib/callback-url';
import { useTwoFactorReload } from '@/hooks/use-two-factor-reload';
import { installWorkspaceTemplateAction } from '@/lib/marketplace/template-actions';
import {
  clearWorkspaceTemplateInstallHandoff,
  hasWorkspaceTemplateInstallHandoff,
} from './install-handoff';
import {
  INSTALL_CONTENT_CHANGED_PARAM,
  workspaceTemplateInstallResumePath,
} from './install-resume-path';
import {
  armInstalledWorkspaceHandoff,
  INSTALLED_WORKSPACE_DESTINATION,
} from './open-installed-workspace';
import {
  ErrorBanner,
  Notice,
  ControlButton,
} from '@canopy/ui-shared/components';

const PENDING_PAGE = '/pending';
const LOGIN_PAGE = '/login';

/**
 * The screen that finishes an install across sign-in.
 *
 * The visitor pressed Install on the lander while signed out. The proxy bounced
 * them through `/login`, `/auth-complete` returned them here, and this runs the
 * install they already asked for — so the press they made is the only press
 * they have to make.
 *
 * Three things it deliberately does NOT do:
 *
 * - **No desktop probe.** The only way to reach this route is a probe that
 *   already failed on the lander. Repeating it would re-spend 1.8s watching for
 *   an app this browser has already demonstrated it does not have.
 * - **No install on a GET render.** The work runs from an effect, through a
 *   POST server action, so a prefetch, a crawler, or a link preview cannot
 *   create a project. The underlying service is idempotent per (user, share),
 *   so a reload returns the existing project rather than a duplicate.
 * - **No install for a visitor who never pressed Install.** Everything in this
 *   route's URL is public, so the link is forgeable by the Blueprint's own
 *   author; without a check, opening one would install with zero gestures. The
 *   lander records the press in `sessionStorage` and this screen requires it.
 *   A visitor arriving without one is sent to the lander — where the Blueprint
 *   is described and Install is one press away — rather than being refused.
 */

type ResumeState =
  /**
   * Before the consent gate has been consulted.
   *
   * NOT `installing`: the gate may refuse and redirect to the lander, and
   * `installing` is announced through a `role="status"` live region — so
   * starting there tells a screen-reader user an install is underway moments
   * before it is declined.
   *
   * It still RENDERS something. This is a client component inside a server
   * page, always reached as a cold navigation from `/auth-complete`, so this
   * state is what ships in the SSR HTML and is what the visitor looks at for
   * the whole hydration window. An empty container would trade a false
   * announcement for a blank page on the happy path — and leave a visitor
   * whose bundle never arrives with nothing at all. The placeholder is
   * deliberately silent (no `role`, no live region) and deliberately vague:
   * it says we are working, without claiming an install has begun.
   */
  | { readonly status: 'checking' }
  | { readonly status: 'installing' }
  | { readonly status: 'error'; readonly message: string }
  | {
      readonly status: 'partial';
      readonly workspaceExternalId: string;
      readonly message: string;
    };

export interface ResumeWorkspaceTemplateInstallProps {
  readonly shareId: string;
  /**
   * The content hash the visitor reviewed on the lander, pinned into the URL
   * before sign-in. Installing against this rather than against whatever the
   * share holds now is what keeps the one-click path safe: a Blueprint edited
   * during sign-up fails the check instead of installing unreviewed.
   */
  readonly contentHash: string;
}

export function ResumeWorkspaceTemplateInstall({
  shareId,
  contentHash,
}: ResumeWorkspaceTemplateInstallProps): JSX.Element {
  const router = useRouter();
  const [state, setState] = useState<ResumeState>({ status: 'checking' });
  /**
   * Whether the on-mount attempt has been kicked off. Never cleared.
   *
   * The effect below re-runs whenever `run` changes identity, and `run` closes
   * over the router — so this must gate on "did we already start", not on "are
   * we currently running". Clearing it on failure turns a failed install into
   * an unbounded retry loop against the server action.
   */
  const startedRef = useRef(false);
  /**
   * Whether an attempt is in flight right now. Distinct from `startedRef`,
   * which never clears.
   *
   * The two entry points — the on-mount effect and `Try again` — are today
   * mutually exclusive by rendering (`Try again` exists only in the `error`
   * state, which only exists once an attempt finished). This makes that
   * structural rather than incidental: the observable failure if two ever did
   * overlap is the service's concurrency 409, surfaced to a visitor who pressed
   * retry once as a brand-new error.
   */
  const inFlightRef = useRef(false);
  const landerPath = workspaceTemplateSharePath(shareId);

  const openWorkspace = useCallback(
    (workspaceExternalId: string): void => {
      armInstalledWorkspaceHandoff(workspaceExternalId);
      // `replace`, not `push`: this screen is a waypoint, and leaving it in
      // history means Back re-runs an install that already succeeded.
      router.replace(INSTALLED_WORKSPACE_DESTINATION);
    },
    [router],
  );

  /**
   * Sends a pending two-factor proof to the verify step, returning here
   * (CAN-10454). This route is outside the protected layout, so a reload
   * would never reach that step. Through the reload hook, so an answer that
   * lands after the visitor left this screen moves nothing.
   */
  const goToTwoFactor = useTwoFactorReload(
    useCallback(() => {
      router.replace(
        `${TWO_FACTOR_PAGE}?${CALLBACK_URL_PARAM}=${encodeURIComponent(
          workspaceTemplateInstallResumePath(shareId, contentHash),
        )}`,
      );
    }, [contentHash, router, shareId]),
  );

  const run = useCallback(async (): Promise<void> => {
    if (inFlightRef.current) return;
    // Only a visitor who actually pressed Install on the lander gets an install
    // without being asked. Everyone else goes to the lander to read what this
    // Blueprint brings and press it there — the URL alone is not consent,
    // because every part of it is public and the author can hand it out.
    //
    // The check lives here rather than in the mount effect so the effect body
    // stays a single unconditional call: a branch there makes this a
    // conditional synchronous `setState` inside an effect, which is both a
    // cascading-render smell and a lint error.
    if (!hasWorkspaceTemplateInstallHandoff(shareId, contentHash)) {
      // `replace`, not `push`: this screen did nothing, and leaving it in
      // history would make Back bounce between it and the lander.
      router.replace(landerPath);
      return;
    }
    inFlightRef.current = true;
    setState({ status: 'installing' });
    try {
      const result = await installWorkspaceTemplateAction(shareId, contentHash);
      if (result.ok) {
        // The press has been spent. Retire it here rather than on read, so the
        // `signed-out` / `account-not-active` bounces below can come back and
        // still find it.
        clearWorkspaceTemplateInstallHandoff(shareId, contentHash);
        if (result.unresolvedRefs.length > 0) {
          // Deliberately no auto-navigation: something the author included is
          // missing from the copy they just received, and silently landing them
          // in the project would hide that. They open it on their own say-so.
          setState({
            status: 'partial',
            workspaceExternalId: result.workspaceExternalId,
            message: `Added with ${result.unresolvedRefs.length} item${
              result.unresolvedRefs.length === 1 ? '' : 's'
            } unavailable.`,
          });
          return;
        }
        openWorkspace(result.workspaceExternalId);
        return;
      }
      switch (result.reason) {
        case 'content-changed':
          // Terminal for this hash: what they consented to no longer exists, so
          // the press does not carry over to the new version.
          clearWorkspaceTemplateInstallHandoff(shareId, contentHash);
          // Back to the lander to re-read it, with a marker so the page can say
          // why. Without the marker they land on a page identical to the one
          // they left and the refusal is invisible.
          router.replace(`${landerPath}?${INSTALL_CONTENT_CHANGED_PARAM}=1`);
          return;
        case 'signed-out':
          router.replace(
            `${LOGIN_PAGE}?${CALLBACK_URL_PARAM}=${encodeURIComponent(
              workspaceTemplateInstallResumePath(shareId, contentHash),
            )}`,
          );
          return;
        case 'account-not-active':
          // A PENDING session: real, but it cannot own a project yet. Park them
          // on the activation screen still holding this route, so the intent is
          // preserved rather than dropped.
          //
          // Same caveat as the lander CTA's copy of this branch: `/pending`
          // does not poll. It honors this callbackURL the next time it is
          // requested with an ACTIVE session, which in practice means an
          // activation landing within the request — with auto-activate on, this
          // branch is never reached at all, and with it off, activation is a
          // manual day-scale decision by which point the handoff marker and the
          // tab holding it are long gone. Expect that visitor to return to the
          // lander and press Install once.
          router.replace(
            `${PENDING_PAGE}?${CALLBACK_URL_PARAM}=${encodeURIComponent(
              workspaceTemplateInstallResumePath(shareId, contentHash),
            )}`,
          );
          return;
        case 'two-factor-required':
          // A pending two-factor proof (CAN-10454): nothing was installed.
          // The handoff marker is kept, so the install runs once after.
          goToTwoFactor();
          return;
        case 'failed':
          setState({ status: 'error', message: result.error });
          return;
        default: {
          // Exhaustiveness guard. Every reason above routes somewhere
          // different, which is the entire point of the discriminated union —
          // so a fifth one must be a compile error here rather than a silent
          // landing in the generic error state.
          const unhandledReason: never = result.reason;
          void unhandledReason;
          setState({ status: 'error', message: result.error });
          return;
        }
      }
    } catch {
      setState({
        status: 'error',
        message: `Couldn’t add this ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER}.`,
      });
    } finally {
      // `finally`, so every arm above — including the ones that navigate away
      // and return early — releases the guard. A `return` path that forgot to
      // clear it would make `Try again` permanently inert.
      inFlightRef.current = false;
    }
  }, [contentHash, goToTwoFactor, landerPath, openWorkspace, router, shareId]);

  useEffect(() => {
    // Once per mount. `Try again` calls `run` directly instead of clearing the
    // guard, so a retry stays an explicit act rather than re-arming the effect.
    if (startedRef.current) return;
    startedRef.current = true;
    void run();
  }, [run]);

  return (
    <div
      className="mx-auto w-full max-w-3xl px-4 py-16 sm:px-6 lg:px-8"
      data-testid="workspace-template-install-resume"
    >
      {state.status === 'checking' && (
        <p
          className="flex items-center gap-3 text-s fg-secondary"
          data-testid="workspace-template-resume-checking"
        >
          <LoadingSpinner decorative />
          One moment…
        </p>
      )}

      {state.status === 'installing' && (
        <p
          className="flex items-center gap-3 text-s fg-secondary"
          role="status"
          data-testid="workspace-template-resume-installing"
        >
          <LoadingSpinner decorative />
          Installing…
        </p>
      )}

      {state.status === 'partial' && (
        <div className="flex flex-col items-start gap-4">
          <Notice
            intent="attention"
            data-testid="workspace-template-resume-warning"
          >
            {state.message}
          </Notice>
          <ControlButton
            loading={false}
            presentation="share-lander-primary"
            data-testid="workspace-template-resume-open"
            onClick={() => openWorkspace(state.workspaceExternalId)}
          >
            {`Open ${WORKSPACE_LABEL.toLowerCase()}`}
          </ControlButton>
        </div>
      )}

      {state.status === 'error' && (
        <div className="flex flex-col items-start gap-4">
          <ErrorBanner
            errorSource="workspace-template-resume-error"
            className=""
            error={state.message}
            testId="workspace-template-resume-error"
          />
          <div className="flex flex-wrap items-center gap-3">
            <ControlButton
              loading={false}
              presentation="share-lander-primary"
              data-testid="workspace-template-resume-retry"
              onClick={() => {
                void run();
              }}
            >
              Try again
            </ControlButton>
            <Link
              href={landerPath}
              className={SHARE_CTA_LINK_CLASS}
              data-testid="workspace-template-resume-back"
            >
              {`Back to the ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER}`}
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
