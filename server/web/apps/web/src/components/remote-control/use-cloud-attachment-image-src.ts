'use client';
import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { isCloudImageAttachmentMediaType } from '@canopy/protocol/cloud-attachments';
import type { ChatMessageAttachmentInteraction } from '@canopy/ui-app';
import {
  cloudAttachmentContentUrl,
  resolveCloudAttachmentContentUrl,
} from '@/lib/cloud-client/cloud-attachments';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

const noChanges = (): void => undefined;

/**
 * A cloud chat's image URLs. With the web core connection, each comes from
 * worker.artifact.download.open (CAN-6108) and the tile is a file tile until
 * it answers; the route is stable, so one answer per attachment holds. A
 * lookup that failed is asked again once a new connection comes online.
 */
export function useCloudAttachmentImageSrc(
  chatId: string | undefined,
  webCore: WebCoreConnection | null,
): ChatMessageAttachmentInteraction['imageSrc'] {
  const subscribe = useCallback(
    (listener: () => void) => webCore?.subscribe(listener) ?? noChanges,
    [webCore],
  );
  // A new identity per connection re-runs the callers' memoized lookups.
  const generation = useSyncExternalStore(
    subscribe,
    () => webCore?.getSnapshot().generation ?? 0,
    () => 0,
  );
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const pending = useRef(new Set<string>());
  return useCallback<ChatMessageAttachmentInteraction['imageSrc']>(
    (attachment): string | null => {
      if (
        chatId === undefined ||
        !isCloudImageAttachmentMediaType(attachment.mediaType)
      )
        return null;
      if (webCore === null)
        return cloudAttachmentContentUrl(chatId, attachment.attachmentId);
      const key = `${chatId}/${attachment.attachmentId}`;
      const url = urls.get(key);
      if (url !== undefined || pending.current.has(key)) return url ?? null;
      pending.current.add(key);
      void resolveCloudAttachmentContentUrl({
        chatId,
        attachmentId: attachment.attachmentId,
        webCore,
      }).then(
        (resolved) =>
          setUrls((previous) => new Map(previous).set(key, resolved)),
        () => pending.current.delete(key),
      );
      return null;
    },
    // `generation` only renews the identity, so a failed lookup runs again.
    [chatId, webCore, urls, generation],
  );
}
