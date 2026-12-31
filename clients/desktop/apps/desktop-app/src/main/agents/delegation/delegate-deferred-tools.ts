import type {
  ChatInterfaceMode,
  ChatTabPluginSelections,
  DeferredToolsReloadScopeKey,
} from '@canopy/desktop-shared/types';
import type {
  DeferredToolsExecutorRuntime,
  DeferredToolsReloadSink,
} from '../../deferred-tools/executor';

export interface DelegateCapabilityDiscoveryGateOptions {
  readonly rootDeferredToolsAllowed: () => boolean | undefined;
  readonly grantDiscovery: () => boolean;
}

export interface DelegateDeferredToolsSourceOptions extends DelegateCapabilityDiscoveryGateOptions {
  readonly scope: DeferredToolsReloadScopeKey;
  readonly providerType: 'claude' | 'codex';
  readonly interfaceMode?: ChatInterfaceMode;
  readonly pluginSelections: () => ChatTabPluginSelections;
  readonly reload: DeferredToolsReloadSink;
}

export interface DelegateDeferredToolsSource {
  allowed(): boolean;
  runtime(): DeferredToolsExecutorRuntime;
}

export function delegateCapabilityDiscoveryAllowed(
  options: DelegateCapabilityDiscoveryGateOptions,
): boolean {
  return (
    options.rootDeferredToolsAllowed() === true && options.grantDiscovery()
  );
}
