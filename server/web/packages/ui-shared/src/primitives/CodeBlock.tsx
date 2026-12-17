'use client';

import {
  useCallback,
  type ComponentPropsWithoutRef,
  type HTMLAttributes,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { AnsiOutput, type AnsiOutputProps } from '../components/AnsiOutput';
import { MarkdownCodeBlock } from '../components/MarkdownCodeBlock';
import { OverlayScrollArea } from './OverlayScrollArea';
import { SURFACE_VARIANT_CLASS } from './Surface';

/**
 * What a plain block is. The variant picks the fill, corners, and padding
 * together; pick it by role, never by the look you want.
 *
 * - `bare`: text only, inside a host that draws the box.
 * - `row`: a padded section of a card, such as a tool's input or output.
 * - `snippet`: a small command or value inside a row.
 * - `panel`: the code-block fill, the same surface as an ANSI log. The
 *   default, for a block that stands alone on the page fill.
 * - `tint`: a panel on a card or dialog, where a tint over the host reads and
 *   the code-block fill would not.
 * - `well`: the page fill, for a block on a surface with the code-block fill.
 * - `card`: a standalone document on a page, such as published instructions.
 * - `pane`: a full-height file view that runs edge to edge.
 * - `warning`: warning output, such as a notebook's standard error.
 */
export type CodeBlockVariant =
  | 'bare'
  | 'row'
  | 'snippet'
  | 'panel'
  | 'tint'
  | 'chat-tint'
  | 'well'
  | 'card'
  | 'pane'
  | 'warning'
  | 'audit-transcript'
  | 'document'
  | 'command'
  | 'output-preview'
  | 'command-preview'
  | 'log-tail'
  | 'catalog-source'
  | 'approval-document'
  | 'approval-preview'
  | 'error-detail'
  | 'tool-output-section';

/** The type size. `inherit` takes the size of the text around the block. */
export type CodeBlockSize = 'inherit' | '3xs' | '2xs' | 'xs' | 's';

/**
 * How long lines behave. `none` keeps them and scrolls sideways, `words`
 * breaks at word ends, `all` breaks anywhere (paths, hashes, and tool output),
 * and `anywhere` also lets the block shrink below its longest word.
 */
export type CodeBlockWrap = 'none' | 'words' | 'all' | 'anywhere';

/** The ink. `soft` is primary at 80%, and `inherit` keeps the host's ink. */
export type CodeBlockTone =
  | 'inherit'
  | 'primary'
  | 'soft'
  | 'muted-primary'
  | 'secondary'
  | 'tertiary'
  | 'destructive'
  | 'warning';

/**
 * `block` keeps the content out of session replay. `inherit` adds no marker,
 * for public text and for content an enclosing block already protects.
 */
export type CodeBlockReplay = 'block' | 'inherit';

/**
 * Each variant's surface (fill, corner, outline, least height) and inset
 * (padding and line height). A block that scrolls draws its surface on the
 * scroll region and keeps the inset on the text, so the padding scrolls with
 * the lines and the fill and corners stay put.
 */
interface CodeBlockVariantClasses {
  readonly surface: string;
  readonly inset: string;
}

const VARIANT_CLASS_NAMES: Record<CodeBlockVariant, CodeBlockVariantClasses> = {
  bare: { surface: '', inset: '' },
  row: { surface: '', inset: 'px-2.5 py-2' },
  snippet: { surface: 'rounded bg-base/80', inset: 'px-2 py-1' },
  panel: { surface: 'rounded-md bg-secondary', inset: 'p-3' },
  tint: { surface: 'rounded-md bg-subtle', inset: 'p-3' },
  // A block directly in the chat column takes the 16px block corner.
  'chat-tint': { surface: 'rounded-xl bg-subtle', inset: 'p-3' },
  well: { surface: 'rounded-md bg-base', inset: 'p-3' },
  card: { surface: `rounded-xl ${SURFACE_VARIANT_CLASS.base}`, inset: 'p-4' },
  pane: { surface: '', inset: 'px-4 py-3 leading-5' },
  warning: { surface: 'bg-warning-subtle', inset: 'px-2 py-1' },
  'audit-transcript': {
    surface: 'min-h-60 rounded-lg border bg-base/40',
    inset: 'p-4 leading-6',
  },
  document: { surface: '', inset: 'p-3' },
  command: { surface: '', inset: 'px-2.5 py-1.5' },
  'output-preview': { surface: 'rounded-lg bg-subtle', inset: 'px-3 py-2' },
  'command-preview': { surface: '', inset: 'px-2 py-1' },
  'log-tail': { surface: '', inset: 'px-3 py-2 leading-5' },
  'catalog-source': {
    surface: 'rounded-md ring-1 ring-inset ring-line-base bg-secondary',
    inset: 'p-3',
  },
  'approval-document': { surface: 'rounded-lg bg-subtle', inset: 'px-3 py-2' },
  'approval-preview': { surface: 'rounded-lg bg-subtle', inset: 'px-3 py-2' },
  'error-detail': { surface: 'rounded-md bg-base', inset: 'p-2 leading-snug' },
  'tool-output-section': { surface: 'border-t', inset: 'px-2.5 py-2' },
};

const DEFAULT_SIZES: Partial<Record<CodeBlockVariant, CodeBlockSize>> = {
  snippet: '2xs',
  card: 's',
};

const SIZE_CLASS_NAMES: Record<CodeBlockSize, string> = {
  inherit: '',
  '3xs': 'text-3xs',
  '2xs': 'text-2xs',
  xs: 'text-xs',
  s: 'text-s',
};

const WRAP_CLASS_NAMES: Record<CodeBlockWrap, string> = {
  none: 'whitespace-pre',
  words: 'whitespace-pre-wrap break-words',
  all: 'whitespace-pre-wrap break-all',
  anywhere: 'whitespace-pre-wrap wrap-anywhere',
};

const TONE_CLASS_NAMES: Record<CodeBlockTone, string> = {
  inherit: '',
  primary: 'fg-primary',
  soft: 'fg-primary/80',
  'muted-primary': 'fg-primary/90',
  secondary: 'fg-secondary',
  tertiary: 'fg-tertiary',
  destructive: 'fg-destructive/80',
  warning: 'fg-warning',
};

interface PlainCodeBlockContentProps extends Omit<
  HTMLAttributes<HTMLElement>,
  'className' | 'children'
> {
  format?: 'plain';
  children?: ReactNode;
  /**
   * The scroll region while the block scrolls (`overflow` `auto`,
   * `horizontal` or `vertical`), the `<pre>` otherwise. Every other DOM prop
   * (handlers, ids, `aria-*`, `data-*`) lands on the same element.
   */
  ref?: Ref<HTMLElement>;
  /** Replaces the variant's type size. */
  size?: CodeBlockSize;
  /** A 20px line height, for long blocks people read line by line. */
  relaxed?: boolean;
  /** Match a surrounding document with more generous line spacing. */
  proseLeading?: boolean;
  /** How long lines behave (default: `words`). */
  wrap?: CodeBlockWrap;
  /** The ink (default: `secondary`). */
  tone?: CodeBlockTone;
  /** `sans` is for verbatim prose: instructions, prompts, a quoted passage. */
  font?: 'mono' | 'sans';
  /** Whether the block marks its content for session replay (default: `block`). */
  replay?: CodeBlockReplay;
  /**
   * `auto` (the default) and `horizontal` scroll in an overlay scroll region
   * with a thumb on each axis that overflows; `vertical` scrolls up and down
   * only and clips sideways, for wrapped text. `hidden` clips without
   * scrolling, for a collapsed block, and `visible` lets the text run out.
   */
  overflow?: 'auto' | 'hidden' | 'horizontal' | 'vertical' | 'visible';
  /** Keeps the text selectable inside a host that turns selection off. */
  selectable?: boolean;
  /** Placement and height in the host. The surface is not the caller's. */
  className?: string;
}

/** The default plain block is a panel. Only documents and commands vary their inset. */
export type PlainCodeBlockProps = PlainCodeBlockContentProps &
  (
    | { variant?: CodeBlockVariant; inset?: never }
    | { variant: 'document'; inset: 'compact' | 'roomy' }
    | { variant: 'command'; inset: 'compact' }
  );

export interface AnsiCodeBlockProps extends AnsiOutputProps {
  format: 'ansi';
}

export interface MarkdownCodeBlockProps extends ComponentPropsWithoutRef<'pre'> {
  format: 'markdown';
}

export type CodeBlockProps =
  | PlainCodeBlockProps
  | AnsiCodeBlockProps
  | MarkdownCodeBlockProps;

/** `format` picks the renderer; it never reaches the DOM. */
function withoutFormat<Props extends { format?: string }>(
  props: Props,
): Omit<Props, 'format'> {
  const { format, ...rest } = props;
  void format;
  return rest;
}

/**
 * The scroll thumb's distance from each end of its track: the 8px the native
 * scrollbar track kept (`--canopy-scrollbar-track-end-inset`), which clears
 * the block's rounded corners.
 */
const THUMB_END_INSET_PX = 8;

/** The overflow of a block that does not scroll, on its `<pre>`. */
const STATIC_OVERFLOW_CLASS_NAMES = {
  hidden: 'overflow-hidden',
  visible: '',
} as const;

/**
 * Wires a forwarded `Ref<HTMLElement>` to the element that carries the
 * block's DOM props, whichever element that is.
 */
function assignRef(
  ref: Ref<HTMLElement> | undefined,
  node: HTMLElement | null,
): void {
  if (typeof ref === 'function') {
    ref(node);
  } else if (ref) {
    ref.current = node;
  }
}

function PlainCodeBlock({
  format,
  variant = 'panel',
  inset,
  size = DEFAULT_SIZES[variant] ?? 'xs',
  relaxed = false,
  proseLeading = false,
  wrap = 'words',
  tone = 'secondary',
  font = 'mono',
  replay = 'block',
  overflow = 'auto',
  selectable = false,
  className = '',
  ref,
  children,
  ...props
}: PlainCodeBlockProps): JSX.Element {
  void format;
  const attachRef = useCallback(
    (node: HTMLElement | null): void => assignRef(ref, node),
    [ref],
  );
  const variantClasses = VARIANT_CLASS_NAMES[variant];
  const insetClass =
    variant === 'document' && inset === 'compact'
      ? 'p-2'
      : variant === 'document' && inset === 'roomy'
        ? 'p-4'
        : variant === 'command' && inset === 'compact'
          ? 'px-2 py-1.5'
          : variantClasses.inset;
  const textClasses = [
    replay === 'block' ? REPLAY_BLOCK_CLASS : '',
    font === 'mono' ? 'font-mono' : 'font-sans',
    insetClass,
    SIZE_CLASS_NAMES[size],
    relaxed ? 'leading-5' : proseLeading ? 'leading-relaxed' : '',
    WRAP_CLASS_NAMES[wrap],
    TONE_CLASS_NAMES[tone],
    selectable ? 'select-text' : '',
  ];

  const scrolls = overflow !== 'hidden' && overflow !== 'visible';
  const preClasses = scrolls
    ? [
        ...textClasses,
        // A long unwrapped line widens the text, so its end padding is
        // still there at the far end of a sideways scroll.
        wrap === 'none' ? 'w-max min-w-full' : '',
      ]
    : [
        STATIC_OVERFLOW_CLASS_NAMES[overflow],
        variantClasses.surface,
        ...textClasses,
        className,
      ];
  const text = (
    <pre
      {...(scrolls ? {} : props)}
      ref={scrolls ? undefined : attachRef}
      className={preClasses.filter(Boolean).join(' ')}
    >
      {children}
    </pre>
  );
  if (!scrolls) return text;

  // The block draws its surface and takes the caller's placement and height;
  // the scroll region fills it. `min-w-0`: a scrolling `<pre>` could shrink
  // in a flex row or grid below its longest line, and the surface keeps that.
  return (
    <div
      className={['flex min-w-0 flex-col', variantClasses.surface, className]
        .filter(Boolean)
        .join(' ')}
    >
      <OverlayScrollArea
        className="min-h-0 flex-1"
        horizontalScroll={overflow !== 'vertical'}
        viewportClassName={overflow === 'vertical' ? 'overflow-x-hidden' : ''}
        viewportProps={props}
        viewportRef={attachRef}
        thumbEndInset={THUMB_END_INSET_PX}
      >
        {text}
      </OverlayScrollArea>
    </div>
  );
}

/**
 * The one code block for Markdown, ANSI, and plain output.
 *
 * - `plain` (the default) renders text verbatim. See {@link CodeBlockVariant}.
 * - `ansi` renders terminal lines with their colors, converts only the lines
 *   that changed, follows the tail, and always blocks session replay.
 * - `markdown` is the fenced-code chrome with its copy button.
 */
export function CodeBlock(props: CodeBlockProps): JSX.Element | null {
  if (props.format === 'ansi') {
    return <AnsiOutput {...withoutFormat(props)} />;
  }
  if (props.format === 'markdown') {
    return <MarkdownCodeBlock {...withoutFormat(props)} />;
  }
  return <PlainCodeBlock {...props} />;
}
