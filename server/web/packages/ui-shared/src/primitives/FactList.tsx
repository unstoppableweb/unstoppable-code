'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

export type FactListLabelWidth =
  | 'auto'
  | '3.5rem'
  | '5rem'
  | '6rem'
  | '6.5rem'
  | '7rem'
  | '9rem';
export type FactListSize = '2xs' | 'xs' | 's' | 'inherit';
export type FactListRowGap = '0.5' | '1' | '1.5' | '2' | '3';
export type FactListColumnGap = '2' | '3' | '4' | '6' | '10';
export type FactLabelTone = 'secondary' | 'tertiary' | 'inherit';

const LABEL_WIDTH_CLASS: Record<FactListLabelWidth, string> = {
  auto: 'grid-cols-[auto_minmax(0,1fr)]',
  '3.5rem': 'grid-cols-[3.5rem_minmax(0,1fr)]',
  '5rem': 'grid-cols-[5rem_minmax(0,1fr)]',
  '6rem': 'grid-cols-[6rem_minmax(0,1fr)]',
  '6.5rem': 'grid-cols-[6.5rem_minmax(0,1fr)]',
  '7rem': 'grid-cols-[7rem_minmax(0,1fr)]',
  '9rem': 'grid-cols-[9rem_minmax(0,1fr)]',
};

const SIZE_CLASS: Record<FactListSize, string> = {
  '2xs': ' text-2xs leading-snug',
  xs: ' text-xs',
  s: ' text-s',
  inherit: '',
};

const ROW_GAP_CLASS: Record<FactListRowGap, string> = {
  '0.5': ' gap-y-0.5',
  '1': ' gap-y-1',
  '1.5': ' gap-y-1.5',
  '2': ' gap-y-2',
  '3': ' gap-y-3',
};

const COLUMN_GAP_CLASS: Record<FactListColumnGap, string> = {
  '2': ' gap-x-2',
  '3': ' gap-x-3',
  '4': ' gap-x-4',
  '6': ' gap-x-6',
  '10': ' gap-x-10',
};

const LABEL_TONE_CLASS: Record<FactLabelTone, string> = {
  secondary: 'fg-secondary',
  tertiary: 'fg-tertiary',
  inherit: 'opacity-70',
};

export type FactListRowHeight = 'auto' | 'control';

const ROW_HEIGHT_CLASS: Record<FactListRowHeight, string> = {
  auto: '',
  control: ' auto-rows-[minmax(1.75rem,auto)] items-center',
};

export type FactListLayout = 'columns' | 'stacked' | 'spread' | 'inline';

export type FactListColumns = 1 | 2 | 4;

const STACKED_COLUMNS_CLASS: Record<FactListColumns, string> = {
  1: 'grid-cols-1',
  2: 'grid-cols-2',
  4: 'grid-cols-2 sm:grid-cols-4',
};

export type FactValueSize = 'default' | 'large';

export type FactValueTone = 'primary' | 'secondary' | 'destructive' | 'inherit';

const VALUE_TONE_CLASS: Record<FactValueTone, string> = {
  primary: 'fg-primary',
  secondary: 'fg-secondary',
  destructive: 'fg-destructive',
  inherit: 'opacity-90',
};

interface FactListContextValue {
  readonly labelTone: FactLabelTone;
  readonly labelMono: boolean;
  readonly valueTone: FactValueTone;
  readonly layout: FactListLayout;
  readonly valueSize: FactValueSize;
}

const FactListContext = createContext<FactListContextValue>({
  labelTone: 'tertiary',
  labelMono: false,
  valueTone: 'primary',
  layout: 'columns',
  valueSize: 'default',
});

export interface FactListProps {
  readonly layout?: FactListLayout;
  readonly columns?: FactListColumns;
  readonly valueSize?: FactValueSize;
  readonly labelWidth?: FactListLabelWidth;
  readonly size?: FactListSize;
  readonly rowGap?: FactListRowGap;
  readonly rowHeight?: FactListRowHeight;
  readonly columnGap?: FactListColumnGap;
  readonly labelTone?: FactLabelTone;
  readonly labelMono?: boolean;
  readonly valueTone?: FactValueTone;
  readonly divided?: boolean;
  readonly dataTestId?: string;
  readonly children?: ReactNode;
}

