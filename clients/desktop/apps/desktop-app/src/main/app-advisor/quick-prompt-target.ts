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

export interface QuickPromptTarget {
  readonly entryId: string;
  readonly removeEntryOnFailure: boolean;
  readonly replaceActiveEmpty: boolean;
}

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
