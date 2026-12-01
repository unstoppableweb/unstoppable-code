import {
  type JSX,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  ShareRunBlockedReason,
  ShareRunEligibilityResponse,
  ShareRunResponse,
  SharedRunMetadata,
} from '@canopy/desktop-shared/types';
import type { RunShareScope } from '@canopy/protocol/runs';
import { formatOrgNameList } from '@canopy/ui-shared/lib/org-lapse-sentence';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  SHARE_PANEL_COPY,
  type ShareAccess,
  type ShareAccessChoice,
  type ShareAccessKind,
  type SharePanelMenuItem,
  type SharePanelStopSharing,
} from '@canopy/ui-app/sharing';
import { resolveSharedRunUrl } from '@/lib/share-links';
import { scopedShareAccess } from '@/lib/sharing/scoped-share-access';
import { DesktopSharePanel } from './share/DesktopSharePanel';

const SHARED_RUN_DISCLOSURE =
  'This shared session is redacted, may be truncated, stays synchronized as the session continues, and can be unshared at any time.';

function unavailableDescription(retentionDays: number | undefined): string {
  const window =
    retentionDays !== undefined && retentionDays > 0
      ? `which is kept for ${retentionDays} days. This session falls outside that ${retentionDays}-day window, so`
      : 'which is kept only for a limited window. This session falls outside it, so';
  return `A shared run is built from this session's recorded activity, ${window} there is nothing left to publish — its messages stay available here. More recent sessions can still be shared, and you can widen the window with Keep activity logs for, under Settings → Advanced.`;
}

function blockedDescription(organizationNames: string[] | undefined): string {
  const names = organizationNames ?? [];
  const who =
    names.length > 0
      ? formatOrgNameList(names)
      : 'an organization you belong to';
  return `A shared run publishes this session's full conversation, and sharing that data is blocked by ${who}. The session stays on your machine and remains available here. Only an organization admin can change this.`;
}

function billingBlockedDescription(
  organizationNames: string[] | undefined,
): string {
  const names = organizationNames ?? [];
  if (names.length > 1) {
    return `${formatOrgNameList(names)} do not have active plans, so shared runs cannot be published to them right now. Pick a different destination, or ask an organization admin to update billing.`;
  }
  const who = names.length === 1 ? names[0] : 'That organization';
  return `${who} does not have an active plan, so shared runs cannot be published to it right now. Pick a different destination, or ask an organization admin to update billing.`;
}

type ShareUnavailableState =
  | { reason: 'no-activity'; retentionDays?: number }
  | { reason: 'blocked-by-org-policy'; organizationNames?: string[] }
  | { reason: 'blocked-by-org-billing'; organizationNames?: string[] };

function unavailableFromRefusal(refusal: {
  reason?: ShareRunBlockedReason;
  auditRetentionDays?: number;
  blockedByOrganizationNames?: string[];
}): ShareUnavailableState | null {
  if (refusal.reason === 'blocked-by-org-policy') {
    return {
      reason: 'blocked-by-org-policy',
      ...(refusal.blockedByOrganizationNames
        ? { organizationNames: refusal.blockedByOrganizationNames }
        : {}),
    };
  }
  if (refusal.reason === 'no-activity') {
    return {
      reason: 'no-activity',
      ...(refusal.auditRetentionDays !== undefined
        ? { retentionDays: refusal.auditRetentionDays }
        : {}),
    };
  }
  if (refusal.reason === 'blocked-by-org-billing') {
    return {
      reason: 'blocked-by-org-billing',
      ...(refusal.blockedByOrganizationNames
        ? { organizationNames: refusal.blockedByOrganizationNames }
        : {}),
    };
  }
  return null;
}

function unavailableBody(state: ShareUnavailableState): JSX.Element {
  const billingOrganizations =
    state.reason === 'blocked-by-org-billing'
      ? (state.organizationNames ?? [])
      : [];
  return (
    <div className="flex flex-col text-center gap-2">
      <p className="text-m font-semibold fg-primary">
        {state.reason === 'no-activity'
          ? 'This session can no longer be shared'
          : state.reason === 'blocked-by-org-billing'
            ? billingOrganizations.length > 1
              ? 'These organizations have no active plans'
              : 'This organization has no active plan'
            : 'This session cannot be shared'}
      </p>
      <p className="text-s fg-secondary">
        {state.reason === 'blocked-by-org-policy'
          ? blockedDescription(state.organizationNames)
          : state.reason === 'blocked-by-org-billing'
            ? billingBlockedDescription(state.organizationNames)
            : unavailableDescription(state.retentionDays)}
      </p>
    </div>
  );
}

export interface ShareRunShareRequest {
  shareScope: Exclude<RunShareScope, 'private'>;
  teamId?: string;
  organizationId?: string;
}

export interface ShareRunSuccess {
  externalId: string;
  teamId?: string;
  teamName?: string;
  organizationId?: string;
  organizationName?: string;
  shareScope: RunShareScope;
}

interface ShareRunModalProps {
  chatId?: string;
  runTitle?: string;
  ownerDocument?: Document;
  onClose: () => void;
  onShare: (request: ShareRunShareRequest) => Promise<ShareRunResponse>;
  onShared?: (result: ShareRunSuccess) => void | Promise<void>;
  checkEligibility?: () => Promise<ShareRunEligibilityResponse>;
  existingShare?: SharedRunMetadata;
  /** Stops sharing the session (Stop sharing in ⚙). */
  onUnshare?: () => Promise<void>;
  /** The Share button the panel anchors to. */
  anchorRef?: RefObject<HTMLElement | null>;
  /** Session actions in ⚙, e.g. Comments. */
  menuItems?: readonly SharePanelMenuItem[];
}

