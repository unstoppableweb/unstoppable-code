'use client';

import {
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type JSX,
  type RefObject,
} from 'react';
import { fileRenderKindForMediaType } from '@canopy/ui-app';
import {
  useWebCoreReadKey,
  WebCoreCloudChatsContext,
} from '@/components/chat/web-core-cloud-chat-thread';
import {
  AttachmentsSectionBody,
  attachmentsSectionTestIds,
  formatAttachmentSize,
  type AttachmentListLoad,
  type AttachmentListRow,
  type AttachmentsSource,
} from '@canopy/ui-app/attachments';
import {
  CLOUD_ATTACHMENT_REFERENCE_KIND,
  cloudAttachmentReferenceAbsolutePath,
} from '@/lib/cloud-client/attachment-reference';
import {
  CloudAttachmentRequestError,
  deleteCloudAttachment,
  downloadCloudAttachment,
  getCloudAttachmentMutationRevision,
  listCloudAttachmentRows,
  type CloudAttachmentListRow,
  subscribeCloudAttachmentMutations,
  uploadCloudAttachment,
} from '@/lib/cloud-client/cloud-attachments';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import {
  isSettledEmptyAttachmentFailure,
  publishCloudAttachmentFileCount,
} from './remote-control-cloud-attachments-count';
import { useGuestGate } from '@/components/guest-gate';

type AttachmentsPhase =
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'ready';
      readonly rows: readonly CloudAttachmentListRow[];
    }
  | { readonly kind: 'error' };

const TEST_IDS = attachmentsSectionTestIds('remote-control-cloud-attachments', {
  root: 'remote-control-cloud-attachments',
  rowActions: 'remote-control-cloud-attachments-row-actions',
});

export interface RemoteControlCloudAttachmentsSectionProps {
  readonly chatId: string | undefined;
  readonly uploadTriggerRef?: RefObject<(() => void) | null>;
  readonly onOpenPreview?: (row: CloudAttachmentListRow) => void;
}

