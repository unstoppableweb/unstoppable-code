import { useActivationJourneyEnabled } from '@/hooks/useActivationJourneyEnabled';
import {
  cancelOsNotificationOfferOptIn,
  markOsNotificationOfferAnswered,
} from '@/lib/osNotificationOffer';
import {
  refreshInAppNotificationPrefs,
  refreshOsNotificationPrefs,
} from '@/lib/osNotifications';
import { DEFAULT_PROMOTIONAL_NOTIFICATIONS } from '@canopy/desktop-shared/lib/promotional-notifications';
import type {
  ActivationQuietHours,
  InAppNotificationPreferences,
  NotificationCategoryKey,
  NotificationCategoryMap,
  OsNotificationPreferences,
  OsNotificationTopLevelSound,
  PreferencesData,
  PreferencesSavePatch,
  PromotionalNotificationPreferences,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useCallback, useEffect, useRef, useState } from 'react';

const DEFAULT_OS_NOTIFICATIONS: OsNotificationPreferences = {
  enabled: false,
  skipWhenFocused: true,
  defaultSound: 'System',
  categories: {
    chat: true,
    script: true,
    hook: true,
    gitCommit: true,
    gitPush: true,
    prCreate: true,
    pipeline: true,
    terminal: true,
    runComment: true,
    botLogin: true,
    botDecision: true,
    activation: true,
  },
  categorySounds: {
    chat: 'Default',
    script: 'Default',
    hook: 'Default',
    gitCommit: 'Default',
    gitPush: 'Default',
    prCreate: 'Default',
    pipeline: 'Default',
    terminal: 'Default',
    runComment: 'Default',
    botLogin: 'Default',
    botDecision: 'Default',
    activation: 'Default',
  },
};

const DEFAULT_IN_APP_NOTIFICATIONS: InAppNotificationPreferences = {
  enabled: true,
  categories: {
    chat: true,
    script: true,
    hook: true,
    gitCommit: true,
    gitPush: true,
    prCreate: true,
    pipeline: true,
    terminal: true,
    runComment: true,
    botLogin: true,
    botDecision: true,
    activation: true,
  },
};

const DEFAULT_QUIET_HOURS: ActivationQuietHours = {
  enabled: true,
  startHour: 22,
  endHour: 8,
};

export type NotificationKind =
  | 'chats'
  | 'git'
  | 'runs'
  | 'comments'
  | 'botLogins'
  | 'botDecisions';

export type NotificationPlace = 'in-app' | 'os';

export const NOTIFICATION_PLACES: readonly NotificationPlace[] = [
  'in-app',
  'os',
];

export type NotificationControl =
  | NotificationPlace
  | NotificationKind
  | 'promotional'
  | 'quiet-hours'
  | 'close-to-tray';

export const NOTIFICATION_KIND_CATEGORIES: Readonly<
  Record<NotificationKind, readonly NotificationCategoryKey[]>
> = {
  chats: ['chat'],
  git: ['gitCommit', 'gitPush', 'prCreate'],
  runs: ['script', 'hook', 'terminal', 'pipeline'],
  comments: ['runComment'],
  botLogins: ['botLogin'],
  botDecisions: ['botDecision'],
};

export function notificationKindPlaces(
  kind: NotificationKind,
  inApp: InAppNotificationPreferences,
  os: OsNotificationPreferences,
): readonly NotificationPlace[] {
  const members = NOTIFICATION_KIND_CATEGORIES[kind];
  return NOTIFICATION_PLACES.filter((place) => {
    const categories = place === 'in-app' ? inApp.categories : os.categories;
    return members.some((key) => categories[key]);
  });
}

function withCategories<
  Prefs extends { readonly categories: NotificationCategoryMap },
>(
  prefs: Prefs,
  keys: readonly NotificationCategoryKey[],
  value: boolean,
): Prefs {
  if (keys.every((key) => prefs.categories[key] === value)) return prefs;
  const categories: NotificationCategoryMap = { ...prefs.categories };
  for (const key of keys) categories[key] = value;
  return { ...prefs, categories };
}

interface NotificationSettingsState {
  readonly osPrefs: OsNotificationPreferences;
  readonly inAppPrefs: InAppNotificationPreferences;
}

type NotificationChange = (
  current: NotificationSettingsState,
) => NotificationSettingsState;

interface NotificationPlaceChange {
  readonly place: NotificationPlace;
  readonly enabled: boolean;
}

function notificationPlaceChanges(
  shown: readonly NotificationPlace[],
  chosen: readonly NotificationPlace[],
): readonly NotificationPlaceChange[] {
  return NOTIFICATION_PLACES.filter(
    (place) => shown.includes(place) !== chosen.includes(place),
  ).map((place) => ({ place, enabled: chosen.includes(place) }));
}

