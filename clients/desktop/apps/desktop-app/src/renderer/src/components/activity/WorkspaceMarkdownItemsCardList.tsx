import { useState, type JSX } from 'react';
import type { WorkspaceNoteItem } from '@canopy/desktop-shared/types';
import {
  ActivityCardItem,
  ActivityCardNote,
  ConfirmDialog,
} from '@canopy/ui-shared/components';
import { ActivityCardRowMenu } from '@canopy/ui-app';
import { EditBigIcon, NoteIcon } from '@canopy/ui-shared/icons/AppIcons';
import { MentionIcon, TrashIcon } from './workspace-items-shared';

/**
 * Notes or Prompts inside the Activity card: one plain row per item. A row
 * opens the item; Mention in chat and Delete stay on a right-click menu, and
 * Delete asks first, as the panel row's inline confirmation does.
 */
export function WorkspaceMarkdownItemsCardList({
  items,
  kind,
  noun,
  testIdPrefix,
  openFailed,
  onView,
  onMention,
  onDelete,
}: {
  readonly items: readonly WorkspaceNoteItem[];
  readonly kind: 'note' | 'prompt';
  readonly noun: string;
  readonly testIdPrefix: string;
  readonly openFailed: boolean;
  readonly onView: (item: WorkspaceNoteItem) => void;
  /** Absent in read-only scopes, with `onDelete`: the row has no menu. */
  readonly onMention?: (item: WorkspaceNoteItem) => void;
  readonly onDelete?: (itemId: string) => Promise<void>;
}): JSX.Element {
  const visible = items;
  const [deleting, setDeleting] = useState<WorkspaceNoteItem | null>(null);
  const [busy, setBusy] = useState(false);
  const Icon = kind === 'note' ? NoteIcon : EditBigIcon;
  return (
    <>
      {openFailed ? (
        <ActivityCardNote tone="warning">
          Couldn&apos;t open the {noun}. Try again.
        </ActivityCardNote>
      ) : null}
      {items.length === 0 ? (
        <ActivityCardNote>No {noun}s yet</ActivityCardNote>
      ) : (
        <ul className="flex flex-col">
          {visible.map((item) => (
            <li key={item.id} data-testid={`${testIdPrefix}-item`}>
              <ActivityCardRowMenu
                items={[
                  ...(onMention === undefined
                    ? []
                    : [
                        {
                          key: 'mention',
                          label: 'Mention in chat',
                          icon: <MentionIcon />,
                          onSelect: (): void => onMention(item),
                        },
                      ]),
                  ...(onDelete === undefined
                    ? []
                    : [
                        {
                          key: 'delete',
                          label: `Delete ${kind}`,
                          icon: <TrashIcon size="sm" />,
                          tone: 'destructive' as const,
                          separatorBefore: true,
                          onSelect: (): void => setDeleting(item),
                        },
                      ]),
                ]}
              >
                <ActivityCardItem
                  icon={<Icon />}
                  label={item.title}
                  title={item.title}
                  onClick={(): void => onView(item)}
                />
              </ActivityCardRowMenu>
            </li>
          ))}
        </ul>
      )}
      {deleting === null || onDelete === undefined ? null : (
        <ConfirmDialog
          title={`Delete ${kind}?`}
          message={`“${deleting.title}” will be deleted.`}
          confirmLabel="Delete"
          busy={busy}
          busyLabel="Deleting…"
          destructive
          onConfirm={(): void => {
            setBusy(true);
            void onDelete(deleting.id).finally(() => {
              setBusy(false);
              setDeleting(null);
            });
          }}
          onCancel={(): void => setDeleting(null)}
        />
      )}
    </>
  );
}
