import type { Descendant } from 'slate';
import { TRY_IT_HARNESSES, type TryItHarness } from '@canopy/protocol/try-it';
import type {
  AgentProviderType,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import { mergeTryItCapabilitySelections } from '@canopy/protocol/try-it/staging';
export { tryItStagedMessage } from '@canopy/protocol/try-it/staging';
import { appendDraftText } from '@canopy/ui-rich/editor/append-draft-text';

export interface TryItStageCandidateTab {
  id: string;
  kind?: string;
  readOnly?: boolean;
  pendingInitialCreation?: boolean;
}

export type TryItStageChoice =
  | { kind: 'existing'; tabId: string }
  | { kind: 'new-tab' }
  | { kind: 'standalone' };

function isEditableCandidate(tab: TryItStageCandidateTab | undefined): boolean {
  return (
    tab !== undefined &&
    tab.kind !== 'file' &&
    tab.readOnly !== true &&
    tab.pendingInitialCreation !== true
  );
}

export function chooseTryItStageTarget<Tab extends TryItStageCandidateTab>(
  input: {
    worktreeSelected: boolean;
    tabs: readonly Tab[];
    activeTabId: string | undefined;
    lastActiveEditableChatId: string | undefined;
  },
  isCompatible: (tab: Tab) => boolean,
): TryItStageChoice {
  if (!input.worktreeSelected) return { kind: 'standalone' };
  const byId = (id: string | undefined): Tab | undefined =>
    id === undefined ? undefined : input.tabs.find((tab) => tab.id === id);
  const active = byId(input.activeTabId);
  const candidate = isEditableCandidate(active)
    ? active
    : active === undefined || active.kind === 'file'
      ? byId(input.lastActiveEditableChatId)
      : undefined;
  if (candidate && isEditableCandidate(candidate) && isCompatible(candidate))
    return { kind: 'existing', tabId: candidate.id };
  return { kind: 'new-tab' };
}

function harnessForProvider(provider: AgentProviderType): TryItHarness | null {
  if (provider === 'copilot' || provider === 'opencode') return 'cursor';
  return TRY_IT_HARNESSES.find((harness) => harness === provider) ?? null;
}

export function tryItProviderSupported(
  provider: AgentProviderType | undefined,
  support: Record<TryItHarness, boolean> | undefined,
): boolean {
  if (!support) return true;
  if (provider === undefined) return false;
  const harness = harnessForProvider(provider);
  return harness !== null && support[harness];
}

export function appendTryItStarter(
  draft: readonly Descendant[] | undefined,
  prompt: string,
): Descendant[] {
  return appendDraftText(draft, prompt);
}

export function mergeTryItSelections(
  existing: ChatTabPluginSelections | undefined,
  incoming: ChatTabPluginSelections,
): ChatTabPluginSelections {
  return mergeTryItCapabilitySelections(
    existing ?? { collectionIds: [], skillRefs: [], pluginRefs: [] },
    incoming,
  );
}
