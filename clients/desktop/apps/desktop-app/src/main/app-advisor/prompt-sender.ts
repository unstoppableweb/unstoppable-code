import type {
  AppAdvisorWindowCommand,
  AppAdvisorWindowOpenRequest,
} from '@canopy/desktop-shared/types';
import type { WorkspaceContextService } from '../lib/workspace-context-service';

type Accounts = Pick<
  WorkspaceContextService,
  'identityGeneration' | 'guestGeneration'
>;

const isGuestWhoSignedIn = (
  promptOwner: number | undefined,
  accounts: Accounts,
): boolean =>
  promptOwner !== undefined && promptOwner === accounts.guestGeneration();

export function isPromptSenderGone(
  request: AppAdvisorWindowOpenRequest | undefined,
  accounts: Accounts,
): boolean {
  const promptOwner = request?.promptOwner;
  return (
    promptOwner !== undefined &&
    promptOwner !== accounts.identityGeneration() &&
    !isGuestWhoSignedIn(promptOwner, accounts)
  );
}

export function commandForSender(
  command: AppAdvisorWindowCommand,
  accounts: Accounts,
): AppAdvisorWindowCommand | null {
  if (
    command.type !== 'send_bot_first_prompt' &&
    command.type !== 'send_quick_prompt'
  )
    return command;
  const { promptOwner } = command;
  const current = accounts.identityGeneration();
  if (promptOwner === undefined || promptOwner === current) return command;
  return isGuestWhoSignedIn(promptOwner, accounts)
    ? { ...command, signedInAs: current }
    : null;
}
