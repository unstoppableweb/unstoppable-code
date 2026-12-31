'use client';

import { ControlButton } from '@canopy/ui-shared/components';
import { ImageThumbnail } from '@canopy/ui-shared/components';
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { isCloudImageAttachmentMediaType } from '@canopy/protocol/cloud-attachments';
import type { RemoteControlChatMessageAttachment } from '@canopy/protocol/remote-control/shell';
import {
  ErrorBanner,
  MessageFileTile,
  MessageMediaRow,
  MessageMediaTile,
  type MessageImageAttachment,
} from '@canopy/ui-shared/components';
import { VIDEO_FILENAME } from '@canopy/ui-shared/lib';

export interface ChatMessageAttachmentInteraction {
  readonly downloadContext?: object;
  readonly onOpen?: (attachment: RemoteControlChatMessageAttachment) => void;
  readonly onDownload: (
    attachment: RemoteControlChatMessageAttachment,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly imageSrc: (
    attachment: RemoteControlChatMessageAttachment,
  ) => string | null;
  readonly resolveImage?: (
    reference: ChatAssetImageReference,
    signal: AbortSignal,
  ) => Promise<ChatAssetImageSource | null>;
  readonly onOpenImage?: (reference: ChatAssetImageReference) => void;
}

export interface ChatAssetImageReference {
  readonly assetId: string;
  readonly mediaType?: string;
  readonly filename?: string;
}

export interface ChatAssetImageSource {
  readonly src: string;
  readonly dispose?: () => void;
}

export function useChatAssetImage(reference: ChatAssetImageReference | null): {
  readonly src: string | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly retry: () => void;
} {
  const interaction = useChatMessageAttachmentInteraction();
  const resolve = interaction?.resolveImage;
  const assetId = reference?.assetId;
  const mediaType = reference?.mediaType;
  const filename = reference?.filename;
  const [generation, setGeneration] = useState(0);
  const [state, setState] = useState<{
    resolver: typeof resolve;
    assetId: string;
    mediaType: string | undefined;
    filename: string | undefined;
    generation: number;
    src: string | null;
    error: string | null;
  } | null>(null);
  useEffect(() => {
    if (!resolve || !assetId) return;
    const controller = new AbortController();
    let image: ChatAssetImageSource | null = null;
    void resolve(
      {
        assetId,
        ...(mediaType ? { mediaType } : {}),
        ...(filename ? { filename } : {}),
      },
      controller.signal,
    ).then(
      (result) => {
        if (controller.signal.aborted) {
          result?.dispose?.();
          return;
        }
        image = result;
        setState({
          resolver: resolve,
          assetId,
          mediaType,
          filename,
          generation,
          src: result?.src ?? null,
          error: null,
        });
      },
      (reason: unknown) => {
        if (!controller.signal.aborted)
          setState({
            resolver: resolve,
            assetId,
            mediaType,
            filename,
            generation,
            src: null,
            error:
              reason instanceof Error
                ? reason.message
                : 'Image is unavailable.',
          });
      },
    );
    return (): void => {
      controller.abort();
      image?.dispose?.();
    };
  }, [resolve, assetId, mediaType, filename, generation]);
  const visible =
    state?.resolver === resolve &&
    state?.assetId === assetId &&
    state?.mediaType === mediaType &&
    state?.filename === filename &&
    state?.generation === generation
      ? state
      : null;
  return {
    src: visible?.src ?? null,
    loading: Boolean(resolve && assetId && !visible),
    error: visible?.error ?? null,
    retry: () => setGeneration((value) => value + 1),
  };
}

export function ChatAssetImage({
  reference,
}: {
  readonly reference: ChatAssetImageReference;
}): JSX.Element {
  const image = useChatAssetImage(reference);
  const interaction = useChatMessageAttachmentInteraction();
  return (
    <div className="pt-1" data-testid="chat-asset-image">
      {image.src && (
        <ControlButton
          presentation="message-attachment-tile"
          appearance={{ kind: 'picture' }}
          disabled={!interaction?.onOpenImage}
          onClick={() => interaction?.onOpenImage?.(reference)}
        >
          <ImageThumbnail
            variant="tool-image"
            src={image.src}
            alt={reference.filename ?? 'Tool image'}
            replay="block"
          />
        </ControlButton>
      )}
      {image.loading && (
        <span role="status" className="text-xs fg-secondary">
          Loading image from desktop…
        </span>
      )}
      {image.error && (
        <ErrorBanner
          errorSource="chat-asset-image"
          className=""
          error={image.error}
          onRetry={image.retry}
        />
      )}
    </div>
  );
}

const ChatMessageAttachmentInteractionContext =
  createContext<ChatMessageAttachmentInteraction | null>(null);

export function ChatMessageAttachmentInteractionProvider({
  value,
  children,
}: {
  value: ChatMessageAttachmentInteraction | null;
  children: ReactNode;
}): JSX.Element {
  return (
    <ChatMessageAttachmentInteractionContext.Provider value={value}>
      {children}
    </ChatMessageAttachmentInteractionContext.Provider>
  );
}

export function useChatMessageAttachmentInteraction(): ChatMessageAttachmentInteraction | null {
  return useContext(ChatMessageAttachmentInteractionContext);
}

function isChatMessageVideo(
  attachment: RemoteControlChatMessageAttachment,
): boolean {
  return (
    attachment.mediaType.startsWith('video/') ||
    (attachment.mediaType === 'application/octet-stream' &&
      VIDEO_FILENAME.test(attachment.filename))
  );
}

function isChatMessageImage(
  attachment: RemoteControlChatMessageAttachment,
): boolean {
  return isCloudImageAttachmentMediaType(attachment.mediaType);
}

export interface ChatMessageMediaItem {
  readonly attachment: RemoteControlChatMessageAttachment;
  readonly kind: 'image' | 'video' | 'file';
  readonly src: string | null;
  readonly resolve: boolean;
}

export interface ChatMessageAttachmentSplit {
  readonly media: readonly ChatMessageMediaItem[];
  readonly onMediaFailed: (attachmentId: string) => void;
}

export function useChatMessageAttachmentSplit(
  attachments: readonly RemoteControlChatMessageAttachment[],
): ChatMessageAttachmentSplit {
  const interaction = useChatMessageAttachmentInteraction();
  const imageSrc = interaction?.imageSrc;
  const resolve = interaction?.resolveImage;
  const [failed, setFailed] = useState<ReadonlyMap<string, unknown>>(
    () => new Map(),
  );
  const sources = useRef<ReadonlyMap<string, unknown>>(new Map());
  const split = useMemo(() => {
    const media: ChatMessageMediaItem[] = [];
    const current = new Map<string, unknown>();
    const seen = new Set<string>();
    const file = (attachment: RemoteControlChatMessageAttachment): void => {
      media.push({ attachment, kind: 'file', src: null, resolve: false });
    };
    for (const attachment of attachments) {
      if (seen.has(attachment.attachmentId)) continue;
      seen.add(attachment.attachmentId);
      if (isChatMessageVideo(attachment)) {
        media.push({ attachment, kind: 'video', src: null, resolve: false });
        continue;
      }
      if (!isChatMessageImage(attachment)) {
        file(attachment);
        continue;
      }
      const url = imageSrc?.(attachment) ?? null;
      const source: unknown =
        url ?? (resolve && attachment.assetId !== undefined ? resolve : null);
      if (source === null) {
        file(attachment);
        continue;
      }
      current.set(attachment.attachmentId, source);
      if (failed.get(attachment.attachmentId) === source) {
        file(attachment);
      } else {
        media.push({
          attachment,
          kind: 'image',
          src: url,
          resolve: url === null,
        });
      }
    }
    return { media, current };
  }, [attachments, failed, imageSrc, resolve]);
  useLayoutEffect(() => {
    sources.current = split.current;
  }, [split]);
  const onMediaFailed = useCallback((attachmentId: string): void => {
    const source = sources.current.get(attachmentId);
    if (source === undefined) return;
    setFailed((previous) =>
      previous.get(attachmentId) === source
        ? previous
        : new Map(previous).set(attachmentId, source),
    );
  }, []);
  return useMemo(
    (): ChatMessageAttachmentSplit => ({
      media: split.media,
      onMediaFailed,
    }),
    [split, onMediaFailed],
  );
}

export const ChatMessageMedia = memo(function ChatMessageMedia({
  media,
  onMediaFailed,
  alone = false,
}: {
  readonly media: readonly ChatMessageMediaItem[];
  readonly onMediaFailed: (attachmentId: string) => void;
  readonly alone?: boolean;
}): JSX.Element | null {
  const interaction = useChatMessageAttachmentInteraction();
  if (media.length === 0) return null;
  return (
    <MessageMediaRow alone={alone}>
      {media.map((item) => (
        <ChatMessageMediaTile
          key={item.attachment.attachmentId}
          item={item}
          interaction={interaction}
          onMediaFailed={onMediaFailed}
        />
      ))}
    </MessageMediaRow>
  );
});

function ChatMessageMediaTile({
  item,
  interaction,
  onMediaFailed,
}: {
  item: ChatMessageMediaItem;
  interaction: ChatMessageAttachmentInteraction | null;
  onMediaFailed: (attachmentId: string) => void;
}): JSX.Element {
  const { attachment } = item;
  const read = useChatAssetImage(
    item.resolve && attachment.assetId !== undefined
      ? {
          assetId: attachment.assetId,
          mediaType: attachment.mediaType,
          filename: attachment.filename,
        }
      : null,
  );
  const settledEmpty =
    item.resolve && !read.loading && (read.error !== null || read.src === null);
  useEffect(() => {
    if (settledEmpty) onMediaFailed(attachment.attachmentId);
  }, [settledEmpty, onMediaFailed, attachment.attachmentId]);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const onOpen = interaction?.onOpen;
  const activate =
    onOpen !== undefined
      ? (): void => onOpen(attachment)
      : interaction !== null
        ? (): void => {
            setDownloadError(null);
            void interaction.onDownload(attachment).catch(() => {
              setDownloadError(
                `Couldn’t download ${attachment.filename}. Try again.`,
              );
            });
          }
        : undefined;
  const downloads = onOpen === undefined && activate !== undefined;
  const action: Pick<MessageImageAttachment, 'onOpen' | 'actionLabel'> = {
    ...(activate === undefined ? {} : { onOpen: activate }),
    ...(downloads ? { actionLabel: 'Download' } : {}),
  };
  return (
    <>
      {item.kind === 'file' ? (
        <MessageFileTile
          file={{
            key: attachment.attachmentId,
            name: attachment.filename,
            ...action,
          }}
        />
      ) : (
        <MessageMediaTile
          image={{
            key: attachment.attachmentId,
            src: item.resolve ? read.src : item.src,
            kind: item.kind,
            alt: attachment.filename,
            onError: (): void => onMediaFailed(attachment.attachmentId),
            ...action,
          }}
        />
      )}
      {downloadError && (
        <div className="basis-full">
          <ErrorBanner
            errorSource="chat-message-media-tile-download"
            className=""
            error={downloadError}
          />
        </div>
      )}
    </>
  );
}
