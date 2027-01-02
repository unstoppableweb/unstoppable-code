import {
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type JSX,
} from 'react';
import {
  AttachmentsSectionBody,
  attachmentsSectionTestIds,
  formatAttachmentSize,
  type AttachmentListLoad,
  type AttachmentListRow,
  type AttachmentsSource,
} from '@canopy/ui-app/attachments';
import { HeaderActionButton } from '@canopy/ui-shared/components';
import { AttachmentIcon as CentralAttachmentIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  PanelSection,
  type CollapsedIconColor,
  useActivitySectionChrome,
} from '@/components/shared/panel-section';
import {
  cloudChatAttachmentList,
  deleteCloudChatAttachment,
  ensureCloudChatAttachments,
  refreshCloudChatAttachments,
  subscribeCloudChatAttachmentLists,
  type CloudChatAttachmentList,
} from '@/cloud-chats/cloud-chat-attachment-list';
import {
  cloudAttachmentMediaType,
  cloudAttachmentPath,
  cloudAttachmentRefusal,
} from '@/cloud-chats/cloud-chat-attachments';
import { CLOUD_UPLOAD_FAILURE } from '@/lib/chatAttachments';
import { webCoreLocalId } from '@/lib/chat-authority';
import { useChatStore } from '@/stores/chatStore';
import {
  uploadWebCoreChatAttachment,
  webCoreChatId,
} from '@/stores/chat/web-core';
import { bareScope, qualifiedId } from '@/stores/chat/web-core/translate';
import { useCloudChatDeleted } from '@/stores/chat/web-core/task-deletions';
import type { ActivitySectionRenderProps } from './activity-sections';
import { PlusIcon } from './workspace-items-shared';

const TEST_IDS = attachmentsSectionTestIds('cloud-attachments', {
  root: 'cloud-attachments',
});

async function uploadToChat(
  file: File,
  target: { projectId: string; worktreeId: string; chatId: string },
): Promise<void> {
  const mediaType = cloudAttachmentMediaType(file);
  const refusal = cloudAttachmentRefusal(file);
  if (refusal !== null || mediaType === null)
    throw new Error(refusal ?? 'Attachment type is not supported');
  const result = await uploadWebCoreChatAttachment(target, {
    name: file.name,
    mediaType,
    bytes: new Uint8Array(await file.arrayBuffer()),
  });
  if (!result.ok)
    throw new Error(
      result.message ??
        CLOUD_UPLOAD_FAILURE[result.reason] ??
        CLOUD_UPLOAD_FAILURE.rejected,
    );
}

function useSelectedCloudChat(
  projectId: string,
  worktreeId: string,
): { readonly storeChatId: string; readonly chatId: string } | null {
  const activeTabId = useChatStore(
    (state) => state.worktreeChats[`${projectId}/${worktreeId}`]?.activeTabId,
  );
  const deleted = useCloudChatDeleted(projectId, worktreeId, activeTabId);
  const ids = useChatStore((state) => {
    if (deleted || webCoreLocalId(worktreeId) === null) return undefined;
    const storeChatId =
      state.worktreeChats[`${projectId}/${worktreeId}`]?.activeTabId;
    if (storeChatId === undefined) return undefined;
    const chatId = webCoreChatId(storeChatId);
    return chatId === null ? undefined : `${storeChatId}\u0000${chatId}`;
  });
  return useMemo(() => {
    if (ids === undefined) return null;
    const at = ids.indexOf('\u0000');
    return { storeChatId: ids.slice(0, at), chatId: ids.slice(at + 1) };
  }, [ids]);
}

