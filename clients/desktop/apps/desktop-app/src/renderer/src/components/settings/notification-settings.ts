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
    activation: true,
  },
};

const DEFAULT_QUIET_HOURS: ActivationQuietHours = {
  enabled: true,
  startHour: 22,
  endHour: 8,
};

/**
 * The kinds of events Settings lets a person choose, each a group of the
 * stored notification categories. `activation` (journey nudges) is not a
 * kind: the promotional section governs it.
 */
export type NotificationKind = 'chats' | 'git' | 'runs' | 'comments';

/** Where a kind of event can notify, on this computer. */
export type NotificationPlace = 'in-app' | 'os';

export const NOTIFICATION_PLACES: readonly NotificationPlace[] = [
  'in-app',
  'os',
];

/**
 * A control whose save can fail on its own, named for the row that says so:
 * a place's switch (the sound sits with "On this computer"), a kind's row,
 * or one of the promotional section's settings.
 */
export type NotificationControl =
  | NotificationPlace
  | NotificationKind
  | 'promotional'
  | 'quiet-hours'
  | 'close-to-tray';

/** The stored categories each kind stands for. */
export const NOTIFICATION_KIND_CATEGORIES: Readonly<
  Record<NotificationKind, readonly NotificationCategoryKey[]>
> = {
  chats: ['chat'],
  git: ['gitCommit', 'gitPush', 'prCreate'],
  runs: ['script', 'hook', 'terminal', 'pipeline'],
  comments: ['runComment'],
};

/**
 * The places a kind notifies. A place counts as on when any of the kind's
 * categories is on there, so a kind that was only partly on before the
 * categories were grouped still shows as on.
 */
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

/** `prefs` with `keys` set to `value`; the same object when none changes. */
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

/**
 * Both notification preference objects, held together so a change to a kind
 * (which can change both) lands in one update.
 */
interface NotificationSettingsState {
  readonly osPrefs: OsNotificationPreferences;
  readonly inAppPrefs: InAppNotificationPreferences;
}

/** A change to make; an object it leaves alone comes back as the same one. */
type NotificationChange = (
  current: NotificationSettingsState,
) => NotificationSettingsState;

/** A place a person turned on or off for a kind. */
interface NotificationPlaceChange {
  readonly place: NotificationPlace;
  readonly enabled: boolean;
}

/**
 * What a person changed in a kind's places: each place that is in only one
 * of the selection their row showed and the selection they left it with.
 */
function notificationPlaceChanges(
  shown: readonly NotificationPlace[],
  chosen: readonly NotificationPlace[],
): readonly NotificationPlaceChange[] {
  return NOTIFICATION_PLACES.filter(
    (place) => shown.includes(place) !== chosen.includes(place),
  ).map((place) => ({ place, enabled: chosen.includes(place) }));
}

/**
 * `current` with `changes` made to `kind`. A place without a change keeps its
 * categories as they are. It can show as on with some of the kind's
 * categories off (see {@link notificationKindPlaces}), and changing the other
 * place must not turn those on.
 */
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

/** Whether two preference values hold the same data. */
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
  /**
   * What the host holds, by its own word: its answer to the save, or the
   * read before it when nothing was saved or the answer holds no values.
   */
  readonly stored: NotificationSettingsState;
  /** The host holds the change. */
  readonly kept: boolean;
  readonly wroteOs: boolean;
  readonly wroteInApp: boolean;
}

let notificationSaves: Promise<unknown> = Promise.resolve();

/**
 * Applies `change` to the stored preferences, read again just before, and
 * saves only the objects it changed. A save replaces a whole object, and a
 * window's own copy can predate a save from another window, so writing that
 * copy back would undo the other save. Changes run one at a time, so two
 * quick ones never start from the same stored copy. The read and the save
 * are still two calls: only a merge in main would also cover another
 * window's save landing between them. Rejects when the read or the save
 * does.
 */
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
    // One save for both places, so a kind never lands half-written.
    const answer = await window.api.savePreferences(patch);
    // An answer marked unconfirmed holds stand-in defaults, never what is
    // stored (`PreferencesSaveResult`).
    if (answer.__preferencesUnconfirmed === true) {
      return {
        stored: current,
        kept: false,
        wroteOs: false,
        wroteInApp: false,
      };
    }
    const stored = notificationSettingsOf(answer);
    // A host can answer a save and store none of it (a paired computer that
    // drops what it does not know). Then the change would still change what
    // it answered with.
    const kept = sameData(change(stored), stored);
    return { stored, kept, wroteOs, wroteInApp };
  });
  // A failed save reaches its caller through `saved`; the next one still runs.
  notificationSaves = Promise.allSettled([saved]);
  return saved;
}

/**
 * One setting main merges by key, saved whole from the value this window
 * shows. A change shows at once. When its save fails and no later save of
 * the setting has started, the setting shows the last value a load or a
 * save confirmed. A later save was built on the value shown, so its own
 * outcome decides.
 */
