import type { AppAdvisorWindowOpenRequest } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import { readPersonSendPrimaryChatId } from '../bots/bot-chat-scope';
import { createWorkEntry, listWorkEntries } from '../lib/cowork-work-entries';
import { logMainProcessError } from '../lib/main-process-logging';
import { validateId } from '../lib/validation';
import { sidebarItemGroupsService } from '../services/sidebar-item-groups-service';

/** Where a quick prompt's new chat opens, as the Orchestrator window reads it. */
export interface QuickPromptTarget {
  /** A Work Entry, or the Orchestrator's Primary scope (`home`). */
  readonly entryId: string;
  /** Whether a failed send removes the Work Entry this prompt created. */
  readonly removeEntryOnFailure: boolean;
  /** Whether the new chat takes over the created entry's blank starter. */
  readonly replaceActiveEmpty: boolean;
}

/**
 * Chooses where a quick prompt (⌘⇧L, a pipeline debug run) opens its chat:
 *
 * - A targeted Work Entry receives the new chat as-is: it is neither retitled
 *   nor removed when the send fails.
 * - CAN-9023: with the Bots experiment on and the Orchestrator's Primary
 *   named, a new chat tab beside the Primary (owner decision 2026-12-04:
 *   "Open them as tabs in the Primary chat"). It never takes over a tab the
 *   person has, the Primary included, and no Task is created.
 * - Otherwise a Work Entry is created for the prompt, as before Bots.
 *
 * The Orchestrator window then creates the tab, through the same scope check
 * as + and Cmd/Ctrl+T, and sends.
 */
export async function resolveQuickPromptTarget(
  request: Pick<
    AppAdvisorWindowOpenRequest,
    | 'quickPromptChatId'
    | 'quickPromptWorkEntryId'
    | 'quickPromptTitle'
    | 'quickPromptSidebarGroupName'
  >,
  chatId: string,
): Promise<QuickPromptTarget> {
  if (request.quickPromptWorkEntryId) {
    validateId(request.quickPromptWorkEntryId, 'quickPromptWorkEntryId');
    const entries = await listWorkEntries(APP_ADVISOR_PROJECT_ID);
    if (!entries.some((entry) => entry.id === request.quickPromptWorkEntryId))
      throw new Error(
        `Unknown App Advisor work entry ${request.quickPromptWorkEntryId}.`,
      );
    return {
      entryId: request.quickPromptWorkEntryId,
      removeEntryOnFailure: false,
      replaceActiveEmpty: false,
    };
  }
  if ((await readPersonSendPrimaryChatId(APP_ADVISOR_BOT_ID)) !== null)
    return {
      entryId: BOT_PRIMARY_SCOPE_ID,
      removeEntryOnFailure: false,
      replaceActiveEmpty: false,
    };
  const created = await createWorkEntry(APP_ADVISOR_PROJECT_ID, {
    id: chatId,
    createdAt: new Date().toISOString(),
    ...(request.quickPromptTitle?.trim()
      ? { title: request.quickPromptTitle.trim() }
      : {}),
  });
  const sidebarGroupName = request.quickPromptSidebarGroupName;
  if (sidebarGroupName?.trim()) {
    try {
      await sidebarItemGroupsService.assignItemToNamedGroup({
        scope: { appAdvisor: true },
        itemId: created.entry.id,
        name: sidebarGroupName,
      });
    } catch {
      // Group names are user text; keep this best-effort log content-free.
      logMainProcessError('App Advisor sidebar group assignment failed', {
        operation: 'assign-sidebar-group',
      });
    }
  }
  return {
    entryId: created.entry.id,
    removeEntryOnFailure: !created.reusedExistingEmpty,
    replaceActiveEmpty: !created.reusedExistingEmpty,
  };
}
