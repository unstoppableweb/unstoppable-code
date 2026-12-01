'use client';

import { useSyncExternalStore } from 'react';
import type {
  CloudPipelineRunsState,
  CloudPipelineRunsStore,
} from '@canopy/app-state/cloud-pipeline-runs';

const NOT_LOADED: CloudPipelineRunsState = {
  runs: [],
  nextCursor: null,
  loaded: false,
  loading: false,
  loadingMore: false,
  error: null,
};

const noSubscription = (): (() => void) => (): void => {};

/** The cloud runs list's state; nothing loaded until the store exists. */
export function useCloudRunsState(
  store: CloudPipelineRunsStore | null,
): CloudPipelineRunsState {
  return useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    () => store?.getState() ?? NOT_LOADED,
    () => NOT_LOADED,
  );
}
