import {
  initCursorModels,
  getCursorModelEntries,
  type CanopyApi,
  type CursorConnectionApi,
  type CursorModelEntry,
} from '@canopy/desktop-shared/types';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';

interface CursorModelSnapshot {
  models: CursorModelEntry[];
  message: string | undefined;
  signInRequired: boolean;
  generation: number;
}

const CURSOR_LOGIN_EXPIRED_MESSAGE =
  'Cursor login expired. Reconnect Cursor in Settings.';

const CURSOR_MODELS_FAILED_MESSAGE =
  'Could not load Cursor models. Reopen this menu to try again.';

export const EMPTY_CURSOR_MODELS: CursorModelSnapshot = {
  models: [
    { id: 'cursor-default', rawModelId: 'default[]', label: 'Cursor default' },
  ],
  message: undefined,
  signInRequired: false,
  generation: 0,
};

class CursorModelCache {
  private snapshot = EMPTY_CURSOR_MODELS;
  private readonly listeners = new Set<() => void>();
  private pending: object | undefined;
  private listed = false;
  private watching = false;
  private blocked = false;
  private connecting = false;
  private enabled: boolean | undefined;
  private preferencesRevision = 0;

  constructor(
    private readonly api: CanopyApi,
    private readonly connection: CursorConnectionApi,
  ) {
    this.hydrate(getCursorModelEntries());
  }

  hydrate = (entries: CursorModelEntry[]): void => {
    if (this.blocked && entries.length > 0) return;
    if (this.snapshot.signInRequired && entries.length === 0) return;
    const revoked =
      entries.length === 0 &&
      !this.pending &&
      (this.listed || this.snapshot.message === CURSOR_MODELS_FAILED_MESSAGE);
    this.listed = entries.length > 0;
    const models = [
      ...EMPTY_CURSOR_MODELS.models,
      ...entries
        .filter((entry) => entry.id !== 'cursor-default')
        .map((entry) => ({ ...entry })),
    ];
    if (
      !revoked &&
      JSON.stringify(models) === JSON.stringify(this.snapshot.models) &&
      this.snapshot.message === undefined
    )
      return;
    this.publish({
      ...this.snapshot,
      models,
      message: undefined,
      signInRequired: false,
      generation: revoked
        ? this.snapshot.generation + 1
        : this.snapshot.generation,
    });
  };

  getSnapshot = (): CursorModelSnapshot => this.snapshot;

  private publish(snapshot: CursorModelSnapshot): void {
    this.snapshot = snapshot;
    this.listeners.forEach((listener) => listener());
  }

  private invalidate(blocked: boolean): void {
    this.blocked = blocked;
    this.pending = undefined;
    this.listed = false;
    initCursorModels([]);
    this.publish({
      ...EMPTY_CURSOR_MODELS,
      generation: this.snapshot.generation + 1,
    });
  }

  private preferencesChanged(enabled: boolean): void {
    if (this.enabled === enabled) return;
    const previous = this.enabled;
    this.enabled = enabled;
    if (!enabled || previous !== undefined)
      this.invalidate(!enabled || this.connecting);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (!this.watching) {
      this.watching = true;
      const offProgress = this.connection.onProgress((status) => {
        ++this.preferencesRevision;
        this.connecting =
          status.phase !== 'connected' && status.phase !== 'idle';
        this.enabled = status.enabled;
        this.invalidate(
          this.connecting ||
            !status.enabled ||
            !status.installed ||
            !status.supported,
        );
      });
      const offLocal = subscribePreferencesUpdated((preferences) => {
        ++this.preferencesRevision;
        this.preferencesChanged(Boolean(preferences.cursorEnabled));
      });
      const offHost = this.api.onPreferencesChanged(() => {
        const revision = ++this.preferencesRevision;
        void this.api
          .loadPreferences()
          .then((preferences) => {
            if (revision === this.preferencesRevision)
              this.preferencesChanged(Boolean(preferences.cursorEnabled));
          })
          .catch(() => {});
      });
      window.addEventListener(
        'pagehide',
        () => {
          ++this.preferencesRevision;
          offProgress();
          offLocal();
          offHost();
          this.invalidate(true);
        },
        { once: true },
      );
    }
    return (): void => {
      this.listeners.delete(listener);
    };
  };

  refresh = (): void => {
    if (this.pending || this.blocked) return;
    const operation = {};
    this.pending = operation;
    const listed = this.snapshot.models.some(
      (entry) => entry.id !== 'cursor-default',
    );
    if (!listed) {
      this.publish({ ...this.snapshot, message: 'Loading Cursor models…' });
    }
    void this.connection
      .listModels()
      .then((entries) => {
        if (this.pending !== operation) return;
        initCursorModels(entries);
        this.listed = entries.length > 0;
        this.publish({
          ...this.snapshot,
          models: [
            ...EMPTY_CURSOR_MODELS.models,
            ...entries.filter((entry) => entry.id !== 'cursor-default'),
          ],
          message: entries.length
            ? undefined
            : 'Reconnect Cursor in Settings to load models.',
          signInRequired: false,
        });
      })
      .catch((error: unknown) => {
        if (this.pending !== operation) return;
        if (
          toAppError(resolveClientAppError(error))?.code ===
          'external.sign_in_required'
        ) {
          initCursorModels([]);
          this.publish({
            ...this.snapshot,
            models: EMPTY_CURSOR_MODELS.models,
            message: CURSOR_LOGIN_EXPIRED_MESSAGE,
            signInRequired: true,
          });
          return;
        }
        this.publish({
          ...this.snapshot,
          message: CURSOR_MODELS_FAILED_MESSAGE,
        });
      })
      .finally(() => {
        if (this.pending === operation) this.pending = undefined;
      });
  };
}

const caches = new WeakMap<CursorConnectionApi, CursorModelCache>();
export function getCursorModelCache(
  api: CanopyApi,
): CursorModelCache | undefined {
  const connection = api?.cursorConnection;
  if (!connection?.listModels) return undefined;
  let cache = caches.get(connection);
  if (!cache) {
    cache = new CursorModelCache(api, connection);
    caches.set(connection, cache);
  }
  return cache;
}

export function hydrateCursorModelCache(
  api: CanopyApi,
  models: CursorModelEntry[],
): void {
  getCursorModelCache(api)?.hydrate(models);
}
