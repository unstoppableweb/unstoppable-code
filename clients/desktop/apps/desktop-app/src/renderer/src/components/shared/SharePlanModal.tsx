import {
  type JSX,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import { Button, Notice } from '@canopy/ui-shared/components';
import {
  SHARED_ORGANIZATION_FALLBACK_NAME,
  SHARED_TEAM_FALLBACK_NAME,
  type ShareAccessChoice,
  type ShareAccessKind,
  type SharePanelStopSharing,
} from '@canopy/ui-app/sharing';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { resolveSharedPlanUrl } from '@/lib/share-links';
import { resolveSharedResourceErrorMessage } from '@/lib/sharedResourceErrors';
import { DesktopSharePanel } from './share/DesktopSharePanel';
import { planShareAccess, useAccountDirectory } from './plan-share-access';

export type PlanShareScope = 'team' | 'organization';

// Re-scoping a plan share is not supported yet (CAN-5904), so the audience
// stays locked and the reason names the way out.
const AUDIENCE_LOCKED_REASON = 'Stop sharing to choose a different audience.';
const SYNC_FAILED_TITLE = "The last update didn't reach the cloud";
const SYNC_FAILED_FALLBACK = 'The last update failed.';
const RETRY_LABEL = 'Try sharing again';
const STOP_TOAST = 'Plan is no longer shared.';

export interface SharePlanShareRequest {
  shareScope: PlanShareScope;
  teamId?: string;
  organizationId?: string;
}

interface SharePlanModalProps {
  planId?: string;
  planTitle?: string;
  existingShare?: TrackedPlanData['share'];
  onClose: () => void;
  onShare: (request: SharePlanShareRequest) => Promise<TrackedPlanData | null>;
  onShared?: (plan: TrackedPlanData) => void;
  /** Stops sharing the plan; resolves the plan with its `share` cleared. */
  onUnshare: () => Promise<TrackedPlanData | null>;
  /** Fires after Stop sharing landed, before the panel closes. */
  onUnshared?: (plan: TrackedPlanData | null) => void;
  /** The Share button the panel anchors to. */
  anchorRef?: RefObject<HTMLElement | null>;
}

const PLAN_ACCESS: readonly ShareAccessKind[] = ['team', 'organization'];

/**
 * The plan share, as the General access panel (CAN-8226): the first pick
 * shares it at once. A plan's audience is fixed once shared, so a shared
 * plan shows its audience locked with the way out, Stop sharing.
 */
export function SharePlanModal({
  planId,
  planTitle,
  existingShare: liveShare,
  onClose,
  onShare,
  onShared,
  onUnshare,
  onUnshared,
  anchorRef,
}: SharePlanModalProps): JSX.Element {
  const [heldShare, setHeldShare] = useState<TrackedPlanData['share']>();
  const planShare = liveShare ?? heldShare;
  const [link, setLink] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const directory = useAccountDirectory();
  const remoteId = planShare?.remoteId;
  const scope = planShare?.shareScope;

  useEffect(() => {
    let cancelled = false;
    setLink(null);
    if (!remoteId || scope === 'private') return undefined;
    void resolveSharedPlanUrl(remoteId).then((url) => {
      if (!cancelled) setLink(url);
    });
    return (): void => {
      cancelled = true;
    };
  }, [remoteId, scope]);

  // Another window stopped sharing while this panel showed the share.
  const openedOnShare = useRef(planShare !== undefined);
  const stoppingHere = useRef(false);
  useEffect(() => {
    if (
      openedOnShare.current &&
      planShare === undefined &&
      !stoppingHere.current
    )
      onClose();
  }, [onClose, planShare]);

  const access = useMemo(
    () => planShareAccess(planShare, directory),
    [directory, planShare],
  );
  const shared = access.kind !== 'none';

  const onChangeAccess = useCallback(
    async (
      next: ShareAccessChoice,
    ): Promise<{ readonly link: string | null }> => {
      if (next.kind === 'public')
        throw new Error('Choose a team or organization for this plan.');
      const plan = await onShare({
        shareScope: next.kind,
        ...(next.kind === 'team'
          ? { teamId: next.target.id }
          : { organizationId: next.target.id }),
      });
      if (!plan) throw new Error('The plan could not be shared.');
      openedOnShare.current = true;
      onShared?.(plan);
      const shareRemoteId = plan.share?.remoteId;
      return {
        link: shareRemoteId ? await resolveSharedPlanUrl(shareRemoteId) : null,
      };
    },
    [onShare, onShared],
  );

  const audienceName =
    access.kind === 'team' || access.kind === 'organization'
      ? access.target.name
      : scope === 'team'
        ? SHARED_TEAM_FALLBACK_NAME
        : SHARED_ORGANIZATION_FALLBACK_NAME;
  const stopSharing = useMemo((): SharePanelStopSharing | undefined => {
    if (!planShare || planShare.shareScope === 'private') return undefined;
    return {
      body: `${audienceName} will lose access and the link stops working. Your plan and its comments stay as they are.`,
      toast: STOP_TOAST,
      onStop: async (): Promise<void> => {
        stoppingHere.current = true;
        setHeldShare(planShare);
        try {
          const plan = await onUnshare();
          onUnshared?.(plan);
        } catch (error) {
          stoppingHere.current = false;
          setHeldShare(undefined);
          throw error;
        }
      },
    };
  }, [audienceName, onUnshare, onUnshared, planShare]);

  const retryShare = async (): Promise<void> => {
    if (
      retrying ||
      !planShare ||
      (planShare.shareScope !== 'team' &&
        planShare.shareScope !== 'organization')
    )
      return;
    setRetrying(true);
    setRetryError(null);
    try {
      const plan = await onShare({
        shareScope: planShare.shareScope,
        ...(planShare.teamId ? { teamId: planShare.teamId } : {}),
        ...(planShare.organizationId
          ? { organizationId: planShare.organizationId }
          : {}),
      });
      if (!plan) throw new Error('The plan could not be shared.');
      onShared?.(plan);
    } catch (error) {
      // Shown in the notice beside Try sharing again, and recorded.
      reportClientAppError(error);
      setRetryError(resolveSharedResourceErrorMessage(error));
    } finally {
      setRetrying(false);
    }
  };

  const syncNotice =
    planShare?.syncStatus === 'error' &&
    (planShare.shareScope === 'team' ||
      planShare.shareScope === 'organization') ? (
      <Notice
        intent="attention"
        title={SYNC_FAILED_TITLE}
        titleLayout="stacked"
        data-testid="share-plan-sync-failed"
        {...((planShare.shareScope === 'team'
          ? planShare.teamId
          : planShare.organizationId) === undefined
          ? {}
          : {
              actions: (
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  loading={retrying}
                  loadingLabel={RETRY_LABEL}
                  data-testid="share-plan-retry"
                  onClick={(): void => {
                    void retryShare();
                  }}
                >
                  {RETRY_LABEL}
                </Button>
              ),
            })}
      >
        {retryError ?? planShare.lastSyncError ?? SYNC_FAILED_FALLBACK}
      </Notice>
    ) : null;

  useCurrentUiStateReporter('plans.shareModal', {
    open: true,
    ...(planId ? { planId } : {}),
    ...(planTitle ? { planTitle } : {}),
    ...(access.kind === 'team' || access.kind === 'organization'
      ? { scope: access.kind }
      : {}),
    busy: retrying,
    ...(planShare?.teamId ? { teamId: planShare.teamId } : {}),
    ...(planShare?.organizationId
      ? { organizationId: planShare.organizationId }
      : {}),
  });

  return (
    <DesktopSharePanel
      resourceNoun="plan"
      testIdPrefix="share-plan"
      requiredCapability="plans-crud-v1"
      title={planTitle ?? 'Plan'}
      offered={PLAN_ACCESS}
      access={access}
      link={link}
      owner={{ name: null, isYou: true }}
      {...(shared ? { locked: { reason: AUDIENCE_LOCKED_REASON } } : {})}
      onChangeAccess={onChangeAccess}
      {...(stopSharing === undefined ? {} : { stopSharing })}
      notice={syncNotice}
      {...(anchorRef === undefined ? {} : { anchorRef })}
      onClose={onClose}
    />
  );
}
