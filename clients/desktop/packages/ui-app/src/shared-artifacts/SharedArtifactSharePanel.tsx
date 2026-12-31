'use client';

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
  sharedArtifactSharePath,
  type SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';
import { ErrorBanner, Notice } from '@canopy/ui-shared/components';
import { RefreshIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  SharePanel,
  SHARE_PANEL_COPY,
  personalWorkContext,
  useShareAccessOptions,
  type ShareAccessChoice,
  type ShareAccessKind,
  type ShareAccessUnavailable,
  type SharePanelMenuItem,
  type SharePanelStopSharing,
} from '../sharing';
import { useResourceContext } from '../capability/ResourceContext';
import { RepublishPublicArtifactConfirmDialog } from './RepublishPublicArtifactConfirmDialog';
import {
  applySharedArtifactAccess,
  SharedArtifactAccessKeys,
  SharedArtifactAccessPartialError,
  sharedArtifactAccess,
} from './shared-artifact-access';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import {
  isSharedArtifactPublicLinkRefusal,
  sharedArtifactFailureNeedsReload,
  sharedArtifactPublishFailureCopy,
  sharedArtifactSourceChanged,
} from './shared-artifact-failure-copy';
import type {
  SharedArtifactShareHost,
  SharedArtifactViewer,
} from './shared-artifacts-host';
import type { SharedArtifactDraft } from './SharedArtifactShareDialog';
import {
  canManageSharedArtifact,
  newSharedArtifactIdempotencyKey,
} from './shared-artifact-view-model';

const ARTIFACT_ACCESS: readonly ShareAccessKind[] = [
  'team',
  'organization',
  'public',
];

/** The artifact copy the panel adds to its shared copy (CAN-8226). */
export const SHARED_ARTIFACT_PANEL_COPY = {
  noun: 'artifact',
  // A personal account has no organization setting to point at.
  publicNotAllowedInOrganization:
    "Your org doesn't allow public links. Ask an Owner or Admin.",
  publicNotAllowed: SHARED_ARTIFACT_COPY.publicLinkNotAllowed,
  publicNotPermitted: "You can't make this artifact public.",
  // The work is Personal while an organization is selected (CAN-8225 work
  // context), so switching organizations wouldn't change it.
  personalWork:
    "This is from your Personal work, so it can't be shared with a team or organization.",
  // A create can answer an artifact without its link when the publisher
  // replays an earlier lost create of the same source (CAN-8225).
  publicLinkNotOn: "The public link didn't turn on. Try again.",
  // A move can take the link off when the new owner disallows it, or the
  // move drops a link its owner had paused (CAN-8225).
  publicLinkTurnedOff: (organization: string | null): string =>
    organization === null
      ? "Public link turned off: your organization doesn't allow public links."
      : `Public link turned off: ${organization} doesn't allow public links.`,
  // Stop sharing deletes the published copy, never the person's own file
  // or visual (CAN-8222 decision 2).
  stopSharingSubject: (source: SharedArtifactSource | undefined): string => {
    switch (source?.type) {
      case 'chatVisual':
        return 'visual';
      case 'workspaceFile':
        return 'file';
      case 'workspaceFolder':
        return 'folder';
      default:
        return 'file or visual';
    }
  },
} as const;

/** A create answered without the public link the person asked for. */
class SharedArtifactPublicLinkNotOnError extends Error {
  public constructor() {
    super(SHARED_ARTIFACT_PANEL_COPY.publicLinkNotOn);
    this.name = 'SharedArtifactPublicLinkNotOnError';
  }
}

function trimmedTitle(title: string): string {
  return title.trim().slice(0, MAX_SHARED_ARTIFACT_TITLE_LENGTH).trim();
}

/**
 * Whether the person looking created the artifact. Only an id the host knows
 * decides it; a host without one (desktop) can say so only for a draft, so a
 * manager never sees someone else's name labelled as theirs.
 */
function isYou(
  artifact: SharedArtifact | null,
  viewer: SharedArtifactViewer | undefined,
): boolean {
  if (artifact === null) return true;
  return (
    viewer?.userId !== undefined && viewer.userId === artifact.createdBy.userId
  );
}

/** The organization an artifact's owner answers to, by name. */
function ownerOrganizationName(artifact: SharedArtifact): string | null {
  const { owner } = artifact;
  if (owner.type === 'team') return owner.organization.name ?? owner.name;
  if (owner.type === 'organization') return owner.name;
  return null;
}

