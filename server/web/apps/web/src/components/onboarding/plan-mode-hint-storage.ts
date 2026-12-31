'use client';

import { createPlanModeHintStore } from '@canopy/app-state';
import {
  mergePlanModeHintRecords,
  normalizePlanModeHintRecord,
  type PlanModeHintRecord,
} from '@canopy/protocol/onboarding';
import { clientLoggerFor } from '@/lib/client-logger';

export const WEB_PLAN_MODE_HINT_STORAGE_PREFIX = 'web.plan-mode-hint.v1:';
const log = clientLoggerFor('plan-mode-hint');

function legacyRecord(raw: string | null): PlanModeHintRecord {
  const record: PlanModeHintRecord = { version: 1, generation: 0 };
  if (raw === null) return record;
  const value: unknown = JSON.parse(raw);
  if (
    typeof value !== 'object' ||
    value === null ||
    !('entries' in value) ||
    typeof value.entries !== 'object' ||
    value.entries === null ||
    Array.isArray(value.entries)
  )
    throw new Error('Invalid legacy checklist progress.');
  const status =
    'plan-mode' in value.entries ? value.entries['plan-mode'] : undefined;
  if (status === 'completed') record.triedAt = new Date().toISOString();
  if (status === 'dismissed') record.dismissedAt = new Date().toISOString();
  return record;
}

export function createWebPlanModeHintScope(accountKey: string) {
  const key =
    WEB_PLAN_MODE_HINT_STORAGE_PREFIX + encodeURIComponent(accountKey);
  const legacyKey = 'web.getting-started.v1:' + encodeURIComponent(accountKey);
  let active = false;
  let migration: PlanModeHintRecord | null = null;
  function captureLegacyProgress(raw: string | null): void {
    if (migration !== null) return;
    try {
      migration = legacyRecord(raw);
    } catch {}
  }
  function checkActive(): void {
    if (!active) throw new Error('Plan mode hint account scope ended.');
  }
  function read(): { record: PlanModeHintRecord; persisted: boolean } {
    checkActive();
    if (navigator.locks === undefined)
      throw new Error('Browser storage coordination is unavailable.');
    const raw = localStorage.getItem(key);
    if (raw === null)
      return {
        record: migration ?? legacyRecord(localStorage.getItem(legacyKey)),
        persisted: false,
      };
    const record = normalizePlanModeHintRecord(JSON.parse(raw));
    if (!record) throw new Error('Invalid plan mode hint storage.');
    return { record, persisted: true };
  }
  const store = createPlanModeHintStore({
    load: async () => read(),
    save: async (incoming) => {
      checkActive();
      if (navigator.locks === undefined)
        throw new Error('Browser storage coordination is unavailable.');
      return navigator.locks.request(key, () => {
        checkActive();
        const current = read().record;
        const merged = mergePlanModeHintRecords(current, incoming);
        localStorage.setItem(key, JSON.stringify(merged));
        return merged;
      });
    },
    onError: (_error, operation) => {
      if (active) log.warn('Plan mode hint persistence failed', { operation });
    },
  });
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== key && event.key !== null) return;
    if (event.newValue !== null) {
      try {
        const incoming = normalizePlanModeHintRecord(
          JSON.parse(event.newValue),
        );
        if (incoming) store.getState().reconcile(incoming);
      } catch {}
    }
    void store.getState().hydrate();
  };
  const onFocus = (): void => {
    void store.getState().hydrate();
  };
  return {
    store,
    captureLegacyProgress,
    start(): () => void {
      active = true;
      try {
        captureLegacyProgress(localStorage.getItem(legacyKey));
      } catch {}
      window.addEventListener('storage', onStorage);
      window.addEventListener('focus', onFocus);
      void store.getState().hydrate();
      return () => {
        active = false;
        window.removeEventListener('storage', onStorage);
        window.removeEventListener('focus', onFocus);
      };
    },
  };
}
