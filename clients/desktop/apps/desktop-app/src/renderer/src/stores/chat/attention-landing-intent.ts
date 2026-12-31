import type { AttentionLanding } from './attention-landing';

export interface WorktreeEntryIntent {
  readonly key: string;
  readonly attentionLanding: boolean;
  explicitTabId?: string;
  layoutChoiceTabId?: string;
  settled: boolean;
  landedTabId?: string;
}

let currentEntry: WorktreeEntryIntent | null = null;
let panelTarget: { readonly key: string; readonly chatId: string } | null =
  null;

const layoutChoices = new Map<string, string | undefined>();

export function trackLayoutChoice(key: string): void {
  layoutChoices.set(key, getWorktreeEntry(key)?.layoutChoiceTabId);
}

export function stopTrackingLayoutChoice(key: string): void {
  layoutChoices.delete(key);
}

export function recordLayoutChoice(key: string, tabId: string): void {
  setLayoutChoice(key, tabId);
}

function setLayoutChoice(key: string, tabId: string | undefined): void {
  if (layoutChoices.has(key)) layoutChoices.set(key, tabId);
  const entry = getWorktreeEntry(key);
  if (entry) entry.layoutChoiceTabId = tabId;
}

export function getLayoutChoice(key: string): string | undefined {
  return layoutChoices.has(key)
    ? layoutChoices.get(key)
    : getWorktreeEntry(key)?.layoutChoiceTabId;
}

export function forgetClosedLayoutChoice(
  key: string,
  closedTabIds: readonly string[],
): void {
  const choice = getLayoutChoice(key);
  if (choice !== undefined && closedTabIds.includes(choice))
    setLayoutChoice(key, undefined);
}

export function beginWorktreeEntry(
  key: string,
  attentionLanding: boolean,
): void {
  currentEntry = { key, attentionLanding, settled: false };
  panelTarget = null;
}

export function cancelWorktreeEntry(): void {
  currentEntry = null;
  panelTarget = null;
}

export function getWorktreeEntry(key: string): WorktreeEntryIntent | null {
  return currentEntry?.key === key ? currentEntry : null;
}

export function isCurrentWorktreeEntry(
  intent: WorktreeEntryIntent | null,
): intent is WorktreeEntryIntent {
  return intent !== null && currentEntry === intent && !intent.settled;
}

export function hasPendingAttentionLanding(key: string): boolean {
  const entry = getWorktreeEntry(key);
  return (
    entry !== null &&
    !entry.settled &&
    entry.attentionLanding &&
    entry.explicitTabId === undefined
  );
}

export function recordEntryTab(key: string, tabId: string): void {
  const entry = getWorktreeEntry(key);
  if (entry) {
    entry.explicitTabId = tabId;
    entry.landedTabId = undefined;
  }
  if (panelTarget?.key === key) panelTarget = null;
}

export function recordExplicitEntryTab(key: string, tabId: string): void {
  recordEntryTab(key, tabId);
  if (getWorktreeEntry(key)) recordLayoutChoice(key, tabId);
}

export function settleWorktreeEntry(
  entry: WorktreeEntryIntent,
  activeTabId: string,
  landing: AttentionLanding,
): void {
  entry.settled = true;
  if (entry.attentionLanding && entry.explicitTabId === undefined) {
    const shownTabId = landing.tabId ?? activeTabId;
    entry.landedTabId = shownTabId;
    if (landing.attended) {
      panelTarget = { key: entry.key, chatId: shownTabId };
    }
  }
}

export function preservesLandedAttention(key: string, chatId: string): boolean {
  return getWorktreeEntry(key)?.landedTabId === chatId;
}

export function takeAttentionLandingPanelTarget(
  key: string,
  chatId: string,
): boolean {
  if (panelTarget?.key !== key || panelTarget.chatId !== chatId) return false;
  panelTarget = null;
  return true;
}

export function hasAttentionLandingPanelTarget(key: string): boolean {
  return panelTarget?.key === key;
}
