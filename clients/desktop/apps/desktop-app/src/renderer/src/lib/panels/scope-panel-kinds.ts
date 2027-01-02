import type { CanopyCapabilities } from '@canopy/app-core';
import type { PanelKind } from '@canopy/protocol/panels';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import {
  setPanelLayoutScopeExcludedKinds,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { splitWorktreeKey } from '@/stores/chat/utils';
import { cloudWorkspaceFilesUnavailable } from '@/cloud-chats/cloud-workspace-file-list';
import { webCoreLocalId } from '@/lib/chat-authority';
import { webCoreServedOperationsKnown } from '@/lib/web-core-served-operations';
import {
  isPairedComputerTask,
  PAIRED_COMPUTER_HIDDEN_PANEL_KINDS,
} from './paired-computer-support';

export function panelKindsUnavailableFor(
  capabilities: CanopyCapabilities,
  projectId?: string,
): PanelKind[] {
  const unavailable: PanelKind[] = isPairedComputerTask(projectId)
    ? [...PAIRED_COMPUTER_HIDDEN_PANEL_KINDS]
    : [];
  if (capabilities.terminalPty !== true) unavailable.push('terminal');
  if (capabilities.fileSystemAccess === 'none') {
    unavailable.push('file-explorer', 'file-diff');
  }
  if (capabilities.inAppBrowserPanel !== true) unavailable.push('browser');
  if (capabilities.automations !== true) unavailable.push('automations');
  if (capabilities.chatWorkflows?.planMode !== true) {
    if (
      !isPairedComputerTask(projectId) ||
      capabilities.activitySectionIds?.includes('plans') !== true
    )
      unavailable.push('plan');
    unavailable.push('plan-diagram');
  }
  if (capabilities.chatVisuals !== true) unavailable.push('chat-visuals');
  const servesSubagents =
    capabilities.subagentPanels === true ||
    (capabilities.delegationTranscriptReads === true &&
      capabilities.localExecution === true);
  if (!servesSubagents) unavailable.push('subagents', 'subagent-chat');
  if (capabilities.ledger !== true) unavailable.push('ledger');
  if (capabilities.costInsights !== true) unavailable.push('cost');
  if (
    capabilities.costInsights !== true ||
    capabilities.sessionBreakdown !== true
  ) {
    unavailable.push('session-breakdown');
  }
  if (capabilities.activitySectionIds?.length === 0) {
    unavailable.push('activity-section');
  }
  if (projectId === undefined || !isBotProjectId(projectId)) {
    unavailable.push('bot-work');
  }
  return unavailable;
}

export const OPT_IN_ACTIVITY_SECTION_IDS: ReadonlySet<string> = new Set([
  'workspace-files',
]);

export function scopeServesActivitySection(
  capabilities: CanopyCapabilities,
  sectionId: string,
): boolean {
  if (sectionId === 'cost' && capabilities.costInsights !== true) return false;
  if (OPT_IN_ACTIVITY_SECTION_IDS.has(sectionId))
    return capabilities.activitySectionIds?.includes(sectionId) === true;
  return (
    capabilities.activitySectionIds === undefined ||
    capabilities.activitySectionIds.includes(sectionId)
  );
}

export function partialScopeActivityCardEmptyTitle(
  capabilities: CanopyCapabilities,
  sections: readonly { readonly id: string; readonly title: string }[],
): string | undefined {
  if (capabilities.activitySectionIds === undefined) return undefined;
  const served = sections
    .filter((section) => scopeServesActivitySection(capabilities, section.id))
    .map((section) => section.title);
  const last = served.pop();
  if (last === undefined) return undefined;
  const named = served.length === 0 ? last : `${served.join(', ')} or ${last}`;
  return `Nothing yet in ${named}. Other activity for this task doesn't show here.`;
}

function layoutScopeCapabilities(worktreeKey: string): CanopyCapabilities {
  const { projectId } = splitWorktreeKey(worktreeKey);
  return (
    ipcCanopyClient.capabilitiesFor?.(projectId) ?? ipcCanopyClient.capabilities
  );
}

export function layoutScopeServesActivitySection(
  worktreeKey: string,
  sectionId: string,
): boolean {
  return (
    scopeServesActivitySection(
      layoutScopeCapabilities(worktreeKey),
      sectionId,
    ) &&
    projectServesActivitySection(
      splitWorktreeKey(worktreeKey).projectId,
      sectionId,
    )
  );
}

export function projectServesActivitySection(
  projectId: string,
  sectionId: string,
): boolean {
  return !(
    sectionId === 'workspace-files' && cloudWorkspaceFilesUnavailable(projectId)
  );
}

const unavailableByCapabilities = new WeakMap<
  CanopyCapabilities,
  ReadonlySet<PanelKind>
>();
const unavailableForPairedByCapabilities = new WeakMap<
  CanopyCapabilities,
  ReadonlySet<PanelKind>
>();
const unavailableForBotsByCapabilities = new WeakMap<
  CanopyCapabilities,
  ReadonlySet<PanelKind>
>();

function panelKindsUnavailableInLayout(
  worktreeKey: string,
): ReadonlySet<PanelKind> {
  const capabilities = layoutScopeCapabilities(worktreeKey);
  const { projectId } = splitWorktreeKey(worktreeKey);
  const cache = isPairedComputerTask(projectId)
    ? unavailableForPairedByCapabilities
    : isBotProjectId(projectId)
      ? unavailableForBotsByCapabilities
      : unavailableByCapabilities;
  let kinds = cache.get(capabilities);
  if (kinds === undefined) {
    kinds = new Set(panelKindsUnavailableFor(capabilities, projectId));
    cache.set(capabilities, kinds);
  }
  if (
    MANIFEST_PENDING_KINDS.some((kind) => kinds.has(kind)) &&
    !webCoreServedOperationsKnown() &&
    webCoreLocalId(splitWorktreeKey(worktreeKey).projectId) !== null
  )
    return PENDING_KINDS.get(kinds) ?? manifestPending(kinds);
  return kinds;
}

const MANIFEST_PENDING_KINDS: readonly PanelKind[] = [
  'cost',
  'session-breakdown',
  'subagents',
  'subagent-chat',
];

const PENDING_KINDS = new WeakMap<
  ReadonlySet<PanelKind>,
  ReadonlySet<PanelKind>
>();

function manifestPending(
  kinds: ReadonlySet<PanelKind>,
): ReadonlySet<PanelKind> {
  const pending = new Set(kinds);
  for (const kind of MANIFEST_PENDING_KINDS) pending.delete(kind);
  PENDING_KINDS.set(kinds, pending);
  return pending;
}

export function layoutScopeServesPanelKind(
  worktreeKey: string,
  kind: PanelKind,
): boolean {
  return !panelKindsUnavailableInLayout(worktreeKey).has(kind);
}

let installed = false;

export function ensureScopePanelRules(): void {
  if (installed) return;
  installed = true;
  setPanelLayoutScopeExcludedKinds(panelKindsUnavailableInLayout);
}

export function removeScopeUnavailablePanels(worktreeKey: string): void {
  if (panelKindsUnavailableInLayout(worktreeKey).size === 0) return;
  usePanelLayoutStore.getState().removeExcludedKindTabs(worktreeKey);
}
