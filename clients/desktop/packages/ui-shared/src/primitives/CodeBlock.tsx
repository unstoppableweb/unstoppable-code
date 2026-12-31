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

export type CodeBlockSize = 'inherit' | '3xs' | '2xs' | 'xs' | 's';

export type CodeBlockWrap = 'none' | 'words' | 'all' | 'anywhere';

export type CodeBlockTone =
  | 'inherit'
  | 'primary'
  | 'soft'
  | 'muted-primary'
  | 'secondary'
  | 'tertiary'
  | 'destructive'
  | 'warning';

export type CodeBlockReplay = 'block' | 'inherit';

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
  ref?: Ref<HTMLElement>;
  size?: CodeBlockSize;
  relaxed?: boolean;
  proseLeading?: boolean;
  wrap?: CodeBlockWrap;
  tone?: CodeBlockTone;
  font?: 'mono' | 'sans';
  replay?: CodeBlockReplay;
  overflow?: 'auto' | 'hidden' | 'horizontal' | 'vertical' | 'visible';
  selectable?: boolean;
  className?: string;
}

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

function withoutFormat<Props extends { format?: string }>(
  props: Props,
): Omit<Props, 'format'> {
  const { format, ...rest } = props;
  void format;
  return rest;
}

const THUMB_END_INSET_PX = 8;

const STATIC_OVERFLOW_CLASS_NAMES = {
  hidden: 'overflow-hidden',
  visible: '',
} as const;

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
    ? [...textClasses, wrap === 'none' ? 'w-max min-w-full' : '']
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

export function CodeBlock(props: CodeBlockProps): JSX.Element | null {
  if (props.format === 'ansi') {
    return <AnsiOutput {...withoutFormat(props)} />;
  }
  if (props.format === 'markdown') {
    return <MarkdownCodeBlock {...withoutFormat(props)} />;
  }
  return <PlainCodeBlock {...props} />;
}
