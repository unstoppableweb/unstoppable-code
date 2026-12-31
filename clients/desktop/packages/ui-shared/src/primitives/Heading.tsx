import type { HTMLAttributes, JSX, Ref } from 'react';

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type HeadingVariant =
  | 'page'
  | 'section'
  | 'title'
  | 'label'
  | 'display'
  | 'sidebar';

export type HeadingTone = 'destructive' | 'warning' | 'success' | 'muted';

const VARIANT_CLASS: Readonly<Record<HeadingVariant, string>> = {
  page: 'text-xl font-medium',
  section: 'text-m font-medium',
  title: 'text-s font-medium',
  label: 'text-xs font-medium',
  display: 'text-2xl font-semibold sm:text-3xl',
  sidebar: 'text-s font-normal',
};

const VARIANT_INK_CLASS: Readonly<Record<HeadingVariant, string>> = {
  page: 'fg-primary',
  section: 'fg-primary',
  title: 'fg-primary',
  label: 'fg-secondary',
  display: 'fg-primary',
  sidebar: 'fg-quaternary',
};

const TONE_CLASS: Readonly<Record<HeadingTone, string>> = {
  destructive: 'fg-destructive',
  warning: 'fg-warning',
  success: 'fg-success-strong',
  muted: 'fg-tertiary',
};

const WRAP_CLASS: Readonly<Record<HeadingVariant, string>> = {
  page: 'text-balance break-words',
  section: 'text-pretty',
  title: 'text-pretty',
  label: 'text-pretty',
  display: 'text-balance',
  sidebar: '',
};

export interface HeadingProps extends Omit<
  HTMLAttributes<HTMLHeadingElement>,
  'className' | 'style'
> {
  readonly level: HeadingLevel;
  readonly variant: HeadingVariant;
  readonly tone?: HeadingTone;
  readonly truncate?: boolean;
  readonly ref?: Ref<HTMLHeadingElement>;
  readonly className?: string;
}

export function Heading({
  level,
  variant,
  tone,
  truncate = false,
  ref,
  className,
  children,
  ...props
}: HeadingProps): JSX.Element {
  const Element = `h${level}` as const;
  const classes = [
    VARIANT_CLASS[variant],
    tone ? TONE_CLASS[tone] : VARIANT_INK_CLASS[variant],
    truncate ? 'truncate' : WRAP_CLASS[variant],
    props.tabIndex === undefined ? undefined : 'outline-none',
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <Element {...props} ref={ref} className={classes}>
      {children}
    </Element>
  );
}
