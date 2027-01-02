import { type JSX, useCallback, useRef, useState } from 'react';
import { Button, MenuDivider, MenuItem, MenuItemIcon } from '@canopy/ui-shared';
import {
  EyeOffIcon,
  MessageIcon,
  ShareIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { ShareStateGlyph, Tooltip } from '@canopy/ui-shared/components';
import {
  SHARE_PANEL_COPY,
  shareAccessButtonState,
  type SharePanelMenuItem,
} from '@canopy/ui-app/sharing';
import { scopedShareAccess } from '@/lib/sharing/scoped-share-access';
import { ShareRunModal } from '@/components/shared/ShareRunModal';
import { useShareRunAction } from '@/hooks/useShareRunAction';
import { useActivityStore } from '@/stores/activityStore';
import { useChatStore } from '@/stores/chatStore';
import { openRunComments } from '@/stores/runCommentsStore';
import { useGitHubStore } from '@/stores/githubStore';
import {
  chatFailurePlace,
  raiseActionFailure,
} from '@/stores/actionFailureStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { isCoworkChatTarget } from '@/lib/cowork';
import type { SharedRunMetadata } from '@canopy/desktop-shared/types';
import { useTeamOrgShareEntryVisible } from '@/lib/share-targets';

const BASE_TEST_ID = 'share-session-control';
const SHARE_LABEL = 'Share session';
const RESHARE_LABEL = 'Share again';
const UNSHARE_LABEL = 'Unshare';
const UNSHARING_LABEL = 'Unsharing…';
const COMMENTS_LABEL = 'Comments';

function commentsLabel(unreadCount: number): string {
  return unreadCount > 0
    ? `${COMMENTS_LABEL} (${unreadCount > 9 ? '9+' : unreadCount})`
    : COMMENTS_LABEL;
}

export type ShareSessionControlVariant = 'icon-button' | 'menu-item';

export interface ShareSessionControlProps {
  projectId: string;
  worktreeId: string;
  chatId: string;
  title: string;
  hasMessages: boolean;
  busy: boolean;
  sharedRun?: SharedRunMetadata;
  variant: ShareSessionControlVariant;
  testId?: string;
  onAfterSelect?: () => void;
  onOpenShare?: (
    chatId: string,
    title: string,
    ownerDocument?: Document,
    existingShare?: SharedRunMetadata,
  ) => void;
}

export function ShareSessionControl({
  projectId,
  worktreeId,
  chatId,
  title,
  hasMessages,
  busy,
  sharedRun,
  variant,
  testId,
  onAfterSelect,
  onOpenShare,
}: ShareSessionControlProps): JSX.Element {
  const share = useShareRunAction(projectId, worktreeId);
  const unshareRun = useActivityStore((state) => state.unshareRun);
  const addToast = useGitHubStore((state) => state.addToast);
  const [unsharing, setUnsharing] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const visibleSharedRun =
    sharedRun?.shareScope === 'private' ? undefined : sharedRun;
  const isShared = visibleSharedRun !== undefined;
  const shareEntryVisible = useTeamOrgShareEntryVisible(isShared);
  const shareDisabled = busy || !hasMessages;
  const resolvedTestId = testId ?? BASE_TEST_ID;
  const unreadComments = visibleSharedRun?.unreadCommentCount ?? 0;

  const openComments = useCallback((): void => {
    openRunComments({ projectId, worktreeId, chatId, title });
  }, [chatId, projectId, title, worktreeId]);

  const openShareModal = useCallback(
    (ownerDocument?: Document): void => {
      if (onOpenShare) {
        onOpenShare(chatId, title, ownerDocument, visibleSharedRun);
        onAfterSelect?.();
        return;
      }
      share.open(chatId, title, ownerDocument, visibleSharedRun);
    },
    [chatId, onAfterSelect, onOpenShare, share, title, visibleSharedRun],
  );

  const handleUnshare = useCallback(async (): Promise<void> => {
    setUnsharing(true);
    let canonicalCleared = false;
    try {
      await useChatStore
        .getState()
        .setSharedRun(projectId, worktreeId, chatId, undefined);
      canonicalCleared = true;
      const result = await unshareRun(projectId, worktreeId, chatId);
      if (isCoworkChatTarget(projectId)) {
        void useStandaloneChatStore.getState().refreshWorkEntries();
      }
      addToast(
        result.unshared ? 'Session unshared.' : 'Session already unshared.',
        'success',
        undefined,
        { projectId, worktreeId },
      );
    } catch (error) {
      if (canonicalCleared && sharedRun) {
        try {
          await useChatStore
            .getState()
            .setSharedRun(projectId, worktreeId, chatId, sharedRun);
        } catch {}
      }
      raiseActionFailure(chatFailurePlace({ projectId, worktreeId, chatId }), {
        source: 'chat-unshare',
        message: "Couldn't stop sharing this chat.",
        caught: error,
        retry: handleUnshare,
      });
    } finally {
      setUnsharing(false);
    }
  }, [addToast, chatId, projectId, sharedRun, unshareRun, worktreeId]);

  const panelMenuItems: readonly SharePanelMenuItem[] = [
    {
      key: 'comments',
      label: commentsLabel(unreadComments),
      icon: <MessageIcon />,
      testId: `${resolvedTestId}-comments`,
      onSelect: (): void => {
        share.close();
        openComments();
      },
    },
  ];
  const modal = share.target !== null && (
    <ShareRunModal
      {...(variant === 'icon-button' ? { anchorRef: buttonRef } : {})}
      menuItems={panelMenuItems}
      chatId={share.target.chatId}
      runTitle={share.target.title}
      ownerDocument={share.target.ownerDocument}
      existingShare={share.target.existingShare}
      onClose={(): void => {
        share.close();
        onAfterSelect?.();
      }}
      onShare={share.submit}
      checkEligibility={share.checkEligibility}
      onUnshare={share.unshare}
      onShared={async (result): Promise<void> => {
        await share.onShared(result);
        onAfterSelect?.();
      }}
    />
  );

  if (!shareEntryVisible) return <>{modal}</>;

  if (variant === 'menu-item') {
    if (!isShared) {
      return (
        <>
          <MenuItem
            disabled={shareDisabled}
            onClick={(event): void => {
              openShareModal(event.currentTarget.ownerDocument);
            }}
            data-testid={resolvedTestId}
          >
            <MenuItemIcon>
              <ShareIcon />
            </MenuItemIcon>
            <span>{SHARE_LABEL}</span>
          </MenuItem>
          {modal}
        </>
      );
    }
    return (
      <>
        <MenuItem
          onClick={(event): void => {
            openShareModal(event.currentTarget.ownerDocument);
          }}
          data-testid={resolvedTestId}
        >
          <MenuItemIcon>
            <ShareIcon />
          </MenuItemIcon>
          <span>{RESHARE_LABEL}</span>
        </MenuItem>
        <MenuItem
          onClick={(): void => {
            openComments();
            onAfterSelect?.();
          }}
          data-testid={`${resolvedTestId}-comments`}
        >
          <MenuItemIcon>
            <MessageIcon />
          </MenuItemIcon>
          <span>{commentsLabel(unreadComments)}</span>
        </MenuItem>
        <MenuDivider />
        <MenuItem
          disabled={unsharing}
          onClick={(): void => {
            void handleUnshare();
            onAfterSelect?.();
          }}
          data-testid={`${resolvedTestId}-unshare`}
          tone="destructive"
        >
          <MenuItemIcon>
            <EyeOffIcon />
          </MenuItemIcon>
          <span>{unsharing ? UNSHARING_LABEL : UNSHARE_LABEL}</span>
        </MenuItem>
        {modal}
      </>
    );
  }

  const state = shareAccessButtonState(
    scopedShareAccess({
      scope: visibleSharedRun?.shareScope ?? 'private',
      ...(visibleSharedRun?.teamId === undefined
        ? {}
        : { teamId: visibleSharedRun.teamId }),
      ...(visibleSharedRun?.teamName === undefined
        ? {}
        : { teamName: visibleSharedRun.teamName }),
      ...(visibleSharedRun?.organizationId === undefined
        ? {}
        : { organizationId: visibleSharedRun.organizationId }),
      ...(visibleSharedRun?.organizationName === undefined
        ? {}
        : { organizationName: visibleSharedRun.organizationName }),
    }),
  );
  return (
    <div className="relative">
      <Tooltip label={SHARE_PANEL_COPY.shareLabel} description={state.label}>
        <Button
          ref={buttonRef}
          variant="ghost"
          size="sm"
          iconOnly
          disabled={!isShared && shareDisabled}
          onClick={(event): void => {
            if (share.target !== null) share.close();
            else openShareModal(event.currentTarget.ownerDocument);
          }}
          aria-label={SHARE_PANEL_COPY.shareLabel}
          aria-description={state.label}
          aria-haspopup="dialog"
          aria-expanded={share.target !== null}
          data-testid={resolvedTestId}
          data-shared={isShared ? 'true' : 'false'}
          data-share-state={state.icon}
        >
          <ShareStateGlyph icon={state.icon} />
        </Button>
      </Tooltip>
      {modal}
    </div>
  );
}
