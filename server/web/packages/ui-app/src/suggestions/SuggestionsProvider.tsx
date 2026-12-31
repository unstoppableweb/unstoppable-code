'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  useCapabilities,
  useOptionalCanopyClient,
  useSuggestionsStoreApi,
  type ClientStore,
  type SuggestionsStoreState,
} from '@canopy/app-state';
import type { SuggestionId } from '@canopy/protocol/suggestions';
import type { SuggestionCardProps } from '@canopy/ui-shared/components';

export type SuggestionsClaimApi = ClientStore<SuggestionsStoreState>;

const ClaimContext = createContext<SuggestionsClaimApi | null>(null);

export interface SuggestionCornerModel {
  readonly suggestionId: SuggestionId;
  readonly itemKey?: string;
  readonly presentable: boolean;
  readonly retainWhenHidden?: boolean;
  readonly card: Omit<SuggestionCardProps, 'permanentDismiss'>;
  readonly permanentDismiss?: {
    readonly label?: string;
    readonly testId?: string;
    readonly onDismissed?: () => void;
  };
  readonly onShown?: () => void;
}

export interface SuggestionCornerRegistry {
  readonly set: (token: string, model: SuggestionCornerModel | null) => void;
  readonly get: (token: string) => SuggestionCornerModel | undefined;
  readonly subscribe: (listener: () => void) => () => void;
  readonly mountCorner: () => () => void;
  readonly cornerMounted: () => boolean;
}

function createCornerRegistry(): SuggestionCornerRegistry {
  const models = new Map<string, SuggestionCornerModel>();
  const listeners = new Set<() => void>();
  let corners = 0;
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  return {
    set: (token, model): void => {
      if (model === null) {
        if (!models.delete(token)) return;
      } else {
        models.set(token, model);
      }
      notify();
    },
    get: (token) => models.get(token),
    subscribe: (listener) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    mountCorner: () => {
      corners += 1;
      notify();
      return (): void => {
        corners -= 1;
        notify();
      };
    },
    cornerMounted: () => corners > 0,
  };
}

const CornerContext = createContext<SuggestionCornerRegistry | null>(null);

export function SuggestionsProvider({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  const store = useSuggestionsStoreApi();
  const supported = useCapabilities().suggestions === true;
  useEffect(() => {
    if (supported) store.getState().load();
  }, [store, supported]);
  const [registry] = useState(createCornerRegistry);
  const api = supported ? store : null;
  const value = useMemo(() => registry, [registry]);
  return (
    <ClaimContext.Provider value={api}>
      <CornerContext.Provider value={value}>{children}</CornerContext.Provider>
    </ClaimContext.Provider>
  );
}

export function useSuggestionsClaimApi(
  targetId?: string,
): SuggestionsClaimApi | null {
  const api = useContext(ClaimContext);
  const client = useOptionalCanopyClient();
  if (targetId !== undefined) {
    const capabilities =
      client?.capabilitiesFor?.(targetId) ?? client?.capabilities;
    if (capabilities?.suggestions !== true) return null;
  }
  return api;
}

export function useSuggestionCornerRegistry(): SuggestionCornerRegistry | null {
  return useContext(CornerContext);
}
