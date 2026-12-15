import { useSyncExternalStore } from 'react';
import { isOllamaSupportedOnPlatform } from '@canopy/desktop-shared/platform-capabilities';
import {
  getModelDisplayName,
  isOllamaModel,
  stripOllamaModelPrefix,
  type ChatModel,
  type OllamaConnectionTestResult,
} from '@canopy/desktop-shared/types';

type OllamaReading = OllamaConnectionTestResult | undefined;

const OLLAMA_AVAILABILITY_REFRESH_MS = 30_000;

let reading: OllamaReading;
const listeners = new Set<() => void>();
let stopWatching: (() => void) | undefined;

function publish(next: OllamaReading): void {
  reading = next;
  for (const listener of listeners) listener();
}

/**
 * One window-wide watch, started by the first composer on a local model and
 * stopped with the last: a member who never uses Ollama never reads it.
 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stopWatching) {
    let cancelled = false;
    let starting = false;
    let probing = false;
    let statusGeneration = 0;
    const refresh = (): void => {
      if (cancelled || starting || probing) return;
      probing = true;
      const generation = statusGeneration;
      void window.api
        .testOllamaConnection(undefined, {
          background: true,
          includeInstalledModels: true,
        })
        .then(
          (result) => {
            if (!cancelled && generation === statusGeneration) publish(result);
          },
          () => {
            if (!cancelled && generation === statusGeneration)
              publish(undefined);
          },
        )
        .finally(() => {
          probing = false;
          if (generation !== statusGeneration) refresh();
        });
    };
    const offStatus = window.api.onOllamaStatus((state) => {
      if (cancelled) return;
      statusGeneration++;
      starting = state.status === 'starting';
      if (starting || (reading !== undefined && reading.port !== state.port)) {
        publish(undefined);
      }
      refresh();
    });
    const initialGeneration = statusGeneration;
    void window.api
      .getOllamaState()
      .then(
        (state) => state.status === 'starting',
        () => false,
      )
      .then((initiallyStarting) => {
        if (cancelled || initialGeneration !== statusGeneration) return;
        starting = initiallyStarting;
        refresh();
      });
    const refreshVisible = (): void => {
      if (document.visibilityState !== 'hidden') refresh();
    };
    const timer = window.setInterval(
      refreshVisible,
      OLLAMA_AVAILABILITY_REFRESH_MS,
    );
    window.addEventListener('focus', refreshVisible);
    stopWatching = (): void => {
      cancelled = true;
      offStatus();
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
    };
  }
  return (): void => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopWatching?.();
      stopWatching = undefined;
      reading = undefined;
    }
  };
}

function getReading(): OllamaReading {
  return reading;
}

function noSubscription(): () => void {
  return () => {};
}

export type LocalModelAvailability =
  /** No completed answer yet, or the server is starting: no warning. */
  | 'unknown'
  | 'available'
  /** A completed read found no running server. */
  | 'unreachable'
  /** A running server that doesn't have this model. */
  | 'not-installed'
  /** Ollama is off in this build: waiting or starting it can't help. */
  | 'disabled';

/** Exported for scratch tests. */
export function classifyLocalModelAvailability(
  model: ChatModel,
  current: OllamaReading,
  ollamaSupported: boolean,
): LocalModelAvailability {
  if (!ollamaSupported) return 'disabled';
  if (current === undefined) return 'unknown';
  if (!current.ok) return 'unreachable';
  if (current.installedModelIds === undefined) return 'unknown';
  return current.installedModelIds.includes(model)
    ? 'available'
    : 'not-installed';
}

export interface LocalModelUnavailable {
  readonly availability: Exclude<
    LocalModelAvailability,
    'unknown' | 'available'
  >;
  /** Readable even when the catalog has no row for the stored ID. */
  readonly modelLabel: string;
  readonly reason: string;
  /** Whether Settings › Ollama can fix it. */
  readonly actionable: boolean;
}

function readableLocalModelLabel(model: ChatModel): string {
  const label = getModelDisplayName(model);
  return label === model ? stripOllamaModelPrefix(model) : label;
}

const REASONS: Record<LocalModelUnavailable['availability'], string> = {
  // The chat keeps its local model: nothing is sent anywhere else.
  unreachable:
    'Ollama isn’t reachable. Check its connection in settings. This chat stays on its local model.',
  'not-installed':
    'This model isn’t installed in Ollama. Download it to use it here. This chat stays on its local model.',
  disabled: 'Local models aren’t available in this app.',
};

/**
 * Whether the composer's local Ollama model can run right now (CAN-8293),
 * from Ollama's own reads, never from the registry snapshot alone. `null`
 * for a model that isn't local, and while availability is unknown or fine.
 * The warning clears as soon as a read finds the model, without reopening
 * the chat.
 */
export function useLocalModelUnavailable(
  model: ChatModel | undefined,
): LocalModelUnavailable | null {
  const local = model !== undefined && isOllamaModel(model);
  const ollamaSupported = isOllamaSupportedOnPlatform();
  const current = useSyncExternalStore(
    local && ollamaSupported ? subscribe : noSubscription,
    getReading,
    getReading,
  );
  if (!local) return null;
  const availability = classifyLocalModelAvailability(
    model,
    current,
    ollamaSupported,
  );
  if (availability === 'unknown' || availability === 'available') return null;
  return {
    availability,
    modelLabel: readableLocalModelLabel(model),
    reason: REASONS[availability],
    actionable: availability !== 'disabled',
  };
}
