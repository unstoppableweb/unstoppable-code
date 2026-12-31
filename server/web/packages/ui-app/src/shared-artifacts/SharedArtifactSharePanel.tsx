'use client';

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import {
  isSharedArtifactsClientError,
  type SharedArtifactPeopleClient,
  type SharedArtifactsClient,
} from '@canopy/app-core';
import type {
  AnySharedArtifact,
  SharedArtifact,
  SharedArtifactPeople,
  SharedArtifactPeopleAddResult,
  SharedArtifactPersonRefusal,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
  SHARED_ARTIFACT_MAX_EMAILS_PER_ADD,
  sharedArtifactSharePath,
  type SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';
import { ErrorBanner, Notice } from '@canopy/ui-shared/components';
import { RefreshIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  SharePanel,
  SHARE_PANEL_COPY,
  SHARE_PEOPLE_COPY,
  personalWorkContext,
  useShareAccessOptions,
  type ShareAccessChoice,
  type ShareAccessKind,
  type ShareAccessUnavailable,
  type SharePanelMenuItem,
  type SharePanelPeople,
  type SharePanelStopSharing,
  type SharePeopleAdapter,
  type SharePeopleResult,
  type SharePerson,
} from '../sharing';
import { useResourceContext } from '../capability/ResourceContext';
import { RepublishPublicArtifactConfirmDialog } from './RepublishPublicArtifactConfirmDialog';
import {
  applyLiveArtifactAccess,
  applySharedArtifactAccess,
  SharedArtifactAccessKeys,
  SharedArtifactAccessPartialError,
  sharedArtifactAccess,
  type LiveArtifactAccessDraft,
} from './shared-artifact-access';
import { noteSharedArtifactPeople } from './shared-artifact-people-presence';
import { formatArtifactRelativeTime } from './artifacts-gallery-model';
import {
  liveArtifactAppState,
  type LiveArtifactLocalStatus,
} from './live-artifact-share-state';
import {
  LIVE_ARTIFACT_COPY,
  LIVE_ARTIFACT_OFFLINE_REASON_COPY,
  SHARED_ARTIFACT_COPY,
} from './shared-artifact-copy';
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

export const LIVE_ARTIFACT_SHARE_ACCESS: readonly ShareAccessKind[] = [
  'private',
  ...ARTIFACT_ACCESS,
];

export const SHARED_ARTIFACT_PANEL_COPY = {
  noun: 'artifact',
  publicNotAllowedInOrganization:
    "Your org doesn't allow public links. Ask an Owner or Admin.",
  publicNotAllowed: SHARED_ARTIFACT_COPY.publicLinkNotAllowed,
  publicNotPermitted: "You can't make this artifact public.",
  personalWork:
    "This is from your Personal work, so it can't be shared with a team or organization.",
  justMeCreatorOnly: 'Only the person who created this can choose Just me.',
  justMeUnknownViewer: "Just me isn't available right now.",
  publicLinkNotOn: "The public link didn't turn on. Try again.",
  publicLinkTurnedOff: (organization: string | null): string =>
    organization === null
      ? "Public link turned off: your organization doesn't allow public links."
      : `Public link turned off: ${organization} doesn't allow public links.`,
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

export const SHARED_ARTIFACT_PEOPLE_COPY = {
  description:
    "They'll get an email with the link, and open it after logging in with that address.",
  rateLimited: 'Too many invites right now. Try again later.',
  tryAgain: "Couldn't do that right now. Try again.",
  self: 'You already have access.',
  invalid: (emails: readonly string[]): string =>
    emails.length === 1
      ? `${emails[0] ?? ''} isn't an email address.`
      : `${String(emails.length)} entries aren't email addresses.`,
  outsideOrganization: (
    emails: readonly string[],
    organization: string | null,
  ): string => {
    const name = organization ?? 'your organization';
    const who =
      emails.length === 1
        ? `${emails[0] ?? ''} is outside ${name}.`
        : `${String(emails.length)} people are outside ${name}.`;
    return `${who} Only members can be added while ${name} doesn't allow public links.`;
  },
} as const;

export function sharedArtifactPeopleResult({
  answer,
  viewerUserId,
  organizationName,
}: {
  readonly answer: SharedArtifactPeople | SharedArtifactPeopleAddResult;
  readonly viewerUserId: string | undefined;
  readonly organizationName: string | null;
}): SharePeopleResult {
  const people = answer.people.map((person): SharePerson => ({
    id: person.id,
    email: person.email,
    name: person.profile?.name ?? null,
    image: person.profile?.image ?? null,
    external: person.profile?.external === true,
    pending: person.profile === undefined,
    invitedBy:
      viewerUserId !== undefined && person.invitedBy.userId === viewerUserId
        ? null
        : person.invitedBy.name,
  }));
  const refused = 'refused' in answer ? answer.refused : [];
  const byReason = new Map<SharedArtifactPersonRefusal, string[]>();
  for (const { email, reason } of refused)
    byReason.set(reason, [...(byReason.get(reason) ?? []), email]);
  const sentences = [...byReason].map(([reason, emails]): string => {
    switch (reason) {
      case 'limit':
        return SHARE_PEOPLE_COPY.limit(answer.maxPeople);
      case 'outsideOrganization':
        return SHARED_ARTIFACT_PEOPLE_COPY.outsideOrganization(
          emails,
          organizationName,
        );
      case 'rateLimited':
        return SHARED_ARTIFACT_PEOPLE_COPY.rateLimited;
      case 'self':
        return SHARED_ARTIFACT_PEOPLE_COPY.self;
      case 'invalid':
        return SHARED_ARTIFACT_PEOPLE_COPY.invalid(emails);
    }
  });
  return {
    ok: true,
    people,
    maxPeople: answer.maxPeople,
    canInvite: true,
    refusal: sentences.length === 0 ? null : sentences.join(' '),
    retry: refused
      .filter(
        ({ reason }) =>
          reason === 'rateLimited' ||
          reason === 'invalid' ||
          reason === 'limit',
      )
      .map(({ email }) => email),
  };
}

function useSharedArtifactPeople({
  peopleClient,
  artifact,
  viewerUserId,
}: {
  readonly peopleClient: SharedArtifactPeopleClient | undefined;
  readonly artifact: AnySharedArtifact | null;
  readonly viewerUserId: string | undefined;
}): SharePanelPeople | undefined {
  const artifactId = artifact?.id ?? null;
  const manages = artifact?.permissions.canChangeAudience === true;
  const organizationName =
    artifact === null ? null : ownerOrganizationName(artifact);
  return useMemo((): SharePanelPeople | undefined => {
    if (peopleClient === undefined || artifactId === null || !manages)
      return undefined;
    const read = (
      answer: SharedArtifactPeople | SharedArtifactPeopleAddResult,
    ): SharePeopleResult => {
      noteSharedArtifactPeople(peopleClient, artifactId, answer.people.length);
      return sharedArtifactPeopleResult({
        answer,
        viewerUserId,
        organizationName,
      });
    };
    const adapter: SharePeopleAdapter = {
      load: () => peopleClient.list(artifactId).then(read, peopleFailure),
      add: (emails) =>
        peopleClient.add({ artifactId, emails }).then(read, peopleFailure),
      remove: (personId) =>
        peopleClient.remove({ artifactId, personId }).then(read, peopleFailure),
    };
    return {
      adapter,
      copy: { description: SHARED_ARTIFACT_PEOPLE_COPY.description },
      maxPerAdd: SHARED_ARTIFACT_MAX_EMAILS_PER_ADD,
    };
  }, [artifactId, manages, organizationName, peopleClient, viewerUserId]);
}

function peopleFailure(error: unknown): SharePeopleResult {
  if (!isSharedArtifactsClientError(error)) return { ok: false };
  switch (error.kind) {
    case 'capability_unavailable':
      return { ok: false, unavailable: true };
    case 'unauthenticated':
      return { ok: false, message: SHARED_ARTIFACT_COPY.signedOut };
    case 'unavailable':
    case 'deadline_exceeded':
      return { ok: false, message: SHARED_ARTIFACT_PEOPLE_COPY.tryAgain };
    default:
      return { ok: false };
  }
}

class SharedArtifactPublicLinkNotOnError extends Error {
  public constructor() {
    super(SHARED_ARTIFACT_PANEL_COPY.publicLinkNotOn);
    this.name = 'SharedArtifactPublicLinkNotOnError';
  }
}

function trimmedTitle(title: string): string {
  return title.trim().slice(0, MAX_SHARED_ARTIFACT_TITLE_LENGTH).trim();
}

function isYou(
  artifact: AnySharedArtifact | null,
  viewer: SharedArtifactViewer | undefined,
): boolean {
  if (artifact === null) return true;
  return (
    viewer?.userId !== undefined && viewer.userId === artifact.createdBy.userId
  );
}

function ownerOrganizationName(artifact: AnySharedArtifact): string | null {
  const { owner } = artifact;
  if (owner.type === 'team') return owner.organization.name ?? owner.name;
  if (owner.type === 'organization') return owner.name;
  return null;
}

function publicUnavailable(
  artifact: AnySharedArtifact | null,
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
  readonly artifact: AnySharedArtifact | null;
  readonly draft?: SharedArtifactDraft;
  readonly liveDraft?: LiveArtifactAccessDraft;
  readonly liveStatus?: LiveArtifactLocalStatus | null;
  readonly client: SharedArtifactsClient;
  readonly share: SharedArtifactShareHost;
  readonly viewer?: SharedArtifactViewer;
  readonly absoluteUrl: (path: string) => string;
  readonly copyText: (text: string) => Promise<boolean>;
  readonly openArtifact?: (artifactId: string) => void;
  readonly onArtifact: (artifact: AnySharedArtifact) => void;
  readonly onChanging?: (changing: boolean) => void;
  readonly onReload: (notice?: string) => void;
  readonly onUnshared: () => void;
  readonly onClose: () => void;
  readonly notice?: string | null;
  readonly publicLinkOrganizationId?: string | null;
  readonly workContext?: WorkspaceContext;
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly ownerDocument?: Document;
}

function latestInstant(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

export function sharedArtifactShareUnavailable({
  artifact,
  viewer,
  personalWorkInOrganization,
}: {
  readonly artifact: AnySharedArtifact | null;
  readonly viewer: SharedArtifactViewer | undefined;
  readonly personalWorkInOrganization: boolean;
}): ShareAccessUnavailable {
  const reasons: {
    private?: string;
    team?: string;
    organization?: string;
    public?: string;
  } = {};
  if (artifact !== null && !artifact.permissions.canChangeAudience) {
    reasons.private = SHARED_ARTIFACT_COPY.audienceLockedHint;
    reasons.team = SHARED_ARTIFACT_COPY.audienceLockedHint;
    reasons.organization = SHARED_ARTIFACT_COPY.audienceLockedHint;
  } else if (personalWorkInOrganization) {
    reasons.team = SHARED_ARTIFACT_PANEL_COPY.personalWork;
    reasons.organization = SHARED_ARTIFACT_PANEL_COPY.personalWork;
  }
  if (reasons.private === undefined && !isYou(artifact, viewer))
    reasons.private =
      viewer?.userId === undefined
        ? SHARED_ARTIFACT_PANEL_COPY.justMeUnknownViewer
        : SHARED_ARTIFACT_PANEL_COPY.justMeCreatorOnly;
  const publicReason = publicUnavailable(artifact);
  if (publicReason !== undefined) reasons.public = publicReason;
  return reasons;
}

function LiveArtifactPanelNotice({
  artifact,
  local,
}: {
  readonly artifact: AnySharedArtifact | null;
  readonly local: LiveArtifactLocalStatus | null;
}): JSX.Element | null {
  if (artifact === null || artifact.kind !== 'live') return null;
  const { live } = artifact;
  const state = liveArtifactAppState(artifact, local);
  const connected = state === 'online';
  const lastConnectedAt = latestInstant(
    live.lastConnectedAt,
    local?.lastConnectedAt ?? null,
  );
  const lastOnline =
    lastConnectedAt === null
      ? null
      : LIVE_ARTIFACT_COPY.lastOnline(
          formatArtifactRelativeTime(lastConnectedAt, Date.now()),
        );
  const offlineReason = local?.offlineReason ?? null;
  const reason =
    local === null || offlineReason === null
      ? null
      : LIVE_ARTIFACT_OFFLINE_REASON_COPY[offlineReason](local.port);
  return (
    <>
      <Notice
        intent={connected ? 'positive' : 'neutral'}
        data-testid="share-artifact-live-status"
        data-live-connected={connected ? 'true' : 'false'}
        data-live-state={state}
        {...(offlineReason === null
          ? {}
          : { 'data-offline-reason': offlineReason })}
        {...(state === 'offline' && reason !== null
          ? {
              title: LIVE_ARTIFACT_COPY.panelOfflineTitle,
              titleLayout: 'stacked' as const,
            }
          : {})}
      >
        {state === 'online'
          ? LIVE_ARTIFACT_COPY.panelOnline
          : state === 'connecting'
            ? LIVE_ARTIFACT_COPY.panelConnecting
            : [reason ?? LIVE_ARTIFACT_COPY.panelOffline, lastOnline]
                .filter((line): line is string => line !== null)
                .join(' ')}
      </Notice>
      {live.publicLinkOffForInactivityAt !== null &&
        !artifact.public.enabled && (
          <Notice
            intent="attention"
            data-testid="share-artifact-live-public-link-off"
          >
            {LIVE_ARTIFACT_COPY.publicLinkOffForInactivity}
          </Notice>
        )}
    </>
  );
}

export function SharedArtifactSharePanel({
  artifact,
  draft,
  liveDraft,
  liveStatus = null,
  client,
  share,
  viewer,
  absoluteUrl,
  copyText,
  openArtifact,
  onArtifact,
  onChanging,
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
  const [title, setTitle] = useState(draft?.title ?? liveDraft?.title ?? '');
  const [linkTurnedOff, setLinkTurnedOff] = useState<string | null>(null);
  const access = useMemo(() => sharedArtifactAccess(artifact), [artifact]);
  const readOnly = artifact !== null && !canManageSharedArtifact(artifact);
  const live =
    artifact === null ? liveDraft !== undefined : artifact.kind === 'live';
  const kind = artifact?.kind ?? draft?.kind ?? (live ? 'live' : undefined);
  const isDraft = artifact === null;
  const resolveErrorMessage = useCallback(
    (error: unknown): string =>
      error instanceof SharedArtifactPublicLinkNotOnError
        ? error.message
        : isDraft && isSharedArtifactPublicLinkRefusal(error)
          ? SHARED_ARTIFACT_COPY.draftPublicSharingDisabled
          : sharedArtifactPublishFailureCopy(
              error,
              live
                ? LIVE_ARTIFACT_COPY.shareFailed
                : SHARED_ARTIFACT_COPY.shareFailed,
              kind,
            ),
    [isDraft, kind, live],
  );

  const { context: navigationContext, personalOrganizationId } =
    useResourceContext();
  const context = workContext ?? navigationContext;
  const personalWorkInOrganization =
    personalWorkContext(context, personalOrganizationId)?.kind === 'personal' &&
    personalWorkContext(navigationContext, personalOrganizationId)?.kind ===
      'organization';

  const unavailable = useMemo(
    () =>
      sharedArtifactShareUnavailable({
        artifact,
        viewer,
        personalWorkInOrganization,
      }),
    [artifact, personalWorkInOrganization, viewer],
  );

  const people = useSharedArtifactPeople({
    peopleClient: client.people,
    artifact,
    viewerUserId: viewer?.userId,
  });

  const options = useShareAccessOptions({
    enabled: !readOnly,
    offered: live ? LIVE_ARTIFACT_SHARE_ACCESS : ARTIFACT_ACCESS,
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
      onChanging?.(true);
      try {
        const updated: AnySharedArtifact = live
          ? await applyLiveArtifactAccess({
              client,
              artifact:
                artifact !== null && artifact.kind === 'live' ? artifact : null,
              ...(liveDraft === undefined
                ? {}
                : {
                    draft: {
                      source: liveDraft.source,
                      title: trimmedTitle(title) || liveDraft.title,
                    },
                  }),
              next,
              keys: keysRef.current,
              publicLinkOrganizationId,
            })
          : await applySharedArtifactAccess({
              client,
              artifact:
                artifact !== null && artifact.kind !== 'live' ? artifact : null,
              ...(draft === undefined
                ? {}
                : {
                    draft: {
                      source: draft.source,
                      title:
                        trimmedTitle(title) ||
                        SHARED_ARTIFACT_COPY.defaultTitle,
                    },
                  }),
              next,
              keys: keysRef.current,
              publicLinkOrganizationId,
            });
        keysRef.current.clear();
        onArtifact(updated);
        if (next.kind === 'public' && !updated.public.enabled)
          throw new SharedArtifactPublicLinkNotOnError();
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
          onArtifact(failure.artifact);
          throw failure.failure;
        }
        if (sharedArtifactSourceChanged(failure)) keysRef.current.clear();
        if (
          sharedArtifactFailureNeedsReload(failure) &&
          !(artifact === null && isSharedArtifactPublicLinkRefusal(failure))
        ) {
          keysRef.current.clear();
          onReload(resolveErrorMessage(failure));
        }
        throw failure;
      } finally {
        onChanging?.(false);
      }
    },
    [
      absoluteUrl,
      artifact,
      client,
      draft,
      live,
      liveDraft,
      onArtifact,
      onChanging,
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
        artifact.kind === 'live'
          ? LIVE_ARTIFACT_COPY.stopSharingSubject
          : SHARED_ARTIFACT_PANEL_COPY.stopSharingSubject(draft?.source),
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
    artifact: artifact !== null && artifact.kind !== 'live' ? artifact : null,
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
      <LiveArtifactPanelNotice artifact={artifact} local={liveStatus} />
      {updateArtifact.view}
    </>
  );

  return (
    <SharePanel
      resourceNoun={
        live ? LIVE_ARTIFACT_COPY.noun : SHARED_ARTIFACT_PANEL_COPY.noun
      }
      {...(live
        ? { publicConfirmNote: LIVE_ARTIFACT_COPY.publicConfirmNote }
        : {})}
      testIdPrefix="share-artifact"
      title={artifact === null ? title : artifact.title}
      {...(artifact === null && (draft !== undefined || liveDraft !== undefined)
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
      peopleOwnerOnly={live}
      {...(people === undefined ? {} : { people })}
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
