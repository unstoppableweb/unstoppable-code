import { useEffect } from 'react';
import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { ModelFallbackNoticeFacts } from '@canopy/app-state';
import {
  getModelDisplayName,
  isOllamaModel,
  type CanopyApi,
  type ModelPreferenceFallback,
} from '@canopy/desktop-shared/types';
import type { ModelReplacedNoticeProps } from '@canopy/ui-shared/components';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';
import { subscribeRendererModelFacts } from './modelPolicyRuntime';
import { readRemoteControlContext } from './remoteControlStore';

interface ModelFallbacksState {
  readonly fallbacks: readonly ModelPreferenceFallback[] | null;
}

const useModelFallbacksStore = create<ModelFallbacksState>(() => ({
  fallbacks: null,
}));

let following = false;
let latestRead = 0;

function readFallbacks(): Promise<void> {
  const read = ++latestRead;
  const api: Partial<Pick<CanopyApi, 'loadPreferences'>> = window.api;
  if (!api.loadPreferences) return Promise.resolve();
  return api
    .loadPreferences()
    .then((preferences) => {
      if (read !== latestRead) return;
      useModelFallbacksStore.setState({
        fallbacks:
          preferences.__preferencesUnconfirmed === true
            ? null
            : (preferences.__modelFallbacks ?? null),
      });
    })
    .catch((cause: unknown) => {
      reportClientAppError(cause);
      if (read === latestRead)
        useModelFallbacksStore.setState({ fallbacks: null });
    });
}

let readQueued = false;

function followReads(): void {
  if (readQueued) return;
  readQueued = true;
  queueMicrotask(() => {
    readQueued = false;
    void readFallbacks();
  });
}

function followModelFallbacks(): void {
  if (following) return;
  following = true;
  const api: Partial<
    Pick<CanopyApi, 'onPreferencesSynced' | 'onPreferencesChanged'>
  > = window.api;
  api.onPreferencesSynced?.(followReads);
  api.onPreferencesChanged?.(followReads);
  subscribePreferencesUpdated(followReads);
  subscribeRendererModelFacts(followReads);
  followReads();
}

export function refreshModelFallbacks(): Promise<void> {
  return readFallbacks();
}

export function useModelFallbacks(): readonly ModelPreferenceFallback[] | null {
  useEffect(followModelFallbacks, []);
  return useModelFallbacksStore((state) => state.fallbacks);
}

export function modelReplacedNoticeFacts(
  facts: ModelFallbackNoticeFacts,
): Pick<
  ModelReplacedNoticeProps,
  | 'storedModelLabel'
  | 'inUseModelLabel'
  | 'status'
  | 'localModel'
  | 'computerLabel'
> {
  return {
    storedModelLabel: getModelDisplayName(facts.storedModel),
    inUseModelLabel:
      facts.inUseModel === null ? null : getModelDisplayName(facts.inUseModel),
    status: facts.status,
    localModel: isOllamaModel(facts.storedModel),
    ...(readRemoteControlContext().mode === 'local'
      ? {}
      : { computerLabel: 'the connected computer' }),
  };
}
