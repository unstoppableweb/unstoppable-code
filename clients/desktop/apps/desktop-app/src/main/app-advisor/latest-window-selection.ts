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
  /** Sends a command unless it is a selection a newer request replaced. */
  readonly send: (command: AppAdvisorWindowCommand) => void;
  /**
   * A newer open selects something, so it places and shows the window. An
   * ensure never places the window, so it never supersedes an open's
   * placement and is never superseded itself.
   */
  readonly superseded: () => boolean;
}

/**
 * `open` places and shows the window; `ensure` only creates it and sends
 * what the request selects.
 */
export type AppAdvisorWindowSelectionKind = 'open' | 'ensure';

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
 * Two orders: every selecting request (open or ensure) drops an older one's
 * stale selection, but only a newer open skips an older open's placement.
 * An ensure, such as an automation's focused Orchestrator send, never shows
 * the window, so letting it cancel a pending open's placement would leave
 * the clicked Bot unshown.
 */
export function createLatestWindowSelection(
  sendCommand: (command: AppAdvisorWindowCommand) => void,
): (
  request: AppAdvisorWindowOpenRequest | undefined,
  kind: AppAdvisorWindowSelectionKind,
) => AppAdvisorWindowSelection {
  let latestSelection = 0;
  let latestOpen = 0;
  return (request, kind) => {
    if (!selectsInWindow(request)) {
      return { send: sendCommand, superseded: () => false };
    }
    latestSelection += 1;
    const selection = latestSelection;
    const staleSelection = (): boolean => selection !== latestSelection;
    if (kind === 'open') latestOpen += 1;
    const open = kind === 'open' ? latestOpen : undefined;
    const superseded = (): boolean => open !== undefined && open !== latestOpen;
    return {
      send: (command): void => {
        if (
          staleSelection() &&
          APP_ADVISOR_SELECTION_COMMAND_TYPES.has(command.type)
        ) {
          return;
        }
        sendCommand(command);
      },
      superseded,
    };
  };
}
