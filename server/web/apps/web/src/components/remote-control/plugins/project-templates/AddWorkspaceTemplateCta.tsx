'use client';

import { useCallback, useRef, useState, type JSX } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  buildDesktopShareDeepLink,
  WORKSPACE_LABEL,
  WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER,
} from '@canopy/protocol';
import {
  ErrorBanner,
  Notice,
  ControlButton,
} from '@canopy/ui-shared/components';
import { SHARE_CTA_LINK_CLASS } from '@/components/share/share-cta-styles';
import {
  useDesktopLaunchProbe,
  type DesktopLaunchNavigate,
} from '@/components/share/use-desktop-launch-probe';
import { CALLBACK_URL_PARAM } from '@/lib/callback-url';
import { reportShareHandoffCtaClick } from '@/lib/share-analytics/handoff-beacon';
import { installWorkspaceTemplateAction } from '@/lib/marketplace/template-actions';
import { useTwoFactorReload } from '@/hooks/use-two-factor-reload';
import { DESKTOP_APP_FALLBACK_WEB_PATH } from '@/lib/smart-links/registry';
import { markWorkspaceTemplateInstallHandoff } from './install-handoff';
import { workspaceTemplateInstallResumePath } from './install-resume-path';
import {
  armInstalledWorkspaceHandoff,
  INSTALLED_WORKSPACE_DESTINATION,
} from './open-installed-workspace';

/**
 * The lander's single install CTA.
 *
 * One button, mirroring the pipeline lander: it tries the desktop app first
 * and falls back to the browser when the app is not there. Two buttons asked
 * the visitor to answer a question they cannot answer — "do I have the desktop
 * app?" is something the page can work out on its own, and the whole point of
 * this lander is that the recipient may have neither the app nor an account.
 *
 * Unlike the generic share CTAs, the fallback is the in-browser install rather
 * than `/download`: a working destination already exists here, so sending the
 * visitor to a download page would be a downgrade.
 *
 * The desktop probe takes ~1.8s of watching for the page to lose visibility,
 * and the browser install is a round trip after that, so the button carries a
 * spinner for the whole sequence rather than sitting inert.
 */

export interface AddWorkspaceTemplateCtaProps {
  readonly shareId: string;
  readonly contentHash: string;
  readonly signedIn: boolean;
  readonly installedWorkspaceExternalId?: string | null;
  /** Brand deep-link scheme (`brand.internalName`), resolved per request host. */
  readonly scheme: string;
  /** Brand API namespace for the funnel beacon route (`brand.web.apiNamespace`). */
  readonly apiNamespace: string;
  /**
   * Skips the desktop attempt. The server gates this on the user agent: the
   * mobile app has no share handler, so probing there only buys a 1.8s stall
   * before the browser install that was always going to run.
   */
  readonly desktopFirst?: boolean;
  /**
   * Navigation seam for tests, matching `OpenInAppCta`: jsdom cannot stub
   * `window.location`, and a custom-scheme assignment is not navigable there.
   */
  readonly navigate?: DesktopLaunchNavigate;
}

