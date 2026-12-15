'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import {
  useSharedArtifact,
  useSharedArtifactContent,
  type SharedArtifactContentState,
  type SharedArtifactInitialState,
} from '@canopy/app-state/shared-artifacts';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import {
  SHARED_ARTIFACT_SITE_ENTRY_PATH,
  sharedArtifactSharePath,
  sharedArtifactSitePagePath,
} from '@canopy/protocol/shared-artifacts';
import {
  Button,
  ErrorBanner,
  ShareActionButton,
  type DetailMoreMenuItem,
} from '@canopy/ui-shared/components';
import {
  AlertTriangle,
  EyeOffIcon,
  LinkIcon,
  MaximizeIcon,
  RefreshCw,
} from '@canopy/ui-shared/icons/AppIcons';
import { DialogModal, Notice } from '@canopy/ui-shared/primitives';
import { shareAccessButtonState } from '../sharing';
import { sharedArtifactAccess } from './shared-artifact-access';
import { SharedArtifactContent } from './SharedArtifactContent';
import { SharedArtifactReportDialog } from './SharedArtifactReportDialog';
import { SharedArtifactShareDialog } from './SharedArtifactShareDialog';
import { SharedArtifactTakedownDialog } from './SharedArtifactTakedownDialog';
import {
  SharedArtifactLoadingPanel,
  SharedArtifactStatePanel,
} from './SharedArtifactStatePanel';
import {
  SharedArtifactViewerBar,
  SharedArtifactViewerByline,
  SharedArtifactViewerFooter,
  SharedArtifactViewerMoreMenu,
  SharedArtifactViewerTitle,
  sharedArtifactByline,
} from './SharedArtifactViewerHeader';
import {
  SHARED_ARTIFACT_COPY,
  SHARED_ARTIFACT_TAKEDOWN_REASON_PHRASES,
} from './shared-artifact-copy';
import {
  canReportSharedArtifact,
  deriveSharedArtifactViewerState,
  isOutsideSharedArtifactAudience,
  showsSharedArtifactPausedNotice,
} from './shared-artifact-view-model';
import {
  useSharedArtifactsHost,
  type SharedArtifactSiteLocation,
  type SharedArtifactSitePageHost,
  type SharedArtifactsHost,
} from './shared-artifacts-host';
import { useSharedArtifactSiteBundle } from './useSharedArtifactSiteBundle';
import { useSharedArtifactUpdate } from './useSharedArtifactUpdate';

export interface SharedArtifactViewerProps {
  readonly artifactId: string;
  /** A host that read on the server passes its result to skip the first read. */
  readonly initial?: SharedArtifactInitialState;
}

const ENTRY: SharedArtifactSiteLocation = { path: null, fragment: null };
/** How long "Link copied" stays beside the actions. */
const COPY_STATUS_MS = 2_500;

function UnavailablePanel(): JSX.Element {
  return (
    <SharedArtifactStatePanel
      testId="shared-artifact-unavailable"
      title={SHARED_ARTIFACT_COPY.unavailableTitle}
      body={SHARED_ARTIFACT_COPY.unavailableBody}
    />
  );
}

/**
 * The shared artifact viewer (CAN-8017): one component for every host. It
 * reads only the `SharedArtifactsHost` port, never a `CanopyClient`, and a
 * missing port renders the capability-gated state. It fills its container:
 * one slim bar (CAN-8229), then the content.
 */
export function SharedArtifactViewer(
  props: SharedArtifactViewerProps,
): JSX.Element {
  const host = useSharedArtifactsHost();
  if (host === null) return <UnavailablePanel />;
  return <SharedArtifactViewerWithHost {...props} host={host} />;
}

/** The page: the bar, the content filling the rest, an optional footer. */
function ViewerPage({
  bar,
  footer,
  children,
}: {
  readonly bar: ReactNode;
  readonly footer?: ReactNode;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div
      className="flex h-full min-h-0 w-full flex-col"
      data-testid="shared-artifact-page"
    >
      {bar}
      <main className="flex min-h-0 flex-1 flex-col">{children}</main>
      {footer}
    </div>
  );
}

