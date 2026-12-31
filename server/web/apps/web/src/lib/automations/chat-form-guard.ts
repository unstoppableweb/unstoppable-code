import {
  sharedChatDocumentHasWorkflowForm,
  type SharedAutomationDocument,
} from '@canopy/protocol/automations';
import { isSharedAutomationsChatFormGuardEnabled } from '@/lib/feature-flags/shared-automations-chat-form-guard';

export const CHAT_FORM_AUTOMATION_RETIRED_CODE = 'CHAT_FORM_AUTOMATION_RETIRED';

export const CHAT_FORM_AUTOMATION_RETIRED_MESSAGE =
  "Couldn't share this workflow from this version of the app. Update the app, then share it again.";

export const CHAT_FORM_AUTOMATION_RETIRED_TOOL_MESSAGE =
  "Couldn't save this schedule as a chat action. Send it as a workflow: a worktree_pipeline action with a global target and the workflow inline.";

export async function isRetiredChatFormAutomation(
  document: SharedAutomationDocument,
): Promise<boolean> {
  if (!sharedChatDocumentHasWorkflowForm(document)) return false;
  return isSharedAutomationsChatFormGuardEnabled();
}
