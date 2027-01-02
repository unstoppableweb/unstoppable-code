import {
  getProviderForModel,
  isTerminalBackedInterfaceMode,
  modelConfigForProviderSupportsFastMode,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';

const CORE_CHAT_MODEL_PROVIDERS = new Set<string>([
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
  'antigravity',
]);

export type ChatSettingsChange =
  | { kind: 'model'; model: string }
  | { kind: 'thinking' }
  | { kind: 'plan'; planMode: boolean }
  | { kind: 'fast' };

export type ChatSettingsGuard =
  | 'model_with_window'
  | 'unsupported_provider'
  | 'file_tab'
  | 'read_only'
  | 'pending_plan'
  | 'no_fast_mode'
  | 'visible_terminal';

export type ChatSettingsRoute =
  | { route: 'core' }
  | { route: 'window'; guard: ChatSettingsGuard };

export function chatSettingsRoute(
  change: ChatSettingsChange,
  tab: PersistedChatTab | undefined,
  windowOpen: boolean,
): ChatSettingsRoute {
  if (change.kind === 'model') {
    if (windowOpen) return { route: 'window', guard: 'model_with_window' };
    const provider = getProviderForModel(change.model);
    if (!provider || !CORE_CHAT_MODEL_PROVIDERS.has(provider))
      return { route: 'window', guard: 'unsupported_provider' };
  }
  if (!tab) return { route: 'core' };
  if (tab.kind === 'file') return { route: 'window', guard: 'file_tab' };
  if (tab.readOnly === true) return { route: 'window', guard: 'read_only' };
  if (
    change.kind === 'plan' &&
    !change.planMode &&
    (tab.pendingPlanExit !== undefined ||
      tab.pendingPlanExitRequestId !== undefined ||
      (Boolean(tab.trackedPlanId) && tab.trackedPlanReviewStatus === 'pending'))
  )
    return { route: 'window', guard: 'pending_plan' };
  const provider =
    tab.providerType ??
    (tab.model ? getProviderForModel(tab.model) : undefined);
  if (
    change.kind === 'fast' &&
    (!provider || !modelConfigForProviderSupportsFastMode(provider))
  )
    return { route: 'window', guard: 'no_fast_mode' };
  if (
    windowOpen &&
    isTerminalBackedInterfaceMode(tab.interfaceMode) &&
    provider === 'claude'
  )
    return { route: 'window', guard: 'visible_terminal' };
  return { route: 'core' };
}