function SharedArtifactViewerWithHost({
  artifactId,
  initial,
  host,
}: SharedArtifactViewerProps & {
  readonly host: SharedArtifactsHost;
}): JSX.Element {
  const client = host.capabilities.view ? host.client : null;
  const { load, reload, applyArtifact, applyResult, markUnshared } =
    useSharedArtifact(client, artifactId, initial);
  const state = deriveSharedArtifactViewerState({
    view: host.capabilities.view,
    hasClient: client !== null,
    load,
    signedIn: host.viewer.signedIn,
  });
  const readyArtifact = state.status === 'ready' ? state.artifact : null;
  const { content, retry } = useSharedArtifactContent(client, readyArtifact, {
    onArtifactRefreshed: applyResult,
  });
  const reloadSoon = useCallback((): void => {
    void reload();
  }, [reload]);
  // A site's page lives in the host's history when it has one, in the
  // viewer otherwise, so the header's page switcher can move it either way.
  const [localLocation, setLocalLocation] =
    useState<SharedArtifactSiteLocation>(ENTRY);
  const sitePage: SharedArtifactSitePageHost = host.sitePage ?? {
    ...localLocation,
    navigate: setLocalLocation,
  };

  const bar = (
    <SharedArtifactViewerBar chrome={host.chrome} viewer={host.viewer} />
  );
  const statePage = (panel: ReactNode): JSX.Element => (
    <ViewerPage bar={bar}>{panel}</ViewerPage>
  );

  if (state.status === 'ready' && client !== null)
    return (
      <ReadyArtifact
        artifact={state.artifact}
        host={host}
        client={client}
        content={content}
        sitePage={sitePage}
        onRetry={retry}
        onArtifact={applyArtifact}
        onReload={reloadSoon}
        onUnshared={markUnshared}
      />
    );
  switch (state.status) {
    case 'unavailable':
    case 'ready':
      return statePage(<UnavailablePanel />);
    case 'unshared':
      return statePage(
        <SharedArtifactStatePanel
          testId="shared-artifact-unshared"
          title={SHARED_ARTIFACT_COPY.unsharedTitle}
          body={SHARED_ARTIFACT_COPY.unsharedBody}
        />,
      );
    case 'loading':
      return statePage(
        <SharedArtifactLoadingPanel label={SHARED_ARTIFACT_COPY.loading} />,
      );
    case 'signIn':
      return statePage(
        <SharedArtifactStatePanel
          testId="shared-artifact-sign-in"
          title={SHARED_ARTIFACT_COPY.signInTitle}
          body={SHARED_ARTIFACT_COPY.signInBody}
          action={
            // The page offers the sign-in itself, so its button is primary,
            // like the Account page's (docs/design/feedback.md). Back to the
            // same page of a site (CAN-8079); the base link otherwise.
            <Button
              href={host.signInHref(
                sharedArtifactSitePagePath(
                  artifactId,
                  sitePage.path ?? SHARED_ARTIFACT_SITE_ENTRY_PATH,
                ),
              )}
              variant="primary"
              size="compact"
              data-testid="shared-artifact-sign-in-action"
            >
              {SHARED_ARTIFACT_COPY.signInAction}
            </Button>
          }
        />,
      );
    case 'noAccess':
      return statePage(
        <SharedArtifactStatePanel
          testId="shared-artifact-no-access"
          title={SHARED_ARTIFACT_COPY.noAccessTitle}
          body={SHARED_ARTIFACT_COPY.noAccessBody}
        />,
      );
    case 'error':
      return statePage(
        <div
          className="mx-auto w-full max-w-md px-6 py-16"
          data-testid="shared-artifact-error"
        >
          <ErrorBanner
            className=""
            errorSource="shared-artifact-load"
            blockMessageFromReplay={false}
            error={SHARED_ARTIFACT_COPY.loadFailed}
            onRetry={reloadSoon}
          />
        </div>,
      );
    case 'takenDown':
      return statePage(
        <TakenDownArtifact
          artifact={state.artifact}
          host={host}
          onArtifact={applyArtifact}
          onReload={reloadSoon}
        />,
      );
  }
}

/** The taken-down notice, with Restore for those who may (CAN-8018). */
function TakenDownArtifact({
  artifact,
  host,
  onArtifact,
  onReload,
}: {
  readonly artifact: SharedArtifact;
  readonly host: SharedArtifactsHost;
  readonly onArtifact: (artifact: SharedArtifact) => void;
  readonly onReload: () => void;
}): JSX.Element {
  const [restoring, setRestoring] = useState(false);
  const client = host.client;
  return (
    <>
      <SharedArtifactStatePanel
        testId="shared-artifact-taken-down"
        art={EyeOffIcon}
        title={SHARED_ARTIFACT_COPY.takenDownTitle}
        body={SHARED_ARTIFACT_COPY.takenDownBody(
          SHARED_ARTIFACT_TAKEDOWN_REASON_PHRASES[
            artifact.takedown?.reason ?? 'other'
          ],
        )}
        {...(client !== null && artifact.permissions.canTakedown
          ? {
              action: (
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  onClick={(): void => setRestoring(true)}
                  data-testid="shared-artifact-restore"
                >
                  {SHARED_ARTIFACT_COPY.restoreAction}
                </Button>
              ),
            }
          : {})}
      />
      {restoring && client !== null && (
        <SharedArtifactTakedownDialog
          client={client}
          artifactId={artifact.id}
          mode="restore"
          onDone={(updated): void => {
            setRestoring(false);
            onArtifact(updated);
          }}
          onReload={(): void => {
            setRestoring(false);
            onReload();
          }}
          onCancel={(): void => setRestoring(false)}
        />
      )}
    </>
  );
}

