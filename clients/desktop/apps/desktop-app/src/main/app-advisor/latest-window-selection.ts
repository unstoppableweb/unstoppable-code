import type {
  AppAdvisorWindowCommand,
  AppAdvisorWindowOpenRequest,
} from '@canopy/desktop-shared/types';

export const APP_ADVISOR_SELECTION_COMMAND_TYPES: ReadonlySet<
  AppAdvisorWindowCommand['type']
> = new Set<AppAdvisorWindowCommand['type']>([
  'select_bot',
  'select_chat',
  'select_entry',
  'open_archived_container',
  'open_archived_overview',
]);

export interface AppAdvisorWindowSelection {
  readonly send: (command: AppAdvisorWindowCommand) => void;
}

function selectsInWindow(request?: AppAdvisorWindowOpenRequest): boolean {
  if (request === undefined) return false;
  return (
    (request.botId !== undefined && request.openSettings !== true) ||
    request.chatId !== undefined ||
    request.workEntryId !== undefined ||
    request.archivedContainer !== undefined ||
    request.archivedOverview !== undefined
  );
}

export function createLatestWindowSelection(
  sendCommand: (command: AppAdvisorWindowCommand) => void,
): (
  request: AppAdvisorWindowOpenRequest | undefined,
  stillWanted?: () => boolean,
) => AppAdvisorWindowSelection {
  let latestSelection = 0;
  return (request, stillWanted) => {
    let selection: number | undefined;
    if (selectsInWindow(request)) {
      latestSelection += 1;
      selection = latestSelection;
    }
    const stale = (): boolean =>
      (selection !== undefined && selection !== latestSelection) ||
      (stillWanted !== undefined && !stillWanted());
    return {
      send: (command): void => {
        if (stale() && APP_ADVISOR_SELECTION_COMMAND_TYPES.has(command.type)) {
          return;
        }
        sendCommand(command);
      },
    };
  };
}
