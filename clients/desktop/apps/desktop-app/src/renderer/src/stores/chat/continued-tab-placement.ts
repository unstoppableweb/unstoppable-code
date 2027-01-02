import { preserveRendererOnlyTabFields } from './canonical-changes';
import type { ChatTab } from './types';

export function placeContinuedTab(
  tabs: readonly ChatTab[],
  sourceTabId: string,
  continued: ChatTab,
): ChatTab[] {
  const fromMain = tabs.find((tab) => tab.id === continued.id);
  const next = tabs.filter((tab) => tab.id !== continued.id);
  const insertAt = next.findIndex((tab) => tab.id === sourceTabId) + 1;
  next.splice(
    insertAt > 0 ? insertAt : next.length,
    0,
    fromMain === undefined
      ? continued
      : preserveRendererOnlyTabFields(continued, fromMain),
  );
  return next;
}
