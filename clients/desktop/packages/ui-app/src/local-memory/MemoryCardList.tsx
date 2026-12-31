'use client';

import { Fragment, type JSX } from 'react';
import type { LocalMemoryScope } from '@canopy/app-core/local-memory';
import {
  ActivityCardGroup,
  ActivityCardItem,
  ActivityCardState,
} from '@canopy/ui-shared/components';
import { ChatIcon, FileIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { ActivityCardRowMenu } from '../code/activity/ActivityCardRowMenu';
import { groupByDay, memoryRowId, type MemoryEntry } from './memory-model';
import { rowMenuItems } from './memory-panel-parts';

function memoryCardState(
  entry: MemoryEntry,
  scope: LocalMemoryScope['scope'],
): string {
  if (entry.file.kind === 'index') return 'Index';
  if (scope === 'user') return 'You';
  if (scope === 'bot') return 'Bot';
  return 'Project';
}

export function MemoryCardList({
  entries,
  now,
  scopeOf,
  onOpen,
  onEdit,
  onCopy,
  onDelete,
}: {
  readonly entries: readonly MemoryEntry[];
  readonly now: Date;
  readonly scopeOf: (entry: MemoryEntry) => LocalMemoryScope['scope'];
  readonly onOpen: (entry: MemoryEntry) => void;
  readonly onEdit: (entry: MemoryEntry) => void;
  readonly onCopy: (entry: MemoryEntry) => void;
  readonly onDelete: (entry: MemoryEntry) => void;
}): JSX.Element {
  const visible = entries;
  return (
    <div data-testid="memory-items">
      {groupByDay(visible, now).map(({ group, entries: rows }) => (
        <Fragment key={group}>
          <ActivityCardGroup>{group}</ActivityCardGroup>
          <ul aria-label={group}>
            {rows.map((entry) => {
              const scope = scopeOf(entry);
              const Icon = entry.file.source ? ChatIcon : FileIcon;
              return (
                <li
                  key={entry.id}
                  data-testid="memory-row"
                  data-memory-id={memoryRowId(entry.file.fileKey)}
                  data-kind={entry.file.kind}
                  data-scope={scope}
                >
                  <ActivityCardRowMenu
                    testId="memory-row-menu-menu"
                    items={rowMenuItems({
                      onEdit: () => onEdit(entry),
                      onCopy: () => onCopy(entry),
                      ...(entry.file.kind === 'index'
                        ? {}
                        : { onDelete: (): void => onDelete(entry) }),
                    })}
                  >
                    <ActivityCardItem
                      icon={<Icon />}
                      label={
                        <span className={REPLAY_MASK_CLASS}>{entry.title}</span>
                      }
                      onClick={(): void => onOpen(entry)}
                      testId="memory-row-open"
                    >
                      <ActivityCardState>
                        {memoryCardState(entry, scope)}
                      </ActivityCardState>
                    </ActivityCardItem>
                  </ActivityCardRowMenu>
                </li>
              );
            })}
          </ul>
        </Fragment>
      ))}
    </div>
  );
}