function withKindPlaceChanges(
  current: NotificationSettingsState,
  kind: NotificationKind,
  changes: readonly NotificationPlaceChange[],
): NotificationSettingsState {
  const keys = NOTIFICATION_KIND_CATEGORIES[kind];
  let { osPrefs, inAppPrefs } = current;
  for (const { place, enabled } of changes) {
    if (place === 'os') osPrefs = withCategories(osPrefs, keys, enabled);
    else inAppPrefs = withCategories(inAppPrefs, keys, enabled);
  }
  return { osPrefs, inAppPrefs };
}

function notificationSettingsOf(
  preferences: Pick<PreferencesData, 'osNotifications' | 'inAppNotifications'>,
): NotificationSettingsState {
  return {
    osPrefs: preferences.osNotifications ?? DEFAULT_OS_NOTIFICATIONS,
    inAppPrefs: preferences.inAppNotifications ?? DEFAULT_IN_APP_NOTIFICATIONS,
  };
}

function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (a === null || b === null) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) =>
    sameData(Reflect.get(a, key), Reflect.get(b, key)),
  );
}

interface SavedNotificationChange {
  readonly stored: NotificationSettingsState;
  readonly kept: boolean;
  readonly wroteOs: boolean;
  readonly wroteInApp: boolean;
}

let notificationSaves: Promise<unknown> = Promise.resolve();

function saveNotificationChange(
  change: NotificationChange,
  alsoSave: PreferencesSavePatch = {},
): Promise<SavedNotificationChange> {
  const saved = notificationSaves.then(async () => {
    const current = notificationSettingsOf(await window.api.loadPreferences());
    const changed = change(current);
    const wroteOs = changed.osPrefs !== current.osPrefs;
    const wroteInApp = changed.inAppPrefs !== current.inAppPrefs;
    const patch: PreferencesSavePatch = {
      ...alsoSave,
      ...(wroteInApp ? { inAppNotifications: changed.inAppPrefs } : {}),
      ...(wroteOs ? { osNotifications: changed.osPrefs } : {}),
    };
    if (Object.keys(patch).length === 0) {
      return { stored: current, kept: true, wroteOs, wroteInApp };
    }
    const answer = await window.api.savePreferences(patch);
    if (answer.__preferencesUnconfirmed === true) {
      return {
        stored: current,
        kept: false,
        wroteOs: false,
        wroteInApp: false,
      };
    }
    const stored = notificationSettingsOf(answer);
    const kept = sameData(change(stored), stored);
    return { stored, kept, wroteOs, wroteInApp };
  });
  notificationSaves = Promise.allSettled([saved]);
  return saved;
}

function useSavedSetting<Value>(
  initial: Value,
  patchOf: (value: Value) => PreferencesSavePatch,
  control: NotificationControl,
  setSaveFailed: (control: NotificationControl, failed: boolean) => void,
): {
  readonly value: Value;
  readonly startRead: () => (stored: Value) => void;
  readonly save: (next: Value) => Promise<void>;
} {
  const [value, setValue] = useState(initial);
  const confirmed = useRef(initial);
  const savesStarted = useRef(0);
  const savesUnderWay = useRef(0);
  const failedValue = useRef<{ readonly value: Value } | null>(null);
  const startRead = useCallback((): ((stored: Value) => void) => {
    const startedBefore = savesStarted.current;
    const quiet = savesUnderWay.current === 0;
    return (stored) => {
      if (!quiet || savesStarted.current !== startedBefore) return;
      confirmed.current = stored;
      setValue(stored);
      if (failedValue.current === null) return;
      if (!sameData(failedValue.current.value, stored)) return;
      failedValue.current = null;
      setSaveFailed(control, false);
    };
  }, [control, setSaveFailed]);
  async function save(next: Value): Promise<void> {
    savesStarted.current += 1;
    savesUnderWay.current += 1;
    const own = savesStarted.current;
    setValue(next);
    failedValue.current = null;
    setSaveFailed(control, false);
    try {
      await window.api.savePreferences(patchOf(next));
    } catch (error) {
      reportClientAppError(error);
      if (own !== savesStarted.current) return;
      setValue(confirmed.current);
      failedValue.current = { value: next };
      setSaveFailed(control, true);
      return;
    } finally {
      savesUnderWay.current -= 1;
    }
    confirmed.current = next;
  }
  return { value, startRead, save };
}

const UNLOADED_NOTIFICATION_SETTINGS: NotificationSettingsState = {
  osPrefs: DEFAULT_OS_NOTIFICATIONS,
  inAppPrefs: DEFAULT_IN_APP_NOTIFICATIONS,
};

