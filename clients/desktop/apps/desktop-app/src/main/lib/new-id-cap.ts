import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

export const NEW_ID_MAX_LENGTH = 128;

function nestedField(value: unknown, field: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, field)
    : undefined;
}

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
      return field('targetTabId') === field('archiveEntryId')
        ? []
        : [['targetTabId', field('targetTabId')]];
    default:
      return [];
  }
}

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
