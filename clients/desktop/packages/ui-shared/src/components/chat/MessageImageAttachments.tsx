import {
  Children,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { flushSync } from 'react-dom';
import { useLightboxTriggerContext } from '@ramka/react';
import * as Lightbox from '@ramka/react/lightbox';
import { PlayIcon } from '../../icons/AppIcons';
import { FileTypeIcon } from '../../icons/FileTypeIcon';
import { ControlButton } from '../../primitives/Button';
import { TILE_PRESENTATION_CLASS } from '../../primitives/control-button-shared';
import { Tooltip } from '../../primitives/Tooltip';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';

export interface MessageImageAttachment {
  readonly key: string;
  readonly src: string | null;
  readonly kind?: 'image' | 'video';
  readonly alt: string;
  readonly onOpen?: () => void;
  readonly onError?: () => void;
  readonly actionLabel?: 'Open' | 'Download';
  readonly lightbox?: {
    readonly handle: Lightbox.LightboxHandle;
    readonly index: number;
    readonly triggerId: string;
    readonly viewerOpen?: boolean;
  };
}

export interface MessageFileAttachment {
  readonly key: string;
  readonly name: string;
  readonly onOpen?: () => void;
  readonly actionLabel?: 'Open' | 'Download';
  readonly onHoverStart?: (anchor: HTMLElement) => void;
  readonly onHoverEnd?: () => void;
}

export interface MessageImageAttachmentsProps {
  readonly images: readonly MessageImageAttachment[];
}

export const ATTACHMENT_TILE_EDGE_CLASS = 'inset-ring inset-ring-fg-primary/16';

export const IMAGE_THUMBNAIL_EDGE_CLASS = `pointer-events-none absolute inset-0 rounded-lg ${ATTACHMENT_TILE_EDGE_CLASS}`;

export function ComposerAttachmentSurface({
  kind,
  children,
}: {
  readonly kind: 'image' | 'file' | 'selection';
  readonly children: ReactNode;
}): JSX.Element {
  const image = kind === 'image';
  return (
    <span
      data-attachment-kind={kind}
      className={`h-30 overflow-hidden rounded-lg bg-secondary ${image ? `${REPLAY_BLOCK_CLASS} relative block w-30` : `flex w-40 flex-col text-left ${ATTACHMENT_TILE_EDGE_CLASS}`}`}
    >
      {children}
    </span>
  );
}

export function ComposerImageTile({
  src,
  kind = 'image',
  alt,
  onOpen,
  lightbox,
  edgeTestId,
}: {
  readonly src: string | null;
  readonly kind?: 'image' | 'video';
  readonly alt: string;
  readonly onOpen?: () => void;
  readonly lightbox?: MessageImageAttachment['lightbox'];
  readonly edgeTestId?: string;
}): JSX.Element {
  const nameId = useId();
  const face = (
    <ComposerAttachmentSurface kind="image">
      {src !== null ? <TilePicture src={src} alt={alt} /> : null}
      {kind === 'video' ? <MediaPlayMark size="md" /> : null}
      {kind === 'video' && src === null ? (
        <span
          aria-hidden
          className={`${REPLAY_BLOCK_CLASS} absolute inset-x-0 bottom-0 truncate px-2.5 pb-2 text-xs fg-primary`}
        >
          {alt}
        </span>
      ) : null}
      <span
        aria-hidden
        data-testid={edgeTestId}
        className={IMAGE_THUMBNAIL_EDGE_CLASS}
      />
    </ComposerAttachmentSurface>
  );
  if (onOpen === undefined) return face;
  const description = (
    <span id={nameId} className={`${REPLAY_BLOCK_CLASS} sr-only`}>
      {alt}
    </span>
  );
  const buttonProps = {
    type: 'button',
    onClick: onOpen,
    'aria-label': kind === 'video' ? 'Open video' : 'Open image',
    'aria-describedby': nameId,
    'data-testid': 'composer-image-attachment',
    presentation: 'message-attachment-tile',
    appearance: { kind: 'card' },
  } as const;
  return lightbox ? (
    <Lightbox.Trigger
      handle={lightbox.handle}
      index={lightbox.index}
      id={lightbox.triggerId}
      render={<ControlButton {...buttonProps} />}
    >
      {face}
      {description}
    </Lightbox.Trigger>
  ) : (
    <ControlButton {...buttonProps}>
      {face}
      {description}
    </ControlButton>
  );
}

const IMAGE_EDGE_CLASS = `pointer-events-none absolute inset-0 rounded-md ${ATTACHMENT_TILE_EDGE_CLASS}`;

const PLAY_MARK_CLASS =
  'flex items-center justify-center rounded-full bg-tooltip-inverse fg-tooltip-inverse';

const PLAY_MARK_SIZE_CLASS = { sm: 'size-6', md: 'size-8' } as const;

export function MediaPlayMark({
  size = 'sm',
  placement = 'overlay',
}: {
  readonly size?: 'sm' | 'md';
  readonly placement?: 'overlay' | 'inline';
}): JSX.Element {
  return (
    <span
      aria-hidden
      className={`${PLAY_MARK_CLASS} ${PLAY_MARK_SIZE_CLASS[size]} ${
        placement === 'overlay'
          ? 'pointer-events-none absolute inset-0 m-auto'
          : 'shrink-0'
      }`}
    >
      <PlayIcon size={size === 'sm' ? 'xs' : 'sm'} />
    </span>
  );
}

const MESSAGE_MEDIA_CAP = 8;

export function MessageMediaRow({
  children,
  alone = false,
}: {
  readonly children: ReactNode;
  readonly alone?: boolean;
}): JSX.Element {
  const tiles = Children.toArray(children);
  const row = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const cut = !expanded && tiles.length > MESSAGE_MEDIA_CAP;
  const shown = cut ? tiles.slice(0, MESSAGE_MEDIA_CAP - 1) : tiles;
  const hidden = tiles.length - shown.length;
  const expand = (): void => {
    const node = row.current;
    const focused = node?.contains(node.ownerDocument.activeElement) ?? false;
    flushSync(() => setExpanded(true));
    if (!focused) return;
    const first = row.current
      ?.querySelectorAll('[data-message-tile]')
      .item(MESSAGE_MEDIA_CAP - 1);
    first?.closest('button')?.focus();
  };
  return (
    <div
      ref={row}
      className={`-mx-1.5 flex flex-wrap gap-1.5${alone ? '' : ' pb-1.5'}`}
      data-testid="message-image-attachments"
    >
      {shown}
      {cut && (
        <MessageTile
          onPress={expand}
          label={`Show ${String(hidden)} more attachments`}
          testId="message-attachments-more"
          presentation="more"
        >
          +{hidden}
          <span aria-hidden className={IMAGE_EDGE_CLASS} />
        </MessageTile>
      )}
    </div>
  );
}

function MessageTile({
  onPress,
  label,
  testId,
  kind,
  presentation,
  hover,
  children,
  current = false,
  lightbox,
  'aria-describedby': describedBy,
}: {
  readonly onPress: (() => void) | undefined;
  readonly label: string;
  readonly testId: string;
  readonly kind?: string;
  readonly presentation: keyof typeof TILE_PRESENTATION_CLASS;
  readonly hover?: {
    readonly onPointerEnter: (event: { currentTarget: HTMLElement }) => void;
    readonly onPointerLeave: () => void;
  };
  readonly children: ReactNode;
  readonly current?: boolean;
  readonly 'aria-describedby'?: string;
  readonly lightbox?: MessageImageAttachment['lightbox'];
}): JSX.Element {
  if (onPress && lightbox) {
    return (
      <Lightbox.Trigger
        handle={lightbox.handle}
        index={lightbox.index}
        id={lightbox.triggerId}
        render={
          <ControlButton
            type="button"
            onClick={onPress}
            aria-label={label}
            aria-describedby={describedBy}
            data-testid={testId}
            data-kind={kind}
            data-message-tile=""
            presentation="message-attachment-tile"
            appearance={{ kind: presentation }}
            {...hover}
          />
        }
      >
        {children}
      </Lightbox.Trigger>
    );
  }
  return onPress ? (
    <ControlButton
      type="button"
      onClick={onPress}
      aria-label={label}
      aria-current={current ? 'true' : undefined}
      aria-describedby={describedBy}
      data-testid={testId}
      data-kind={kind}
      data-message-tile=""
      presentation="message-attachment-tile"
      appearance={{ kind: presentation }}
      {...hover}
    >
      {children}
    </ControlButton>
  ) : (
    <span
      role="img"
      aria-label={label}
      aria-describedby={describedBy}
      data-testid={testId}
      data-kind={kind}
      data-message-tile=""
      className={TILE_PRESENTATION_CLASS[presentation]}
      {...hover}
    >
      {children}
    </span>
  );
}

export type MediaThumbnailKind = 'image' | 'video';

export function MediaThumbnail({
  src,
  kind,
  name,
  label,
  current,
  onSelect,
}: {
  readonly src: string | null;
  readonly kind: MediaThumbnailKind;
  readonly name: string;
  readonly label: string;
  readonly current: boolean;
  readonly onSelect: () => void;
}): JSX.Element {
  const nameId = useId();
  return (
    <MessageTile
      onPress={onSelect}
      label={label}
      aria-describedby={nameId}
      testId="media-viewer-thumbnail"
      kind={kind}
      current={current}
      presentation={current ? 'thumbnail-current' : 'thumbnail'}
    >
      {src !== null ? (
        <img
          src={src}
          alt=""
          draggable={false}
          decoding="async"
          className={`${REPLAY_BLOCK_CLASS} size-full object-cover`}
        />
      ) : null}
      {kind === 'video' ? <MediaPlayMark /> : null}
      <span aria-hidden className={IMAGE_EDGE_CLASS} />
      <span id={nameId} className={`${REPLAY_BLOCK_CLASS} sr-only`}>
        {name}
      </span>
    </MessageTile>
  );
}

function withSeams(name: string): string {
  const dot = name.lastIndexOf('.');
  const marked =
    dot > 0 ? `${name.slice(0, dot)}\u200B${name.slice(dot)}` : name;
  return marked.replace(/([-_])/g, '$1\u200B');
}

function MessageFileTileName({ name }: { readonly name: string }): JSX.Element {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [fit, setFit] = useState({ text: withSeams(name), anywhere: false });
  useLayoutEffect(() => {
    let live = true;
    const owner = ref.current?.ownerDocument;
    const view = owner?.defaultView;
    if (owner === undefined || view === null || view === undefined) return;
    const measure = (): void => {
      const element = ref.current;
      if (!live || element === null || element.clientWidth === 0) return;
      const probe = owner.createElement('span');
      probe.className = element.className
        .replace(/\bbreak-(all|words)\b/g, '')
        .trim();
      probe.style.cssText = `position:absolute;visibility:hidden;width:${String(element.clientWidth)}px;overflow-wrap:break-word`;
      element.parentElement?.appendChild(probe);
      const lineHeight = parseFloat(view.getComputedStyle(element).lineHeight);
      const fits = (text: string): boolean => {
        probe.textContent = withSeams(text);
        return probe.getBoundingClientRect().height <= lineHeight * 2 + 0.5;
      };
      const dot = name.lastIndexOf('.');
      const end = dot > 0 ? name.slice(dot + 1) : name.slice(-4);
      const stem = dot > 0 ? name.slice(0, dot) : name.slice(0, -4);
      const cut = (head: number): string =>
        `${stem.slice(0, head)}\u2026\u2060${end}`;
      let text = name;
      let anywhere = false;
      if (!fits(name)) {
        probe.style.wordBreak = 'break-all';
        if (fits(name)) {
          anywhere = true;
        } else {
          probe.style.wordBreak = '';
          let head = stem.length;
          while (head > 1 && !fits(cut(head))) head -= 1;
          text = cut(head);
        }
      }
      probe.remove();
      setFit({ text: withSeams(text), anywhere });
    };
    measure();
    void owner.fonts.ready.then(measure);
    return (): void => {
      live = false;
    };
  }, [name]);
  return (
    <span
      ref={ref}
      className={`block w-full text-3xs fg-secondary ${fit.anywhere ? 'break-all' : 'break-words'}`}
    >
      {fit.text}
    </span>
  );
}

export function MessageFileTile({
  file,
}: {
  readonly file: MessageFileAttachment;
}): JSX.Element {
  const nameId = useId();
  const content = (
    <>
      <FileTypeIcon filename={file.name} size="md" />
      <span aria-hidden className={`${REPLAY_BLOCK_CLASS} block w-full`}>
        <MessageFileTileName name={file.name} />
      </span>
      <span id={nameId} className={`${REPLAY_BLOCK_CLASS} sr-only`}>
        {file.name}
      </span>
      <span aria-hidden className={IMAGE_EDGE_CLASS} />
    </>
  );
  const tile = (
    <MessageTile
      onPress={file.onOpen}
      label={file.onOpen ? `${file.actionLabel ?? 'Open'} file` : 'File'}
      aria-describedby={nameId}
      testId="message-file-attachment"
      presentation="file"
      {...(file.onHoverStart === undefined
        ? {}
        : {
            hover: {
              onPointerEnter: (event): void =>
                file.onHoverStart?.(event.currentTarget),
              onPointerLeave: (): void => file.onHoverEnd?.(),
            },
          })}
    >
      {content}
    </MessageTile>
  );
  return file.onHoverStart ? (
    tile
  ) : (
    <Tooltip
      label={file.name}
      contentClassName="max-w-96 break-all"
      replayBlock
    >
      {tile}
    </Tooltip>
  );
}

export function MessageMediaTile({
  image,
}: {
  readonly image: MessageImageAttachment;
}): JSX.Element {
  const nameId = useId();
  const picture = (
    <>
      {image.src !== null ? (
        <TilePicture
          src={image.src}
          alt={image.alt}
          {...(image.onError ? { onError: image.onError } : {})}
        />
      ) : null}
      {image.kind === 'video' ? <MediaPlayMark /> : null}
      <span aria-hidden className={IMAGE_EDGE_CLASS} />
      <span id={nameId} className={`${REPLAY_BLOCK_CLASS} sr-only`}>
        {image.alt}
      </span>
    </>
  );
  const noun = image.kind === 'video' ? 'video' : 'image';
  const tile = (
    <MessageTile
      onPress={image.onOpen}
      label={
        image.onOpen
          ? `${image.actionLabel ?? 'Open'} ${noun}`
          : image.kind === 'video'
            ? 'Video'
            : 'Image'
      }
      aria-describedby={nameId}
      testId="message-image-attachment"
      kind={image.kind ?? 'image'}
      presentation="image"
      {...(image.lightbox ? { lightbox: image.lightbox } : {})}
    >
      {picture}
    </MessageTile>
  );
  return (
    <Tooltip
      label={image.alt}
      contentClassName="max-w-96 break-all"
      replayBlock
      suppressed={image.lightbox?.viewerOpen === true}
    >
      {tile}
    </Tooltip>
  );
}

function TilePicture({
  src,
  alt,
  onError,
}: {
  readonly src: string;
  readonly alt: string;
  readonly onError?: () => void;
}): JSX.Element {
  const trigger = useLightboxTriggerContext();
  return (
    <img
      ref={trigger?.imageRef}
      src={src}
      alt={alt}
      draggable={false}
      loading="lazy"
      decoding="async"
      onError={onError}
      className={`${REPLAY_BLOCK_CLASS} h-full w-full object-cover`}
    />
  );
}

export function MessageImageAttachments({
  images,
}: MessageImageAttachmentsProps): JSX.Element | null {
  if (images.length === 0) return null;
  return (
    <MessageMediaRow>
      {images.map((image) => (
        <MessageMediaTile key={image.key} image={image} />
      ))}
    </MessageMediaRow>
  );
}
