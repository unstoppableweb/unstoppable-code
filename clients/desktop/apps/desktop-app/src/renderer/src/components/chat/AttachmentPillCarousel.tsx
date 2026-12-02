import {
  memo,
  useCallback,
  useContext,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import type { AttachmentMeta } from '@canopy/desktop-shared/types';
import {
  ComposerImageTile,
  type MessageImageAttachment,
} from '@canopy/ui-shared/components';
import { LinearLogo } from '@canopy/ui-shared/icons';
import { useHorizontalOverflowScroll } from '@canopy/ui-shared/lib';
import { isCloudAttachmentPath } from '@/cloud-chats/cloud-chat-attachments';
import { useAttachmentHover } from '@/hooks/useAttachmentHover';
import { useFilePreview } from '@/hooks/useFilePreview';
import { IMAGE_FILENAME, PREVIEWABLE_IMAGE_FILENAME } from '@/lib/file-type';
import { AttachmentPreviewPopover } from '@/components/shared/AttachmentPreviewPopover';
import { useDesktopMediaViewer } from '@/components/shared/useDesktopMediaViewer';
import { FileTypeIcon } from '@canopy/ui-shared/icons';
import {
  AttachmentCardTile,
  AttachmentTextPreview,
  AttachmentTileRemoveButton,
} from './AttachmentTile';
import { ChatMarkdownFileTargetContext } from './chat-markdown-file-target';

interface AttachmentPillCarouselProps {
  attachments: AttachmentMeta[];
  onRemove: (absolutePath: string) => void;
  /** Tiles that lead the strip (the code selections staged on the draft). */
  leading?: ReactNode;
}

/** Characters of a text file shown on its card: about its first lines. */
const TEXT_SNIPPET_LENGTH = 400;

/**
 * An attachment the strip shows as its picture: an image the preview handler
 * can draw. It has no hover card; clicking it opens the media viewer.
 */
function isPicture(attachment: AttachmentMeta): boolean {
  return (
    attachment.promptKind !== 'linear-ticket' &&
    PREVIEWABLE_IMAGE_FILENAME.test(attachment.filename)
  );
}

/**
 * One attachment: an image as a square thumbnail, any other file as a card
 * with a glimpse of its content above its name. An image given `onOpen`
 * opens in the media viewer, growing out of its tile (`lightbox`).
 */
function AttachmentTile({
  attachment,
  onOpen,
  lightbox,
}: {
  readonly attachment: AttachmentMeta;
  readonly onOpen?: () => void;
  readonly lightbox?: MessageImageAttachment['lightbox'];
}): JSX.Element {
  // A Linear ticket is a generated prompt file: its card names the ticket.
  const previewable = attachment.promptKind !== 'linear-ticket';
  const state = useFilePreview(attachment.absolutePath, previewable);
  const preview = state.status === 'ready' ? state.preview : null;
  const image =
    preview?.kind === 'image' ||
    (state.status === 'loading' &&
      previewable &&
      IMAGE_FILENAME.test(attachment.filename));

  if (image) {
    return (
      <ComposerImageTile
        src={preview?.kind === 'image' ? preview.content : null}
        alt={attachment.filename}
        edgeTestId="attachment-image-edge"
        {...(onOpen === undefined ? {} : { onOpen })}
        {...(lightbox === undefined ? {} : { lightbox })}
      />
    );
  }

  const snippet =
    preview?.kind === 'text' ||
    preview?.kind === 'markdown' ||
    preview?.kind === 'html'
      ? preview.content.slice(0, TEXT_SNIPPET_LENGTH)
      : null;
  return (
    <AttachmentCardTile
      kind="file"
      preview={
        snippet !== null ? (
          <AttachmentTextPreview text={snippet} />
        ) : state.status === 'loading' && previewable ? null : (
          <span className="fg-tertiary">
            {attachment.promptKind === 'linear-ticket' ? (
              <LinearLogo width={28} height={28} className="shrink-0" />
            ) : (
              <FileTypeIcon
                filename={attachment.filename}
                size="2xl"
                className="shrink-0"
              />
            )}
          </span>
        )
      }
      icon={
        attachment.promptKind === 'linear-ticket' ? (
          <LinearLogo width={16} height={16} className="shrink-0" />
        ) : (
          <FileTypeIcon
            filename={attachment.filename}
            size="md"
            className="shrink-0"
          />
        )
      }
      name={attachment.filename}
    />
  );
}

/**
 * The composer's attachments: a strip of tiles that scrolls sideways (a plain
 * mouse wheel pans it too), led by any code selections. Hovering a tile shows
 * its remove button in the corner and, for a file, a larger preview above it.
 * Clicking an image opens the composer's images in the media viewer at that
 * one, the way a sent message's pictures open; an image has no hover card.
 */
export const AttachmentPillCarousel = memo(function AttachmentPillCarousel({
  attachments,
  onRemove,
  leading,
}: AttachmentPillCarouselProps): JSX.Element {
  const {
    hoveredPath,
    anchorRef,
    handleMouseEnter,
    handleMouseLeave,
    popoverMouseEnter,
    popoverMouseLeave,
  } = useAttachmentHover();
  const strip = useHorizontalOverflowScroll<HTMLDivElement>();
  const chatTarget = useContext(ChatMarkdownFileTargetContext);
  const {
    open: openViewer,
    viewer,
    tileLightbox,
  } = useDesktopMediaViewer(chatTarget ?? undefined);
  // The composer's images, in attach order: the viewer's set. A cloud
  // chat's attachment has no file on this computer for the viewer to read
  // (its picture is only the cached thumbnail), so it opens nothing.
  const pictures = useMemo(
    () =>
      attachments.flatMap((attachment) =>
        isPicture(attachment) && !isCloudAttachmentPath(attachment.absolutePath)
          ? [{ absolutePath: attachment.absolutePath, kind: 'image' as const }]
          : [],
      ),
    [attachments],
  );
  const placeOf = useCallback(
    (absolutePath: string): number =>
      pictures.findIndex((picture) => picture.absolutePath === absolutePath),
    [pictures],
  );

  const hoveredAttachment = hoveredPath
    ? attachments.find((a) => a.absolutePath === hoveredPath)
    : undefined;

  const onTileMouseEnter = useCallback(
    (attachment: AttachmentMeta, e: React.MouseEvent<HTMLDivElement>): void => {
      handleMouseEnter(attachment.absolutePath, e.currentTarget);
    },
    [handleMouseEnter],
  );

  return (
    <>
      {/* The 8px inset is the toolbar row's, so the first tile starts where
          + does; it also leaves room for the remove buttons that overhang
          each tile's corner, which the scroll container would otherwise
          clip. */}
      <div
        ref={strip.ref}
        data-testid="attachment-strip"
        className="flex gap-3 overflow-x-auto px-2 pb-1 pt-2 scrollbar-hide"
      >
        {leading}
        {attachments.map((attachment) => {
          const { absolutePath } = attachment;
          const place = placeOf(absolutePath);
          // A picture is its own preview: no hover card, no name tooltip.
          const hoverable = !isPicture(attachment);
          return (
            <div
              key={absolutePath}
              className="group relative shrink-0"
              data-testid="attachment-pill"
              {...(hoverable
                ? {
                    title: attachment.filename,
                    onMouseEnter: (e: React.MouseEvent<HTMLDivElement>): void =>
                      onTileMouseEnter(attachment, e),
                    onMouseLeave: handleMouseLeave,
                  }
                : {})}
            >
              <AttachmentTile
                attachment={attachment}
                {...(place < 0
                  ? {}
                  : {
                      onOpen: (): void =>
                        openViewer(pictures, place, { fromTile: true }),
                      lightbox: tileLightbox(absolutePath, place),
                    })}
              />
              <AttachmentTileRemoveButton
                label={attachment.filename}
                onRemove={(): void => onRemove(absolutePath)}
              />
            </div>
          );
        })}
        {hoveredPath && (
          <AttachmentPreviewPopover
            absolutePath={hoveredPath}
            filename={hoveredAttachment?.filename}
            anchorRef={anchorRef}
            placement="above"
            onMouseEnter={popoverMouseEnter}
            onMouseLeave={popoverMouseLeave}
          />
        )}
      </div>
      {viewer}
    </>
  );
});