const RUN_ACCESS: readonly ShareAccessKind[] = ['team', 'organization'];

function runShareAccess(share: SharedRunMetadata | undefined): ShareAccess {
  if (share === undefined) return scopedShareAccess({ scope: 'private' });
  return scopedShareAccess({
    scope: share.shareScope,
    ...(share.teamId === undefined ? {} : { teamId: share.teamId }),
    ...(share.teamName === undefined ? {} : { teamName: share.teamName }),
    ...(share.organizationId === undefined
      ? {}
      : { organizationId: share.organizationId }),
    ...(share.organizationName === undefined
      ? {}
      : { organizationName: share.organizationName }),
  });
}

/**
 * The session share, as the General access panel (CAN-8226): picking a team or organization
 * shares (or moves) the redacted session at once. A session whose activity
 * aged out, or that an organization's policy or billing blocks, shows why in
 * place of General access.
 */
export function ShareRunModal({
  runTitle,
  ownerDocument,
  onClose,
  onShare,
  onShared,
  checkEligibility,
  existingShare,
  onUnshare,
  anchorRef,
  menuItems,
}: ShareRunModalProps): JSX.Element {
  const [share, setShare] = useState<SharedRunMetadata | undefined>(
    existingShare?.shareScope === 'private' ? undefined : existingShare,
  );
  const [link, setLink] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<ShareUnavailableState | null>(
    null,
  );
  const externalId = share?.externalId;

  // Another surface stopped or moved the share while the panel was open:
  // follow it, unless this panel is the one changing it.
  const applyingRef = useRef(false);
  const liveShare =
    existingShare?.shareScope === 'private' ? undefined : existingShare;
  useEffect(() => {
    if (applyingRef.current) return;
    setShare(liveShare);
  }, [liveShare]);

  useEffect(() => {
    let cancelled = false;
    setLink(null);
    if (externalId === undefined) return undefined;
    void resolveSharedRunUrl(externalId).then((url) => {
      if (!cancelled) setLink(url);
    });
    return (): void => {
      cancelled = true;
    };
  }, [externalId]);

  useEffect(() => {
    if (!checkEligibility) return undefined;
    let cancelled = false;
    checkEligibility()
      .then((result) => {
        if (cancelled || result.shareable) return;
        setUnavailable(unavailableFromRefusal(result));
      })
      // The share itself reports the truth; record why the check failed.
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
    return (): void => {
      cancelled = true;
    };
  }, [checkEligibility]);

  const onChangeAccess = useCallback(
    async (
      next: ShareAccessChoice,
    ): Promise<{ readonly link: string | null }> => {
      if (next.kind === 'public')
        throw new Error('Choose a team or organization for this session.');
      const result = await onShare({
        shareScope: next.kind,
        ...(next.kind === 'team'
          ? { teamId: next.target.id }
          : { organizationId: next.target.id }),
      });
      if (!result.externalId) {
        if (result.reason === 'blocked-by-org-billing')
          throw new Error(
            billingBlockedDescription(result.blockedByOrganizationNames),
          );
        const refusal = unavailableFromRefusal(result);
        if (refusal) {
          setUnavailable(refusal);
          throw new Error('This session is no longer available to share.');
        }
        throw new Error('The session could not be shared.');
      }
      applyingRef.current = true;
      const shared: ShareRunSuccess = {
        externalId: result.externalId,
        shareScope: next.kind,
        ...(next.kind === 'team'
          ? { teamId: next.target.id, teamName: next.target.name }
          : {
              organizationId: next.target.id,
              organizationName: next.target.name,
            }),
      };
      // The cloud share landed: show it even if saving it locally fails.
      setShare({
        ...shared,
        ...(next.kind === 'team' && next.target.organizationId !== undefined
          ? { organizationId: next.target.organizationId }
          : {}),
        ...(next.kind === 'team' && next.target.secondaryLabel !== undefined
          ? { organizationName: next.target.secondaryLabel }
          : {}),
        sharedAt: new Date().toISOString(),
      });
      try {
        await onShared?.(shared);
      } finally {
        applyingRef.current = false;
      }
      return { link: await resolveSharedRunUrl(result.externalId) };
    },
    [onShare, onShared],
  );

  const access = useMemo(() => runShareAccess(share), [share]);

  const stopSharing = useMemo((): SharePanelStopSharing | undefined => {
    if (share === undefined || onUnshare === undefined) return undefined;
    return {
      body: SHARE_PANEL_COPY.stopSharingBody('session'),
      onStop: onUnshare,
    };
  }, [onUnshare, share]);

  return (
    <DesktopSharePanel
      resourceNoun="session"
      testIdPrefix="share-run"
      requiredCapability="runs-crud-v1"
      title={runTitle ?? 'Session'}
      offered={RUN_ACCESS}
      access={access}
      link={link}
      owner={{ name: null, isYou: true }}
      notes={
        <p
          className="text-xs text-pretty fg-secondary"
          data-testid="share-run-disclaimer"
        >
          {SHARED_RUN_DISCLOSURE}
        </p>
      }
      {...(unavailable === null
        ? {}
        : { blocked: unavailableBody(unavailable) })}
      onChangeAccess={onChangeAccess}
      {...(stopSharing === undefined ? {} : { stopSharing })}
      {...(menuItems === undefined || share === undefined ? {} : { menuItems })}
      {...(anchorRef === undefined ? {} : { anchorRef })}
      {...(ownerDocument === undefined ? {} : { ownerDocument })}
      onClose={onClose}
    />
  );
}