function publicUnavailable(
  artifact: SharedArtifact | null,
): string | undefined {
  if (artifact === null) return undefined;
  if (!artifact.permissions.canSetPublic)
    return SHARED_ARTIFACT_PANEL_COPY.publicNotPermitted;
  if (!artifact.publicSharingAllowed)
    return artifact.owner.type === 'user'
      ? SHARED_ARTIFACT_PANEL_COPY.publicNotAllowed
      : SHARED_ARTIFACT_PANEL_COPY.publicNotAllowedInOrganization;
  return undefined;
}

/**
 * "Update artifact" in the ⚙ menu: publishes the source's current content
 * as a new revision. A public artifact asks first.
 */
function useUpdateArtifact({
  artifact,
  draft,
  client,
  onArtifact,
  onReload,
}: {
  readonly artifact: SharedArtifact | null;
  readonly draft: SharedArtifactDraft | undefined;
  readonly client: SharedArtifactsClient;
  readonly onArtifact: (artifact: SharedArtifact) => void;
  readonly onReload: (notice?: string) => void;
}): {
  readonly item: SharePanelMenuItem | null;
  readonly view: JSX.Element | null;
} {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [updated, setUpdated] = useState(false);
  const keyRef = useRef<string | null>(null);
  const inFlight = useRef(false);
  const available =
    artifact !== null &&
    draft !== undefined &&
    client.revise !== undefined &&
    artifact.permissions.canEdit;

  const update = async (): Promise<boolean> => {
    if (inFlight.current || artifact === null || draft === undefined)
      return false;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setUpdated(false);
    try {
      if (client.revise === undefined) return false;
      keyRef.current ??= newSharedArtifactIdempotencyKey();
      const next = await client.revise({
        artifactId: artifact.id,
        source: draft.source,
        idempotencyKey: keyRef.current,
      });
      keyRef.current = null;
      setUpdated(true);
      onArtifact(next);
      return true;
    } catch (failure) {
      if (sharedArtifactSourceChanged(failure)) keyRef.current = null;
      const message = sharedArtifactPublishFailureCopy(
        failure,
        SHARED_ARTIFACT_COPY.updateFailed,
        draft.kind,
      );
      if (sharedArtifactFailureNeedsReload(failure)) {
        keyRef.current = null;
        onReload(message);
      }
      setError(message);
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const item: SharePanelMenuItem | null = available
    ? {
        key: 'update-artifact',
        label: SHARED_ARTIFACT_COPY.updateAction,
        icon: <RefreshIcon />,
        disabled: busy,
        testId: 'share-artifact-update',
        onSelect: (): void => {
          if (artifact?.public.enabled === true) {
            setError(null);
            setConfirming(true);
            return;
          }
          void update();
        },
      }
    : null;

  const view =
    !available && !confirming ? null : (
      <>
        {busy && !confirming && (
          <Notice intent="neutral" data-testid="share-artifact-updating">
            {SHARED_ARTIFACT_COPY.updateBusy}
          </Notice>
        )}
        {updated && error === null && (
          <Notice intent="positive" data-testid="shared-artifact-updated">
            {SHARED_ARTIFACT_COPY.updated}
          </Notice>
        )}
        {error !== null && !confirming && (
          <ErrorBanner
            className=""
            errorSource="shared-artifact-update"
            blockMessageFromReplay={false}
            error={error}
          />
        )}
        {confirming && (
          <RepublishPublicArtifactConfirmDialog
            busy={busy}
            errorMessage={error}
            onCancel={(): void => {
              if (busy) return;
              setConfirming(false);
              setError(null);
              keyRef.current = null;
            }}
            onConfirm={(): void => {
              void update().then((ok) => {
                if (ok) setConfirming(false);
              });
            }}
          />
        )}
      </>
    );
  return { item, view };
}

export interface SharedArtifactSharePanelProps {
  /** The artifact, or null for a draft nobody can open yet. */
  readonly artifact: SharedArtifact | null;
  /** The source the share started from, when it did. */
  readonly draft?: SharedArtifactDraft;
  readonly client: SharedArtifactsClient;
  readonly share: SharedArtifactShareHost;
  readonly viewer?: SharedArtifactViewer;
  readonly absoluteUrl: (path: string) => string;
  readonly copyText: (text: string) => Promise<boolean>;
  /** Opens the artifact's page outside the panel, for Open. */
  readonly openArtifact?: (artifactId: string) => void;
  readonly onArtifact: (artifact: SharedArtifact) => void;
  readonly onReload: (notice?: string) => void;
  readonly onUnshared: () => void;
  readonly onClose: () => void;
  readonly notice?: string | null;
  /**
   * The organization that owns a draft's public link in org work, or null
   * for Personal work (CAN-8225, `sharedArtifactWorkOrganizationId`).
   */
  readonly publicLinkOrganizationId?: string | null;
  /**
   * The context that owns the work the share started from, when the host
   * knows it; the selected navigation context otherwise. The audiences follow
   * it, as the public link's owner does.
   */
  readonly workContext?: WorkspaceContext;
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly ownerDocument?: Document;
}

/**
 * Share panel v2 for an artifact (CAN-8226): General access applies at
 * once, a draft stays unpublished until an audience is picked, and Stop
 * sharing deletes only the published copy. Someone who can't manage the
 * artifact sees who has access and Copy link. Every control follows the
 * server's `permissions`.
 */
export function SharedArtifactSharePanel({
  artifact,
  draft,
  client,
  share,
  viewer,
  absoluteUrl,
  copyText,
  openArtifact,
  onArtifact,
  onReload,
  onUnshared,
  onClose,
  notice = null,
  publicLinkOrganizationId = null,
  workContext,
  anchorRef,
  ownerDocument,
}: SharedArtifactSharePanelProps): JSX.Element {
  const keysRef = useRef(new SharedArtifactAccessKeys());
  const unsharedRef = useRef(false);
  const unshareKeyRef = useRef<string | null>(null);
  const [title, setTitle] = useState(draft?.title ?? '');
  const [linkTurnedOff, setLinkTurnedOff] = useState<string | null>(null);
  const access = useMemo(() => sharedArtifactAccess(artifact), [artifact]);
  const readOnly = artifact !== null && !canManageSharedArtifact(artifact);
  const kind = artifact?.kind ?? draft?.kind;
  const isDraft = artifact === null;
  const resolveErrorMessage = useCallback(
    (error: unknown): string =>
      error instanceof SharedArtifactPublicLinkNotOnError
        ? error.message
        : // A draft refused its public link: nothing was created (CAN-8225).
          isDraft && isSharedArtifactPublicLinkRefusal(error)
          ? SHARED_ARTIFACT_COPY.draftPublicSharingDisabled
          : sharedArtifactPublishFailureCopy(
              error,
              SHARED_ARTIFACT_COPY.shareFailed,
              kind,
            ),
    [isDraft, kind],
  );

  // The audiences follow the context that owns the work, the same one
  // `sharedArtifactWorkOrganizationId` gives the public link's owner.
  const { context: navigationContext, personalOrganizationId } =
    useResourceContext();
  const context = workContext ?? navigationContext;
  // Personal work while an organization is selected: switching can't help.
  const personalWorkInOrganization =
    personalWorkContext(context, personalOrganizationId)?.kind === 'personal' &&
    personalWorkContext(navigationContext, personalOrganizationId)?.kind ===
      'organization';

  const unavailable = useMemo((): ShareAccessUnavailable => {
    const reasons: { team?: string; organization?: string; public?: string } =
      {};
    if (artifact !== null && !artifact.permissions.canChangeAudience) {
      reasons.team = SHARED_ARTIFACT_COPY.audienceLockedHint;
      reasons.organization = SHARED_ARTIFACT_COPY.audienceLockedHint;
    } else if (personalWorkInOrganization) {
      reasons.team = SHARED_ARTIFACT_PANEL_COPY.personalWork;
      reasons.organization = SHARED_ARTIFACT_PANEL_COPY.personalWork;
    }
    const publicReason = publicUnavailable(artifact);
    if (publicReason !== undefined) reasons.public = publicReason;
    return reasons;
  }, [artifact, personalWorkInOrganization]);

  const options = useShareAccessOptions({
    enabled: !readOnly,
    offered: ARTIFACT_ACCESS,
    current: access,
    unavailable,
    ...(context === undefined ? {} : { context }),
    loadAccount: share.loadAccount,
    ...(share.subscribeAccountChanged === undefined
      ? {}
      : { subscribeAccountChanged: share.subscribeAccountChanged }),
    listTeams: share.listTeams,
    listOrganizations: share.listOrganizations,
  });

  const link =
    artifact === null
      ? null
      : absoluteUrl(sharedArtifactSharePath(artifact.id));

  const onChangeAccess = useCallback(
    async (next: ShareAccessChoice): Promise<{ readonly link: string }> => {
      try {
        const updated = await applySharedArtifactAccess({
          client,
          artifact,
          ...(draft === undefined
            ? {}
            : {
                draft: {
                  source: draft.source,
                  title:
                    trimmedTitle(title) || SHARED_ARTIFACT_COPY.defaultTitle,
                },
              }),
          next,
          keys: keysRef.current,
          publicLinkOrganizationId,
        });
        keysRef.current.clear();
        onArtifact(updated);
        if (next.kind === 'public' && !updated.public.enabled)
          // A replayed create answered without its link: say so rather than
          // copy a link nobody outside can open. A retry turns it on.
          throw new SharedArtifactPublicLinkNotOnError();
        // A paused link the move dropped, or one the new owner disallows.
        setLinkTurnedOff(
          next.kind !== 'public' &&
            artifact !== null &&
            artifact.public.enabled &&
            sharedArtifactAccess(artifact).kind !== 'public' &&
            !updated.public.enabled
            ? SHARED_ARTIFACT_PANEL_COPY.publicLinkTurnedOff(
                ownerOrganizationName(
                  updated.publicSharingAllowed ? artifact : updated,
                ),
              )
            : null,
        );
        return { link: absoluteUrl(sharedArtifactSharePath(updated.id)) };
      } catch (failure) {
        if (failure instanceof SharedArtifactAccessPartialError) {
          // Part of the change landed (a draft created without its link, or
          // a link turned off before the owner moved): show the artifact as
          // it is now, so a retry continues from there.
          onArtifact(failure.artifact);
          throw failure.failure;
        }
        if (sharedArtifactSourceChanged(failure)) keysRef.current.clear();
        // A draft refused its public link has nothing stale to reload.
        if (
          sharedArtifactFailureNeedsReload(failure) &&
          !(artifact === null && isSharedArtifactPublicLinkRefusal(failure))
        ) {
          keysRef.current.clear();
          onReload(resolveErrorMessage(failure));
        }
        throw failure;
      }
    },
    [
      absoluteUrl,
      artifact,
      client,
      draft,
      onArtifact,
      onReload,
      publicLinkOrganizationId,
      resolveErrorMessage,
      title,
    ],
  );

  const stopSharing = useMemo((): SharePanelStopSharing | undefined => {
    if (artifact === null || !artifact.permissions.canUnshare) return undefined;
    const artifactId = artifact.id;
    return {
      body: SHARE_PANEL_COPY.stopSharingBody(
        SHARED_ARTIFACT_PANEL_COPY.stopSharingSubject(draft?.source),
      ),
      onStop: async (): Promise<void> => {
        unshareKeyRef.current ??= newSharedArtifactIdempotencyKey();
        try {
          await client.unshare({
            artifactId,
            idempotencyKey: unshareKeyRef.current,
          });
        } catch (error) {
          if (sharedArtifactFailureNeedsReload(error)) {
            unshareKeyRef.current = null;
            onReload(resolveErrorMessage(error));
          }
          throw error;
        }
        unshareKeyRef.current = null;
        unsharedRef.current = true;
      },
    };
  }, [artifact, client, draft?.source, onReload, resolveErrorMessage]);

  const updateArtifact = useUpdateArtifact({
    artifact,
    draft,
    client,
    onArtifact,
    onReload,
  });

  const close = useCallback((): void => {
    onClose();
    if (unsharedRef.current) onUnshared();
  }, [onClose, onUnshared]);

  const panelNotice = (
    <>
      {linkTurnedOff !== null && (
        <Notice intent="attention" data-testid="share-artifact-link-turned-off">
          {linkTurnedOff}
        </Notice>
      )}
      {notice !== null && (
        <ErrorBanner
          className=""
          errorSource="shared-artifact-reload"
          blockMessageFromReplay={false}
          error={notice}
        />
      )}
      {updateArtifact.view}
    </>
  );

  return (
    <SharePanel
      resourceNoun={SHARED_ARTIFACT_PANEL_COPY.noun}
      testIdPrefix="share-artifact"
      title={artifact === null ? title : artifact.title}
      {...(artifact === null && draft !== undefined
        ? {
            onTitleChange: (next: string): void => setTitle(trimmedTitle(next)),
          }
        : {})}
      {...(anchorRef === undefined ? {} : { anchorRef })}
      {...(ownerDocument === undefined ? {} : { ownerDocument })}
      access={access}
      link={link}
      owner={{
        name: artifact?.createdBy.name ?? null,
        isYou: isYou(artifact, viewer),
      }}
      options={options}
      readOnly={readOnly}
      notice={panelNotice}
      onChangeAccess={onChangeAccess}
      {...(stopSharing === undefined ? {} : { stopSharing })}
      menuItems={updateArtifact.item === null ? [] : [updateArtifact.item]}
      copyText={copyText}
      {...(openArtifact === undefined || artifact === null
        ? {}
        : {
            openLink: (): void => openArtifact(artifact.id),
          })}
      notify={share.notify}
      resolveErrorMessage={resolveErrorMessage}
      onClose={close}
    />
  );
}
