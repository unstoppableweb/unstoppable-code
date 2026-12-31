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
import { useFilePreview } from '@/hooks/useFilePreview';
import {
  IMAGE_FILENAME,
  PREVIEWABLE_IMAGE_FILENAME,
  VIDEO_FILENAME,
} from '@/lib/file-type';
import {
  useDesktopMediaViewer,
  type DesktopMediaTarget,
} from '@/components/shared/useDesktopMediaViewer';
import { isStagedDraftAttachment } from '@/lib/draftAttachmentStaging';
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
  /**
   * The scope an attachment was imported under, which the media viewer reads
   * a video through when its tile opens the viewer. Without it, or when it
   * has no answer, the chat's own target. Hosts pass it because their import
   * scope need not be that target: Home's draft, a pulled-out chat's own
   * worktree.
   */
  viewerTargetFor?: (absolutePath: string) => DesktopMediaTarget | undefined;
}

/** Characters of a text file shown on its card: about its first lines. */
const TEXT_SNIPPET_LENGTH = 400;

/**
 * What the strip shows as a picture: an image the preview handler can draw,
 * or a video as its first frame. Clicking either opens the media viewer.
 */
function mediaKind(attachment: AttachmentMeta): 'image' | 'video' | null {
  if (attachment.promptKind === 'linear-ticket') return null;
  if (PREVIEWABLE_IMAGE_FILENAME.test(attachment.filename)) return 'image';
  if (VIDEO_FILENAME.test(attachment.filename)) return 'video';
  return null;
}

/**
 * One attachment: an image as a square thumbnail, a video as the same square
 * of its first frame under a play mark, any other file as a card with a
 * glimpse of its content above its name. A picture given `onOpen` opens in
 * the media viewer, growing out of its tile (`lightbox`).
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
  const video = mediaKind(attachment) === 'video';
  const state = useFilePreview(attachment.absolutePath, previewable, {
    videoFrame: video,
  });
  const preview = state.status === 'ready' ? state.preview : null;
  // A video keeps its square tile and play mark even where the OS draws no
  // frame for it.
  const image =
    video ||
    preview?.kind === 'image' ||
    (state.status === 'loading' &&
      previewable &&
      IMAGE_FILENAME.test(attachment.filename));

  if (image) {
    return (
      <ComposerImageTile
        src={preview?.kind === 'image' ? preview.content : null}
        kind={video ? 'video' : 'image'}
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
 * its remove button in the corner. Clicking an image or a video opens the
 * composer's images and videos in the media viewer at that one, the way a
 * sent message's pictures open.
 */
export const AttachmentPillCarousel = memo(function AttachmentPillCarousel({
  attachments,
  onRemove,
  leading,
  viewerTargetFor,
}: AttachmentPillCarouselProps): JSX.Element {
  const strip = useHorizontalOverflowScroll<HTMLDivElement>();
  const chatTarget = useContext(ChatMarkdownFileTargetContext);
  const {
    open: openViewer,
    viewer,
    tileLightbox,
  } = useDesktopMediaViewer(chatTarget ?? undefined);
  // The composer's images and videos, in attach order: the viewer's set. A
  // cloud chat's attachment has no file on this computer for the viewer to
  // read (its picture is only the cached thumbnail), so it opens nothing.
  // Nor does a video staged in a Cowork draft's private app data: the viewer
  // reads videos through workspace file roots, which do not reach it, so its
  // tile shows its frame without opening.
  const pictures = useMemo(
    () =>
      attachments.flatMap((attachment) => {
        const kind = mediaKind(attachment);
        const { absolutePath } = attachment;
        // Each item carries its own import scope, so moving through the set
        // reads every video where it lives.
        const viewerTarget = viewerTargetFor?.(absolutePath);
        return kind !== null &&
          !isCloudAttachmentPath(absolutePath) &&
          !(kind === 'video' && isStagedDraftAttachment(absolutePath))
          ? [
              {
                absolutePath,
                kind,
                ...(viewerTarget === undefined ? {} : { target: viewerTarget }),
              },
            ]
          : [];
      }),
    [attachments, viewerTargetFor],
  );
  const placeOf = useCallback(
    (absolutePath: string): number =>
      pictures.findIndex((picture) => picture.absolutePath === absolutePath),
    [pictures],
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
          return (
            <div
              key={absolutePath}
              className="group relative shrink-0"
              data-testid="attachment-pill"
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
      </div>
      {viewer}
    </>
  );
});
