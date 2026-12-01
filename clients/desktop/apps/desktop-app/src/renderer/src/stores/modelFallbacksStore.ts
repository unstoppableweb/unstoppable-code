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

/**
 * The window's copy of the saved model choices main replaces (CAN-8111),
 * the `__modelFallbacks` every `preferences:load` reply carries, for the
 * warnings in Settings, Models, the composer and the Orchestrator settings.
 * Main computes the list on read and pushes nothing, so the store reads it
 * again on each preference broadcast and save, and whenever the model facts
 * change (a registry, gateway catalog or Ollama update): a source answering
 * turns "Checking…" into the answer. Only the latest read applies. A host
 * that does not send the field, or a failed read, lists nothing: a warning
 * only shows what main said.
 */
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

/**
 * One read for a burst of signals: a save in main arrives as both the
 * preferences broadcast and the window's own updated event.
 */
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
  // A window whose API predates an event (or a partial stand-in) still reads
  // the list once and on the events it has.
  const api: Partial<
    Pick<CanopyApi, 'onPreferencesSynced' | 'onPreferencesChanged'>
  > = window.api;
  api.onPreferencesSynced?.(followReads);
  api.onPreferencesChanged?.(followReads);
  subscribePreferencesUpdated(followReads);
  subscribeRendererModelFacts(followReads);
  followReads();
}

/** Reads the list again, after a save that may have changed it. */
export function refreshModelFallbacks(): Promise<void> {
  return readFallbacks();
}

/** The replaced saved model choices; re-renders when the list changes. */
export function useModelFallbacks(): readonly ModelPreferenceFallback[] | null {
  useEffect(followModelFallbacks, []);
  return useModelFallbacksStore((state) => state.fallbacks);
}

/** A replaced choice as `ModelReplacedNotice` names it on this desktop. */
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
    // A window showing a paired computer reads that computer's list.
    ...(readRemoteControlContext().mode === 'local'
      ? {}
      : { computerLabel: 'the connected computer' }),
  };
}
