import type { ChatCommand } from '../../types';

export type RemoteChatSettingsCaller =
  | 'paired'
  | 'one_window'
  | 'hosted'
  | 'channel';

export const REMOTE_CHAT_SETTINGS_FIELDS: Readonly<
  Record<RemoteChatSettingsCaller, readonly string[]>
> = {
  paired: [
    'agentArtifactCarryByTurn',
    'aiCreditsRouting',
    'attentionDismissedAt',
    'autoArchive',
    'billingExplicitlyChosen',
    'codexFastModeEnabled',
    'customTitle',
    'deferredToolsAllowed',
    'fileDiffContext',
    'filePath',
    'fileViewMode',
    'globalInstructionsSnapshot',
    'hasOutstandingProposal',
    'interfaceMode',
    'latestRevisionNumber',
    'model',
    'modelConfig',
    'modelExplicitlyChosen',
    'modelSelectionMode',
    'pendingPlanExit',
    'pendingPlanExitRequestId',
    'pendingSystemInstructions',
    'pinned',
    'planMode',
    'pluginSelections',
    'proposalMode',
    'providerType',
    'scheduledSendDraft',
    'sdkSessionId',
    'selectedRepoId',
    'sharedRun',
    'subscriptionBillingOverride',
    'thinkingLevel',
    'title',
    'trackedPlanId',
    'trackedPlanReviewStatus',
    'trackedPlanSource',
    'unread',
  ],
  one_window: [
    'hasOutstandingProposal',
    'modelConfig',
    'modelSelectionMode',
    'pendingPlanExit',
    'pendingPlanExitRequestId',
    'planMode',
    'pluginSelections',
    'proposalMode',
    'trackedPlanReviewStatus',
  ],
  hosted: ['modelConfig', 'modelSelectionMode', 'planMode', 'pluginSelections'],
  channel: ['autoArchive'],
};

const ONE_WINDOW_PLAN_ANSWER_FIELDS: ReadonlySet<string> = new Set([
  'hasOutstandingProposal',
  'pendingPlanExit',
  'pendingPlanExitRequestId',
  'planMode',
  'proposalMode',
  'trackedPlanReviewStatus',
]);

const MODEL_COMMAND_CALLERS: ReadonlySet<RemoteChatSettingsCaller> = new Set([
  'paired',
  'hosted',
]);

const REORDER_FIELDS: ReadonlySet<string> = new Set(['type', 'tabIds']);

export function remoteChatSettingsFieldsAllowed(
  caller: RemoteChatSettingsCaller,
  command: ChatCommand,
): boolean {
  if (command.type === 'chat.set_model')
    return MODEL_COMMAND_CALLERS.has(caller);
  if (command.type === 'chat.set_scheduled_send_draft')
    return caller === 'paired';
  if (command.type === 'chat.reorder_tabs')
    return (
      caller === 'paired' &&
      Object.keys(command).every((field) => REORDER_FIELDS.has(field))
    );
  if (command.type !== 'chat.patch_tab_settings') return false;
  const fields = Object.keys(command.patch);
  const allowed = new Set(REMOTE_CHAT_SETTINGS_FIELDS[caller]);
  if (fields.length === 0 || !fields.every((field) => allowed.has(field)))
    return false;
  return (
    caller !== 'one_window' ||
    command.expectedPendingPlanExitRequestId !== undefined ||
    !fields.some((field) => ONE_WINDOW_PLAN_ANSWER_FIELDS.has(field))
  );
}