function useSavedSetting<Value>(
  initial: Value,
  patchOf: (value: Value) => PreferencesSavePatch,
  control: NotificationControl,
  setSaveFailed: (control: NotificationControl, failed: boolean) => void,
): {
  readonly value: Value;
  /**
   * Call when a read of the preferences starts; give the answer the value it
   * holds. The value is taken only when no save of the setting was under way
   * at any time during the read: the answer may or may not hold such a save,
   * whose own outcome decides what shows.
   */
  readonly startRead: () => (stored: Value) => void;
  readonly save: (next: Value) => Promise<void>;
} {
  const [value, setValue] = useState(initial);
  const confirmed = useRef(initial);
  const savesStarted = useRef(0);
  const savesUnderWay = useRef(0);
  // The value of the latest save while the row says it failed.
  const failedValue = useRef<{ readonly value: Value } | null>(null);
  const startRead = useCallback((): ((stored: Value) => void) => {
    const startedBefore = savesStarted.current;
    const quiet = savesUnderWay.current === 0;
    return (stored) => {
      if (!quiet || savesStarted.current !== startedBefore) return;
      confirmed.current = stored;
      setValue(stored);
      // A save can land with its answer lost. The host holds the value
      // after all, so the row has nothing left to say.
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

/**
 * This computer's notification preferences and the handlers that save them.
 * Shared by the local Notifications tab and the hosted Notifications page's
 * device rows, which render the same rows from it. A handler's promise never
 * rejects: a change that is not saved leaves the rows, and its control is in
 * `failedSaves`.
 */
export interface NotificationSettingsController {
  /** Preferences were read (or the read failed and defaults are shown). */
  loaded: boolean;
  /**
   * No read has worked and the latest failed: rows show defaults the user
   * never chose, so the promotional, quiet-hours and close-to-tray controls
   * are locked. A read that works on a later show of the page frees them. A
   * read that fails after one worked changes nothing: the values that one
   * gave stay, and stay usable.
   */
  loadFailed: boolean;
  osPrefs: OsNotificationPreferences;
  inAppPrefs: InAppNotificationPreferences;
  closeToTray: boolean;
  quietHours: ActivationQuietHours;
  promoPrefs: PromotionalNotificationPreferences;
  /**
   * The promotional controls are hidden while the journey is dark: a live
   * toggle for notifications that cannot fire is a silently-lying control.
   */
  activationJourneyEnabled: boolean;
  /** Close-to-tray applies only on Windows. */
  isWindows: boolean;
  /**
   * The controls whose latest change was not saved. Each shows the last
   * value the host gave this window again; its row says so until a change
   * of it is saved.
   */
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
  /**
   * Saves the places a person chose for a kind, given the whole selection
   * their row now has. Only a place they turned on or off is saved: every
   * category of the kind turns on in a place they added and off in a place
   * they removed. Any other place keeps its categories as stored, also when
   * another window changed it after this row was drawn.
   */
  handleKindPlacesChange: (
    kind: NotificationKind,
    places: readonly NotificationPlace[],
  ) => Promise<void>;
  /**
   * On turns every category of the kind on in every place; off turns them
   * all off.
   */
  handleKindToggle: (kind: NotificationKind, next: boolean) => Promise<void>;
}

/** Load this computer's notification preferences and expose their handlers. */
export function useNotificationSettings(): NotificationSettingsController {
  const [prefs, setPrefs] = useState(UNLOADED_NOTIFICATION_SETTINGS);
  const { osPrefs, inAppPrefs } = prefs;
  // The last values the host gave this window (a load, a save's answer), and
  // the changes still being saved, in the order they were made.
  const confirmed = useRef(UNLOADED_NOTIFICATION_SETTINGS);
  const unsavedChanges = useRef<readonly NotificationChange[]>([]);
  const changesStarted = useRef(0);
  const [failedSaves, setFailedSaves] = useState(NO_FAILED_SAVES);
  // The change of each kind or place row that says its save failed.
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

  // Takes values the host gave this window. A save can land with its answer
  // lost: a row whose failed change they hold after all stops saying so.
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

  // Reads the preferences each time the page shows: a kept Settings page
  // stops its effects while hidden and keeps its state.
  useEffect(() => {
    // Off once the page hides, so a read that answers then applies nothing,
    // and only the read of the current show is ever applied.
    let shown = true;
    // Like the three settings below, the kinds and places take the answer
    // only when no change of them was being saved during the read.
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
        // The rows keep what they show: the defaults before any read, or
        // the values an earlier read gave, which stay usable.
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

  // The rows show the confirmed values with every unsaved change on top. So
  // a change that fails leaves the rows on its own, and one made after it,
  // still waiting its turn to be saved, stays.
  function showUnsavedChanges(): void {
    setPrefs(
      unsavedChanges.current.reduce(
        (shown, change) => change(shown),
        confirmed.current,
      ),
    );
  }

  /**
   * Shows the change at once, then saves it over what is stored by then.
   * Answers whether the host answered the save. A change that is not saved
   * (the read or the save failed, or the host kept something else) leaves
   * the rows, and `control` joins `failedSaves`.
   */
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

  // Send a partial patch and let main own the merge, matching every other
  // handler here. Reading the whole object first and writing it back
  // clobbers any preference saved between the read and the write -- easy to
  // hit by clicking the quiet-hours selects quickly, or from another tab.
  async function persistQuietHours(next: ActivationQuietHours): Promise<void> {
    // Same rule as `persistPromotional`: after a failed load these show
    // defaults the user never chose (quiet hours default ON), so a write
    // would persist a default as their choice.
    if (loadFailed) return;
    await saveQuietHours(next);
  }

  // Toggling the master never rewrites the children: their stored values are
  // the user's own choices, so switching the master back on restores them.
  async function persistPromotional(
    patch: Partial<PromotionalNotificationPreferences>,
  ): Promise<void> {
    // A failed load shows defaults the user never chose; writing a patch over
    // them could silently re-enable a category they had turned off.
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
    // An explicit master-toggle choice answers the one-time notification
    // offer. Main keeps the first stamp, so an existing answer is preserved.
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
        // One sound for every notification. A host on this release already
        // keeps every kind on "Default"; a paired computer on an older one
        // may still hold a sound per kind, which it plays ahead of this one
        // and which this page has no control for. Choosing the sound sets
        // them to follow it, so "None" is silent there too.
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
    // Read against what this window showed, not what is stored by now: a
    // place another window changed since is not something the person chose.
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
