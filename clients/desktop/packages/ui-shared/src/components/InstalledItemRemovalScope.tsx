'use client';

import type { JSX } from 'react';
import type { InstalledItemRemovalScopeRow } from '../lib/installed-entry-batch';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { DataTable } from '../primitives/DataTable';

export function InstalledItemRemovalScope({
  itemName,
  rows,
  testId,
}: {
  readonly itemName: string;
  readonly rows: readonly InstalledItemRemovalScopeRow[];
  readonly testId: string;
}): JSX.Element {
  return (
    <span className="flex flex-col gap-3 text-left">
      <span>{`This removes ${itemName} from all of these:`}</span>
      <DataTable
        testId={testId}
        caption={`Copies of ${itemName} that Uninstall removes`}
        layout="fixed"
        rows={rows}
        rowKey={(row) => row.id}
        columns={[
          {
            key: 'plugin',
            header: 'Plugin',
            rowHeader: true,
            overflow: 'wrap',
            render: (row) =>
              row.publisher ? (
                <>
                  {`${row.name} (`}
                  <span className={REPLAY_BLOCK_CLASS}>{row.publisher}</span>)
                </>
              ) : (
                row.name
              ),
          },
          {
            key: 'harness',
            header: 'Harness',
            overflow: 'wrap',
            render: (row) => row.harness ?? '',
          },
          {
            key: 'marketplace',
            header: 'Marketplace',
            overflow: 'wrap',
            render: (row) => row.source ?? '',
          },
        ]}
      />
    </span>
  );
}
