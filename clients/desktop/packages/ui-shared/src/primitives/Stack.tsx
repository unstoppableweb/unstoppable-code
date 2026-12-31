import type { HTMLAttributes, JSX, ReactNode } from 'react';

export type SpaceRole =
  | 'tight'
  | 'inline'
  | 'item'
  | 'group'
  | 'block'
  | 'section'
  | 'page'
  | 'hero';

export const SPACE_ROLE_GAP_CLASS: Readonly<Record<SpaceRole, string>> = {
  tight: 'gap-1',
  inline: 'gap-2',
  item: 'gap-3',
  group: 'gap-4',
  block: 'gap-5',
  section: 'gap-6',
  page: 'gap-8',
  hero: 'gap-10',
};

export type LayoutElement =
  | 'div'
  | 'section'
  | 'article'
  | 'aside'
  | 'header'
  | 'footer'
  | 'main'
  | 'nav'
  | 'form'
  | 'fieldset'
  | 'ul'
  | 'ol'
  | 'li'
  | 'dl'
  | 'span';

type LayoutAttributes = Omit<
  HTMLAttributes<HTMLElement>,
  'className' | 'style' | 'children'
>;

interface LayoutBaseProps extends LayoutAttributes {
  readonly as?: LayoutElement;
  readonly className?: string;
  readonly children?: ReactNode;
}

export type StackAlign = 'stretch' | 'start' | 'center' | 'end';

const STACK_ALIGN_CLASS: Readonly<Record<StackAlign, string>> = {
  stretch: '',
  start: ' items-start',
  center: ' items-center',
  end: ' items-end',
};

export interface StackProps extends LayoutBaseProps {
  readonly gap: SpaceRole;
  readonly align?: StackAlign;
}

function withPlacement(base: string, className: string | undefined): string {
  return className ? `${base} ${className}` : base;
}

export function Stack({
  as: Tag = 'div',
  gap,
  align = 'stretch',
  className,
  children,
  ...rest
}: StackProps): JSX.Element {
  return (
    <Tag
      {...rest}
      className={withPlacement(
        `flex flex-col ${SPACE_ROLE_GAP_CLASS[gap]}${STACK_ALIGN_CLASS[align]}`,
        className,
      )}
    >
      {children}
    </Tag>
  );
}

export type InlineAlign = 'center' | 'start' | 'end' | 'baseline' | 'stretch';
export type InlineJustify = 'start' | 'center' | 'end' | 'between';

const INLINE_ALIGN_CLASS: Readonly<Record<InlineAlign, string>> = {
  center: ' items-center',
  start: ' items-start',
  end: ' items-end',
  baseline: ' items-baseline',
  stretch: '',
};

const INLINE_JUSTIFY_CLASS: Readonly<Record<InlineJustify, string>> = {
  start: '',
  center: ' justify-center',
  end: ' justify-end',
  between: ' justify-between',
};

export interface InlineProps extends LayoutBaseProps {
  readonly gap?: SpaceRole;
  readonly align?: InlineAlign;
  readonly justify?: InlineJustify;
  readonly wrap?: boolean;
}

export function Inline({
  as: Tag = 'div',
  gap = 'inline',
  align = 'center',
  justify = 'start',
  wrap = false,
  className,
  children,
  ...rest
}: InlineProps): JSX.Element {
  return (
    <Tag
      {...rest}
      className={withPlacement(
        `flex ${SPACE_ROLE_GAP_CLASS[gap]}${INLINE_ALIGN_CLASS[align]}${INLINE_JUSTIFY_CLASS[justify]}${wrap ? ' flex-wrap' : ''}`,
        className,
      )}
    >
      {children}
    </Tag>
  );
}