export function AddWorkspaceTemplateCta({
  shareId,
  contentHash,
  signedIn,
  installedWorkspaceExternalId = null,
  scheme,
  apiNamespace,
  desktopFirst = true,
  navigate,
}: AddWorkspaceTemplateCtaProps): JSX.Element {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [completedWorkspaceExternalId, setCompletedWorkspaceExternalId] =
    useState<string | null>(null);
  const startedRef = useRef(false);
  const reloadForTwoFactor = useTwoFactorReload();
  const currentWorkspaceExternalId =
    installedWorkspaceExternalId ?? completedWorkspaceExternalId;

  const openWorkspace = useCallback(
    (workspaceExternalId: string): void => {
      armInstalledWorkspaceHandoff(workspaceExternalId);
      router.push(INSTALLED_WORKSPACE_DESTINATION);
    },
    [router],
  );

  /**
   * Hand the install to the resume route instead of pressing `/login`
   * ourselves.
   *
   * The route is not a public path, so the proxy bounces the visitor to
   * `/login?callbackURL=<it>` and `/auth-complete` returns them to it — which
   * means sign-in lands on a page that finishes the install rather than on this
   * lander, visually unchanged, with nothing to say the install never ran. The
   * hash the visitor reviewed rides along in the URL, so the install that
   * eventually runs is still checked against what they actually read.
   *
   * The press itself is recorded separately, in `sessionStorage`. The URL
   * proves WHAT was reviewed but not THAT it was: every part of it is public,
   * so the Blueprint's author could hand the same link to someone who never saw
   * this page. The resume route installs only for a browser that holds this
   * marker, and sends everyone else back here to read the lander first.
   */
  const resumeAfterSignIn = useCallback((): void => {
    markWorkspaceTemplateInstallHandoff(shareId, contentHash);
    router.push(workspaceTemplateInstallResumePath(shareId, contentHash));
  }, [contentHash, router, shareId]);

  const installInBrowser = useCallback(async (): Promise<void> => {
    if (!signedIn) {
      resumeAfterSignIn();
      return;
    }
    setError(null);
    setWarning(null);
    try {
      const result = await installWorkspaceTemplateAction(shareId, contentHash);
      if (!result.ok) {
        startedRef.current = false;
        setPending(false);
        if (result.reason === 'signed-out') {
          resumeAfterSignIn();
          return;
        }
        if (result.reason === 'two-factor-required') {
          // A pending two-factor proof (CAN-10454): nothing was installed;
          // verify, then press Install again.
          reloadForTwoFactor();
          return;
        }
        if (result.reason === 'account-not-active') {
          // A PENDING session: real, but it cannot own a project yet.
          //
          // Be clear about what this does and does not buy. It parks the
          // visitor on the activation screen still holding the resume link, and
          // `/pending` honors that callbackURL the next time it is requested
          // with an ACTIVE session. It does NOT poll, and it is NOT how the
          // one-click install usually completes: with auto-activate ON,
          // `getFreshSessionUser` activates inline and this branch is never
          // reached at all; with it OFF, activation is a manual, day-scale
          // waitlist decision, by which point both the handoff marker and the
          // tab holding it are long gone. Expect that visitor to come back to
          // the lander and press Install once.
          //
          // It is still worth doing: the same-request activation case does
          // complete, it costs nothing, and the alternative is dropping a
          // destination the visitor already chose.
          markWorkspaceTemplateInstallHandoff(shareId, contentHash);
          const resume = workspaceTemplateInstallResumePath(
            shareId,
            contentHash,
          );
          router.push(
            `/pending?${CALLBACK_URL_PARAM}=${encodeURIComponent(resume)}`,
          );
          return;
        }
        setError(result.error);
        return;
      }
      if (result.unresolvedRefs.length > 0) {
        setCompletedWorkspaceExternalId(result.workspaceExternalId);
        setPending(false);
        setWarning(
          `Added with ${result.unresolvedRefs.length} item${
            result.unresolvedRefs.length === 1 ? '' : 's'
          } unavailable.`,
        );
        return;
      }
      openWorkspace(result.workspaceExternalId);
    } catch {
      startedRef.current = false;
      setPending(false);
      setError(`Couldn’t add this ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER}.`);
    }
  }, [
    contentHash,
    openWorkspace,
    reloadForTwoFactor,
    resumeAfterSignIn,
    router,
    shareId,
    signedIn,
  ]);

  const { attempt, cancel } = useDesktopLaunchProbe({
    onLaunchFailed: (): void => {
      void installInBrowser();
    },
    // The fallback here IS what the visitor asked for, so a stray pointer move
    // must not cancel it and leave the button looking broken. Losing page
    // visibility still cancels: that is the real evidence the OS handed the
    // link to the desktop app, which then shows its own install preview.
    cancelOnInteraction: false,
    ...(navigate ? { navigate } : {}),
  });

  const start = useCallback((): void => {
    if (startedRef.current) return;
    startedRef.current = true;
    setPending(true);
    setError(null);
    setWarning(null);
    if (!desktopFirst) {
      void installInBrowser();
      return;
    }
    // `buildDesktopShareDeepLink` throws on a malformed id. The desktop attempt
    // is an optimization, so a throw here must fall through to the install that
    // works rather than leave the button spinning against a link we never sent.
    let deepLink: string;
    try {
      deepLink = buildDesktopShareDeepLink({
        scheme,
        entity: 'workspace',
        externalId: shareId,
        audience: 'PUBLIC',
        expectedWorkspaceTemplateContentHash: contentHash,
      });
    } catch {
      void installInBrowser();
      return;
    }
    reportShareHandoffCtaClick(apiNamespace, 'workspace', shareId, 'PUBLIC');
    attempt(deepLink);
  }, [
    apiNamespace,
    attempt,
    contentHash,
    desktopFirst,
    installInBrowser,
    scheme,
    shareId,
  ]);

  return (
    <div className="flex flex-col items-start gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <ControlButton
          // The squared share-lander control, identical to the Install button
          // on every other `/share/*` page, rather than the app's pill.
          presentation="share-lander-primary"
          loading={pending}
          loadingLabel="Installing…"
          spinnerTestId="workspace-template-install-spinner"
          onClick={() => {
            if (currentWorkspaceExternalId) {
              // Already theirs. Nothing to install, so no desktop probe and no
              // spinner — this is a plain navigation.
              cancel();
              openWorkspace(currentWorkspaceExternalId);
              return;
            }
            start();
          }}
          data-testid="workspace-template-install-cta"
        >
          {/* Plain `Install`, matching the skill, pipeline, plugin and agent
              landers exactly. "Add to my projects" asked the reader to
              understand Canopy's object model before they could predict what
              the button did. `Open project` stays for the installed state: it
              names the outcome, the way `Try now` does on the other landers. */}
          {currentWorkspaceExternalId
            ? `Open ${WORKSPACE_LABEL.toLowerCase()}`
            : 'Install'}
        </ControlButton>
        <Link
          data-testid="open-in-app-download-link"
          data-dd-action-name="Get the desktop app"
          href={DESKTOP_APP_FALLBACK_WEB_PATH}
          className={SHARE_CTA_LINK_CLASS}
        >
          Get the desktop app
        </Link>
      </div>
      {warning !== null && <Notice intent="attention">{warning}</Notice>}
      <ErrorBanner
        errorSource="workspace-template-install-error"
        className=""
        error={error}
        testId="workspace-template-install-error"
      />
    </div>
  );
}
