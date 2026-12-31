import { useCallback, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useActivityStore } from '@/stores/activityStore';
import { useChatStore } from '@/stores/chatStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import type {
  ShareRunShareRequest,
  ShareRunSuccess,
} from '@/components/shared/ShareRunModal';
import { isCoworkChatTarget } from '@/lib/cowork';
import {
  type ShareRunEligibilityResponse,
  type ShareRunResponse,
  type SharedRunMetadata,
} from '@canopy/desktop-shared/types';
import { ShareCompletionRolledBackError } from '@canopy/ui-app/sharing';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { teamOrgShareEntryVisible } from '@/lib/share-targets';

export interface ShareRunActionTarget {
  chatId: string;
  title: string;
  ownerDocument?: Document;
  existingShare?: SharedRunMetadata;
}

export interface ShareRunActionController {
  entryVisible: (existingShare?: SharedRunMetadata) => boolean;
  target: ShareRunActionTarget | null;
  open: (
    chatId: string,
    title: string,
    ownerDocument?: Document,
    existingShare?: SharedRunMetadata,
  ) => void;
  close: () => void;
  submit: (request: ShareRunShareRequest) => Promise<ShareRunResponse>;
  checkEligibility: () => Promise<ShareRunEligibilityResponse>;
  onShared: (result: ShareRunSuccess) => Promise<void>;
  unshare: () => Promise<void>;
}