function useCloudAttachmentList(
  chatId: string | undefined,
): CloudChatAttachmentList | undefined {
  return useSyncExternalStore(
    subscribeCloudChatAttachmentLists,
    () => (chatId === undefined ? undefined : cloudChatAttachmentList(chatId)),
    () => undefined,
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useCloudAttachmentsHeaderChrome({
  projectId,
  worktreeId,
}: ActivitySectionRenderProps): {
  hasContent: boolean;
  subtitle: string | undefined;
  collapsedIconColor: CollapsedIconColor;
} {
  const selected = useSelectedCloudChat(projectId, worktreeId);
  const list = useCloudAttachmentList(selected?.chatId);
  useEffect(() => {
    if (selected !== null)
      ensureCloudChatAttachments(window.canopyCore, selected.chatId);
  }, [selected]);
  const count = list?.kind === 'ready' ? list.rows.length : 0;
  return {
    hasContent: selected !== null,
    subtitle: count > 0 ? `${count} file${count !== 1 ? 's' : ''}` : undefined,
    collapsedIconColor: count > 0 ? 'amber' : 'muted',
  };
}

export function CloudAttachmentsSection(
  props: ActivitySectionRenderProps,
): JSX.Element {
  const { projectId, worktreeId } = props;
  const frameless = useActivitySectionChrome() === 'frameless';
  const selected = useSelectedCloudChat(projectId, worktreeId);
  const list = useCloudAttachmentList(selected?.chatId);
  const headerChrome = useCloudAttachmentsHeaderChrome(props);
  const addTriggerRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (selected === null) return;
    if (cloudChatAttachmentList(selected.chatId)?.kind === 'loading') return;
    void refreshCloudChatAttachments(window.canopyCore, selected.chatId);
  }, [selected]);

  const source = useMemo((): AttachmentsSource => {
    const load: AttachmentListLoad =
      selected === null || list === undefined || list.kind === 'loading'
        ? { kind: 'loading' }
        : list.kind === 'error'
          ? {
              kind: 'error',
              retry: () =>
                void refreshCloudChatAttachments(
                  window.canopyCore,
                  selected.chatId,
                ),
            }
          : {
              kind: 'ready',
              rows: list.rows.map((row): AttachmentListRow => ({
                id: row.attachmentId,
                domId: row.attachmentId,
                filename: row.filename,
                sizeBytes: row.sizeBytes,
                mediaType: row.mediaType,
              })),
            };
    if (selected === null) return { scopeKey: undefined, load };
    const { storeChatId, chatId } = selected;
    const target = {
      key: qualifiedId(chatId),
      ...bareScope({ projectId, worktreeId }),
    };
    return {
      scopeKey: chatId,
      load,
      detail: (row): string | undefined =>
        row.sizeBytes === undefined
          ? undefined
          : formatAttachmentSize(row.sizeBytes),
      add: {
        kind: 'upload',
        upload: (file: File): Promise<void> =>
          uploadToChat(file, { projectId, worktreeId, chatId: storeChatId }),
        failureMessage: (error: unknown): string =>
          error instanceof Error
            ? error.message
            : CLOUD_UPLOAD_FAILURE.rejected,
      },
      mention: (row: AttachmentListRow): void => {
        useChatStore.getState().addPendingAttachments(
          [
            {
              filename: row.filename,
              absolutePath: cloudAttachmentPath(row.id, row.filename),
              ...(row.sizeBytes === undefined
                ? {}
                : { sizeBytes: row.sizeBytes }),
            },
          ],
          { projectId, worktreeId, chatId: storeChatId },
        );
      },
      download: async (row: AttachmentListRow): Promise<void> => {
        const result = await window.api.cloudChats.downloadFile(target, {
          kind: 'attachment',
          id: row.id,
          filename: row.filename,
        });
        if (!result.ok && result.reason !== 'canceled')
          throw new Error(`The attachment was not saved: ${result.reason}`);
      },
      remove: (row: AttachmentListRow): Promise<void> =>
        deleteCloudChatAttachment(window.canopyCore, chatId, row.id),
    };
  }, [list, projectId, selected, worktreeId]);

  return (
    <PanelSection
      icon={<CentralAttachmentIcon size="sm" />}
      title="Attachments"
      subtitle={headerChrome.subtitle}
      collapsedIconColor={headerChrome.collapsedIconColor}
      hasExpandableContent
      headerAction={
        <HeaderActionButton
          iconOnly
          onClick={() => addTriggerRef.current?.()}
          aria-label="Add attachments"
          data-testid="cloud-attachments-add"
          disabled={selected === null}
        >
          <PlusIcon />
        </HeaderActionButton>
      }
      framelessBody="flex"
    >
      <AttachmentsSectionBody
        source={source}
        testIds={TEST_IDS}
        fill={frameless}
        addTriggerRef={addTriggerRef}
      />
    </PanelSection>
  );
}
