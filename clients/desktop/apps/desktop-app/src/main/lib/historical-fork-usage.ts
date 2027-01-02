import type { PersistedChatTab } from '@canopy/desktop-shared/types';

export function clearTruncatedForkUsage(
  usage: PersistedChatTab['usage'],
): void {
  if (!usage) return;
  delete usage.cursorReportedUsage;
  if (usage.reportedTurnUsage !== undefined) usage.reportedTurnUsage = null;
  if (usage.opencodeReportedUsage) {
    delete usage.opencodeReportedUsage;
    usage.contextTokens = 0;
    usage.contextWindow = 0;
  }
}