const NO_FAILED_SAVES: ReadonlySet<NotificationControl> = new Set();

export interface NotificationSettingsController {
  loaded: boolean;
  loadFailed: boolean;
  osPrefs: OsNotificationPreferences;
  inAppPrefs: InAppNotificationPreferences;
  closeToTray: boolean;
  quietHours: ActivationQuietHours;
  promoPrefs: PromotionalNotificationPreferences;
  activationJourneyEnabled: boolean;
  isWindows: boolean;
  failedSaves: ReadonlySet<NotificationControl>;
  persistQuietHours: (next: ActivationQuietHours) => Promise<void>;
  persistPromotional: (
    patch: Partial<PromotionalNotificationPreferences>,
  ) => Promise<void>;
  handleCloseToTrayToggle: (next: boolean) => Promise<void>;
  handleMasterToggle: (nextEnabled: boolean) => Promise<void>;
  handleDefaultSoundChange: (
    value: OsNotificationTopLevelSound,
  ) => Promise<void>;
  handleInAppEnabledToggle: (nextValue: boolean) => Promise<void>;
  handleKindPlacesChange: (
    kind: NotificationKind,
    places: readonly NotificationPlace[],
  ) => Promise<void>;
  handleKindToggle: (kind: NotificationKind, next: boolean) => Promise<void>;
}

