import { preserveRendererOnlyTabFields } from './canonical-changes';
import type { ChatTab } from './types';

/**
 * The chat list with a continued chat placed right after its source. Main
 * may have sent the same chat before the continue's answer arrived: a Bot's
 * Primary handoff names the destination the Primary (`role: 'primary'`)
 * inside the fork. The list then keeps one tab for that ID, main's copy with
 * this window's renderer-only fields, as main's later update would merge
 * them, so the Bot page keeps it as the Primary (CAN-8692).
 */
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
