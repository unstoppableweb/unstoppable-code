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
import { IssueTrackerIcon, IssueTrackerLogo } from '@canopy/ui-shared/icons';
import { issueSnapshotProviderOf } from '@canopy/protocol/issue-trackers';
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
  leading?: ReactNode;
  viewerTargetFor?: (absolutePath: string) => DesktopMediaTarget | undefined;
}

const TEXT_SNIPPET_LENGTH = 400;

function mediaKind(attachment: AttachmentMeta): 'image' | 'video' | null {
  if (issueSnapshotProviderOf(attachment.promptKind) !== null) return null;
  if (PREVIEWABLE_IMAGE_FILENAME.test(attachment.filename)) return 'image';
  if (VIDEO_FILENAME.test(attachment.filename)) return 'video';
  return null;
}

function AttachmentTile({
  attachment,
  onOpen,
  lightbox,
}: {
  readonly attachment: AttachmentMeta;
  readonly onOpen?: () => void;
  readonly lightbox?: MessageImageAttachment['lightbox'];
}): JSX.Element {
  const issueProviderId = issueSnapshotProviderOf(attachment.promptKind);
  const previewable = issueProviderId === null;
  const video = mediaKind(attachment) === 'video';
  const state = useFilePreview(attachment.absolutePath, previewable, {
    videoFrame: video,
  });
  const preview = state.status === 'ready' ? state.preview : null;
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
            {issueProviderId !== null ? (
              <IssueTrackerLogo
                providerId={issueProviderId}
                width={28}
                height={28}
                className="shrink-0"
              />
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
        issueProviderId !== null ? (
          <IssueTrackerIcon
            providerId={issueProviderId}
            size={16}
            className="shrink-0"
          />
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
  const pictures = useMemo(
    () =>
      attachments.flatMap((attachment) => {
        const kind = mediaKind(attachment);
        const { absolutePath } = attachment;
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
