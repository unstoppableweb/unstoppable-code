import type { BotSignInNotice } from '@canopy/app-core';
import {
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { requestBrowserPanel } from '@/lib/browserPanelActivation';
import { useBrowserStore } from '@/stores/browserStore';

export function openBotSignIn(notice: BotSignInNotice): void {
  const projectId = projectIdForBotId(notice.botId);
  const opened = useBrowserStore
    .getState()
    .openBrowser(projectId, BOT_PRIMARY_SCOPE_ID, { url: notice.origin });
  if (opened === null) return;
  void requestBrowserPanel(
    projectId,
    BOT_PRIMARY_SCOPE_ID,
    opened.browserId,
    undefined,
    { focus: true },
  ).catch(reportClientAppError);
}
