import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { IPC_ADDRESS_CONTAINERS } from '@canopy/protocol/authority-qualified-id';
import {
  isRemoteBridgeSender,
  listGoneRemoteBridgeIds,
} from '../remote-control/host/bridge-window';
import {
  PairedChatRefusedError,
  pairedTaskOpen,
} from '../remote-control/host/paired-chat-access';

const OWN_ANSWER_CHANNELS: ReadonlyMap<string, string> = new Map([
  [
    IPC_CHANNELS.chatSetStateScopes,
    'Declares many tasks at once; updates are filtered as they are sent.',
  ],
  [
    IPC_CHANNELS.chatSetInterest,
    'Declares many chats at once; updates are filtered as they are sent.',
  ],
  [IPC_CHANNELS.chatSendMessage, 'Hands the draft back with its reason.'],
  [IPC_CHANNELS.chatReadToolOutput, 'Answers as for an archived chat.'],
  [IPC_CHANNELS.chatReadVisual, 'Says the visual is unavailable.'],
  [IPC_CHANNELS.activityReadTaskOutput, 'Answers not_found.'],
  [IPC_CHANNELS.activityReadChatWorkflowRun, 'Answers null.'],
  [IPC_CHANNELS.activityReadChatWorkflowAgentTranscript, 'Answers no lines.'],
  [IPC_CHANNELS.managedDelegationMessage, 'Answers invalid_request.'],
  [IPC_CHANNELS.managedDelegationTree, 'Answers its own error.'],
  [IPC_CHANNELS.managedDelegationTranscriptPage, 'Answers not_found.'],
  [IPC_CHANNELS.managedDelegationTranscript, 'Answers its own error.'],
  [IPC_CHANNELS.managedDelegationLifetimeStatus, 'Answers invalid_request.'],
  [
    IPC_CHANNELS.managedDelegationExtendLifetimeLimit,
    'Answers invalid_request.',
  ],
  [IPC_CHANNELS.managedDelegationWorktreeSummary, 'Answers its own error.'],
  [IPC_CHANNELS.observabilityLoadHistory, 'Answers no entries.'],
  [IPC_CHANNELS.approvalRespond, 'Answers false.'],
  [IPC_CHANNELS.approvalDismiss, 'Answers false.'],
]);

const TASK_FIELDS = [
  'worktreeId',
  'worktreeIds',
  'scopeId',
  'sourceWorktreeId',
  'destinationWorktreeId',
  'originWorktreeId',
  'baseWorktreeId',
  'existingWorktreeId',
  'joinWorktreeId',
] as const;

const isClosedTask = (value: unknown): boolean =>
  typeof value === 'string' && !pairedTaskOpen({ worktreeId: value });

export function argumentsNameClosedTask(args: readonly unknown[]): boolean {
  if (args.some(isClosedTask)) return true;
  const waiting: unknown[] = [...args];
  const seen = new Set<unknown>();
  while (waiting.length > 0) {
    const value = waiting.pop();
    if (typeof value !== 'object' || value === null || seen.has(value))
      continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) waiting.push(item);
      continue;
    }
    for (const field of TASK_FIELDS) {
      const named: unknown = Reflect.get(value, field);
      if (Array.isArray(named) ? named.some(isClosedTask) : isClosedTask(named))
        return true;
    }
    for (const container of IPC_ADDRESS_CONTAINERS)
      waiting.push(Reflect.get(value, container));
  }
  return false;
}

export function refusePairedWorkflowScopes(
  channel: string,
  sender: { readonly id: number },
  args: readonly unknown[],
): void {
  if (
    argumentsNameClosedTask(args) &&
    !OWN_ANSWER_CHANNELS.has(channel) &&
    (isRemoteBridgeSender(sender) ||
      listGoneRemoteBridgeIds().includes(sender.id))
  )
    throw new PairedChatRefusedError();
}