export function RemoteControlCloudAttachmentsSection({
  chatId,
  uploadTriggerRef,
  onOpenPreview,
}: RemoteControlCloudAttachmentsSectionProps): JSX.Element {
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const webCoreReadKey = useWebCoreReadKey(webCore);
  const externalChatId =
    chatId !== undefined && isCloudLocalId(chatId)
      ? cloudExternalIdOf(chatId)
      : undefined;
  const guestGate = useGuestGate();
  const isGuest = guestGate.isGuest;
  const [phase, setPhase] = useState<AttachmentsPhase>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const attachmentMutationRevision = useSyncExternalStore(
    subscribeCloudAttachmentMutations,
    () => getCloudAttachmentMutationRevision(externalChatId),
    () => 0,
  );

  const [renderedActivation, setRenderedActivation] = useState({
    chatId: externalChatId,
    isGuest,
    accountKey: guestGate.accountKey,
  });
  if (
    renderedActivation.chatId !== externalChatId ||
    renderedActivation.isGuest !== isGuest ||
    renderedActivation.accountKey !== guestGate.accountKey
  ) {
    setRenderedActivation({
      chatId: externalChatId,
      isGuest,
      accountKey: guestGate.accountKey,
    });
    setPhase(
      externalChatId === undefined
        ? { kind: 'ready', rows: [] }
        : { kind: 'loading' },
    );
  }

  useEffect(() => {
    if (externalChatId === undefined || isGuest) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPhase({ kind: 'ready', rows: [] });
      if (externalChatId !== undefined) {
        publishCloudAttachmentFileCount(externalChatId, 0);
      }
      return undefined;
    }
    const controller = new AbortController();
    setPhase({ kind: 'loading' });
    void listCloudAttachmentRows({
      chatId: externalChatId,
      signal: controller.signal,
      webCore,
    }).then(
      (rows) => {
        if (controller.signal.aborted) return;
        setPhase({ kind: 'ready', rows });
        publishCloudAttachmentFileCount(externalChatId, rows.length);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setPhase({ kind: 'error' });
        if (!isSettledEmptyAttachmentFailure(error)) return;
        publishCloudAttachmentFileCount(externalChatId, 0);
      },
    );
    return () => {
      controller.abort();
    };
  }, [
    attachmentMutationRevision,
    externalChatId,
    attempt,
    isGuest,
    guestGate.accountKey,
    webCore,
    webCoreReadKey,
  ]);

  const source = useMemo((): AttachmentsSource => {
    const refsById = new Map(
      phase.kind === 'ready'
        ? phase.rows.map((row) => [row.attachmentId, row])
        : [],
    );
    const load: AttachmentListLoad =
      phase.kind === 'ready'
        ? {
            kind: 'ready',
            rows: phase.rows.map((row): AttachmentListRow => ({
              id: row.attachmentId,
              domId: row.attachmentId,
              filename: row.filename,
              sizeBytes: row.size,
              mediaType: row.mediaType,
            })),
          }
        : phase.kind === 'error'
          ? { kind: 'error', retry: () => setAttempt((value) => value + 1) }
          : { kind: 'loading' };
    const requestChatId = externalChatId;
    return {
      scopeKey:
        requestChatId === undefined
          ? undefined
          : `${guestGate.accountKey ?? ''}:${requestChatId}`,
      load,
      detail: (row): string | undefined =>
        row.sizeBytes === undefined
          ? undefined
          : formatAttachmentSize(row.sizeBytes),
      ...(isGuest
        ? {
            guest: {
              onSignIn: (): void => {
                guestGate.interceptAttachment();
              },
            },
          }
        : {}),
      ...(requestChatId === undefined
        ? {}
        : {
            add: {
              kind: 'upload',
              upload: (file: File): Promise<void> =>
                uploadCloudAttachment({
                  chatId: requestChatId,
                  file,
                  webCore,
                }).then(() => undefined),
              failureMessage: uploadFailureCopy,
            },
            mention: (row: AttachmentListRow): void => {
              document.dispatchEvent(
                new CustomEvent('canopy:insert-file-reference', {
                  detail: {
                    displayPath: row.filename,
                    absolutePath: cloudAttachmentReferenceAbsolutePath(row.id),
                    kind: CLOUD_ATTACHMENT_REFERENCE_KIND,
                    chatId,
                  },
                }),
              );
            },
            download: (row: AttachmentListRow): Promise<void> =>
              downloadCloudAttachment({
                chatId: requestChatId,
                attachmentId: row.id,
                filename: row.filename,
                webCore,
              }),
            remove: (row: AttachmentListRow): Promise<void> =>
              deleteCloudAttachment({
                chatId: requestChatId,
                attachmentId: row.id,
                webCore,
              }),
          }),
      ...(onOpenPreview === undefined
        ? {}
        : {
            open: {
              canOpen: (row: AttachmentListRow): boolean =>
                row.mediaType !== undefined &&
                fileRenderKindForMediaType(row.mediaType) !== undefined,
              run: (row: AttachmentListRow): void => {
                const ref = refsById.get(row.id);
                if (ref !== undefined) onOpenPreview(ref);
              },
            },
          }),
    };
  }, [
    phase,
    externalChatId,
    chatId,
    isGuest,
    guestGate,
    onOpenPreview,
    webCore,
  ]);

  return (
    <AttachmentsSectionBody
      source={source}
      testIds={TEST_IDS}
      addTriggerRef={uploadTriggerRef}
    />
  );
}

function uploadFailureCopy(error: unknown): string {
  if (error instanceof CloudAttachmentRequestError) {
    if (error.status === 413) return 'That file is too large to attach.';
    if (error.status === 415) return 'That file type is not supported.';
  }
  return 'Unable to attach that file. Try again.';
}
