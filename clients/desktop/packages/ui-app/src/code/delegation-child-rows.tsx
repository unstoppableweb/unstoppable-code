import type { JSX } from 'react';
import type { DelegationPage, PortableChildRow } from '@canopy/app-core';
import { Notice } from '@canopy/ui-shared/components';

export interface DelegationChildRowEntry {
  readonly key: string;
  readonly row: PortableChildRow;
}

export interface DelegationChildRowDisplay {
  readonly finalText?: string;
}

export function repeatsCardResult(
  text: string,
  display: DelegationChildRowDisplay | undefined,
): boolean {
  return (
    display?.finalText !== undefined && text.trim() === display.finalText.trim()
  );
}

export function delegationChildRows(
  pages: readonly DelegationPage[],
): readonly DelegationChildRowEntry[] {
  const rows = new Map<string, PortableChildRow>();
  for (const page of pages) {
    for (const row of page.rows) rows.set(row.id, row);
  }
  return [...rows.values()].map((row) => ({ key: row.id, row }));
}

export function DelegationChildRowNotice({
  partial = false,
}: {
  readonly partial?: boolean;
}): JSX.Element {
  return (
    <Notice intent="neutral" surface="none">
      {partial && <span>Partial: </span>}
      Part of this step isn't shown here.
    </Notice>
  );
}
