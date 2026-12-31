import { useEffect, useState, type JSX } from 'react';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  MessageFileTile,
  MessageMediaRow,
  MessageMediaTile,
} from '@canopy/ui-shared/components';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import { useChatTabRenderState } from '@/stores/chatStore';
import { useWorkspaceItemsStore } from '@/stores/workspaceItemsStore';

const PREVIEW_RETRY_DELAYS_MS = [200, 400, 800, 1600];

// A restored transcript can mount many messages at once. Queue their reads
// in this renderer and back off if other callers occupy core's read slots.
let previewTail = Promise.resolve();

export function WorkflowMessageAttachments({
  worktreeId,
  chatId,
  messageId,
  paths,
  alone,
}: {
  readonly worktreeId: string;
  readonly chatId: string;
  readonly messageId: string;
  readonly paths: readonly string[];
  readonly alone: boolean;
}): JSX.Element {
  const attachmentKey = `${PIPELINE_EDITOR_PROJECT_ID}/${worktreeId}`;
  const items = useWorkspaceItemsStore(
    (state) => state.attachments[attachmentKey],
  );
  const pending = useChatTabRenderState(
    { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId, chatId },
    ({ tab }) =>
      tab?.pendingUserMessages?.some((message) => message.id === messageId) ===
      true,
  );
  const targetKey = JSON.stringify([worktreeId, chatId, messageId, paths]);
  const [previews, setPreviews] = useState<{
    readonly key: string;
    readonly images: ReadonlyMap<string, string>;
  }>();
  useEffect(() => {
    if (pending) return;
    let cancelled = false;
    let cancelRetry: (() => void) | undefined;
    const workflowAttachment = { worktreeId, chatId, messageId };
    const images = new Map<string, string>();
    previewTail = previewTail.then(async (): Promise<void> => {
      for (const absolutePath of new Set(paths)) {
        if (cancelled) return;
        try {
          for (let attempt = 0; !cancelled; attempt += 1) {
            const preview = await window.api.readFilePreview({
              absolutePath,
              workflowAttachment,
            });
            if (preview.kind !== 'busy') {
              if (preview.kind === 'image')
                images.set(absolutePath, preview.content);
              break;
            }
            const delayMs = PREVIEW_RETRY_DELAYS_MS[attempt];
            if (cancelled || delayMs === undefined) break;
            await new Promise<void>((resolve) => {
              const timeout = window.setTimeout(resolve, delayMs);
              cancelRetry = (): void => {
                window.clearTimeout(timeout);
                resolve();
              };
            });
            cancelRetry = undefined;
          }
        } catch (error) {
          if (cancelled) return;
          const failure = resolveIpcOperationFailure(error);
          if (!failure || failure.status === 'internal')
            reportClientAppError(error);
        }
      }
      if (!cancelled) setPreviews({ key: targetKey, images });
    });
    return (): void => {
      cancelled = true;
      cancelRetry?.();
    };
  }, [worktreeId, chatId, messageId, paths, targetKey, pending]);

  return (
    <MessageMediaRow alone={alone}>
      {[...new Set(paths)].map((key) => {
        const name =
          items?.find((item) => item.absolutePath === key)?.filename ??
          'Attachment';
        const src =
          !pending && previews?.key === targetKey
            ? previews.images.get(key)
            : undefined;
        return src ? (
          <MessageMediaTile
            key={key}
            image={{
              key,
              src,
              alt: name,
              onError: (): void => {
                setPreviews((current) => {
                  if (
                    current?.key !== targetKey ||
                    current.images.get(key) !== src
                  ) {
                    return current;
                  }
                  const images = new Map(current.images);
                  images.delete(key);
                  return { key: targetKey, images };
                });
              },
            }}
          />
        ) : (
          <MessageFileTile key={key} file={{ key, name }} />
        );
      })}
    </MessageMediaRow>
  );
}
