import {
  getChatHarnessOptions,
  inferLegacyExecutionHarness,
  isTerminalBackedInterfaceMode,
  getExecutionHarnessForModel,
  resolveRuntimeModel,
  type ModelHarness,
  type PersistedChatTab,
} from '../types';
import { isOpenCodeModel } from '@canopy/execution-engine/lib/opencode-models';

type SelectionTab = Pick<
  PersistedChatTab,
  | 'model'
  | 'providerType'
  | 'executionHarness'
  | 'executionHarnessExplicitlyChosen'
>;

export function resolveChatModelChangeKeptHarness(
  tab: SelectionTab | undefined,
  model: string,
  requested?: ModelHarness,
): ModelHarness | undefined {
  return (
    requested ??
    (tab?.executionHarness === 'opencode' || tab?.providerType === 'opencode'
      ? 'opencode'
      : tab?.model === model && tab.executionHarnessExplicitlyChosen === true
        ? tab.executionHarness
        : undefined)
  );
}

export function resolveChatModelChangeHarness(
  tab: SelectionTab | undefined,
  model: string,
  requested?: ModelHarness,
): ModelHarness | undefined {
  return (
    resolveChatModelChangeKeptHarness(tab, model, requested) ??
    getExecutionHarnessForModel(model)
  );
}

export function supportsChatHarnessChoice(
  model: string,
  harness: ModelHarness,
): boolean {
  return (
    getChatHarnessOptions(model).includes(harness) ||
    getExecutionHarnessForModel(model) === harness
  );
}

export function isNativeOpenCodeSelection(model: string | undefined): boolean {
  return Boolean(model && isOpenCodeModel(resolveRuntimeModel(model) ?? model));
}

export function hasChatContinuationSession(
  tab: Pick<
    PersistedChatTab,
    | 'sdkSessionId'
    | 'interfaceMode'
    | 'executionHarness'
    | 'providerType'
    | 'model'
  >,
): boolean {
  return (
    Boolean(tab.sdkSessionId) &&
    !(
      isTerminalBackedInterfaceMode(tab.interfaceMode) &&
      (tab.executionHarness ??
        inferLegacyExecutionHarness({ ...tab, hasStarted: true })) === 'claude'
    )
  );
}
