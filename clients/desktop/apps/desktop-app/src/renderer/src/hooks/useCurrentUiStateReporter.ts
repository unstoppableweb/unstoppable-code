import { useEffect, useRef } from 'react';
import type { AppAdvisorJson } from '@canopy/desktop-shared/types';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';

export function useCurrentUiStateReporter(
  key: string | null,
  value: AppAdvisorJson | null,
): void {
  const lastSerializedRef = useRef<string | null>(null);
  const writtenRef = useRef<{ key: string; value: AppAdvisorJson } | null>(
    null,
  );

  useEffect(() => {
    if (key === null) return;
    const serialized = value === null ? null : JSON.stringify(value);
    if (serialized === lastSerializedRef.current) {
      return;
    }
    lastSerializedRef.current = serialized;
    const store = useCurrentUiStateStore.getState();
    if (value === null) {
      releaseOwnedSlice(writtenRef.current);
      writtenRef.current = null;
      return;
    }
    store.updateSlice(key, value);
    writtenRef.current = { key, value };
  }, [key, value]);

  useEffect(() => {
    return (): void => {
      lastSerializedRef.current = null;
      releaseOwnedSlice(writtenRef.current);
      writtenRef.current = null;
    };
  }, [key]);
}

function releaseOwnedSlice(
  written: { key: string; value: AppAdvisorJson } | null,
): void {
  if (written === null) return;
  const store = useCurrentUiStateStore.getState();
  if (store.slices[written.key] === written.value) {
    store.updateSlice(written.key, null);
  }
}