export function useNotificationSettings(): NotificationSettingsController {
  const [prefs, setPrefs] = useState(UNLOADED_NOTIFICATION_SETTINGS);
  const { osPrefs, inAppPrefs } = prefs;
  const confirmed = useRef(UNLOADED_NOTIFICATION_SETTINGS);
  const unsavedChanges = useRef<readonly NotificationChange[]>([]);
  const changesStarted = useRef(0);
  const [failedSaves, setFailedSaves] = useState(NO_FAILED_SAVES);
  const failedChanges = useRef(
    new Map<NotificationControl, NotificationChange>(),
  );
  const [load, setLoad] = useState<'pending' | 'read' | 'failed'>('pending');
  const loaded = load !== 'pending';
  const loadFailed = load === 'failed';
  const activationJourneyEnabled = useActivationJourneyEnabled();

  const setSaveFailed = useCallback(
    (control: NotificationControl, failed: boolean): void => {
      setFailedSaves((current) => {
        if (current.has(control) === failed) return current;
        const next = new Set(current);
        if (failed) next.add(control);
        else next.delete(control);
        return next;
      });
    },
    [],
  );

  const confirmStored = useCallback(
    (stored: NotificationSettingsState): void => {
      confirmed.current = stored;
      for (const [control, change] of failedChanges.current) {
        if (!sameData(change(stored), stored)) continue;
        failedChanges.current.delete(control);
        setSaveFailed(control, false);
      }
    },
    [setSaveFailed],
  );

  const {
    value: closeToTray,
    startRead: startCloseToTrayRead,
    save: saveCloseToTray,
  } = useSavedSetting<boolean>(
    true,
    (next) => ({ closeToTray: next }),
    'close-to-tray',
    setSaveFailed,
  );
  const {
    value: quietHours,
    startRead: startQuietHoursRead,
    save: saveQuietHours,
  } = useSavedSetting<ActivationQuietHours>(
    DEFAULT_QUIET_HOURS,
    (next) => ({ activationQuietHours: next }),
    'quiet-hours',
    setSaveFailed,
  );
  const {
    value: promoPrefs,
    startRead: startPromoPrefsRead,
    save: savePromoPrefs,
  } = useSavedSetting<PromotionalNotificationPreferences>(
    DEFAULT_PROMOTIONAL_NOTIFICATIONS,
    (next) => ({ promotionalNotifications: next }),
    'promotional',
    setSaveFailed,
  );

  const isWindows = window.platform === 'win32';

  useEffect(() => {
    let shown = true;
    const changesBefore = changesStarted.current;
    const quiet = unsavedChanges.current.length === 0;
    const confirmCloseToTray = startCloseToTrayRead();
    const confirmQuietHours = startQuietHoursRead();
    const confirmPromoPrefs = startPromoPrefsRead();
    void window.api
      .loadPreferences()
      .then((loadedPrefs) => {
        if (!shown) return;
        if (quiet && changesStarted.current === changesBefore) {
          const stored = notificationSettingsOf(loadedPrefs);
          confirmStored(stored);
          setPrefs(stored);
        }
        confirmCloseToTray(loadedPrefs.closeToTray ?? true);
        confirmQuietHours(
          loadedPrefs.activationQuietHours ?? DEFAULT_QUIET_HOURS,
        );
        confirmPromoPrefs(
          loadedPrefs.promotionalNotifications ??
            DEFAULT_PROMOTIONAL_NOTIFICATIONS,
        );
        setLoad('read');
      })
      .catch((cause: unknown) => {
        reportClientAppError(cause);
        if (!shown) return;
        setLoad((was) => (was === 'read' ? was : 'failed'));
      });
    return (): void => {
      shown = false;
    };
  }, [
    confirmStored,
    startCloseToTrayRead,
    startQuietHoursRead,
    startPromoPrefsRead,
  ]);

  function showUnsavedChanges(): void {
    setPrefs(
      unsavedChanges.current.reduce(
        (shown, change) => change(shown),
        confirmed.current,
      ),
    );
  }

  async function persistChange(
    control: NotificationControl,
    change: NotificationChange,
    alsoSave?: PreferencesSavePatch,
  ): Promise<boolean> {
    changesStarted.current += 1;
    unsavedChanges.current = [...unsavedChanges.current, change];
    showUnsavedChanges();
    failedChanges.current.delete(control);
    setSaveFailed(control, false);
    let saved: SavedNotificationChange | null = null;
    try {
      saved = await saveNotificationChange(change, alsoSave);
    } catch (error) {
      reportClientAppError(error);
    }
    unsavedChanges.current = unsavedChanges.current.filter(
      (unsaved) => unsaved !== change,
    );
    if (saved !== null) confirmStored(saved.stored);
    showUnsavedChanges();
    if (saved?.kept === true) failedChanges.current.delete(control);
    else failedChanges.current.set(control, change);
    setSaveFailed(control, saved?.kept !== true);
    if (saved === null) return false;
    if (saved.wroteInApp)
      refreshInAppNotificationPrefs(saved.stored.inAppPrefs);
    if (saved.wroteOs) refreshOsNotificationPrefs(saved.stored.osPrefs);
    return true;
  }

  async function persistQuietHours(next: ActivationQuietHours): Promise<void> {
    if (loadFailed) return;
    await saveQuietHours(next);
  }

  async function persistPromotional(
    patch: Partial<PromotionalNotificationPreferences>,
  ): Promise<void> {
    if (loadFailed) return;
    const next: PromotionalNotificationPreferences = {
      ...promoPrefs,
      ...patch,
    };
    await savePromoPrefs(next);
  }

  async function handleCloseToTrayToggle(next: boolean): Promise<void> {
    if (loadFailed) return;
    await saveCloseToTray(next);
  }

  async function handleMasterToggle(nextEnabled: boolean): Promise<void> {
    cancelOsNotificationOfferOptIn();
    const answered = await persistChange(
      'os',
      (current) => ({
        ...current,
        osPrefs: { ...current.osPrefs, enabled: nextEnabled },
      }),
      { osNotificationOfferAnsweredAt: new Date().toISOString() },
    );
    if (answered) markOsNotificationOfferAnswered();
  }

  async function handleDefaultSoundChange(
    value: OsNotificationTopLevelSound,
  ): Promise<void> {
    await persistChange('os', (current) => ({
      ...current,
      osPrefs: {
        ...current.osPrefs,
        defaultSound: value,
        categorySounds: DEFAULT_OS_NOTIFICATIONS.categorySounds,
      },
    }));
  }

  async function handleInAppEnabledToggle(nextValue: boolean): Promise<void> {
    await persistChange('in-app', (current) => ({
      ...current,
      inAppPrefs: { ...current.inAppPrefs, enabled: nextValue },
    }));
  }

  async function handleKindPlacesChange(
    kind: NotificationKind,
    places: readonly NotificationPlace[],
  ): Promise<void> {
    const changes = notificationPlaceChanges(
      notificationKindPlaces(kind, inAppPrefs, osPrefs),
      places,
    );
    if (changes.length === 0) return;
    await persistChange(kind, (current) =>
      withKindPlaceChanges(current, kind, changes),
    );
  }

  async function handleKindToggle(
    kind: NotificationKind,
    next: boolean,
  ): Promise<void> {
    const keys = NOTIFICATION_KIND_CATEGORIES[kind];
    await persistChange(kind, (current) => ({
      osPrefs: withCategories(current.osPrefs, keys, next),
      inAppPrefs: withCategories(current.inAppPrefs, keys, next),
    }));
  }

  return {
    loaded,
    loadFailed,
    osPrefs,
    inAppPrefs,
    closeToTray,
    quietHours,
    promoPrefs,
    activationJourneyEnabled,
    isWindows,
    failedSaves,
    persistQuietHours,
    persistPromotional,
    handleCloseToTrayToggle,
    handleMasterToggle,
    handleDefaultSoundChange,
    handleInAppEnabledToggle,
    handleKindPlacesChange,
    handleKindToggle,
  };
}
