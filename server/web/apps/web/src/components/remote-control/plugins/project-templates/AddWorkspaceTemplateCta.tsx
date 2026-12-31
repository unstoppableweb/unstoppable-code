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

export interface AddWorkspaceTemplateCtaProps {
  readonly shareId: string;
  readonly contentHash: string;
  readonly signedIn: boolean;
  readonly installedWorkspaceExternalId?: string | null;
  readonly scheme: string;
  readonly apiNamespace: string;
  readonly desktopFirst?: boolean;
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
          reloadForTwoFactor();
          return;
        }
        if (result.reason === 'account-not-active') {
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
        window.dispatchEvent(new Event('cloud:retained-changed'));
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
          presentation="share-lander-primary"
          loading={pending}
          loadingLabel="Installing…"
          spinnerTestId="workspace-template-install-spinner"
          onClick={() => {
            if (currentWorkspaceExternalId) {
              cancel();
              openWorkspace(currentWorkspaceExternalId);
              return;
            }
            start();
          }}
          data-testid="workspace-template-install-cta"
        >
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
