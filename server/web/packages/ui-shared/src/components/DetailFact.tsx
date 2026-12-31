import type { JSX, ReactNode } from 'react';
import { Fact, FactList } from '../primitives/FactList';

export const DETAIL_FACT_GRID_CLASS =
  'grid min-h-7 grid-cols-[9rem_minmax(0,1fr)] items-center gap-x-4';

export const DETAIL_FACT_VALUE_OFFSET_CLASS = 'pl-[10rem]';

export function DetailFactList({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return (
    <FactList
      labelWidth="9rem"
      size="s"
      rowGap="1"
      rowHeight="control"
      labelTone="secondary"
    >
      {children}
    </FactList>
  );
}

export function DetailFact({
  label,
  children,
  testId,
}: {
  label: string;
  children?: ReactNode;
  testId?: string;
}): JSX.Element {
  return (
    <Fact label={label} fit="inline-spaced" testId={testId}>
      {children}
    </Fact>
  );
}
