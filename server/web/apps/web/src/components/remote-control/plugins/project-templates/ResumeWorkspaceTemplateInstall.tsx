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

type ResumeState =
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
  readonly contentHash: string;
}

export function ResumeWorkspaceTemplateInstall({
  shareId,
  contentHash,
}: ResumeWorkspaceTemplateInstallProps): JSX.Element {
  const router = useRouter();
  const [state, setState] = useState<ResumeState>({ status: 'checking' });
  const startedRef = useRef(false);
  const inFlightRef = useRef(false);
  const landerPath = workspaceTemplateSharePath(shareId);

  const openWorkspace = useCallback(
    (workspaceExternalId: string): void => {
      armInstalledWorkspaceHandoff(workspaceExternalId);
      router.replace(INSTALLED_WORKSPACE_DESTINATION);
    },
    [router],
  );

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
    if (!hasWorkspaceTemplateInstallHandoff(shareId, contentHash)) {
      router.replace(landerPath);
      return;
    }
    inFlightRef.current = true;
    setState({ status: 'installing' });
    try {
      const result = await installWorkspaceTemplateAction(shareId, contentHash);
      if (result.ok) {
        clearWorkspaceTemplateInstallHandoff(shareId, contentHash);
        if (result.unresolvedRefs.length > 0) {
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
          clearWorkspaceTemplateInstallHandoff(shareId, contentHash);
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
          router.replace(
            `${PENDING_PAGE}?${CALLBACK_URL_PARAM}=${encodeURIComponent(
              workspaceTemplateInstallResumePath(shareId, contentHash),
            )}`,
          );
          return;
        case 'two-factor-required':
          goToTwoFactor();
          return;
        case 'failed':
          setState({ status: 'error', message: result.error });
          return;
        default: {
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
      inFlightRef.current = false;
    }
  }, [contentHash, goToTwoFactor, landerPath, openWorkspace, router, shareId]);

  useEffect(() => {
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