export function useShareRunAction(
  projectId: string | null,
  worktreeId: string | null,
): ShareRunActionController {
  const shareRun = useActivityStore((s) => s.shareRun);
  const unshareRun = useActivityStore((s) => s.unshareRun);
  const context = useSidebarScopingContext();
  const [target, setTarget] = useState<ShareRunActionTarget | null>(null);
  const pendingCanonicalCleanupRef = useRef<{
    projectId: string;
    worktreeId: string;
    chatId: string;
  } | null>(null);

  const entryVisible = useCallback(
    (existingShare?: SharedRunMetadata): boolean =>
      teamOrgShareEntryVisible(
        context,
        existingShare !== undefined && existingShare.shareScope !== 'private',
      ),
    [context],
  );

  const open = useCallback(
    (
      chatId: string,
      title: string,
      ownerDocument?: Document,
      existingShare?: SharedRunMetadata,
    ): void => {
      if (pendingCanonicalCleanupRef.current !== null) return;
      const summaryTitle =
        projectId !== null && worktreeId !== null
          ? useActivityStore.getState().worktreeSummaries[
              `${projectId}/${worktreeId}`
            ]?.title
          : undefined;
      const resolvedTitle =
        summaryTitle && summaryTitle.trim().length > 0 ? summaryTitle : title;
      setTarget({
        chatId,
        title: resolvedTitle,
        ...(ownerDocument ? { ownerDocument } : {}),
        ...(existingShare ? { existingShare } : {}),
      });
    },
    [projectId, worktreeId],
  );

  const close = useCallback((): void => {
    if (pendingCanonicalCleanupRef.current !== null) return;
    setTarget(null);
  }, []);

  const submit = useCallback(
    async (request: ShareRunShareRequest): Promise<ShareRunResponse> => {
      if (projectId === null || worktreeId === null || target === null) {
        return { externalId: null };
      }
      return shareRun(projectId, worktreeId, target.chatId, {
        shareScope: request.shareScope,
        ...(request.teamId ? { teamId: request.teamId } : {}),
        ...(request.organizationId
          ? { organizationId: request.organizationId }
          : {}),
      });
    },
    [projectId, worktreeId, shareRun, target],
  );

  const checkShareEligibility = useActivityStore(
    (s) => s.checkShareEligibility,
  );
  const checkEligibility =
    useCallback(async (): Promise<ShareRunEligibilityResponse> => {
      if (projectId === null || worktreeId === null || target === null) {
        return { shareable: true, auditRetentionDays: 0 };
      }
      return checkShareEligibility(projectId, worktreeId, target.chatId);
    }, [checkShareEligibility, projectId, worktreeId, target]);

  const onShared = useCallback(
    async (result: ShareRunSuccess): Promise<void> => {
      if (projectId !== null && worktreeId !== null && target !== null) {
        const pendingCleanup = pendingCanonicalCleanupRef.current;
        if (
          pendingCleanup?.projectId === projectId &&
          pendingCleanup.worktreeId === worktreeId &&
          pendingCleanup.chatId === target.chatId
        ) {
          try {
            await useChatStore
              .getState()
              .setSharedRun(projectId, worktreeId, target.chatId, undefined);
          } catch {
            throw new Error(
              'Session share was revoked, but its local status could not be cleared. Try again to finish cleaning up.',
            );
          }
          pendingCanonicalCleanupRef.current = null;
          throw new ShareCompletionRolledBackError(
            'Session share state could not be saved. The share was revoked; retry sharing.',
          );
        }
        const sharedRun: SharedRunMetadata = {
          externalId: result.externalId,
          ...(result.teamId ? { teamId: result.teamId } : {}),
          ...(result.teamName ? { teamName: result.teamName } : {}),
          ...(result.organizationId
            ? { organizationId: result.organizationId }
            : {}),
          ...(result.organizationName
            ? { organizationName: result.organizationName }
            : {}),
          shareScope: result.shareScope,
          sharedAt: new Date().toISOString(),
        };
        try {
          await useChatStore
            .getState()
            .setSharedRun(projectId, worktreeId, target.chatId, sharedRun);
        } catch {
          const hadExistingShare = target.existingShare !== undefined;
          try {
            await unshareRun(projectId, worktreeId, target.chatId);
          } catch {
            throw new Error(
              'Session shared, but its local status could not be saved or revoked. Try sharing again to restore local control.',
            );
          }
          setTarget((current) => {
            if (current?.chatId !== target.chatId) return current;
            const next = { ...current };
            delete next.existingShare;
            return next;
          });
          if (hadExistingShare) {
            try {
              await useChatStore
                .getState()
                .setSharedRun(projectId, worktreeId, target.chatId, undefined);
            } catch {
              pendingCanonicalCleanupRef.current = {
                projectId,
                worktreeId,
                chatId: target.chatId,
              };
              throw new Error(
                'Session share was revoked, but its local status could not be cleared. Try again to finish cleaning up.',
              );
            }
          }
          throw new ShareCompletionRolledBackError(
            'Session share state could not be saved. The share was revoked; retry sharing.',
          );
        }
        if (isCoworkChatTarget(projectId)) {
          void useStandaloneChatStore.getState().refreshWorkEntries();
        }
      }
    },
    [projectId, unshareRun, worktreeId, target],
  );

  const unshare = useCallback(async (): Promise<void> => {
    if (projectId === null || worktreeId === null || target === null)
      throw new Error('The session could not be unshared.');
    const previous = useChatStore
      .getState()
      .worktreeChats[`${projectId}/${worktreeId}`]?.tabs.find(
        (tab) => tab.id === target.chatId,
      )?.sharedRun;
    await useChatStore
      .getState()
      .setSharedRun(projectId, worktreeId, target.chatId, undefined);
    try {
      await unshareRun(projectId, worktreeId, target.chatId);
    } catch (error) {
      if (previous !== undefined) {
        await useChatStore
          .getState()
          .setSharedRun(projectId, worktreeId, target.chatId, previous)
          .catch((restoreError: unknown) => {
            reportClientAppError(restoreError);
          });
      }
      throw error;
    }
    if (isCoworkChatTarget(projectId)) {
      void useStandaloneChatStore.getState().refreshWorkEntries();
    }
  }, [projectId, target, unshareRun, worktreeId]);

  return {
    target,
    entryVisible,
    open,
    close,
    submit,
    checkEligibility,
    onShared,
    unshare,
  };
}
