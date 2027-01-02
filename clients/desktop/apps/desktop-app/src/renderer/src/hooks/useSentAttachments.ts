import { useContext, useEffect, useMemo, useState } from 'react';
import { PREVIEWABLE_IMAGE_FILENAME, VIDEO_FILENAME } from '@/lib/file-type';
import { webCoreLocalId } from '@/lib/chat-authority';
import { readFilePreviewWithRetry } from '@/lib/read-file-preview';
import { cloudAttachmentPreview } from '@/cloud-chats/cloud-chat-attachments';
import { loadCloudAttachmentThumbnail } from '@/cloud-chats/cloud-attachment-thumbnails';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { ChatMarkdownFileTargetContext } from '@/components/chat/chat-markdown-file-target';
import { CloudChatFileTargetContext } from '@/cloud-chats/cloud-chat-file-target';

export function useImagePreviews(
  paths: readonly string[],
  { videoFrame = false }: { readonly videoFrame?: boolean } = {},
): ReadonlyMap<string, string | null> {
  const key = paths.join('\n');
  const [previews, setPreviews] = useState<ReadonlyMap<string, string | null>>(
    () => new Map(),
  );
  const cloudTarget = useContext(CloudChatFileTargetContext);
  const cloudChatId =
    cloudTarget === null ? null : webCoreLocalId(cloudTarget.key);
  const fileTarget = useContext(ChatMarkdownFileTargetContext);
  const isPairedScope =
    fileTarget !== null && isPairedComputerId(fileTarget.projectId);
  useEffect(() => {
    const reads = new AbortController();
    const { signal } = reads;
    const wanted = key === '' ? [] : key.split('\n');
    const read = (
      absolutePath: string,
      onWaiting: () => void,
    ): Promise<string | null> => {
      if (isPairedScope) return Promise.resolve(null);
      const cloud = cloudAttachmentPreview(absolutePath);
      if (cloud !== undefined)
        return cloud.kind === 'image' || videoFrame || cloudChatId === null
          ? Promise.resolve(cloud.kind === 'image' ? cloud.content : null)
          : loadCloudAttachmentThumbnail(
              window.canopyCore,
              cloudChatId,
              absolutePath,
            );
      return readFilePreviewWithRetry(
        videoFrame ? { absolutePath, videoFrame } : { absolutePath },
        signal,
        onWaiting,
      )
        .then((preview) => (preview.kind === 'image' ? preview.content : null))
        .catch((): null => null);
    };
    const found = new Map<string, string | null>();
    let isShown = false;
    const show = (): void => {
      if (signal.aborted) return;
      isShown = true;
      setPreviews((current) =>
        current.size === 0 && found.size === 0 ? current : new Map(found),
      );
    };
    void Promise.all(
      wanted.map(
        (absolutePath) =>
          new Promise<void>((resolve, reject) => {
            read(absolutePath, resolve).then((src) => {
              found.set(absolutePath, src);
              if (isShown) show();
              resolve();
            }, reject);
          }),
      ),
    ).then(show);
    return (): void => reads.abort();
  }, [key, videoFrame, cloudChatId, isPairedScope]);
  return previews;
}

export type SentAttachment =
  | {
      readonly absolutePath: string;
      readonly src: string | null;
      readonly kind: 'image' | 'video';
    }
  | {
      readonly absolutePath: string;
      readonly kind: 'file';
    };

export function useSentAttachments(
  attachmentPaths: readonly string[] | undefined,
): readonly SentAttachment[] {
  const candidates = useMemo(
    () =>
      (attachmentPaths ?? []).filter((path) =>
        PREVIEWABLE_IMAGE_FILENAME.test(path),
      ),
    [attachmentPaths],
  );
  const videos = useMemo(
    () => (attachmentPaths ?? []).filter((path) => VIDEO_FILENAME.test(path)),
    [attachmentPaths],
  );
  const previews = useImagePreviews(candidates);
  const frames = useImagePreviews(videos, { videoFrame: true });
  return useMemo((): readonly SentAttachment[] => {
    const isVideo = new Set(videos);
    const isImage = new Set(candidates);
    const seen = new Set<string>();
    const tiles: SentAttachment[] = [];
    for (const absolutePath of attachmentPaths ?? []) {
      if (seen.has(absolutePath)) continue;
      seen.add(absolutePath);
      if (isVideo.has(absolutePath)) {
        tiles.push({
          absolutePath,
          src: frames.get(absolutePath) ?? null,
          kind: 'video',
        });
      } else if (
        isImage.has(absolutePath) &&
        previews.get(absolutePath) !== null
      ) {
        tiles.push({
          absolutePath,
          src: previews.get(absolutePath) ?? null,
          kind: 'image',
        });
      } else {
        tiles.push({ absolutePath, kind: 'file' });
      }
    }
    return tiles;
  }, [attachmentPaths, candidates, videos, previews, frames]);
}
