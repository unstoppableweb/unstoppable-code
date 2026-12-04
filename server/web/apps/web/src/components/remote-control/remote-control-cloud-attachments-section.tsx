'use client';

/**
 * Attachments section for a CLOUD worktree's Activity panel (REG-2871 C2).
 *
 * Cloud cowork chats are projected as `kind: 'worktree'` and render
 * `RemoteControlSharedActivityPanel`, so this is injected there as an
 * `ActivityPanel.extraSections` entry rather than into the standalone
 * workspace panel (whose "Attachments" stub is never on this path).
 *
 * The section itself is the shared `AttachmentsSectionBody` (CAN-6175); this
 * adapter supplies the chat's attachments over the cloud REST routes, the
 * guest gate, and the file count the rail's header and auto-collapse read.
 * Each row shows its file type, name and size; a click opens what the host
 * file viewer can show.
 */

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
  /**
   * The selected chat id as the sidebar namespaces it (`cloud:<externalId>`).
   * Anything that is not a cloud id has no attachment API behind it and
   * renders the empty state instead of a request.
   */
  readonly chatId: string | undefined;
  /**
   * Panel-owned handle for the section header's `+`. ActivityPanel renders a
   * section's `headerAction` outside its body, so the header reaches this
   * body's hidden file input through the ref rather than owning a second copy
   * of the upload state.
   */
  readonly uploadTriggerRef?: RefObject<(() => void) | null>;
  /** Opens a supported document attachment in the host file viewer. */
  readonly onOpenPreview?: (row: CloudAttachmentListRow) => void;
}

export function RemoteControlCloudAttachmentsSection({
  chatId,
  uploadTriggerRef,
  onOpenPreview,
}: RemoteControlCloudAttachmentsSectionProps): JSX.Element {
  // Uploads and deletes go over the web core when it is connected (CAN-6108).
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  // A list a dropped connection failed reads again once it's back, or over
  // the route once the connection is refused for good.
  const webCoreReadKey = useWebCoreReadKey(webCore);
  const externalChatId =
    chatId !== undefined && isCloudLocalId(chatId)
      ? cloudExternalIdOf(chatId)
      : undefined;
  const guestGate = useGuestGate();
  const isGuest = guestGate.isGuest;
  const [phase, setPhase] = useState<AttachmentsPhase>({ kind: 'loading' });
  // Bumped by retry. Successful mutations advance the shared per-chat revision
  // below, so local and external attachment surfaces refresh through the same
  // guarded read instead of patching rows locally.
  const [attempt, setAttempt] = useState(0);
  const attachmentMutationRevision = useSyncExternalStore(
    subscribeCloudAttachmentMutations,
    () => getCloudAttachmentMutationRevision(externalChatId),
    () => 0,
  );

  // Switching chats drops the previous chat's rows during render, not from an
  // effect, so the new chat's first paint is already its own loading state.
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
      // A guest has no attachments by construction, and the GET 401s for them,
      // which would park this section in its error state on every render. The
      // empty list is the truthful answer, so settle straight to it.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPhase({ kind: 'ready', rows: [] });
      // Publish it too. This branch is an ANSWER, not a skipped fetch, and the
      // shared map is what the rail's auto-collapse and the mobile Activity
      // button read.
      if (externalChatId !== undefined) {
        publishCloudAttachmentFileCount(externalChatId, 0);
      }
      return undefined;
    }
    const controller = new AbortController();
    // External sync (attachment list fetch); the setState is its whole point.
    setPhase({ kind: 'loading' });
    void listCloudAttachmentRows({
      chatId: externalChatId,
      signal: controller.signal,
      webCore,
    }).then(
      (rows) => {
        // A chat switch aborts the request, so a late resolution from the
        // previous chat can never write its rows over the current chat's.
        if (controller.signal.aborted) return;
        setPhase({ kind: 'ready', rows });
        publishCloudAttachmentFileCount(externalChatId, rows.length);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setPhase({ kind: 'error' });
        // Only an authorization or not-found answer settles the chat as
        // resolved-and-empty for the rail's auto-collapse and the mobile
        // Activity button; a transient fault must leave it unresolved.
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
            rows: phase.rows.map(
              (row): AttachmentListRow => ({
                id: row.attachmentId,
                domId: row.attachmentId,
                filename: row.filename,
                sizeBytes: row.size,
                mediaType: row.mediaType,
              }),
            ),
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
            // The row opens what the file viewer can show; any other file
            // downloads from its actions.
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

/**
 * Upload copy. Only the browser-side pre-flight rejections carry a message
 * worth showing verbatim, so the mapping is on their status rather than on a
 * raw server string.
 */
function uploadFailureCopy(error: unknown): string {
  if (error instanceof CloudAttachmentRequestError) {
    if (error.status === 413) return 'That file is too large to attach.';
    if (error.status === 415) return 'That file type is not supported.';
  }
  return 'Unable to attach that file. Try again.';
}
