import type { CanopyCapabilities } from '@canopy/app-core';
import type { PanelKind } from '@canopy/protocol/panels';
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

/**
 * Panel kinds a chat scope can't serve, read from its capabilities
 * (CAN-6175 D4). A local scope reports every one of these, so its grid
 * offers all of them. A task on another computer also hides every kind its
 * support table keeps off (CAN-7769), whatever its capabilities say.
 */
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
    // A paired task's plans open read-only, as a document only (CAN-7777).
    if (
      !isPairedComputerTask(projectId) ||
      capabilities.activitySectionIds?.includes('plans') !== true
    )
      unavailable.push('plan');
    unavailable.push('plan-diagram');
  }
  if (capabilities.chatVisuals !== true) unavailable.push('chat-visuals');
  // A scope whose delegates run on this computer serves them from its
  // delegation service once it reads their pages; one whose delegates run
  // elsewhere serves them only from what its chats hold (CAN-7133).
  const servesSubagents =
    capabilities.subagentPanels === true ||
    (capabilities.delegationTranscriptReads === true &&
      capabilities.localExecution === true);
  if (!servesSubagents) unavailable.push('subagents', 'subagent-chat');
  if (capabilities.ledger !== true) unavailable.push('ledger');
  if (capabilities.costInsights !== true) unavailable.push('cost');
  // A host serving only a chat's summary row has no breakdown (CAN-6941).
  if (
    capabilities.costInsights !== true ||
    capabilities.sessionBreakdown !== true
  ) {
    unavailable.push('session-breakdown');
  }
  // A scope that serves no activity section has no Activity tab to offer.
  if (capabilities.activitySectionIds?.length === 0) {
    unavailable.push('activity-section');
  }
  return unavailable;
}

/**
 * Sections a scope serves only when its allowlist names them: they read what
 * only a cloud project has, so an unset allowlist (every section the
 * workspace type shows) never includes them (CAN-6568).
 */
export const OPT_IN_ACTIVITY_SECTION_IDS: ReadonlySet<string> = new Set([
  'workspace-files',
]);

/**
 * Whether a chat scope serves one activity section, as its own card or in
 * the Activity stack: its allowlist names it (CAN-6430), and Cost only where
 * the scope has cost insights (CAN-6431). Every other section of a cloud
 * scope would read this computer with the cloud task's ids.
 */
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

/**
 * What an empty Activity card says for a scope that serves only some
 * sections (a task on another computer, a cloud chat), naming them, so it
 * doesn't read as nothing having happened there (CAN-8862). `undefined` for
 * a scope that serves them all.
 */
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

/** A layout's scope's capabilities, outside React. */
function layoutScopeCapabilities(worktreeKey: string): CanopyCapabilities {
  const { projectId } = splitWorktreeKey(worktreeKey);
  return (
    ipcCanopyClient.capabilitiesFor?.(projectId) ?? ipcCanopyClient.capabilities
  );
}

/** Whether a layout's scope serves an activity section, outside React. */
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

/**
 * Whether the scope's project has what an opt-in section reads: Workspace
 * files only where the web core serves them for the project (CAN-6568).
 */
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

/** The kinds a layout's scope can't serve, outside React. */
function panelKindsUnavailableInLayout(
  worktreeKey: string,
): ReadonlySet<PanelKind> {
  const capabilities = layoutScopeCapabilities(worktreeKey);
  const { projectId } = splitWorktreeKey(worktreeKey);
  // Keyed by capabilities and by whether the task is on another computer:
  // the same set can serve both.
  const cache = isPairedComputerTask(projectId)
    ? unavailableForPairedByCapabilities
    : unavailableByCapabilities;
  let kinds = cache.get(capabilities);
  if (kinds === undefined) {
    kinds = new Set(panelKindsUnavailableFor(capabilities, projectId));
    cache.set(capabilities, kinds);
  }
  // A cloud scope's Cost (CAN-6180) and Subagents panels (CAN-7133) wait on
  // the web core manifest. Until a read lands, their saved tabs are kept
  // rather than dropped for good; the Subagents hosts read nothing meanwhile.
  if (
    MANIFEST_PENDING_KINDS.some((kind) => kinds.has(kind)) &&
    !webCoreServedOperationsKnown() &&
    webCoreLocalId(splitWorktreeKey(worktreeKey).projectId) !== null
  )
    return PENDING_KINDS.get(kinds) ?? manifestPending(kinds);
  return kinds;
}

/** The kinds a cloud scope serves only once its web core manifest says so. */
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

/** Whether a layout's scope can serve `kind`, outside React. */
export function layoutScopeServesPanelKind(
  worktreeKey: string,
  kind: PanelKind,
): boolean {
  return !panelKindsUnavailableInLayout(worktreeKey).has(kind);
}

let installed = false;

/**
 * Makes the panel layout store refuse, in each layout, the kinds its scope
 * can't serve. Idempotent.
 */
export function ensureScopePanelRules(): void {
  if (installed) return;
  installed = true;
  setPanelLayoutScopeExcludedKinds(panelKindsUnavailableInLayout);
}

/**
 * Closes panels a restored or default layout holds that its scope can't
 * serve, such as a terminal from the saved cowork default. A local scope
 * has none, so its layout is left as it is.
 */
export function removeScopeUnavailablePanels(worktreeKey: string): void {
  if (panelKindsUnavailableInLayout(worktreeKey).size === 0) return;
  usePanelLayoutStore.getState().removeExcludedKindTabs(worktreeKey);
}
