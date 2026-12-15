import type {
  AppAdvisorWindowCommand,
  AppAdvisorWindowOpenRequest,
} from '@canopy/desktop-shared/types';

/**
 * Selection intents are mutually exclusive: a newer one replaces any held
 * selection of every kind, not just its own type.
 */
export const APP_ADVISOR_SELECTION_COMMAND_TYPES: ReadonlySet<
  AppAdvisorWindowCommand['type']
> = new Set<AppAdvisorWindowCommand['type']>([
  'select_bot',
  'select_chat',
  'select_entry',
  'open_archived_container',
  'open_archived_overview',
]);

/** One open request's sender for the Bot window's own commands. */
export interface AppAdvisorWindowSelection {
  /**
   * Sends a command unless it is a selection that a newer selecting request
   * replaced, or that belongs to an open a newer open or a close replaced.
   */
  readonly send: (command: AppAdvisorWindowCommand) => void;
}

/** Whether an open request selects what the Bot window shows. */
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

/**
 * The latest open request's selection wins in the Bot window (CAN-8917). An
 * open resolves the Bot, chat or Task it names before it sends the selection,
 * which can take seconds for a custom Bot's first open. A person who clicks
 * another Bot meanwhile makes a newer request, so the older one's selection
 * must not land after it. Requests are ordered when they arrive, and the
 * check runs at the actual send, after every await; the held-command queue
 * already replaces a held selection with a newer one.
 *
 * Two rules:
 * - Every selecting request (open or ensure) drops an older one's stale
 *   selection.
 * - An open passes `stillWanted`, the same check that skips its placement:
 *   once a newer open of any kind or a close replaced it, it sends no
 *   selection either (CAN-9542). A newer plain open (Cmd+L) selects nothing,
 *   so without this the older open's custom Bot would land in the panel the
 *   newer open placed. An ensure, such as an automation's focused
 *   Orchestrator send, never shows the window and passes no `stillWanted`:
 *   it never replaces an open's placement and is never replaced by one.
 *
 * Other commands (archive, quick prompt, new Task without a Bot, Settings)
 * are actions the person asked for, not what shows, so they still go out.
 */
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
