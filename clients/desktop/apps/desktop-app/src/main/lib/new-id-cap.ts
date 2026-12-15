import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

/**
 * CAN-9256: the longest id a new chat or work entry may have, the cap new
 * workspace ids already have. A chat's id names its transcript files and a
 * work entry's names its chat storage folder, and both must stay under the
 * file system's 255-byte name limit with their suffixes. Ids already stored
 * keep working at any length.
 */
export const NEW_ID_MAX_LENGTH = 128;

function nestedField(value: unknown, field: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, field)
    : undefined;
}

/** The ids, by field, of the chats a chat command or action would create. */
function newChatIds(
  command: unknown,
): readonly (readonly [field: string, value: unknown])[] {
  const field = (name: string): unknown => nestedField(command, name);
  switch (field('type')) {
    case 'chat.create_tab':
    case 'chat.create_file_tab':
      return [['tabId', field('tabId')]];
    case 'chat.fork_tab':
      return [
        ['targetTabId', field('targetTabId')],
        [
          'destinationCreate.tabId',
          nestedField(field('destinationCreate'), 'tabId'),
        ],
        ['destinationTab.id', nestedField(field('destinationTab'), 'id')],
      ];
    case 'chat.close_tab':
    case 'chat.close_tabs':
      return [
        ['replacementTabId', field('replacementTabId')],
        ['replacementTab.tabId', nestedField(field('replacementTab'), 'tabId')],
      ];
    case 'chat.import_session':
      return [['targetChatId', field('targetChatId')]];
    case 'chat.restore_archive':
      // Restored under its own id, an archive keeps the id it was stored with.
      return field('targetTabId') === field('archiveEntryId')
        ? []
        : [['targetTabId', field('targetTabId')]];
    default:
      return [];
  }
}

/**
 * Refuses a chat command or action that would create a chat whose id is
 * longer than {@link NEW_ID_MAX_LENGTH} bytes, before anything runs. Bytes,
 * not characters: a file name's limit is in bytes, and an id sent straight
 * to the dispatcher may hold multi-byte characters. The refusal names the
 * field and the length, never the id.
 */
export function assertNewChatIdsWithinCap(command: unknown): void {
  for (const [field, value] of newChatIds(command)) {
    if (typeof value !== 'string') continue;
    const length = Buffer.byteLength(value, 'utf8');
    if (length > NEW_ID_MAX_LENGTH)
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: `A new chat's ID can be at most ${String(NEW_ID_MAX_LENGTH)} bytes.`,
        details: {
          reason: 'id-too-long',
          field,
          max: NEW_ID_MAX_LENGTH,
          length,
        },
        retry: { kind: 'never' },
      });
  }
}