export function FactList({
  layout = 'columns',
  columns = 1,
  valueSize = 'default',
  labelWidth = 'auto',
  size = 'xs',
  rowGap = '1.5',
  rowHeight = 'auto',
  columnGap = '4',
  labelTone = 'tertiary',
  labelMono = false,
  valueTone = 'primary',
  divided = false,
  dataTestId,
  children,
}: FactListProps): JSX.Element {
  const layoutClass: Record<FactListLayout, string> = {
    columns: `grid ${LABEL_WIDTH_CLASS[labelWidth]}`,
    stacked: `grid ${STACKED_COLUMNS_CLASS[columns]}`,
    spread: 'flex flex-col',
    inline: 'flex flex-wrap',
  };
  const className = `${layoutClass[layout]}${COLUMN_GAP_CLASS[columnGap]}${ROW_GAP_CLASS[rowGap]}${ROW_HEIGHT_CLASS[rowHeight]}${SIZE_CLASS[size]}${divided ? ' border-t pt-1.5' : ''}`;
  return (
    <dl className={className} data-testid={dataTestId}>
      <FactListContext.Provider
        value={{ labelTone, labelMono, valueTone, layout, valueSize }}
      >
        {children}
      </FactListContext.Provider>
    </dl>
  );
}

export type FactValueFit =
  | 'wrap'
  | 'truncate'
  | 'break-all'
  | 'inline'
  | 'inline-spaced'
  | 'row';

const VALUE_FIT_CLASS: Record<FactValueFit, string> = {
  wrap: ' break-words',
  truncate: ' truncate',
  'break-all': ' break-all',
  inline: ' flex flex-wrap items-center gap-1 break-words',
  'inline-spaced': ' flex flex-wrap items-center gap-x-2 gap-y-1 break-words',
  row: ' flex items-center gap-1',
};

export interface FactProps {
  readonly label: ReactNode;
  readonly children?: ReactNode;
  readonly fit?: FactValueFit;
  readonly numeric?: boolean;
  readonly mono?: boolean;
  readonly title?: string;
  readonly valueTone?: FactValueTone;
  readonly swatch?: string;
  readonly detail?: ReactNode;
  readonly dataTestId?: string;
  readonly labelTestId?: string;
  readonly testId?: string;
}

const FACT_CLASS: Record<FactListLayout, string> = {
  columns: 'contents',
  stacked: 'flex min-w-0 flex-col gap-0.5',
  spread: 'flex items-center justify-between gap-6',
  inline: 'flex items-center gap-1.5',
};

const VALUE_SIZE_CLASS: Record<FactValueSize, string> = {
  default: '',
  large: ' text-lg font-semibold',
};

export function Fact({
  label,
  children,
  fit = 'wrap',
  numeric = false,
  mono = false,
  title,
  valueTone,
  swatch,
  detail,
  dataTestId,
  labelTestId,
  testId,
}: FactProps): JSX.Element {
  const list = useContext(FactListContext);
  const { labelTone, labelMono, layout, valueSize } = list;
  const tone = valueTone ?? list.valueTone;
  const stacked = layout === 'stacked';
  const spread = layout === 'spread';
  const inline = layout === 'inline';
  return (
    <div className={FACT_CLASS[layout]} data-testid={testId}>
      <dt
        className={`${LABEL_TONE_CLASS[labelTone]}${labelMono ? ' font-mono' : ''}${spread ? ' shrink-0' : ''}${inline ? ' inline-flex items-center gap-1.5' : ''}`}
        data-testid={labelTestId}
      >
        {inline && swatch !== undefined ? (
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-xs"
            style={{ backgroundColor: swatch }}
          />
        ) : null}
        {label}
      </dt>
      <dd
        className={`${inline ? '' : 'min-w-0 '}${VALUE_TONE_CLASS[tone]}${inline ? '' : VALUE_FIT_CLASS[fit]}${spread ? ' justify-end text-right' : ''}${stacked ? VALUE_SIZE_CLASS[valueSize] : ''}${numeric ? ' tabular-nums' : ''}${mono ? ' font-mono' : ''}`}
        title={title}
        data-testid={dataTestId}
      >
        {children}
      </dd>
      {inline && detail !== undefined ? (
        <dd className="tabular-nums fg-tertiary">{detail}</dd>
      ) : null}
    </div>
  );
}
