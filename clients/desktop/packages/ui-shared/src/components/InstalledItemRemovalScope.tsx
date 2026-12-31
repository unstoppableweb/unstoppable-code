'use client';

import type { JSX } from 'react';
import type { InstalledItemRemovalScopeRow } from '../lib/installed-entry-batch';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { DataTable } from '../primitives/DataTable';

/**
 * What one Uninstall removes, for its confirmation: the item and each linked
 * copy with its harness and marketplace (CAN-9832). The detail page's
 * confirmation and the Customize row's, on the desktop and in the Portal,
 * render this one list (CAN-9864) from `batchRemovalPlan`'s `rows`, whose
 * copies are exactly the request's `companions`. Callers show it only for
 * more than one row.
 */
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
