/**
 * The server's guard against new chat-form shared automations (CAN-6455).
 * While `canopy-web-shared-automations-chat-form-guard` is on, a write that
 * stores a chat document a desktop that shares workflows would share as a
 * workflow instead is refused: the shares API and the library tools through
 * `createSharedAutomation` and `updateSharedAutomation`, and the curated
 * admin create and update. A chat document without a workflow form (one with
 * a capability package, packaged prompt dependencies, a file reference, a
 * branch suggestion or a shared Agent) is still accepted, so turning the
 * guard on leaves it shareable. The rule is the protocol's
 * `sharedChatDocumentHasWorkflowForm`, which the desktop converter's golden
 * pins to the converter.
 *
 * Only writes that store new content are checked: an update that keeps the
 * stored document passes, as do the conversion job's writes and every read,
 * which don't come through these paths.
 */
import {
  sharedChatDocumentHasWorkflowForm,
  type SharedAutomationDocument,
} from '@canopy/protocol/automations';
import { isSharedAutomationsChatFormGuardEnabled } from '@/lib/feature-flags/shared-automations-chat-form-guard';

export const CHAT_FORM_AUTOMATION_RETIRED_CODE = 'CHAT_FORM_AUTOMATION_RETIRED';

/**
 * Shown by the desktop that shared it, the library tools and the curated
 * admin. An older desktop is the only one that still builds this form, so
 * updating it is the fix.
 */
export const CHAT_FORM_AUTOMATION_RETIRED_MESSAGE =
  "Couldn't share this automation from this version of the app. Update the app, then share it again.";

/**
 * The library tools' version: the agent calling them can't update an app,
 * but it can send the workflow form instead.
 */
export const CHAT_FORM_AUTOMATION_RETIRED_TOOL_MESSAGE =
  "Couldn't save this automation as a chat action. Send it as a workflow: a worktree_pipeline action with a global target and the workflow inline.";

/** Whether the guard refuses storing `document`. */
export async function isRetiredChatFormAutomation(
  document: SharedAutomationDocument,
): Promise<boolean> {
  // The rule first: it is pure, so a workflow or an allowed chat document
  // never waits on a flag evaluation.
  if (!sharedChatDocumentHasWorkflowForm(document)) return false;
  return isSharedAutomationsChatFormGuardEnabled();
}
