import { classifyError } from '@canopy/protocol/app-errors/classification';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';

/**
 * Another computer's edit that would run with this computer's trust is
 * refused, with fixed copy that survives stable conversion (CAN-8585).
 */
export function remoteEditRefused(): Error {
  return classifyError(
    new Error("This message can't be edited from another computer."),
    'input.remote_edit_refused',
  );
}

/**
 * The two automation dispatch fields that grant authority (CAN-8585). A
 * shared connection listed with no tools still counts: refusing fails closed.
 */
export function carriesAutomationGrant(
  dispatch: ChatSendMessageRequest['automationDispatch'],
): boolean {
  return (
    dispatch !== undefined &&
    (Object.keys(dispatch.sharedConnectionWrites ?? {}).length > 0 ||
      dispatch.artifactRepublishAutomationId !== undefined)
  );
}