/** "Link copied" for a moment after Copy link, read out politely. */
function useCopyStatus(): {
  readonly status: string | null;
  readonly show: (copied: boolean) => void;
} {
  const [status, setStatus] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => (): void => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );
  const show = useCallback((copied: boolean): void => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    setStatus(
      copied
        ? SHARED_ARTIFACT_COPY.linkCopied
        : SHARED_ARTIFACT_COPY.linkCopyFailed,
    );
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setStatus(null);
    }, COPY_STATUS_MS);
  }, []);
  return { status, show };
}

function noNotify(): void {}

function ReadyArtifact({
  artifact,
  host,
  client,
  content,
  sitePage,
  onRetry,
  onArtifact,
  onReload,
  onUnshared,
}: {
  readonly artifact: SharedArtifact;
  readonly host: SharedArtifactsHost;
  readonly client: SharedArtifactsClient;
  readonly content: SharedArtifactContentState;
  readonly sitePage: SharedArtifactSitePageHost;
  readonly onRetry: () => void;
  readonly onArtifact: (artifact: SharedArtifact) => void;
  readonly onReload: () => void;
  readonly onUnshared: () => void;
}): JSX.Element {
  const [sharing, setSharing] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [takingDown, setTakingDown] = useState(false);
  const [fullScreen, setFullScreen] = useState(false);
  const copy = useCopyStatus();
  const update = useSharedArtifactUpdate({
    client,
    notify: host.share?.notify ?? noNotify,
    onUpdated: onArtifact,
  });
  const site = useSharedArtifactSiteBundle(artifact.kind, content);

  // The page takes the artifact's title once it has loaded, also covering
  // a read the server left to the client. Link unfurls read the server's
  // metadata, which names the artifact only while its link is public.
  const setDocumentTitle = host.chrome?.setDocumentTitle;
  useEffect(() => {
    if (setDocumentTitle === undefined) return undefined;
    setDocumentTitle(artifact.title);
    return (): void => setDocumentTitle(null);
  }, [artifact.title, setDocumentTitle]);

  const { viewer } = host;
  const outside = isOutsideSharedArtifactAudience(artifact.owner, viewer);
  const byline = outside
    ? null
    : sharedArtifactByline(artifact, viewer, Date.now());
  const shareButtonRef = useRef<HTMLButtonElement>(null);
  // A signed-in viewer who can't manage the artifact still gets Share,
  // read-only: who has access and Copy link (CAN-8226).
  const canShare = host.share !== undefined;

  const exitFullScreen = useCallback((): void => setFullScreen(false), []);
  const copyLink = (): void => {
    void host
      .copyText(host.absoluteUrl(sharedArtifactSharePath(artifact.id)))
      .then(copy.show);
  };

  const menuItems: DetailMoreMenuItem[] = [
    {
      id: 'full-screen',
      label: SHARED_ARTIFACT_COPY.menuFullScreen,
      icon: <MaximizeIcon size="sm" aria-hidden />,
      testId: 'shared-artifact-full-screen',
      onSelect: (): void => setFullScreen(true),
    },
    {
      id: 'copy-link',
      label: SHARED_ARTIFACT_COPY.menuCopyLink,
      icon: <LinkIcon size="sm" aria-hidden />,
      testId: 'shared-artifact-copy-link',
      onSelect: copyLink,
    },
  ];
  if (artifact.permissions.canEdit && update.available)
    menuItems.push({
      id: 'update',
      label: SHARED_ARTIFACT_COPY.menuUpdate,
      icon: <RefreshCw size="sm" aria-hidden />,
      testId: 'shared-artifact-update',
      disabled: update.isUpdating(artifact.id),
      onSelect: (): void => update.update(artifact),
    });
  // Signed in or not (CAN-8018): the host's client picks the report
  // transport, the anonymous report route for a signed-out viewer.
  if (canReportSharedArtifact(artifact))
    menuItems.push({
      id: 'report',
      label: SHARED_ARTIFACT_COPY.menuReport,
      icon: <AlertTriangle size="sm" aria-hidden />,
      testId: 'shared-artifact-report',
      onSelect: (): void => setReporting(true),
    });
  // Org Owners and Admins, and platform admins (CAN-8018).
  if (artifact.permissions.canTakedown)
    menuItems.push({
      id: 'take-down',
      label: SHARED_ARTIFACT_COPY.menuTakeDown,
      icon: <EyeOffIcon size="sm" aria-hidden />,
      testId: 'shared-artifact-take-down',
      destructive: true,
      onSelect: (): void => setTakingDown(true),
    });

  const actions = (
    <>
      {copy.status !== null && (
        <span
          className="hidden text-xs fg-tertiary sm:inline"
          data-testid="shared-artifact-copy-status"
        >
          {copy.status}
        </span>
      )}
      {!viewer.signedIn && (
        // So an org member can sign in and see who shared it.
        <Button
          href={host.signInHref(
            sharedArtifactSitePagePath(
              artifact.id,
              sitePage.path ?? SHARED_ARTIFACT_SITE_ENTRY_PATH,
            ),
          )}
          variant="secondary"
          size="compact"
          data-testid="shared-artifact-header-sign-in"
        >
          {SHARED_ARTIFACT_COPY.signInAction}
        </Button>
      )}
      {canShare && (
        <ShareActionButton
          placement="detail"
          ariaLabel={SHARED_ARTIFACT_COPY.shareAction}
          shareState={shareAccessButtonState(sharedArtifactAccess(artifact))}
          buttonRef={shareButtonRef}
          expanded={sharing}
          onClick={(): void => setSharing((open) => !open)}
          dataTestId="shared-artifact-share"
        />
      )}
      <SharedArtifactViewerMoreMenu title={artifact.title} items={menuItems} />
    </>
  );

  const body = (
    <SharedArtifactContent
      artifact={artifact}
      content={content}
      host={host}
      site={site}
      sitePage={sitePage}
      onRetry={onRetry}
    />
  );

  return (
    <div
      className="flex h-full min-h-0 w-full flex-col"
      data-testid="shared-artifact-viewer"
    >
      <SharedArtifactViewerBar
        chrome={host.chrome}
        viewer={viewer}
        actions={actions}
      >
        <SharedArtifactViewerTitle
          title={artifact.title}
          pages={site?.ok === true ? site.bundle.pages : null}
          sitePage={sitePage}
        />
        <SharedArtifactViewerByline byline={byline} outside={outside} />
      </SharedArtifactViewerBar>
      {/* Announces Copy link's outcome on every width; the visible text is
      beside the actions on a wide window only. */}
      <span className="sr-only" role="status" aria-live="polite">
        {copy.status ?? ''}
      </span>
      <main className="flex min-h-0 flex-1 flex-col">
        {showsSharedArtifactPausedNotice(artifact) && (
          <div className="px-3 pt-3">
            <Notice intent="attention" data-testid="shared-artifact-paused">
              {SHARED_ARTIFACT_COPY.pausedNotice}
            </Notice>
          </div>
        )}
        {fullScreen ? null : body}
      </main>
      <SharedArtifactViewerFooter
        chrome={host.chrome}
        outside={outside}
        signedIn={viewer.signedIn}
      />
      {fullScreen && (
        // The shared full-size dialog, not the Fullscreen API (the frame's
        // `allow` list denies it). Its header with the title and Close stays
        // above the content, so content can never cover our chrome, and Close
        // is reachable by Tab even while focus is inside the frame. It owns
        // focus return, Escape and the scroll lock; a dialog opened from it
        // stacks above it and takes Escape first.
        <DialogModal
          title={artifact.title}
          onClose={exitFullScreen}
          maxWidth="full"
          height="calc(100dvh - 2rem)"
          inset="flush"
          dataTestId="shared-artifact-full-screen-overlay"
        >
          <div className="flex h-full min-h-0 flex-col">
            {outside && (
              <p className="px-6 pb-3 text-xs fg-tertiary">
                {SHARED_ARTIFACT_COPY.userGeneratedCaption}
              </p>
            )}
            <div className="flex min-h-0 flex-1 flex-col">{body}</div>
          </div>
        </DialogModal>
      )}
      {sharing && host.share !== undefined && (
        <SharedArtifactShareDialog
          subject={{ artifact }}
          client={client}
          share={host.share}
          absoluteUrl={host.absoluteUrl}
          copyText={host.copyText}
          onArtifact={onArtifact}
          onReload={onReload}
          onUnshared={onUnshared}
          onClose={(): void => setSharing(false)}
          anchorRef={shareButtonRef}
          viewer={viewer}
        />
      )}
      {reporting && (
        <SharedArtifactReportDialog
          client={client}
          artifactId={artifact.id}
          onClose={(): void => setReporting(false)}
        />
      )}
      {takingDown && (
        <SharedArtifactTakedownDialog
          client={client}
          artifactId={artifact.id}
          mode="take_down"
          onDone={(updated): void => {
            setTakingDown(false);
            onArtifact(updated);
          }}
          onReload={(): void => {
            setTakingDown(false);
            onReload();
          }}
          onCancel={(): void => setTakingDown(false)}
        />
      )}
      {update.confirmation}
    </div>
  );
}
